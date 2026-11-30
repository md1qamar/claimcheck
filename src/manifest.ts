import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type {
  FileDigestEntry,
  GitState,
  ManifestComparison,
  WorkspaceManifest,
} from './types.js';

export const DEFAULT_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-test',
  'build',
  'coverage',
  '.claimcheck',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.next',
  '.turbo',
  'target',
]);

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

export function sha256Buffer(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

interface IgnoreRule {
  dirOnly: boolean;
  regex: RegExp;
}

function globToRegex(pattern: string): RegExp {
  let body = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__DOUBLE_STAR__/g, '.*');
  if (pattern.startsWith('/')) {
    body = `^${body.slice(1)}`;
  } else {
    body = `(?:^|/)${body}`;
  }
  return new RegExp(`${body}(?:$|/)`);
}

function loadGitignoreRules(rootDir: string, extraIgnore: string[] = []): IgnoreRule[] {
  const rawPatterns: string[] = [...extraIgnore];
  const giPath = path.join(rootDir, '.gitignore');
  if (fs.existsSync(giPath)) {
    const content = fs.readFileSync(giPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      rawPatterns.push(line);
    }
  }

  return rawPatterns.map((pat) => {
    const dirOnly = pat.endsWith('/');
    const cleaned = dirOnly ? pat.slice(0, -1) : pat;
    return {
      dirOnly,
      regex: globToRegex(toPosixPath(cleaned)),
    };
  });
}

function isIgnored(relPosix: string, isDir: boolean, rules: IgnoreRule[]): boolean {
  const parts = relPosix.split('/');
  if (parts.some((seg) => DEFAULT_IGNORE_DIRS.has(seg))) {
    return true;
  }
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) {
      // Check parent segments too when a directory pattern was ignored.
      const dirPath = path.posix.dirname(relPosix);
      if (dirPath !== '.' && rule.regex.test(dirPath)) return true;
      continue;
    }
    if (rule.regex.test(relPosix)) return true;
  }
  return false;
}

/**
 * Walks workspace files deterministically while honoring default and .gitignore exclusions.
 */
export function walkWorkspaceFiles(
  rootDir: string,
  options: { extraIgnore?: string[]; excludePaths?: string[] } = {}
): string[] {
  const resolvedRoot = path.resolve(rootDir);
  const rules = loadGitignoreRules(resolvedRoot, options.extraIgnore);
  const excludedSet = new Set(
    (options.excludePaths ?? []).map((p) =>
      toPosixPath(path.relative(resolvedRoot, path.resolve(resolvedRoot, p)))
    )
  );
  const collected: string[] = [];

  function walk(currentDir: string): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const rel = toPosixPath(path.relative(resolvedRoot, fullPath));
      if (excludedSet.has(rel)) continue;
      if (entry.isDirectory()) {
        if (isIgnored(rel, true, rules)) continue;
        walk(fullPath);
      } else if (entry.isFile()) {
        if (isIgnored(rel, false, rules)) continue;
        collected.push(rel);
      }
    }
  }

  walk(resolvedRoot);
  return collected;
}

/**
 * Computes canonical SHA-256 digest over a sorted file digest map.
 */
export function computeTreeDigest(files: Record<string, FileDigestEntry>): string {
  const sortedKeys = Object.keys(files).sort();
  const payload = sortedKeys
    .map((key) => `${key}:${files[key].sha256}:${files[key].bytes}`)
    .join('\n');
  return sha256Buffer(payload);
}

function runGit(rootDir: string, args: string[]): { ok: boolean; stdout: string } {
  const res = spawnSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout || '').trim(),
  };
}

/**
 * Collects git branch, commit SHA, dirty flag, and working diff digest if inside a git repo.
 */
export function getGitState(rootDir: string): GitState {
  const inside = runGit(rootDir, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout !== 'true') {
    return {
      isRepo: false,
      branch: null,
      headCommit: null,
      dirty: false,
      diffDigest: null,
    };
  }

  const branchRes = runGit(rootDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headRes = runGit(rootDir, ['rev-parse', 'HEAD']);
  const statusRes = runGit(rootDir, ['status', '--porcelain']);
  const diffRes = headRes.ok
    ? runGit(rootDir, ['diff', 'HEAD'])
    : runGit(rootDir, ['diff']);

  const dirty = statusRes.stdout.length > 0;
  const diffDigest = sha256Buffer(`${statusRes.stdout}\n---\n${diffRes.stdout}`);

  return {
    isRepo: true,
    branch: branchRes.ok ? branchRes.stdout : null,
    headCommit: headRes.ok ? headRes.stdout : null,
    dirty,
    diffDigest,
  };
}

/**
 * Builds a complete SHA-256 workspace manifest for tamper-evident receipt binding.
 */
export function buildWorkspaceManifest(
  rootDir: string,
  options: { extraIgnore?: string[]; excludePaths?: string[] } = {}
): WorkspaceManifest {
  const resolvedRoot = path.resolve(rootDir);
  const relFiles = walkWorkspaceFiles(resolvedRoot, options);
  const files: Record<string, FileDigestEntry> = {};

  for (const rel of relFiles) {
    const fullPath = path.join(resolvedRoot, rel);
    const buf = fs.readFileSync(fullPath);
    files[rel] = {
      path: rel,
      sha256: sha256Buffer(buf),
      bytes: buf.byteLength,
    };
  }

  return {
    rootDir: resolvedRoot,
    generatedAt: new Date().toISOString(),
    fileCount: relFiles.length,
    treeDigest: computeTreeDigest(files),
    files,
    git: getGitState(resolvedRoot),
  };
}

/**
 * Compares recorded manifest files against the current live workspace files.
 */
export function compareManifests(
  expected: Record<string, FileDigestEntry>,
  actual: Record<string, FileDigestEntry>
): ManifestComparison {
  const modified: string[] = [];
  const added: string[] = [];
  const deleted: string[] = [];

  for (const [rel, entry] of Object.entries(expected)) {
    const current = actual[rel];
    if (!current) {
      deleted.push(rel);
    } else if (current.sha256 !== entry.sha256 || current.bytes !== entry.bytes) {
      modified.push(rel);
    }
  }

  for (const rel of Object.keys(actual)) {
    if (!expected[rel]) {
      added.push(rel);
    }
  }

  modified.sort();
  added.sort();
  deleted.sort();

  return {
    matches: modified.length === 0 && added.length === 0 && deleted.length === 0,
    modified,
    added,
    deleted,
  };
}
