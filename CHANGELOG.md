# Changelog

All notable changes to **World Map Studio** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial Vite + TypeScript (strict) + React + Tailwind CSS v4 + Vitest project foundation.
- Living World `MapDocumentV1` (`schemaVersion: "1.0.0"`) TypeScript contract, Zod runtime validator, prototype-pollution sanitizer, SemVer compatibility guard, and RFC 7946 GeoJSON exporter.
- Static Draft 2020-12 JSON Schema at `schemas/map-document.v1.schema.json`.
- Unified `WorldMutation`, `WorldTimeline`, and `TransientOverlayPin` contracts for continuous world evolution and external story/game integration.
- Cross-layer `engine-contract.ts` interfaces (`MeshData`, `RenderScene`, `ThemeTokens`, `ViewportTransform`, `HitTestResult`, export options, adapters, and `world-map-studio/v1` protocol messages).
- Authoritative design, blueprint, schema, and embedding documentation in `docs/`.
- Open-source hygiene scanner (`scripts/check-hygiene.mjs`) and GitHub Actions CI workflow.
