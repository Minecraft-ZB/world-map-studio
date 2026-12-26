#!/usr/bin/env node
/**
 * Open-source repository hygiene scanner for World Map Studio.
 * Scans all text files in the workspace (excluding build/dependency dirs) for:
 *  - Local absolute paths (Windows drive paths, /Users/, /home/)
 *  - Private network IPv4 addresses (10.x.x.x, 192.168.x.x, 172.16-31.x.x)
 *  - Common API key / token / private key signatures
 *
 * Exits with code 1 if any finding is detected.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT_DIR = process.cwd();

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.vite',
  '.cache',
  'runtime',
]);

const IGNORED_FILES = new Set(['package-lock.json']);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.pdf',
  '.zip',
  '.gz',
  '.wasm',
]);

const CHECKS = [
  {
    id: 'LOCAL_WINDOWS_PATH',
    description: 'Local Windows drive absolute path (backslash or forward-slash)',
    regex: new RegExp('(?:^|[\\s"\'`(,=])([A-Za-z]:(?:\\\\|\\/)(?:Users|Windows|Program Files|SillyTavern|github|Desktop|Downloads)[^\\s"\'`),;]*)', 'gi'),
  },
  {
    id: 'LOCAL_UNC_PATH',
    description: 'Local UNC network share path',
    regex: /\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._$-]+/g,
  },
  {
    id: 'LOCAL_UNIX_HOME_PATH',
    description: 'Local Unix/macOS user home path',
    regex: new RegExp(
      '(?:^|[\\s"\'`(,=])(\\/(?:' + 'Users' + '|' + 'home' + ')\\/[A-Za-z0-9._-]+(?:\\/[^\\s"\'`),;]*)?)',
      'g',
    ),
  },
  {
    id: 'PRIVATE_IPV4_10',
    description: 'Private IPv4 address (RFC 1918 10/8)',
    regex: /(?<![\d.])10(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![\d.])/g,
  },
  {
    id: 'PRIVATE_IPV4_192_168',
    description: 'Private IPv4 address (RFC 1918 192.168/16)',
    regex: /(?<![\d.])192\.168(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}(?![\d.])/g,
  },
  {
    id: 'PRIVATE_IPV4_172',
    description: 'Private IPv4 address (RFC 1918 172.16/12)',
    regex: /(?<![\d.])172\.(?:1[6-9]|2\d|3[0-1])(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}(?![\d.])/g,
  },
  {
    id: 'SECRET_PREFIX',
    description: 'Potential API key or access token',
    regex: new RegExp(
      '\\b(?:' +
        'sk' + '-(?:ant-|or-|proj-)?[A-Za-z0-9_-]{16,}|' +
        'ghp' + '_[A-Za-z0-9]{20,}|' +
        'github_pat' + '_[A-Za-z0-9_]{20,}|' +
        'AIza' + '[0-9A-Za-z_-]{20,}|' +
        'AKIA' + '[0-9A-Z]{16}|' +
        'hf' + '_[A-Za-z0-9]{20,}|' +
        'xoxb' + '-[A-Za-z0-9-]{16,}' +
        ')\\b',
      'g',
    ),
  },
  {
    id: 'PRIVATE_KEY_BLOCK',
    description: 'PEM private key header',
    regex: new RegExp('-----BEGIN ' + '[A-Z0-9 ]*' + 'PRIVATE KEY-----', 'g'),
  },
  {
    id: 'UNCONTROLLED_NATIVE_DIALOG',
    description: 'Uncontrolled native browser dialog call (alert/confirm/prompt)',
    regex: new RegExp(
      '(?:\\b(?:window|globalThis|self)\\.|(?<![.\\w$:\\/`]))(?:' + 'alert' + '|' + 'confirm' + '|' + 'prompt' + ')\\s*\\(',
      'g',
    ),
  },
];

function collectFiles(dir, acc = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      collectFiles(path.join(dir, entry.name), acc);
    } else if (entry.isFile()) {
      if (IGNORED_FILES.has(entry.name)) {
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) {
        continue;
      }
      acc.push(path.join(dir, entry.name));
    }
  }
  return acc;
}

function scanFile(filePath) {
  const relPath = path.relative(ROOT_DIR, filePath).split(path.sep).join('/');
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const findings = [];

  const isDocOrConfig =
    relPath.endsWith('.md') ||
    relPath === 'eslint.config.js' ||
    relPath === 'result.html' ||
    relPath.startsWith('tests/');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const check of CHECKS) {
      if (
        check.id === 'UNCONTROLLED_NATIVE_DIALOG' &&
        (isDocOrConfig || /^\s*(?:\/\/|\*|\/\*|<!--)/.test(line))
      ) {
        continue;
      }
      check.regex.lastIndex = 0;
      let match;
      while ((match = check.regex.exec(line)) !== null) {
        const snippet = (match[1] ?? match[0]).trim();
        findings.push({
          file: relPath,
          line: i + 1,
          id: check.id,
          description: check.description,
          snippet,
        });
      }
    }
  }
  return findings;
}

const files = collectFiles(ROOT_DIR);
const allFindings = [];
for (const file of files) {
  allFindings.push(...scanFile(file));
}

if (allFindings.length > 0) {
  console.error(`[hygiene] FAILED: Found ${allFindings.length} open-source hygiene violation(s):`);
  for (const f of allFindings) {
    console.error(`  - ${f.file}:${f.line} [${f.id}] ${f.description}: ${f.snippet}`);
  }
  process.exit(1);
}

console.log(`[hygiene] PASSED: Scanned ${files.length} file(s), 0 hygiene violations found.`);
