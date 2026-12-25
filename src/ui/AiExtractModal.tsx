/**
 * World Map Studio — One-Click Full-Auto BYOK AI Vision Modal + Manual Fallback (`AiExtractModal.tsx`)
 *
 * Default primary view = Full-Auto BYOK Vision Extraction:
 *  1. Adaptive collapsible API config (OpenAI-compatible / Google Gemini native, local-only key storage, concurrency 1..3, live connection test)
 *  2. Two clear extraction mode cards (Fast Macro ~10s vs HD 1:1 Lossless Chunked) with live chunk planning preview
 *  3. Optional drag-and-drop Worldbook (.json / .txt) place-name extractor & editable hint list
 *  4. Primary "✨ 开始全自动识图" button -> switches smoothly into live canvas watching mode with top floating progress bar & 1-click stop-and-keep
 *
 * Bottom collapsible section preserves 100% of the key-free 3-step manual workflow (macro ref / 1:1 grid chunks & ZIP / canvas drag-crop / prompt copy / paste-to-merge).
 */

import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Copy,
  Crop,
  Download,
  Eye,
  EyeOff,
  FileUp,
  Grid3x3,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Mountain,
  PlugZap,
  RefreshCw,
  Save,
  ScanSearch,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_AI_VISION_CONFIG,
  buildAiExtractionPrompt,
  clearAiVisionConfig,
  computeCropPixelRectFromWorldBounds,
  deleteSavedAiVisionProfile,
  downloadBlob,
  exportAiChunksZip,
  extractKnownPlacesFromWorldbookText,
  fetchAiVisionModels,
  loadAiVisionConfig,
  loadSavedAiVisionProfiles,
  parseAiMapExtractResponse,
  planAiExtractMergeMutations,
  planAiLosslessGridChunks,
  renderRuledReferenceImage,
  sanitizeDownloadFilename,
  saveAiVisionConfig,
  saveAiVisionProfile,
  testAiVisionConnection,
  type AiAutoExtractionMode,
  type AiExtractMergePlan,
  type AiGridChunkSpec,
  type AiVisionModelInfo,
  type AiVisionProviderConfig,
  type AiVisionProviderKind,
  type AiVisionTestResult,
  type SavedAiVisionProfile,
} from '../adapters';
import { resolveBackdropBounds } from '../renderer';
import type { BBox } from '../schema';
import type { UseMapStudioReturn } from '../state';

interface AiExtractModalProps {
  studio: UseMapStudioReturn;
}

type ManualWizardStep = 1 | 2 | 3;
type PromptScopeKey = 'full' | 'crop' | string;

const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const GEMINI_DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const OPENAI_DEFAULT_MODEL = 'gpt-4o';
const GEMINI_DEFAULT_MODEL = 'gemini-2.5-flash';

function suggestProfileName(cfg: AiVisionProviderConfig): string {
  const trimmedUrl = cfg.baseUrl.trim();
  if (cfg.provider === 'gemini') {
    if (!trimmedUrl || trimmedUrl === GEMINI_DEFAULT_BASE_URL) {
      return cfg.model.trim() ? `Gemini · ${cfg.model.trim()}` : 'Google Gemini 官方';
    }
  }
  if (trimmedUrl === OPENAI_DEFAULT_BASE_URL) {
    return cfg.model.trim() ? `OpenAI · ${cfg.model.trim()}` : 'OpenAI 官方';
  }
  try {
    const parsed = new URL(trimmedUrl);
    if (parsed.hostname) {
      return `${parsed.hostname}${cfg.model.trim() ? ` · ${cfg.model.trim()}` : ''}`.slice(0, 48);
    }
  } catch {
    // Fallback below
  }
  return cfg.provider === 'gemini' ? 'Gemini 方案' : 'OpenAI 兼容方案';
}

function matchesFuzzyModelQuery(model: AiVisionModelInfo, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = `${model.id} ${model.displayName ?? ''}`.toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    if (!hay.includes(token)) return false;
  }
  return true;
}

function parsePlaceListInput(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of text.split(/[\r\n,，、;；]+/)) {
    const clean = token.trim();
    if (!clean || clean.length > 48) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 120) break;
  }
  return out;
}

export function AiExtractModal({ studio }: AiExtractModalProps) {
  const {
    document: doc,
    scene,
    activeBackdrop,
    aiExtractOpen,
    closeAiExtract,
    aiCropRect,
    startAiCropSelection,
    clearAiCropRect,
    loadBackdropHighResImage,
    applyAiExtractPayload,
    aiAutoState,
    aiAutoChunkLogs,
    startAutoAiExtraction,
    stopAutoAiExtraction,
    setAiAutoMode,
    setAiAutoKnownPlaces,
    clearAiAutoSummary,
    aiGeoState,
    startAutoAiGeographyExtraction,
    stopAutoAiGeographyExtraction,
    clearAiGeoStatus,
    mountedWorldbook,
    mountWorldbookText,
    applyMountedWorldbookToWorld,
    showToast,
  } = studio;

  // --- Full-Auto BYOK Config State (sessionStorage by default; localStorage opt-in via persistApiKey) ---
  type AiVisionConfigWithPersist = AiVisionProviderConfig & {
    persistApiKey?: boolean;
  };
  const [config, setConfig] = useState<AiVisionConfigWithPersist>(() =>
    loadAiVisionConfig() as AiVisionConfigWithPersist,
  );
  const [persistApiKey, setPersistApiKey] = useState<boolean>(
    () => (loadAiVisionConfig() as AiVisionConfigWithPersist).persistApiKey === true,
  );
  const [apiConfigExpanded, setApiConfigExpanded] = useState<boolean>(
    () => loadAiVisionConfig().apiKey.trim().length === 0,
  );
  const [showApiKey, setShowApiKey] = useState<boolean>(false);
  const [testingConnection, setTestingConnection] = useState<boolean>(false);
  const [testResult, setTestResult] = useState<AiVisionTestResult | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);

  // --- Model List Fetching & Searchable Picker State ---
  const [fetchingModels, setFetchingModels] = useState<boolean>(false);
  const [fetchedModels, setFetchedModels] = useState<AiVisionModelInfo[]>([]);
  const [fetchModelsNotice, setFetchModelsNotice] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [modelDropdownOpen, setModelDropdownOpen] = useState<boolean>(false);
  const [modelSearchQuery, setModelSearchQuery] = useState<string>('');
  const fetchModelsAbortRef = useRef<AbortController | null>(null);
  const modelPickerRef = useRef<HTMLDivElement | null>(null);

  // --- Local Saved API Profiles (strictly in localStorage, never written to map docs) ---
  const [savedProfiles, setSavedProfiles] = useState<SavedAiVisionProfile[]>(() =>
    loadSavedAiVisionProfiles(),
  );
  const [activeProfileId, setActiveProfileId] = useState<string>('');
  const [savingProfileOpen, setSavingProfileOpen] = useState<boolean>(false);
  const [profileNameDraft, setProfileNameDraft] = useState<string>('');

  // --- Optional Worldbook Drag-Drop & Editable Place Names ---
  const [worldbookDragOver, setWorldbookDragOver] = useState<boolean>(false);
  const [knownPlacesDraft, setKnownPlacesDraft] = useState<string>('');
  const worldbookInputRef = useRef<HTMLInputElement | null>(null);

  // --- Collapsible Key-Free Manual Fallback State (0 Regression) ---
  const [manualOpen, setManualOpen] = useState<boolean>(false);
  const [step, setStep] = useState<ManualWizardStep>(1);
  const [promptScope, setPromptScope] = useState<PromptScopeKey>('full');
  const [worldbookHints, setWorldbookHints] = useState<string>('');
  const [rawAiText, setRawAiText] = useState<string>('');
  const [proximityThreshold, setProximityThreshold] = useState<number>(24);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [zipProgress, setZipProgress] = useState<string | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState<boolean>(false);
  const [lastAppliedPlan, setLastAppliedPlan] = useState<AiExtractMergePlan | null>(null);

  const worldBounds = useMemo<BBox>(() => {
    if (activeBackdrop) {
      return resolveBackdropBounds(activeBackdrop, scene.width, scene.height);
    }
    return [0, 0, scene.width, scene.height];
  }, [activeBackdrop, scene.height, scene.width]);

  const chunks = useMemo<AiGridChunkSpec[]>(() => {
    if (!activeBackdrop) return [];
    return planAiLosslessGridChunks(
      activeBackdrop.width,
      activeBackdrop.height,
      worldBounds,
    );
  }, [activeBackdrop, worldBounds]);

  const cropSpec = useMemo(() => {
    if (!activeBackdrop || !aiCropRect) return null;
    return computeCropPixelRectFromWorldBounds(
      aiCropRect,
      worldBounds,
      activeBackdrop.width,
      activeBackdrop.height,
    );
  }, [activeBackdrop, aiCropRect, worldBounds]);

  // Reload saved local config, profiles & default collapse state when opening modal
  useEffect(() => {
    if (!aiExtractOpen) {
      testAbortRef.current?.abort();
      testAbortRef.current = null;
      fetchModelsAbortRef.current?.abort();
      fetchModelsAbortRef.current = null;
      setTestingConnection(false);
      setFetchingModels(false);
      setModelDropdownOpen(false);
      setSavingProfileOpen(false);
      return;
    }
    const saved = loadAiVisionConfig() as AiVisionConfigWithPersist;
    const profiles = loadSavedAiVisionProfiles();
    setConfig(saved);
    setPersistApiKey(saved.persistApiKey === true);
    setSavedProfiles(profiles);
    setApiConfigExpanded(saved.apiKey.trim().length === 0);
    const matched = profiles.find(
      (p) =>
        p.config.provider === saved.provider &&
        p.config.baseUrl === saved.baseUrl &&
        p.config.model === saved.model &&
        p.config.apiKey === saved.apiKey,
    );
    setActiveProfileId(matched?.id ?? '');
  }, [aiExtractOpen]);

  // Close model picker dropdown when clicking outside
  useEffect(() => {
    if (!modelDropdownOpen) return;
    const handleOutsidePointer = (event: MouseEvent) => {
      if (
        modelPickerRef.current &&
        event.target instanceof Node &&
        !modelPickerRef.current.contains(event.target)
      ) {
        setModelDropdownOpen(false);
      }
    };
    window.addEventListener('mousedown', handleOutsidePointer);
    return () => {
      window.removeEventListener('mousedown', handleOutsidePointer);
    };
  }, [modelDropdownOpen]);

  // Keep local draft synced if studio knownPlaces already populated when reopening modal
  useEffect(() => {
    if (aiExtractOpen && aiAutoState.knownPlaces.length > 0 && !knownPlacesDraft.trim()) {
      const joined = aiAutoState.knownPlaces.join('、');
      setKnownPlacesDraft(joined);
      if (!worldbookHints.trim()) {
        setWorldbookHints(joined);
      }
    }
  }, [aiAutoState.knownPlaces, aiExtractOpen, knownPlacesDraft, worldbookHints]);

  // Abort in-flight connection test / model fetch on unmount
  useEffect(() => {
    return () => {
      testAbortRef.current?.abort();
      testAbortRef.current = null;
      fetchModelsAbortRef.current?.abort();
      fetchModelsAbortRef.current = null;
    };
  }, []);

  // Auto-open manual section & select custom crop scope right after user returns from canvas drag-crop
  useEffect(() => {
    if (aiExtractOpen && cropSpec) {
      setManualOpen(true);
      setStep(1);
      setPromptScope('crop');
    }
  }, [aiExtractOpen, cropSpec]);

  // Keep promptScope valid if backdrop or crop changes
  useEffect(() => {
    if (promptScope === 'crop' && !cropSpec) {
      setPromptScope('full');
    } else if (
      promptScope !== 'full' &&
      promptScope !== 'crop' &&
      !chunks.some((c) => c.chunkId === promptScope)
    ) {
      setPromptScope('full');
    }
  }, [chunks, cropSpec, promptScope]);

  const selectedChunk = useMemo(
    () =>
      promptScope !== 'full' && promptScope !== 'crop'
        ? chunks.find((c) => c.chunkId === promptScope) ?? null
        : null,
    [chunks, promptScope],
  );

  const effectiveManualHints = worldbookHints.trim() || knownPlacesDraft.trim();

  const promptText = useMemo(() => {
    if (promptScope === 'crop' && cropSpec) {
      return buildAiExtractionPrompt(worldBounds, {
        chunkLabel: '画布局部框选区域',
        chunkBounds: cropSpec.worldBounds,
        worldbookHints: effectiveManualHints,
      });
    }
    if (selectedChunk) {
      return buildAiExtractionPrompt(worldBounds, {
        chunkLabel: selectedChunk.label,
        chunkBounds: selectedChunk.worldBounds,
        worldbookHints: effectiveManualHints,
      });
    }
    return buildAiExtractionPrompt(worldBounds, {
      worldbookHints: effectiveManualHints,
    });
  }, [cropSpec, effectiveManualHints, promptScope, selectedChunk, worldBounds]);

  const parseResult = useMemo(() => {
    if (!rawAiText.trim()) return null;
    return parseAiMapExtractResponse(rawAiText, [0, 0, scene.width, scene.height]);
  }, [rawAiText, scene.height, scene.width]);

  const mergePreview = useMemo(() => {
    if (!parseResult || !parseResult.ok) return null;
    return planAiExtractMergeMutations(doc, scene, parseResult.payload, {
      proximityThreshold,
    });
  }, [doc, parseResult, proximityThreshold, scene]);

  const filteredModels = useMemo(
    () => fetchedModels.filter((item) => matchesFuzzyModelQuery(item, modelSearchQuery)),
    [fetchedModels, modelSearchQuery],
  );

  if (!aiExtractOpen) {
    return null;
  }

  const mapTitleStem = doc.meta.title.trim() || 'world-map';

  const updateConfig = (
    patch: Partial<AiVisionConfigWithPersist>,
    resetTest = true,
  ) => {
    const endpointChanged =
      (patch.provider !== undefined && patch.provider !== config.provider) ||
      (patch.baseUrl !== undefined && patch.baseUrl !== config.baseUrl);
    const nextPersist =
      patch.persistApiKey !== undefined ? patch.persistApiKey : persistApiKey;
    setConfig((prev) => {
      const next: AiVisionConfigWithPersist = {
        ...prev,
        ...patch,
        persistApiKey: nextPersist,
      };
      saveAiVisionConfig(next);
      return next;
    });
    if (patch.persistApiKey !== undefined) {
      setPersistApiKey(patch.persistApiKey);
    }
    if (resetTest) {
      setTestResult(null);
    }
    if (endpointChanged) {
      fetchModelsAbortRef.current?.abort();
      fetchModelsAbortRef.current = null;
      setFetchingModels(false);
      setFetchedModels([]);
      setFetchModelsNotice(null);
      setModelDropdownOpen(false);
      setModelSearchQuery('');
    }
  };

  const handleSwitchProvider = (nextProvider: AiVisionProviderKind) => {
    if (nextProvider === config.provider) return;
    if (nextProvider === 'gemini') {
      const shouldResetBase =
        !config.baseUrl.trim() || config.baseUrl.trim() === OPENAI_DEFAULT_BASE_URL;
      const shouldResetModel =
        !config.model.trim() || config.model.trim() === OPENAI_DEFAULT_MODEL;
      updateConfig({
        provider: 'gemini',
        baseUrl: shouldResetBase ? GEMINI_DEFAULT_BASE_URL : config.baseUrl,
        model: shouldResetModel ? GEMINI_DEFAULT_MODEL : config.model,
      });
    } else {
      const shouldResetBase =
        !config.baseUrl.trim() || config.baseUrl.trim() === GEMINI_DEFAULT_BASE_URL;
      const shouldResetModel =
        !config.model.trim() || config.model.trim() === GEMINI_DEFAULT_MODEL;
      updateConfig({
        provider: 'openai-compatible',
        baseUrl: shouldResetBase ? OPENAI_DEFAULT_BASE_URL : config.baseUrl,
        model: shouldResetModel ? OPENAI_DEFAULT_MODEL : config.model,
      });
    }
  };

  const handleFetchModels = async () => {
    if (fetchingModels) return;
    fetchModelsAbortRef.current?.abort();
    const controller = new AbortController();
    fetchModelsAbortRef.current = controller;
    setFetchingModels(true);
    setFetchModelsNotice(null);
    saveAiVisionConfig({ ...config, persistApiKey } as AiVisionConfigWithPersist);

    try {
      const res = await fetchAiVisionModels(config, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (res.ok) {
        setFetchedModels(res.models);
        setFetchModelsNotice({ ok: true, message: res.message });
        setModelSearchQuery('');
        setModelDropdownOpen(true);
        showToast(`已拉取 ${res.models.length} 个模型，点击或输关键字即可筛选`, 'success');
      } else {
        setFetchedModels([]);
        setFetchModelsNotice({ ok: false, message: res.message });
        setModelDropdownOpen(false);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setFetchedModels([]);
      setFetchModelsNotice({
        ok: false,
        message:
          err instanceof Error
            ? `${err.message}（不影响使用，仍可手动输入模型名）`
            : '拉取模型列表失败，可直接手动输入模型名',
      });
      setModelDropdownOpen(false);
    } finally {
      if (fetchModelsAbortRef.current === controller) {
        fetchModelsAbortRef.current = null;
        setFetchingModels(false);
      }
    }
  };

  const handleSelectSavedProfile = (profileId: string) => {
    setActiveProfileId(profileId);
    if (!profileId) return;
    const found = savedProfiles.find((item) => item.id === profileId);
    if (!found) return;
    fetchModelsAbortRef.current?.abort();
    fetchModelsAbortRef.current = null;
    setFetchingModels(false);
    setFetchedModels([]);
    setFetchModelsNotice(null);
    setModelDropdownOpen(false);
    setModelSearchQuery('');
    setTestResult(null);
    setSavingProfileOpen(false);
    setConfig({ ...found.config, persistApiKey });
    saveAiVisionConfig({ ...found.config, persistApiKey } as AiVisionConfigWithPersist);
    showToast(`已切换方案「${found.name}」`, 'info');
  };

  const handleOpenSaveProfile = () => {
    const activeProfile = savedProfiles.find((p) => p.id === activeProfileId);
    setProfileNameDraft(activeProfile?.name ?? suggestProfileName(config));
    setSavingProfileOpen(true);
  };

  const handleConfirmSaveProfile = () => {
    const cleanName = profileNameDraft.trim();
    if (!cleanName) {
      showToast('请先输入方案名称', 'warning');
      return;
    }
    const nextList = saveAiVisionProfile({
      name: cleanName,
      config,
    });
    setSavedProfiles(nextList);
    if (nextList.length > 0) {
      setActiveProfileId(nextList[0].id);
    }
    setSavingProfileOpen(false);
    showToast(`已保存常用方案「${cleanName}」（仅存本机浏览器）`, 'success');
  };

  const handleDeleteActiveProfile = () => {
    if (!activeProfileId) return;
    const found = savedProfiles.find((p) => p.id === activeProfileId);
    const nextList = deleteSavedAiVisionProfile(activeProfileId);
    setSavedProfiles(nextList);
    setActiveProfileId('');
    setSavingProfileOpen(false);
    showToast(`已删除方案「${found?.name ?? '已选方案'}」`, 'info');
  };

  const handleClearStoredKey = () => {
    clearAiVisionConfig();
    const next: AiVisionProviderConfig = {
      ...DEFAULT_AI_VISION_CONFIG,
      provider: config.provider,
      baseUrl: config.baseUrl,
      model: config.model,
      concurrency: config.concurrency,
      apiKey: '',
    };
    setConfig(next);
    setTestResult(null);
    setFetchedModels([]);
    setFetchModelsNotice(null);
    setModelDropdownOpen(false);
    setApiConfigExpanded(true);
    setShowApiKey(false);
    showToast('已清除本机保存的 API Key', 'info');
  };

  const handleTestConnection = async () => {
    if (testingConnection) return;
    testAbortRef.current?.abort();
    const controller = new AbortController();
    testAbortRef.current = controller;
    setTestingConnection(true);
    setTestResult(null);
    saveAiVisionConfig({ ...config, persistApiKey } as AiVisionConfigWithPersist);

    try {
      const res = await testAiVisionConnection(config, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setTestResult(res);
      if (res.ok) {
        showToast(`接口连通成功（耗时 ${res.latencyMs} ms）`, 'success');
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setTestResult({
        ok: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : '连接测试出现意外错误',
        errorKind: 'unknown',
      });
    } finally {
      if (testAbortRef.current === controller) {
        testAbortRef.current = null;
        setTestingConnection(false);
      }
    }
  };

  const handleWorldbookFile = async (file: File | null | undefined) => {
    if (!file) return;
    try {
      const rawText = await file.text();
      // Mount session-wide so LeftPanel, Roads, and every CityBlueprintModal can reuse this worldbook
      const mounted = mountWorldbookText(rawText, file.name);
      const places =
        mounted && mounted.knownPlaces.length > 0
          ? mounted.knownPlaces
          : extractKnownPlacesFromWorldbookText(rawText, file.name).places;

      if (places.length === 0 && !mounted) {
        showToast(
          `未从「${file.name}」提取到有效设定或地名关键词，可直接在下方文本框手动补充`,
          'warning',
        );
        return;
      }
      if (places.length > 0) {
        const joined = places.join('、');
        setKnownPlacesDraft(joined);
        setWorldbookHints(joined);
        setAiAutoKnownPlaces(places, file.name);
      }
      showToast(
        mounted
          ? `已全局挂载世界书「${file.name}」（${mounted.entryCount} 条设定 · ${places.length} 个地名，全站与城池蓝图可直接复用）`
          : `已从世界书「${file.name}」提取 ${places.length} 个地名关键词`,
        'success',
      );
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : '读取世界书文件失败',
        'error',
      );
    }
  };

  const handleWorldbookDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setWorldbookDragOver(false);
    const file = e.dataTransfer.files?.[0];
    void handleWorldbookFile(file);
  };

  const handleKnownPlacesTextChange = (nextText: string) => {
    setKnownPlacesDraft(nextText);
    setWorldbookHints(nextText);
    const parsed = parsePlaceListInput(nextText);
    setAiAutoKnownPlaces(parsed, parsed.length > 0 ? aiAutoState.worldbookName : null);
  };

  const handleClearKnownPlaces = () => {
    setKnownPlacesDraft('');
    setWorldbookHints('');
    setAiAutoKnownPlaces([], null);
  };

  const canStartAuto =
    Boolean(activeBackdrop) &&
    !aiAutoState.running &&
    !aiGeoState.running &&
    config.apiKey.trim().length > 0 &&
    config.model.trim().length > 0 &&
    (config.provider === 'gemini' || config.baseUrl.trim().length > 0);

  const startDisabledReason = !activeBackdrop
    ? '请先导入地图底图（左上角「新建 / 底图」或直接把图片拖到画布）'
    : !config.apiKey.trim()
      ? '请先在上方填写 API Key，或展开底部「手动导出/粘贴模式」免费使用'
      : !config.model.trim()
        ? '请填写支持视觉识图的模型名（如 gpt-4o / gemini-2.5-flash）'
        : config.provider === 'openai-compatible' && !config.baseUrl.trim()
          ? '请填写 OpenAI 兼容接口的 Base URL'
          : null;

  const handleStartAuto = () => {
    if (!canStartAuto) return;
    saveAiVisionConfig({ ...config, persistApiKey } as AiVisionConfigWithPersist);
    const places = parsePlaceListInput(knownPlacesDraft);
    const finalPlaces = places.length > 0 ? places : aiAutoState.knownPlaces;
    // Automatically switch to live-watching canvas mode (collapse modal + show top floating progress bar)
    closeAiExtract();
    void startAutoAiExtraction(config, aiAutoState.mode, finalPlaces);
  };

  const handleStartAiGeography = () => {
    if (!canStartAuto) return;
    saveAiVisionConfig({ ...config, persistApiKey } as AiVisionConfigWithPersist);
    void startAutoAiGeographyExtraction(config);
  };

  // --- Key-Free Manual Fallback Handlers (100% preserved) ---
  const handleDownloadOverviewRef = async () => {
    if (!activeBackdrop || busyAction) return;
    setBusyAction('overview');
    const handle = await loadBackdropHighResImage();
    if (!handle) {
      setBusyAction(null);
      showToast('无法读取当前底图原图数据，请重新导入底图后再试', 'error');
      return;
    }
    try {
      const blob = await renderRuledReferenceImage(
        handle.source,
        activeBackdrop.width,
        activeBackdrop.height,
        [0, 0, activeBackdrop.width, activeBackdrop.height],
        worldBounds,
        {
          title: `${mapTitleStem} · 宏观全局参考图`,
          maxOutputEdge: 2800,
          gridDivisions: 10,
        },
      );
      const filename = sanitizeDownloadFilename(`${mapTitleStem}-ai-global-ref`, '.png');
      downloadBlob(blob, filename);
      showToast(
        handle.isNativeFullRes
          ? '已导出宏观全局参考图（附四边全局坐标尺）'
          : '已按当前可用高清概览导出全局参考图',
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出全局参考图失败', 'error');
    } finally {
      handle.release();
      setBusyAction(null);
    }
  };

  const handleDownloadSingleChunk = async (chunk: AiGridChunkSpec) => {
    if (!activeBackdrop || busyAction) return;
    setBusyAction(chunk.chunkId);
    const handle = await loadBackdropHighResImage();
    if (!handle) {
      setBusyAction(null);
      showToast('无法读取底图原图，请重新导入后再试', 'error');
      return;
    }
    try {
      // Strictly NO maxOutputEdge -> 100% 1:1 lossless native pixels!
      const blob = await renderRuledReferenceImage(
        handle.source,
        activeBackdrop.width,
        activeBackdrop.height,
        chunk.pixelRect,
        chunk.worldBounds,
        {
          title: `${mapTitleStem} · ${chunk.label} (1:1 无损)`,
          gridDivisions: 8,
        },
      );
      const filename = sanitizeDownloadFilename(
        `${mapTitleStem}-${chunk.chunkId}-1to1`,
        '.png',
      );
      downloadBlob(blob, filename);
      setPromptScope(chunk.chunkId);
      showToast(
        `已导出 1:1 无损分块 ${chunk.label}（${chunk.pixelRect[2]}×${chunk.pixelRect[3]} px）`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出分块失败', 'error');
    } finally {
      handle.release();
      setBusyAction(null);
    }
  };

  const handleDownloadAllChunksZip = async () => {
    if (!activeBackdrop || chunks.length === 0 || busyAction) return;
    setBusyAction('zip');
    setZipProgress(`准备读取原图（共 ${chunks.length} 块）...`);
    const handle = await loadBackdropHighResImage();
    if (!handle) {
      setBusyAction(null);
      setZipProgress(null);
      showToast('无法读取底图原图，请重新导入后再试', 'error');
      return;
    }
    try {
      const files: Array<{ filename: string; blob: Blob }> = [];
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        setZipProgress(
          `正在 1:1 无损渲染第 ${i + 1}/${chunks.length} 块 (${chunk.chunkId})...`,
        );
        await new Promise((r) => setTimeout(r, 0));
        // Strictly NO maxOutputEdge -> 100% 1:1 lossless native pixels!
        const blob = await renderRuledReferenceImage(
          handle.source,
          activeBackdrop.width,
          activeBackdrop.height,
          chunk.pixelRect,
          chunk.worldBounds,
          {
            title: `${mapTitleStem} · ${chunk.label} (1:1 无损)`,
            gridDivisions: 8,
          },
        );
        files.push({
          filename: sanitizeDownloadFilename(`${mapTitleStem}-${chunk.chunkId}-1to1`, '.png'),
          blob,
        });
      }

      setZipProgress('正在零依赖打包 PKZIP 归档...');
      const zipBlob = await exportAiChunksZip(files);
      const zipFilename = sanitizeDownloadFilename(
        `${mapTitleStem}-ai-chunks-1to1`,
        '.zip',
      );
      downloadBlob(zipBlob, zipFilename);
      showToast(
        `已打包下载全部 ${files.length} 张 1:1 原图无损分块 (${zipFilename})`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '打包分块 ZIP 失败', 'error');
    } finally {
      handle.release();
      setBusyAction(null);
      setZipProgress(null);
    }
  };

  const handleDownloadCustomCrop = async () => {
    if (!activeBackdrop || !cropSpec || busyAction) return;
    setBusyAction('crop');
    const handle = await loadBackdropHighResImage();
    if (!handle) {
      setBusyAction(null);
      showToast('无法读取底图原图，请重新导入后再试', 'error');
      return;
    }
    try {
      // Strictly NO maxOutputEdge -> 1:1 lossless native pixels
      const blob = await renderRuledReferenceImage(
        handle.source,
        activeBackdrop.width,
        activeBackdrop.height,
        cropSpec.pixelRect,
        cropSpec.worldBounds,
        {
          title: `${mapTitleStem} · 局部框选 1:1 无损`,
          gridDivisions: 8,
        },
      );
      const filename = sanitizeDownloadFilename(`${mapTitleStem}-crop-1to1`, '.png');
      downloadBlob(blob, filename);
      setPromptScope('crop');
      showToast(
        `已导出局部框选 1:1 无损参考图（${cropSpec.pixelRect[2]}×${cropSpec.pixelRect[3]} px）`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出局部框选参考图失败', 'error');
    } finally {
      handle.release();
      setBusyAction(null);
    }
  };

  const handleCopyPrompt = () => {
    const legacyExecCopy = (): boolean => {
      try {
        const ta = document.createElement('textarea');
        ta.value = promptText;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    };
    const onCopied = () => {
      setCopiedPrompt(true);
      showToast('已复制 AI 识图提示词，可直接连同参考图发给任意视觉 AI', 'success');
      setTimeout(() => setCopiedPrompt(false), 2400);
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(promptText).then(
        onCopied,
        () => {
          if (legacyExecCopy()) onCopied();
          else showToast('复制受限，请全选下方文本框手动复制', 'warning');
        },
      );
    } else if (legacyExecCopy()) {
      onCopied();
    } else {
      showToast('当前环境不支持自动剪贴板，请手动全选复制', 'warning');
    }
  };

  const handleConfirmApply = () => {
    if (!parseResult || !parseResult.ok) return;
    const applied = applyAiExtractPayload(parseResult.payload, {
      proximityThreshold,
    });
    setLastAppliedPlan(applied);
  };

  const gridSummary =
    chunks.length > 0
      ? `${chunks[0].cols}×${chunks[0].rows}（共 ${chunks.length} 块）`
      : '1×1';

  const hdPlanBadge = activeBackdrop
    ? chunks.length > 1
      ? `1 宏观 + ${chunks.length} 块 1:1 无损分块（${chunks[0].cols}×${chunks[0].rows}）+ 1 轮全图道路补全追踪`
      : `1 宏观 + 1 块 1:1 原图精读（${activeBackdrop.width}×${activeBackdrop.height} px）+ 1 轮全图道路补全追踪`
    : '导入底图后自动规划 1 宏观 + N 块 1:1 无损分块 + 1 轮全图道路补全追踪';

  const progress = aiAutoState.progress;
  const totalSteps = Math.max(1, progress?.totalSteps ?? 1);
  const completedSteps = Math.min(totalSteps, progress?.completedSteps ?? 0);
  const progressPercent = aiAutoState.running
    ? progress?.phase === 'preparing'
      ? 8
      : Math.max(
          10,
          Math.min(
            98,
            Math.round(
              ((completedSteps + ((progress?.activeChunkLabels.length ?? 0) > 0 ? 0.35 : 0)) /
                totalSteps) *
                100,
            ),
          ),
        )
    : 100;

  const providerShortLabel =
    config.provider === 'gemini' ? 'Google Gemini 原生' : 'OpenAI 兼容接口';

  const parsedPlaceCount = aiAutoState.knownPlaces.length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="AI 全自动识图工作台"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-2 backdrop-blur-xs sm:p-4 md:p-6"
      onClick={closeAiExtract}
    >
      <div
        className="wms-glass-elevated flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl text-[13px] text-[var(--wms-text)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--wms-border)] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[15px] font-semibold sm:text-[16px]">
                ✨ AI 全自动识图
              </h2>
              <p className="m-0 truncate text-[11.5px] text-[var(--wms-text-muted)]">
                点两下自动提取国家版图、二级行省、城镇与弯曲路网，一块块实时画到地图上（支持 Ctrl+Z 一键还原）
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeAiExtract}
            aria-label={
              aiAutoState.running
                ? '收起弹窗并在画布观看实时识图 (Esc)'
                : '关闭 AI 识图窗口 (Esc)'
            }
            title={aiAutoState.running ? '收起弹窗观看画布实时出图' : '关闭 (Esc)'}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="wms-scroll flex-1 overflow-y-auto p-4 sm:p-5">
          <div className="flex flex-col gap-4">
            {/* ==================== LIVE PROGRESS / SUMMARY PANEL ==================== */}
            {(aiAutoState.running || aiAutoState.summary !== null) && (
              <section
                aria-label="全自动识图实时进度与结果"
                className={`flex flex-col gap-3 rounded-2xl border p-3.5 sm:p-4 ${
                  aiAutoState.running
                    ? 'border-[var(--wms-accent)]/60 bg-[var(--wms-accent-soft)]/50'
                    : aiAutoState.summary?.status === 'completed'
                      ? 'border-[var(--wms-accent)]/45 bg-[var(--wms-surface)]'
                      : 'border-[var(--wms-border-strong)] bg-[var(--wms-surface)]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    {aiAutoState.running ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--wms-accent)]" />
                    ) : aiAutoState.summary?.status === 'completed' ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
                    ) : (
                      <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--wms-danger)]" />
                    )}
                    <span className="truncate text-[13.5px] font-semibold">
                      {aiAutoState.running
                        ? progress?.statusMessage ||
                          `正在精读第 ${Math.min(totalSteps, completedSteps + 1)} / ${totalSteps} 块...`
                        : aiAutoState.summary?.status === 'completed'
                          ? '全自动识图已完成，全部成果已落位到画布'
                          : aiAutoState.summary?.status === 'aborted'
                            ? '已停止识图并保留已识别成果'
                            : '部分分块未能完成，其余已识别成果已保留'}
                    </span>
                  </div>
                  <span className="shrink-0 rounded-full bg-[var(--wms-surface-elevated)] px-2.5 py-0.5 font-mono text-[11.5px] text-[var(--wms-text-muted)]">
                    {aiAutoState.running
                      ? `${completedSteps} / ${totalSteps} 块`
                      : `${aiAutoState.summary?.completedSteps ?? completedSteps} / ${aiAutoState.summary?.totalSteps ?? totalSteps} 块`}
                  </span>
                </div>

                {/* Progress Bar */}
                {aiAutoState.running && (
                  <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--wms-surface-elevated)]">
                    <div
                      className="h-full rounded-full bg-[var(--wms-accent)] transition-[width] duration-300"
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>
                )}

                {/* Counters Row */}
                <div className="grid grid-cols-2 gap-2 text-center text-[12px] sm:grid-cols-4">
                  <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5">
                    <div className="text-[11px] text-[var(--wms-text-muted)]">国家势力</div>
                    <div className="mt-0.5 font-mono text-[14px] font-semibold text-[var(--wms-text)]">
                      {aiAutoState.running
                        ? Math.max(progress?.discoveredRealms ?? 0, doc.layers.realms.length)
                        : (aiAutoState.summary?.discoveredRealms ?? doc.layers.realms.length)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5">
                    <div className="text-[11px] text-[var(--wms-text-muted)]">二级行省</div>
                    <div className="mt-0.5 font-mono text-[14px] font-semibold text-[var(--wms-text)]">
                      {aiAutoState.running
                        ? Math.max(
                            progress?.discoveredProvinces ?? 0,
                            (doc.layers.provinces ?? []).length,
                          )
                        : (aiAutoState.summary?.discoveredProvinces ??
                            (doc.layers.provinces ?? []).length)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5">
                    <div className="text-[11px] text-[var(--wms-text-muted)]">城镇聚落</div>
                    <div className="mt-0.5 font-mono text-[14px] font-semibold text-[var(--wms-text)]">
                      {aiAutoState.running
                        ? Math.max(
                            progress?.discoveredSettlements ?? 0,
                            doc.layers.settlements.length,
                          )
                        : (aiAutoState.summary?.discoveredSettlements ??
                            doc.layers.settlements.length)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5">
                    <div className="text-[11px] text-[var(--wms-text-muted)]">交通路线</div>
                    <div className="mt-0.5 font-mono text-[14px] font-semibold text-[var(--wms-text)]">
                      {aiAutoState.running
                        ? Math.max(progress?.discoveredRoutes ?? 0, doc.layers.routes.length)
                        : (aiAutoState.summary?.discoveredRoutes ?? doc.layers.routes.length)}
                    </div>
                  </div>
                </div>

                {/* Active Chunk Pills */}
                {aiAutoState.running &&
                  progress &&
                  progress.activeChunkLabels.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--wms-text-muted)]">
                      <span>当前正在并发精读：</span>
                      {progress.activeChunkLabels.map((lbl) => (
                        <span
                          key={lbl}
                          className="rounded-md bg-[var(--wms-surface-elevated)] px-2 py-0.5 font-mono text-[11px] text-[var(--wms-accent)]"
                        >
                          {lbl}
                        </span>
                      ))}
                      {progress.retriedChunks > 0 && (
                        <span className="text-[11px]">
                          （已自动重试 {progress.retriedChunks} 次）
                        </span>
                      )}
                    </div>
                  )}

                {/* Per-Chunk Stream Logs */}
                {aiAutoChunkLogs.length > 0 && (
                  <div className="wms-scroll flex max-h-[150px] flex-col gap-1 overflow-y-auto rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2 text-[11.5px]">
                    {aiAutoChunkLogs.map((log) => (
                      <div
                        key={log.id}
                        className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg px-2 py-1 odd:bg-[var(--wms-surface)]/70"
                      >
                        <span className="font-medium text-[var(--wms-text)]">
                          {log.isRoadPass ? '🛣️ ' : log.isMacro ? '🌐 ' : '🧩 '}
                          {log.chunkLabel}
                        </span>
                        <span className="font-mono text-[11px] text-[var(--wms-text-muted)]">
                          +{log.realmsAdded} 势力
                          {log.realmsUpdated > 0 ? ` / ${log.realmsUpdated} 融合` : ''}
                          {(log.provincesAdded ?? 0) > 0 || (log.provincesUpdated ?? 0) > 0
                            ? ` · +${log.provincesAdded ?? 0} 行省${
                                (log.provincesUpdated ?? 0) > 0
                                  ? ` / ${log.provincesUpdated} 融合`
                                  : ''
                              }`
                            : ''}{' '}
                          · +{log.settlementsAdded} 城镇 · +{log.routesAdded} 路线
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Summary Errors (if any) */}
                {!aiAutoState.running &&
                  aiAutoState.summary &&
                  aiAutoState.summary.errors.length > 0 && (
                    <div className="rounded-xl border border-[var(--wms-danger)]/40 bg-[var(--wms-danger-soft)] p-2.5 text-[12px] text-[var(--wms-danger)]">
                      <div className="font-semibold">
                        失败提示（共 {aiAutoState.summary.errors.length} 项）：
                      </div>
                      <ul className="m-0 mt-1 list-disc space-y-0.5 pl-4 text-[11.5px]">
                        {aiAutoState.summary.errors.slice(0, 4).map((errText, idx) => (
                          <li key={idx}>{errText}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                {/* Running vs Completed Actions */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11.5px] text-[var(--wms-text-muted)]">
                    {aiAutoState.running
                      ? '可随时收起弹窗观看画布一块块实时长出来，完成后支持单步 Ctrl+Z 还原'
                      : '整次识别已合并为 1 步撤销点，按 Ctrl+Z 可完整还原到识图前'}
                  </span>
                  <div className="flex items-center gap-2">
                    {aiAutoState.running ? (
                      <>
                        <button
                          type="button"
                          onClick={closeAiExtract}
                          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3 py-1.5 text-[12px] font-medium hover:bg-[var(--wms-surface-hover)]"
                        >
                          收起看实时出图
                        </button>
                        <button
                          type="button"
                          onClick={stopAutoAiExtraction}
                          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl border border-[var(--wms-danger)]/50 bg-[var(--wms-danger-soft)] px-3 py-1.5 text-[12px] font-semibold text-[var(--wms-danger)] hover:opacity-90"
                        >
                          <Square className="h-3.5 w-3.5 fill-current" />
                          停止并保留已识别成果
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={clearAiAutoSummary}
                          className="rounded-xl border border-[var(--wms-border)] px-3 py-1.5 text-[12px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                        >
                          清除记录
                        </button>
                        <button
                          type="button"
                          onClick={closeAiExtract}
                          className="rounded-xl bg-[var(--wms-accent)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                        >
                          查看地图
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </section>
            )}

            {/* ==================== ① ADAPTIVE COLLAPSIBLE API CONFIG ==================== */}
            <section
              aria-label="视觉 AI 接口配置"
              className="flex flex-col gap-3 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3.5 sm:p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <KeyRound className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
                  <h3 className="m-0 text-[13.5px] font-semibold">① 视觉 AI 接口配置</h3>
                  {!apiConfigExpanded && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                      <span className="rounded-md bg-[var(--wms-accent-soft)] px-2 py-0.5 font-medium text-[var(--wms-accent)]">
                        {providerShortLabel}
                      </span>
                      <span className="rounded-md bg-[var(--wms-surface-elevated)] px-2 py-0.5 font-mono text-[var(--wms-text)]">
                        {config.model || '未填模型'}
                      </span>
                      <span className="rounded-md bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-[var(--wms-text-muted)]">
                        并发 {config.concurrency}
                      </span>
                      {testResult?.ok && (
                        <span className="inline-flex items-center gap-1 text-[var(--wms-accent)]">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          {testResult.latencyMs}ms
                        </span>
                      )}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setApiConfigExpanded((prev) => !prev)}
                  aria-expanded={apiConfigExpanded}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 text-[12px] font-medium text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
                >
                  <Settings2 className="h-3.5 w-3.5 text-[var(--wms-text-muted)]" />
                  {apiConfigExpanded ? '收起配置' : '修改配置'}
                </button>
              </div>

              {apiConfigExpanded && (
                <div className="flex flex-col gap-3 border-t border-[var(--wms-border)] pt-3">
                  {/* Minimalist Multi-Profile Switcher Bar (localStorage only) */}
                  <div className="flex flex-col gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)]/70 px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                        <span className="shrink-0 text-[11.5px] font-medium text-[var(--wms-text-muted)]">
                          常用方案
                        </span>
                        {savedProfiles.length > 0 ? (
                          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:max-w-[340px]">
                            <select
                              aria-label="切换已保存的常用方案"
                              value={activeProfileId}
                              onChange={(e) => handleSelectSavedProfile(e.target.value)}
                              className="min-w-0 flex-1 truncate rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                            >
                              <option value="">选择已保存方案（共 {savedProfiles.length} 套）...</option>
                              {savedProfiles.map((profile) => (
                                <option key={profile.id} value={profile.id}>
                                  {profile.name}（
                                  {profile.config.provider === 'gemini' ? 'Gemini' : 'OpenAI'} ·{' '}
                                  {profile.config.model || '未选模型'}）
                                </option>
                              ))}
                            </select>
                            {activeProfileId && (
                              <button
                                type="button"
                                onClick={handleDeleteActiveProfile}
                                aria-label="删除当前常用方案"
                                title="删除当前选中的常用方案"
                                className="inline-flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] text-[var(--wms-danger)] hover:bg-[var(--wms-danger-soft)]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className="text-[11.5px] text-[var(--wms-text-muted)]">
                            尚未保存方案，可将多个中转站或官方接口存成常用方案一键切换
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          savingProfileOpen
                            ? setSavingProfileOpen(false)
                            : handleOpenSaveProfile()
                        }
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
                      >
                        <Save className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                        {savingProfileOpen ? '取消保存' : '保存为常用方案'}
                      </button>
                    </div>

                    {savingProfileOpen && (
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--wms-border)] pt-2">
                        <input
                          type="text"
                          aria-label="常用方案名称"
                          value={profileNameDraft}
                          onChange={(e) => setProfileNameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleConfirmSaveProfile();
                            } else if (e.key === 'Escape') {
                              e.stopPropagation();
                              setSavingProfileOpen(false);
                            }
                          }}
                          placeholder="输入方案名（如：自用中转站 / Gemini 官方）"
                          maxLength={60}
                          className="min-w-[180px] flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                        />
                        <button
                          type="button"
                          onClick={handleConfirmSaveProfile}
                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--wms-accent)] px-3 py-1 text-[12px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                        >
                          <Check className="h-3.5 w-3.5" />
                          确认保存
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Provider Switcher */}
                  <div
                    role="tablist"
                    aria-label="选择视觉 AI 接口协议"
                    className="grid grid-cols-2 gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-1"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={config.provider === 'openai-compatible'}
                      onClick={() => handleSwitchProvider('openai-compatible')}
                      className={`min-h-[34px] rounded-lg px-2.5 py-1 text-[12.5px] font-medium transition-colors ${
                        config.provider === 'openai-compatible'
                          ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                          : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                      }`}
                    >
                      OpenAI 兼容接口（官方 / 中转）
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={config.provider === 'gemini'}
                      onClick={() => handleSwitchProvider('gemini')}
                      className={`min-h-[34px] rounded-lg px-2.5 py-1 text-[12.5px] font-medium transition-colors ${
                        config.provider === 'gemini'
                          ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                          : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                      }`}
                    >
                      Google Gemini 原生
                    </button>
                  </div>

                  {/* Base URL + Searchable Model Picker Grid */}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1">
                      <label
                        htmlFor="wms-ai-base-url"
                        className="text-[12px] font-medium text-[var(--wms-text-muted)]"
                      >
                        {config.provider === 'gemini'
                          ? '接口地址（默认官方，可填自建反代）'
                          : '接口地址 Base URL（支持官方或任意中转）'}
                      </label>
                      <input
                        id="wms-ai-base-url"
                        type="url"
                        spellCheck={false}
                        autoComplete="off"
                        value={config.baseUrl}
                        onChange={(e) => updateConfig({ baseUrl: e.target.value })}
                        placeholder={
                          config.provider === 'gemini'
                            ? GEMINI_DEFAULT_BASE_URL
                            : OPENAI_DEFAULT_BASE_URL
                        }
                        className="w-full rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 font-mono text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                      />
                    </div>

                    <div ref={modelPickerRef} className="relative flex flex-col gap-1">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <label
                            htmlFor="wms-ai-model"
                            className="text-[12px] font-medium text-[var(--wms-text-muted)]"
                          >
                            视觉模型名称
                          </label>
                          {fetchedModels.length > 0 && (
                            <span className="rounded-md bg-[var(--wms-accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--wms-accent)]">
                              已拉取 {fetchedModels.length} 个
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={fetchingModels}
                          onClick={() => void handleFetchModels()}
                          aria-label="拉取可用模型列表"
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
                        >
                          {fetchingModels ? (
                            <Loader2 className="h-3 w-3 animate-spin text-[var(--wms-accent)]" />
                          ) : (
                            <RefreshCw className="h-3 w-3 text-[var(--wms-accent)]" />
                          )}
                          {fetchingModels ? '拉取中...' : '拉取模型列表'}
                        </button>
                      </div>

                      <div className="relative flex items-center">
                        <input
                          id="wms-ai-model"
                          type="text"
                          spellCheck={false}
                          autoComplete="off"
                          value={config.model}
                          onFocus={() => {
                            if (fetchedModels.length > 0) {
                              setModelDropdownOpen(true);
                            }
                          }}
                          onChange={(e) => {
                            const val = e.target.value;
                            updateConfig({ model: val });
                            if (fetchedModels.length > 0) {
                              setModelSearchQuery(val);
                              setModelDropdownOpen(true);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape' && modelDropdownOpen) {
                              e.stopPropagation();
                              setModelDropdownOpen(false);
                            }
                          }}
                          placeholder="手填或先点「拉取模型列表」搜索选用"
                          className={`w-full rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] py-2 pl-3 font-mono text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)] ${
                            fetchedModels.length > 0 ? 'pr-8' : 'pr-3'
                          }`}
                        />
                        {fetchedModels.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setModelSearchQuery('');
                              setModelDropdownOpen((prev) => !prev);
                            }}
                            aria-label={modelDropdownOpen ? '收起模型列表' : '展开已拉取的模型列表'}
                            aria-expanded={modelDropdownOpen}
                            className="absolute right-1.5 flex h-7 w-7 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                          >
                            <ChevronDown
                              className={`h-4 w-4 transition-transform ${
                                modelDropdownOpen ? 'rotate-180' : ''
                              }`}
                            />
                          </button>
                        )}
                      </div>

                      {/* Searchable Fetched Model Dropdown */}
                      {modelDropdownOpen && fetchedModels.length > 0 && (
                        <div
                          role="listbox"
                          aria-label="已拉取的可用模型列表"
                          className="wms-glass-elevated absolute left-0 right-0 top-full z-40 mt-1 flex flex-col overflow-hidden rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-solid)] shadow-lg"
                        >
                          <div className="flex items-center gap-1.5 border-b border-[var(--wms-border)] px-2.5 py-2">
                            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--wms-text-muted)]" />
                            <input
                              type="text"
                              aria-label="搜索模型关键字"
                              value={modelSearchQuery}
                              onChange={(e) => setModelSearchQuery(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                  e.stopPropagation();
                                  setModelDropdownOpen(false);
                                }
                              }}
                              placeholder={`输入关键字模糊筛选（共 ${fetchedModels.length} 个）...`}
                              className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--wms-text)] outline-none"
                            />
                            {modelSearchQuery && (
                              <button
                                type="button"
                                onClick={() => setModelSearchQuery('')}
                                aria-label="清空搜索词"
                                className="rounded p-0.5 text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                          <div className="flex items-center justify-between border-b border-[var(--wms-border)] bg-[var(--wms-surface-elevated)]/60 px-2.5 py-1 text-[11px] text-[var(--wms-text-muted)]">
                            <span>
                              {modelSearchQuery.trim()
                                ? `匹配 ${filteredModels.length} / ${fetchedModels.length} 个模型`
                                : `共拉取 ${fetchedModels.length} 个模型，点击即可选用`}
                            </span>
                            <button
                              type="button"
                              onClick={() => setModelDropdownOpen(false)}
                              className="text-[11px] text-[var(--wms-accent)] hover:underline"
                            >
                              收起
                            </button>
                          </div>
                          <div className="wms-scroll max-h-[210px] overflow-y-auto p-1">
                            {filteredModels.length === 0 ? (
                              <div className="px-2.5 py-3 text-center text-[11.5px] text-[var(--wms-text-muted)]">
                                列表中未匹配到「{modelSearchQuery}」— 仍可直接在输入框手填任意模型 ID
                              </div>
                            ) : (
                              filteredModels.map((item) => {
                                const isCurrent = config.model.trim() === item.id;
                                return (
                                  <button
                                    key={item.id}
                                    type="button"
                                    role="option"
                                    aria-selected={isCurrent}
                                    onClick={() => {
                                      updateConfig({ model: item.id });
                                      setModelDropdownOpen(false);
                                      setModelSearchQuery('');
                                    }}
                                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                                      isCurrent
                                        ? 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
                                        : 'text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                                    }`}
                                  >
                                    <div className="min-w-0 flex-1">
                                      <div className="truncate font-mono text-[12px] font-medium">
                                        {item.id}
                                      </div>
                                      {item.displayName && (
                                        <div className="truncate text-[11px] text-[var(--wms-text-muted)]">
                                          {item.displayName}
                                        </div>
                                      )}
                                    </div>
                                    {isCurrent && <Check className="h-3.5 w-3.5 shrink-0" />}
                                  </button>
                                );
                              })
                            )}
                          </div>
                        </div>
                      )}

                      {/* Non-blocking Model Fetch Error / Status Hint */}
                      {fetchModelsNotice && !fetchModelsNotice.ok && (
                        <div
                          role="alert"
                          className="mt-0.5 flex items-start gap-1.5 rounded-lg border border-[var(--wms-danger)]/35 bg-[var(--wms-danger-soft)] px-2.5 py-1.5 text-[11.5px] leading-snug text-[var(--wms-danger)]"
                        >
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>{fetchModelsNotice.message}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* API Key Password Box + Eye Toggle + Clear Button */}
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor="wms-ai-api-key"
                      className="text-[12px] font-medium text-[var(--wms-text-muted)]"
                    >
                      API Key
                    </label>
                    <div className="flex items-center gap-1.5">
                      <div className="relative flex flex-1 items-center">
                        <input
                          id="wms-ai-api-key"
                          type={showApiKey ? 'text' : 'password'}
                          spellCheck={false}
                          autoComplete="off"
                          value={config.apiKey}
                          onChange={(e) => updateConfig({ apiKey: e.target.value })}
                          placeholder={
                            config.provider === 'gemini'
                              ? '粘贴 Gemini API Key (AIza...)'
                              : '粘贴 API Key (sk-...)'
                          }
                          className="w-full rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] py-2 pl-3 pr-9 font-mono text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                        />
                        <button
                          type="button"
                          onClick={() => setShowApiKey((prev) => !prev)}
                          aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                          title={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                          className="absolute right-1.5 flex h-7 w-7 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                        >
                          {showApiKey ? (
                            <EyeOff className="h-4 w-4" />
                          ) : (
                            <Eye className="h-4 w-4" />
                          )}
                        </button>
                      </div>
                      <button
                        type="button"
                        disabled={!config.apiKey}
                        onClick={handleClearStoredKey}
                        aria-label="一键清除已保存的 API Key"
                        title="一键清除本机保存的 API Key"
                        className="inline-flex h-[36px] shrink-0 items-center gap-1 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 text-[12px] text-[var(--wms-danger)] hover:bg-[var(--wms-danger-soft)] disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">清除 Key</span>
                      </button>
                    </div>
                    <label className="mt-1 flex cursor-pointer items-start gap-2 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--wms-text)]">
                      <input
                        type="checkbox"
                        checked={persistApiKey}
                        onChange={(e) =>
                          updateConfig({ persistApiKey: e.target.checked }, false)
                        }
                        aria-label="在本机浏览器记住 API Key（持久化至 localStorage）"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--wms-accent)]"
                      />
                      <span className="leading-snug">
                        <strong className="font-medium">
                          在本机浏览器记住 API Key（持久化保存）
                        </strong>
                        <span className="mt-0.5 block text-[11px] text-[var(--wms-text-muted)]">
                          {persistApiKey
                            ? '安全提示：勾选后 API Key 将保存在本机 localStorage（同源页面或共享电脑可读），仅建议在私人可信设备启用。'
                            : '默认仅暂存于当前标签页会话（sessionStorage），关闭标签页自动清除，绝不写入地图存档或任何导出文件。'}
                        </span>
                      </span>
                    </label>
                    <div className="flex items-center gap-1.5 pt-0.5 text-[11.5px] text-[var(--wms-text-muted)]">
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                      <span>
                        密钥仅在本机浏览器直连所选 HTTPS 接口，绝不会写入地图存档、日志或任何导出文件
                      </span>
                    </div>
                  </div>

                  {/* Concurrency Selector + Test Connection Button */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[12px] font-medium text-[var(--wms-text-muted)]">
                        分块并发数
                      </span>
                      <div
                        role="group"
                        aria-label="选择分块并发数"
                        className="inline-flex items-center gap-1 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-0.5"
                      >
                        {([1, 2, 3] as const).map((n) => (
                          <button
                            key={n}
                            type="button"
                            aria-pressed={config.concurrency === n}
                            onClick={() => updateConfig({ concurrency: n }, false)}
                            className={`min-w-[34px] rounded-lg px-2 py-1 font-mono text-[12px] font-semibold transition-colors ${
                              config.concurrency === n
                                ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                                : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                            }`}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                      <span className="text-[11px] text-[var(--wms-text-muted)]">
                        {config.concurrency === 1
                          ? '最稳防限流'
                          : config.concurrency === 2
                            ? '推荐均衡'
                            : '高速并发'}
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={testingConnection}
                      onClick={() => void handleTestConnection()}
                      aria-label="测试视觉 AI 接口连通性"
                      className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
                    >
                      {testingConnection ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--wms-accent)]" />
                      ) : (
                        <PlugZap className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                      )}
                      {testingConnection ? '正在测通...' : '测试连通'}
                    </button>
                  </div>

                  {/* Test Result Banner */}
                  {testResult && (
                    <div
                      role={testResult.ok ? 'status' : 'alert'}
                      className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-[12px] ${
                        testResult.ok
                          ? 'border-[var(--wms-accent)]/45 bg-[var(--wms-accent-soft)]/70 text-[var(--wms-accent)]'
                          : 'border-[var(--wms-danger)]/45 bg-[var(--wms-danger-soft)] text-[var(--wms-danger)]'
                      }`}
                    >
                      {testResult.ok ? (
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                      ) : (
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      )}
                      <div className="min-w-0 flex-1 leading-relaxed">
                        <span className="font-semibold">
                          {testResult.ok
                            ? `连通成功（${testResult.latencyMs} ms）`
                            : '连通失败：'}
                        </span>
                        <span className="ml-1">{testResult.message}</span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* ==================== ② TWO EXTRACTION MODE CARDS ==================== */}
            <section aria-label="选择识图模式" className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="m-0 text-[13.5px] font-semibold">② 选择识别模式</h3>
                {activeBackdrop ? (
                  <span className="font-mono text-[11.5px] text-[var(--wms-text-muted)]">
                    当前原图 {activeBackdrop.width} × {activeBackdrop.height} px
                  </span>
                ) : (
                  <span className="text-[11.5px] text-[var(--wms-danger)]">
                    尚未导入地图底图
                  </span>
                )}
              </div>

              <div role="radiogroup" aria-label="AI 识图精度模式" className="grid gap-3 sm:grid-cols-2">
                {(
                  [
                    {
                      id: 'macro' as AiAutoExtractionMode,
                      icon: Zap,
                      title: '极速宏观模式',
                      badge: '推荐先看效果 · 1 次请求约 10 秒',
                      desc: '一次直读整张坐标尺总图，迅速勾勒国家大版图、二级行省、核心大城与弯曲主干路网。',
                      planText: '规划：1 次宏观全图识图（适合快速预览效果）',
                    },
                    {
                      id: 'hd-chunks' as AiAutoExtractionMode,
                      icon: ScanSearch,
                      title: '高清全细节模式',
                      badge: '原图 1:1 无损全分块 + 全图补路追踪',
                      desc: '先画整体版图与行省，再 1:1 无损切块精读小城，最后自动追加 1 轮全图道路补全追踪，还原跨分块弯曲公路与航线。',
                      planText: `规划：${hdPlanBadge}`,
                    },
                  ]
                ).map((item) => {
                  const selected = aiAutoState.mode === item.id;
                  const ModeIcon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={aiAutoState.running}
                      onClick={() => setAiAutoMode(item.id)}
                      className={`flex flex-col justify-between gap-2.5 rounded-2xl border p-3.5 text-left transition-all disabled:opacity-60 ${
                        selected
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]/70 shadow-xs'
                          : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`inline-flex items-center gap-1.5 text-[14px] font-semibold ${
                              selected ? 'text-[var(--wms-accent)]' : 'text-[var(--wms-text)]'
                            }`}
                          >
                            <ModeIcon className="h-4 w-4 shrink-0" />
                            {item.title}
                          </span>
                          <span
                            aria-hidden="true"
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${
                              selected
                                ? 'border-[var(--wms-accent)]'
                                : 'border-[var(--wms-border-strong)]'
                            }`}
                          >
                            {selected && (
                              <span className="h-2 w-2 rounded-full bg-[var(--wms-accent)]" />
                            )}
                          </span>
                        </div>
                        <div className="mt-1 inline-block rounded-md bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--wms-accent)]">
                          {item.badge}
                        </div>
                        <p className="mt-2 mb-0 text-[12px] leading-relaxed text-[var(--wms-text-muted)]">
                          {item.desc}
                        </p>
                      </div>
                      <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--wms-text)]">
                        {item.planText}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* ==================== ③ OPTIONAL WORLDBOOK DROPZONE ==================== */}
            <section
              aria-label="可选世界书地名校对"
              className="flex flex-col gap-2.5 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3.5 sm:p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <BookOpen className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
                  <h3 className="m-0 text-[13.5px] font-semibold">
                    ③ 可选：拖入世界书校对地名（.json / .txt）
                  </h3>
                </div>
                <div className="flex items-center gap-2">
                  {parsedPlaceCount > 0 && (
                    <span className="rounded-full bg-[var(--wms-accent-soft)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--wms-accent)]">
                      {aiAutoState.worldbookName
                        ? `已从「${aiAutoState.worldbookName}」提取 ${parsedPlaceCount} 个地名`
                        : `已填入 ${parsedPlaceCount} 个参考地名`}
                    </span>
                  )}
                  {(parsedPlaceCount > 0 || knownPlacesDraft.trim().length > 0) && (
                    <button
                      type="button"
                      onClick={handleClearKnownPlaces}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11.5px] text-[var(--wms-danger)] hover:bg-[var(--wms-danger-soft)]"
                    >
                      <Trash2 className="h-3 w-3" />
                      清空
                    </button>
                  )}
                </div>
              </div>

              <input
                ref={worldbookInputRef}
                type="file"
                accept=".json,.txt,application/json,text/plain"
                aria-label="选择世界书或地名清单文件"
                className="hidden"
                onChange={(e) => {
                  void handleWorldbookFile(e.target.files?.[0]);
                  e.currentTarget.value = '';
                }}
              />

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setWorldbookDragOver(true);
                }}
                onDragLeave={() => setWorldbookDragOver(false)}
                onDrop={handleWorldbookDrop}
                className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed px-3 py-2.5 transition-colors ${
                  worldbookDragOver
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]'
                    : 'border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)]'
                }`}
              >
                <span className="text-[12px] text-[var(--wms-text-muted)]">
                  直接拖入 SillyTavern 世界书 <code className="font-mono">.json</code> 或地名{' '}
                  <code className="font-mono">.txt</code>，导入后自动全站挂载，支持 0 费用地形赋能与各城池蓝图复用
                </span>
                <button
                  type="button"
                  onClick={() => worldbookInputRef.current?.click()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-2.5 py-1 text-[12px] font-medium hover:bg-[var(--wms-surface-hover)]"
                >
                  <FileUp className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                  选择世界书文件
                </button>
              </div>

              {mountedWorldbook && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--wms-accent)]/40 bg-[var(--wms-accent-soft)]/50 px-3 py-2 text-[12px]">
                  <span className="min-w-0 truncate text-[var(--wms-text)]">
                    <strong className="text-[var(--wms-accent)]">已全站挂载</strong>「
                    {mountedWorldbook.sourceName}」· {mountedWorldbook.entryCount} 条设定
                    {mountedWorldbook.anchors.length > 0
                      ? ` · ${mountedWorldbook.anchors.length} 处坐标`
                      : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => applyMountedWorldbookToWorld()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--wms-accent)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--wms-accent-text)] transition-opacity hover:opacity-90"
                  >
                    <Zap className="h-3 w-3" />
                    0 费用一键赋能地形
                  </button>
                </div>
              )}

              <textarea
                id="wms-ai-auto-known-places"
                rows={2}
                value={knownPlacesDraft}
                onChange={(e) => handleKnownPlacesTextChange(e.target.value)}
                placeholder="选填：也可直接粘贴或编辑地名清单（顿号、逗号或换行分隔），留空则由 AI 直接看图识别"
                aria-label="已知地名关键词列表"
                className="wms-scroll w-full resize-y rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[12px] leading-relaxed text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
            </section>

            {/* ==================== ④ PRIMARY ONE-CLICK CTAs (POLITICAL + NATURAL GEOGRAPHY) ==================== */}
            <div className="flex flex-col gap-2.5">
              {aiAutoState.running ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={closeAiExtract}
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-2xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-4 py-2.5 text-[13.5px] font-semibold text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
                  >
                    收起弹窗 · 观看实时出图
                  </button>
                  <button
                    type="button"
                    onClick={stopAutoAiExtraction}
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-2xl border border-[var(--wms-danger)]/50 bg-[var(--wms-danger-soft)] px-4 py-2.5 text-[13.5px] font-semibold text-[var(--wms-danger)] hover:opacity-90"
                  >
                    <Square className="h-4 w-4 fill-current" />
                    停止并保留已识别成果
                  </button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={!canStartAuto}
                    onClick={handleStartAuto}
                    aria-label="开始全自动识图"
                    className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-2xl bg-[var(--wms-accent)] px-5 py-2.5 text-[14.5px] font-semibold text-[var(--wms-accent-text)] shadow-sm transition-opacity hover:opacity-92 disabled:opacity-45"
                  >
                    <Sparkles className="h-4 w-4 shrink-0" />
                    开始全自动识图
                  </button>

                  {/* Independent Natural Geography Extraction CTA (non-destructive to realms & settlements) */}
                  {aiGeoState.running ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--wms-accent)]/60 bg-[var(--wms-accent-soft)]/55 px-3.5 py-2.5 text-[12.5px]">
                      <span className="inline-flex min-w-0 flex-1 items-center gap-2 font-medium text-[var(--wms-text)]">
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--wms-accent)]" />
                        <span className="truncate">
                          {aiGeoState.statusMessage ||
                            '正在通过 AI 提取山海高程、等高线、河湖与生态植被...'}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={stopAutoAiGeographyExtraction}
                        className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--wms-danger)]/50 bg-[var(--wms-danger-soft)] px-3 py-1 text-[12px] font-medium text-[var(--wms-danger)]"
                      >
                        <Square className="h-3 w-3 fill-current" />
                        取消提取
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={!canStartAuto}
                      onClick={handleStartAiGeography}
                      aria-label="AI 自然地理提取（等高线、山海、河湖、植被）"
                      title="仅雕刻自然地形、等高线、河湖与植被，绝不改动已有国家与城镇，自动开启等高线且单步 Ctrl+Z 可撤销"
                      className="inline-flex min-h-[42px] w-full items-center justify-center gap-2 rounded-2xl border border-[var(--wms-accent)]/65 bg-[var(--wms-accent-soft)]/70 px-4 py-2 text-[13.5px] font-semibold text-[var(--wms-accent)] transition-opacity hover:opacity-90 disabled:opacity-45"
                    >
                      <Mountain className="h-4 w-4 shrink-0" />
                      <span>🏔️ AI 自然地理提取（等高线/山海/河湖/植被）</span>
                    </button>
                  )}

                  {aiGeoState.lastResult && !aiGeoState.running && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-[12px] text-[var(--wms-text)]">
                      <span className="inline-flex items-center gap-1.5">
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-300" />
                        已雕刻 {aiGeoState.lastResult.modifiedCells} 格地形、新增{' '}
                        {aiGeoState.lastResult.riversAdded} 条河道 /{' '}
                        {aiGeoState.lastResult.lakesAdded} 处湖泊（已开启等高线，现有国家与城镇完好保留）
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={clearAiGeoStatus}
                          className="rounded-lg px-2 py-0.5 text-[11px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                        >
                          隐藏
                        </button>
                        <button
                          type="button"
                          onClick={closeAiExtract}
                          className="rounded-lg bg-[var(--wms-accent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--wms-accent-text)]"
                        >
                          查看地形图
                        </button>
                      </div>
                    </div>
                  )}

                  {aiGeoState.lastError && !aiGeoState.running && (
                    <div
                      role="alert"
                      className="flex items-start justify-between gap-2 rounded-xl border border-[var(--wms-danger)]/40 bg-[var(--wms-danger-soft)] px-3 py-2 text-[12px] text-[var(--wms-danger)]"
                    >
                      <span className="inline-flex items-start gap-1.5">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>自然地理提取失败：{aiGeoState.lastError}</span>
                      </span>
                      <button
                        type="button"
                        onClick={clearAiGeoStatus}
                        aria-label="关闭自然地理错误提示"
                        className="shrink-0 hover:opacity-75"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}

                  {startDisabledReason && (
                    <p className="m-0 text-center text-[11.5px] text-[var(--wms-text-muted)]">
                      {startDisabledReason}
                    </p>
                  )}
                </>
              )}
            </div>

            {/* ==================== COLLAPSIBLE KEY-FREE MANUAL FALLBACK ==================== */}
            <section
              aria-label="免 Key 手动导出与粘贴模式"
              className="overflow-hidden rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface)]"
            >
              <button
                type="button"
                aria-expanded={manualOpen}
                onClick={() => setManualOpen((prev) => !prev)}
                className="flex min-h-[42px] w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-[12.5px] font-medium text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
              >
                <span className="inline-flex items-center gap-1.5">
                  {manualOpen ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0" />
                  )}
                  <span>
                    {manualOpen
                      ? '收起手动导出 / 粘贴模式'
                      : '没有 API Key？展开手动导出/粘贴模式 ▸'}
                  </span>
                </span>
                <span className="hidden text-[11px] opacity-80 sm:inline">
                  导图 → 发网页版 Gemini/GPT/Claude → 粘贴 JSON 落位
                </span>
              </button>

              {manualOpen && (
                <div className="border-t border-[var(--wms-border)]">
                  {/* 3-Step Manual Wizard Stepper */}
                  <div
                    role="tablist"
                    aria-label="手动识图提取三步骤"
                    className="grid grid-cols-3 gap-1.5 border-b border-[var(--wms-border)] bg-[var(--wms-surface-elevated)]/60 px-3 py-2.5 sm:px-4"
                  >
                    {(
                      [
                        { id: 1 as const, label: '1. 导出坐标尺参考图' },
                        { id: 2 as const, label: '2. 复制专属提示词' },
                        { id: 3 as const, label: '3. 粘贴结果一键落位' },
                      ]
                    ).map((item) => {
                      const active = step === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setStep(item.id)}
                          className={`min-h-[34px] truncate rounded-xl px-2 py-1.5 text-center text-[12px] font-medium transition-colors ${
                            active
                              ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                              : 'bg-[var(--wms-surface-elevated)] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                          }`}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="p-3.5 sm:p-4">
                    {/* ================= MANUAL STEP 1: EXPORT RULED REFERENCE IMAGES ================= */}
                    {step === 1 && (
                      <div className="flex flex-col gap-4">
                        {!activeBackdrop ? (
                          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] p-6 text-center">
                            <ImageIcon className="h-8 w-8 text-[var(--wms-text-muted)]" />
                            <div className="font-semibold">当前尚未导入地图底图图片</div>
                            <p className="m-0 max-w-md text-[12.5px] leading-relaxed text-[var(--wms-text-muted)]">
                              请先导入你的地图原图，即可在这里 1:1 原像素无损切分带全局坐标尺的参考图。如果手上已有 AI 生成的坐标 JSON，也可以直接前往第 3 步一键落位。
                            </p>
                            <button
                              type="button"
                              onClick={() => setStep(3)}
                              className="mt-1 inline-flex items-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-4 py-2 text-[13px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                            >
                              直接前往第 3 步粘贴结果
                              <ArrowRight className="h-4 w-4" />
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3.5 py-2.5 text-[12px]">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-[var(--wms-text)]">
                                  当前原图真实像素：
                                </span>
                                <span className="rounded-md bg-[var(--wms-accent-soft)] px-2 py-0.5 font-mono font-semibold text-[var(--wms-accent)]">
                                  {activeBackdrop.width} × {activeBackdrop.height} px
                                </span>
                              </div>
                              <span className="font-mono text-[11.5px] text-[var(--wms-text-muted)]">
                                全局坐标 X:[{Math.round(worldBounds[0])}..
                                {Math.round(worldBounds[2])}] · Y:[{Math.round(worldBounds[1])}..
                                {Math.round(worldBounds[3])}]
                              </span>
                            </div>

                            <div className="grid gap-3 sm:grid-cols-2">
                              {/* Macro Global Reference */}
                              <div className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-3.5">
                                <div>
                                  <h4 className="m-0 flex items-center gap-1.5 text-[13px] font-semibold">
                                    <ImageIcon className="h-4 w-4 text-[var(--wms-accent)]" />
                                    ① 宏观全局参考图
                                  </h4>
                                  <p className="mt-1 mb-0 text-[12px] leading-relaxed text-[var(--wms-text-muted)]">
                                    整图带四边全局坐标尺（缩至 ≤2800px 控制体积），适合让 AI 先读整体国家版图与跨洲干线。
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  disabled={busyAction !== null}
                                  onClick={() => void handleDownloadOverviewRef()}
                                  aria-label="下载宏观全局参考图"
                                  className="inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-3 py-1.5 text-[12.5px] font-medium hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
                                >
                                  <Download className="h-4 w-4 shrink-0" />
                                  {busyAction === 'overview'
                                    ? '正在绘制坐标尺...'
                                    : '下载宏观全局参考图'}
                                </button>
                              </div>

                              {/* Canvas Drag-Crop 1:1 Lossless */}
                              <div className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-3.5">
                                <div>
                                  <h4 className="m-0 flex items-center gap-1.5 text-[13px] font-semibold">
                                    <Crop className="h-4 w-4 text-[var(--wms-accent)]" />
                                    ③ 画布拖框选区 1:1 裁切
                                  </h4>
                                  <p className="mt-1 mb-0 text-[12px] leading-relaxed text-[var(--wms-text-muted)]">
                                    临时隐藏弹窗，在画布拖出任意局部区域，1:1 原图像素零压缩带全局坐标尺导出。
                                  </p>
                                  {cropSpec && (
                                    <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--wms-accent)]/40 bg-[var(--wms-accent-soft)] px-2.5 py-1.5 text-[11.5px]">
                                      <span className="truncate font-mono text-[var(--wms-accent)]">
                                        已框选 {cropSpec.pixelRect[2]}×{cropSpec.pixelRect[3]} px
                                        · X:[{Math.round(cropSpec.worldBounds[0])}..
                                        {Math.round(cropSpec.worldBounds[2])}]
                                      </span>
                                      <button
                                        type="button"
                                        onClick={clearAiCropRect}
                                        aria-label="清除框选区域"
                                        className="shrink-0 text-[var(--wms-danger)] hover:opacity-80"
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </button>
                                    </div>
                                  )}
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={busyAction !== null}
                                    onClick={startAiCropSelection}
                                    aria-label="在画布上拖框选区"
                                    className="inline-flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-3 py-1.5 text-[12.5px] font-medium hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
                                  >
                                    <Crop className="h-4 w-4 shrink-0" />
                                    {cropSpec ? '重新框选' : '在画布上拖框选区'}
                                  </button>
                                  {cropSpec && (
                                    <button
                                      type="button"
                                      disabled={busyAction !== null}
                                      onClick={() => void handleDownloadCustomCrop()}
                                      aria-label="导出当前框选区域 1:1 无损 PNG"
                                      className="inline-flex min-h-[36px] shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90 disabled:opacity-50"
                                    >
                                      <Download className="h-4 w-4 shrink-0" />
                                      {busyAction === 'crop' ? '导出中...' : '导出 1:1 PNG'}
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>

                            {/* 1:1 Lossless Grid Chunks + One-Click ZIP */}
                            <div className="flex flex-col gap-3 rounded-2xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] p-3.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                  <h4 className="m-0 flex items-center gap-1.5 text-[13.5px] font-semibold">
                                    <Grid3x3 className="h-4 w-4 text-[var(--wms-accent)]" />
                                    ② 原图 1:1 无损高清分块（{gridSummary}）
                                  </h4>
                                  <p className="mt-0.5 mb-0 text-[12px] text-[var(--wms-text-muted)]">
                                    绝不降清缩放，每块保持 1:1 原生像素并保留 8% 重叠防边境地名被切半，四边直印整图全局坐标。
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  disabled={busyAction !== null || chunks.length === 0}
                                  onClick={() => void handleDownloadAllChunksZip()}
                                  aria-label="一键打包全部分块 ZIP"
                                  className="inline-flex min-h-[36px] shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--wms-accent-text)] hover:opacity-90 disabled:opacity-50"
                                >
                                  <Archive className="h-4 w-4 shrink-0" />
                                  {busyAction === 'zip'
                                    ? '正在打包分块...'
                                    : `一键打包全部分块 .zip (${chunks.length} 张)`}
                                </button>
                              </div>

                              {zipProgress && (
                                <div className="rounded-xl border border-[var(--wms-accent)]/40 bg-[var(--wms-accent-soft)] px-3 py-2 text-[12px] font-medium text-[var(--wms-accent)]">
                                  {zipProgress}
                                </div>
                              )}

                              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                                {chunks.map((chunk) => {
                                  const isSelected = promptScope === chunk.chunkId;
                                  const isChunkBusy = busyAction === chunk.chunkId;
                                  return (
                                    <div
                                      key={chunk.chunkId}
                                      className={`flex flex-col justify-between gap-2 rounded-xl border p-2.5 transition-colors ${
                                        isSelected
                                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]/70'
                                          : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                                      }`}
                                    >
                                      <div className="flex items-start justify-between gap-1.5">
                                        <span className="text-[12.5px] font-semibold text-[var(--wms-text)]">
                                          {chunk.label}
                                        </span>
                                        <span className="shrink-0 font-mono text-[11px] text-[var(--wms-text-muted)]">
                                          {chunk.pixelRect[2]}×{chunk.pixelRect[3]}
                                        </span>
                                      </div>
                                      <div className="font-mono text-[11px] text-[var(--wms-text-muted)]">
                                        X:{Math.round(chunk.worldBounds[0])}..
                                        {Math.round(chunk.worldBounds[2])} · Y:
                                        {Math.round(chunk.worldBounds[1])}..
                                        {Math.round(chunk.worldBounds[3])}
                                      </div>
                                      <div className="flex items-center gap-1.5 pt-0.5">
                                        <button
                                          type="button"
                                          disabled={busyAction !== null}
                                          onClick={() => void handleDownloadSingleChunk(chunk)}
                                          aria-label={`下载分块 ${chunk.label} 1:1 PNG`}
                                          className="inline-flex min-h-[28px] flex-1 items-center justify-center gap-1 rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[11.5px] font-medium hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
                                        >
                                          <Download className="h-3.5 w-3.5" />
                                          {isChunkBusy ? '导出中...' : '下载 PNG'}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setPromptScope(chunk.chunkId);
                                            setStep(2);
                                          }}
                                          aria-label={`选用分块 ${chunk.label} 前往复制提示词`}
                                          className="inline-flex min-h-[28px] shrink-0 items-center justify-center rounded-lg px-2 py-1 text-[11.5px] font-medium text-[var(--wms-accent)] hover:bg-[var(--wms-accent-soft)]"
                                        >
                                          写提示词
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>

                            <div className="flex justify-end">
                              <button
                                type="button"
                                onClick={() => setStep(2)}
                                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                              >
                                下一步：复制 AI 提示词
                                <ArrowRight className="h-4 w-4" />
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    )}

                    {/* ================= MANUAL STEP 2: COPY STRUCTURED AI PROMPT ================= */}
                    {step === 2 && (
                      <div className="flex flex-col gap-4">
                        <div className="flex flex-col gap-1.5">
                          <span className="font-medium text-[var(--wms-text-muted)]">
                            对应参考图范围（自动同步精确坐标提示）
                          </span>
                          <div className="flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              onClick={() => setPromptScope('full')}
                              className={`rounded-xl border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                                promptScope === 'full'
                                  ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                                  : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] hover:bg-[var(--wms-surface-hover)]'
                              }`}
                            >
                              整张全图
                            </button>
                            {cropSpec && (
                              <button
                                type="button"
                                onClick={() => setPromptScope('crop')}
                                className={`rounded-xl border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                                  promptScope === 'crop'
                                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                                    : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] hover:bg-[var(--wms-surface-hover)]'
                                }`}
                              >
                                局部框选 ({Math.round(cropSpec.worldBounds[0])}..
                                {Math.round(cropSpec.worldBounds[2])})
                              </button>
                            )}
                            {chunks.length > 1 &&
                              chunks.map((chunk) => (
                                <button
                                  key={chunk.chunkId}
                                  type="button"
                                  onClick={() => setPromptScope(chunk.chunkId)}
                                  className={`rounded-xl border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                                    promptScope === chunk.chunkId
                                      ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                                      : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] hover:bg-[var(--wms-surface-hover)]'
                                  }`}
                                >
                                  {chunk.label}
                                </button>
                              ))}
                          </div>
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <label
                            htmlFor="wms-ai-worldbook-hints"
                            className="font-medium text-[var(--wms-text-muted)]"
                          >
                            已知地名 / 世界书清单（选填，辅助 AI 校对模糊艺术字）
                          </label>
                          <textarea
                            id="wms-ai-worldbook-hints"
                            rows={3}
                            value={worldbookHints}
                            onChange={(e) => setWorldbookHints(e.target.value)}
                            placeholder="例如：阿斯加德（北方帝国首都）、白石港、铁脊山脉、中央大陆铁路……留空则完全由 AI 直接识图"
                            className="wms-scroll w-full resize-y rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-3 text-[12.5px] leading-relaxed text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                          />
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-[var(--wms-text-muted)]">
                              专属结构化中文提示词（直接连同参考图发给 Gemini / GPT / Claude）
                            </span>
                            <button
                              type="button"
                              onClick={handleCopyPrompt}
                              aria-label="一键复制 AI 识图提示词"
                              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                            >
                              {copiedPrompt ? (
                                <>
                                  <ClipboardCheck className="h-4 w-4" />
                                  已复制提示词
                                </>
                              ) : (
                                <>
                                  <Copy className="h-4 w-4" />
                                  一键复制提示词
                                </>
                              )}
                            </button>
                          </div>
                          <pre className="wms-scroll m-0 max-h-[240px] overflow-auto whitespace-pre-wrap rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-3 font-mono text-[11.5px] leading-relaxed text-[var(--wms-text)]">
                            {promptText}
                          </pre>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => setStep(1)}
                            className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3.5 py-2 text-[12.5px] font-medium hover:bg-[var(--wms-surface-hover)]"
                          >
                            返回第 1 步
                          </button>
                          <button
                            type="button"
                            onClick={() => setStep(3)}
                            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                          >
                            下一步：粘贴 AI 返回结果
                            <ArrowRight className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    )}

                    {/* ================= MANUAL STEP 3: PASTE RESPONSE & ONE-CLICK MERGE ================= */}
                    {step === 3 && (
                      <div className="flex flex-col gap-4">
                        <div className="flex flex-col gap-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label
                              htmlFor="wms-ai-response-input"
                              className="font-medium text-[var(--wms-text-muted)]"
                            >
                              粘贴 AI 返回的完整回复（自动提取代码块并容错清洗）
                            </label>
                            <div className="flex items-center gap-2 text-[12px] text-[var(--wms-text-muted)]">
                              <label htmlFor="wms-ai-proximity">近距去重阈值</label>
                              <input
                                id="wms-ai-proximity"
                                type="number"
                                min={0}
                                max={120}
                                step={2}
                                value={proximityThreshold}
                                onChange={(e) => {
                                  const v = Number(e.target.value);
                                  if (Number.isFinite(v) && v >= 0) {
                                    setProximityThreshold(Math.min(120, Math.round(v)));
                                  }
                                }}
                                className="w-16 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-right font-mono text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                              />
                            </div>
                          </div>
                          <textarea
                            id="wms-ai-response-input"
                            rows={7}
                            value={rawAiText}
                            onChange={(e) => {
                              setRawAiText(e.target.value);
                              setLastAppliedPlan(null);
                            }}
                            placeholder={
                              '将 Gemini / GPT / Claude 的完整回答粘贴到这里即可，无需手动删掉中文解说或 ```json 围栏...'
                            }
                            className="wms-scroll w-full resize-y rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-3 font-mono text-[12px] leading-relaxed text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                          />
                        </div>

                        {parseResult && !parseResult.ok && (
                          <div
                            role="alert"
                            className="flex items-start gap-2 rounded-xl border border-[var(--wms-danger)]/45 bg-[var(--wms-danger-soft)] p-3 text-[12.5px] text-[var(--wms-danger)]"
                          >
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                            <div>
                              <div className="font-semibold">暂未解析出有效识图数据</div>
                              <div className="mt-0.5">{parseResult.error}</div>
                            </div>
                          </div>
                        )}

                        {parseResult && parseResult.ok && mergePreview && (
                          <div className="flex flex-col gap-2.5 rounded-2xl border border-[var(--wms-accent)]/45 bg-[var(--wms-accent-soft)]/55 p-3.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--wms-accent)]">
                                <CheckCircle2 className="h-4 w-4" />
                                解析成功：{parseResult.stats.realmCount} 个势力（
                                {parseResult.stats.polygonCount} 个边界）
                                {parseResult.stats.provinceCount > 0
                                  ? ` · ${parseResult.stats.provinceCount} 个行省`
                                  : ''}{' '}
                                · {parseResult.stats.settlementCount} 座城镇 ·{' '}
                                {parseResult.stats.routeCount} 条路线
                              </span>
                              <span className="text-[11.5px] text-[var(--wms-text-muted)]">
                                合并后可随时 Ctrl+Z 整步撤销
                              </span>
                            </div>

                            <div className="grid grid-cols-2 gap-2 text-center text-[12px] sm:grid-cols-4">
                              <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2">
                                <div className="text-[11px] text-[var(--wms-text-muted)]">
                                  势力疆域
                                </div>
                                <div className="mt-0.5 font-semibold">
                                  +{mergePreview.stats.realmsCreated} 新增 /{' '}
                                  {mergePreview.stats.realmsUpdated} 合并
                                </div>
                              </div>
                              <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2">
                                <div className="text-[11px] text-[var(--wms-text-muted)]">
                                  二级行省
                                </div>
                                <div className="mt-0.5 font-semibold">
                                  +{mergePreview.stats.provincesCreated} 新增 /{' '}
                                  {mergePreview.stats.provincesUpdated} 合并
                                </div>
                              </div>
                              <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2">
                                <div className="text-[11px] text-[var(--wms-text-muted)]">
                                  城镇聚落
                                </div>
                                <div className="mt-0.5 font-semibold">
                                  +{mergePreview.stats.settlementsCreated} 新增 /{' '}
                                  {mergePreview.stats.settlementsSkippedDuplicate +
                                    mergePreview.stats.settlementsSkippedLocked}{' '}
                                  去重保护
                                </div>
                              </div>
                              <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2">
                                <div className="text-[11px] text-[var(--wms-text-muted)]">
                                  交通路线
                                </div>
                                <div className="mt-0.5 font-semibold">
                                  +{mergePreview.stats.routesCreated} 新增 /{' '}
                                  {mergePreview.stats.routesSkippedDuplicate} 去重
                                </div>
                              </div>
                            </div>

                            {(parseResult.warnings.length > 0 ||
                              mergePreview.warnings.length > 0) && (
                              <ul className="m-0 list-disc space-y-0.5 pl-4 text-[11.5px] text-[var(--wms-text-muted)]">
                                {[...parseResult.warnings, ...mergePreview.warnings]
                                  .slice(0, 6)
                                  .map((w, idx) => (
                                    <li key={idx}>{w}</li>
                                  ))}
                              </ul>
                            )}
                          </div>
                        )}

                        {lastAppliedPlan && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3.5 py-2.5 text-[12.5px]">
                            <span className="font-medium text-[var(--wms-text)]">
                              已落位：{lastAppliedPlan.summary}
                            </span>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setRawAiText('');
                                  setLastAppliedPlan(null);
                                }}
                                className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1 text-[12px] font-medium hover:bg-[var(--wms-surface-hover)]"
                              >
                                清空并继续合并下一块
                              </button>
                              <button
                                type="button"
                                onClick={closeAiExtract}
                                className="rounded-lg bg-[var(--wms-accent)] px-2.5 py-1 text-[12px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                              >
                                查看地图
                              </button>
                            </div>
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => setStep(2)}
                            className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3.5 py-2 text-[12.5px] font-medium hover:bg-[var(--wms-surface-hover)]"
                          >
                            返回第 2 步
                          </button>
                          <div className="flex items-center gap-2">
                            {rawAiText.trim().length > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setRawAiText('');
                                  setLastAppliedPlan(null);
                                }}
                                className="rounded-xl border border-[var(--wms-border)] px-3 py-2 text-[12.5px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                              >
                                清空文本
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={!parseResult || !parseResult.ok}
                              onClick={handleConfirmApply}
                              aria-label="确认合并落位到地图"
                              className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-5 py-2 text-[13px] font-medium text-[var(--wms-accent-text)] hover:opacity-90 disabled:opacity-45"
                            >
                              <Sparkles className="h-4 w-4 shrink-0" />
                              确认合并落位到地图
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
