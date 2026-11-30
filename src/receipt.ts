import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildWorkspaceManifest,
  compareManifests,
  sha256Buffer,
  toPosixPath,
} from './manifest.js';
import {
  detectCommandFilterFlags,
  normalizeCommand,
  parseCommandTelemetry,
} from './telemetry.js';
import type {
  CommandRecord,
  FreshnessReport,
  PolicyRequirements,
  PolicyViolation,
  VerificationReceipt,
} from './types.js';

export const DEFAULT_RECEIPT_REL_PATH = '.claimcheck/receipt.json';

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        sorted[key] = sortKeysDeep(record[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalStringify(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

export function computeReceiptHash(
  receipt: Omit<VerificationReceipt, 'receiptHash' | 'hmacSignature'>
): string {
  return sha256Buffer(canonicalStringify(receipt));
}

export function computeHmacSignature(receiptHash: string, hmacKey: string): string {
  return crypto.createHmac('sha256', hmacKey).update(receiptHash).digest('hex');
}

function tailLines(text: string, maxLines = 40, maxChars = 4000): string {
  const normalized = text.trim();
  if (!normalized) return '';
  const lines = normalized.split(/\r?\n/);
  const sliced = lines.slice(-maxLines).join('\n');
  return sliced.length > maxChars ? sliced.slice(-maxChars) : sliced;
}

export interface RunOptions {
  outPath?: string;
  hmacKey?: string;
  timeoutMs?: number;
  extraIgnore?: string[];
  allowSideEffects?: boolean;
}

export interface RunResult {
  receipt: VerificationReceipt;
  receiptPath: string;
  allPassed: boolean;
  mutatedDuringRun: string[];
}

/**
 * Executes verification commands, captures telemetry, and seals a hash-bound receipt.
 */
export function runAndRecord(
  rootDir: string,
  commands: string[],
  options: RunOptions = {}
): RunResult {
  if (commands.length === 0) {
    throw new Error('At least one verification command must be provided.');
  }

  const resolvedRoot = path.resolve(rootDir);
  const receiptRel = options.outPath
    ? toPosixPath(path.relative(resolvedRoot, path.resolve(resolvedRoot, options.outPath)))
    : DEFAULT_RECEIPT_REL_PATH;
  const receiptFullPath = path.resolve(resolvedRoot, receiptRel);

  const manifestBefore = buildWorkspaceManifest(resolvedRoot, {
    extraIgnore: options.extraIgnore,
    excludePaths: [receiptRel],
  });

  const records: CommandRecord[] = [];
  const timeoutMs = options.timeoutMs ?? 120_000;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    FORCE_COLOR: '0',
    NO_COLOR: '1',
  };
  delete childEnv.NODE_TEST_CONTEXT;

  for (const rawCmd of commands) {
    const command = rawCmd.trim();
    if (!command) continue;

    const startedAt = new Date().toISOString();
    const startHr = process.hrtime.bigint();
    const res = spawnSync(command, {
      cwd: resolvedRoot,
      shell: true,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 20 * 1024 * 1024,
      env: childEnv,
    });
    const durationMs = Number((process.hrtime.bigint() - startHr) / 1_000_000n);
    const finishedAt = new Date().toISOString();

    const stdout = res.stdout || '';
    const stderr = res.stderr || (res.error ? String(res.error.message) : '');
    const timedOut = res.error?.name === 'Error' && /ETIMEDOUT/i.test(res.error.message);
    const exitCode = typeof res.status === 'number' ? res.status : 1;

    records.push({
      command,
      normalizedCommand: normalizeCommand(command),
      exitCode,
      durationMs,
      startedAt,
      finishedAt,
      timedOut,
      stdoutTail: tailLines(stdout),
      stderrTail: tailLines(stderr),
      telemetry: parseCommandTelemetry(command, stdout, stderr, exitCode),
      filterFlags: detectCommandFilterFlags(command),
    });
  }

  const manifestAfter = buildWorkspaceManifest(resolvedRoot, {
    extraIgnore: options.extraIgnore,
    excludePaths: [receiptRel],
  });
  const sideEffects = compareManifests(manifestBefore.files, manifestAfter.files);
  const mutatedDuringRun = [
    ...sideEffects.modified,
    ...sideEffects.added,
    ...sideEffects.deleted,
  ];

  // If side effects occurred and allowSideEffects is explicitly enabled, bind to post-run manifest;
  // otherwise keep pre-run manifest so verifyReceipt flags unexpected mutations transparently.
  const boundManifest = options.allowSideEffects ? manifestAfter : manifestBefore;

  const basePayload: Omit<VerificationReceipt, 'receiptHash' | 'hmacSignature'> = {
    schemaVersion: '1.0.0',
    receiptId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    manifest: {
      fileCount: boundManifest.fileCount,
      treeDigest: boundManifest.treeDigest,
      files: boundManifest.files,
      git: boundManifest.git,
    },
    commands: records,
  };

  const receiptHash = computeReceiptHash(basePayload);
  const hmacSignature = options.hmacKey
    ? computeHmacSignature(receiptHash, options.hmacKey)
    : undefined;

  const receipt: VerificationReceipt = {
    ...basePayload,
    receiptHash,
    ...(hmacSignature ? { hmacSignature } : {}),
  };

  fs.mkdirSync(path.dirname(receiptFullPath), { recursive: true });
  fs.writeFileSync(receiptFullPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');

  return {
    receipt,
    receiptPath: receiptFullPath,
    allPassed: records.every((r) => r.exitCode === 0),
    mutatedDuringRun,
  };
}

/**
 * Reads and parses a receipt JSON file from disk.
 */
export function loadReceipt(receiptPath: string): VerificationReceipt {
  const raw = fs.readFileSync(receiptPath, 'utf8');
  const parsed = JSON.parse(raw) as VerificationReceipt;
  if (!parsed || typeof parsed !== 'object' || !parsed.manifest || !Array.isArray(parsed.commands)) {
    throw new Error(`Invalid receipt schema in ${receiptPath}`);
  }
  return parsed;
}

function commandMatchesRequirement(recorded: CommandRecord, required: string): boolean {
  const reqNorm = normalizeCommand(required).toLowerCase();
  const recNorm = recorded.normalizedCommand.toLowerCase();
  if (recNorm === reqNorm) return true;
  // Match e.g. "npm test" against "npm run test"
  const stripRun = (s: string) => s.replace(/^npm\s+run\s+/, 'npm ');
  return stripRun(recNorm) === stripRun(reqNorm);
}

/**
 * Verifies cryptographic receipt integrity, workspace freshness, and policy requirements.
 */
export function verifyReceipt(
  rootDir: string,
  receipt: VerificationReceipt,
  policy: PolicyRequirements = {},
  options: { extraIgnore?: string[]; receiptRelPath?: string } = {}
): FreshnessReport {
  const resolvedRoot = path.resolve(rootDir);
  const violations: PolicyViolation[] = [];

  const { receiptHash, hmacSignature, ...unsigned } = receipt;
  const expectedHash = computeReceiptHash(unsigned);
  const validIntegrity = expectedHash === receiptHash;
  if (!validIntegrity) {
    violations.push({
      code: 'RECEIPT_TAMPERED',
      severity: 'critical',
      message: `Receipt hash mismatch (expected ${expectedHash.slice(0, 12)}..., got ${String(receiptHash).slice(0, 12)}...).`,
    });
  }

  let validHmac: boolean | null = null;
  if (policy.hmacKey) {
    if (!hmacSignature) {
      validHmac = false;
      violations.push({
        code: 'HMAC_MISSING',
        severity: 'critical',
        message: 'Receipt is missing required HMAC signature.',
      });
    } else {
      const expectedSig = computeHmacSignature(receiptHash, policy.hmacKey);
      const sigBuf = Buffer.from(hmacSignature, 'utf8');
      const expBuf = Buffer.from(expectedSig, 'utf8');
      validHmac =
        sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
      if (!validHmac) {
        violations.push({
          code: 'HMAC_INVALID',
          severity: 'critical',
          message: 'Receipt HMAC signature failed verification.',
        });
      }
    }
  } else if (policy.requireHmac) {
    validHmac = false;
    violations.push({
      code: 'HMAC_KEY_REQUIRED',
      severity: 'critical',
      message: 'HMAC verification is required but no HMAC key was supplied.',
    });
  }

  const excludePaths = options.receiptRelPath ? [options.receiptRelPath] : [];
  const liveManifest = buildWorkspaceManifest(resolvedRoot, {
    extraIgnore: options.extraIgnore,
    excludePaths,
  });

  const diff = compareManifests(receipt.manifest.files, liveManifest.files);
  const treeDigestMatch = receipt.manifest.treeDigest === liveManifest.treeDigest;
  const fresh = diff.matches && treeDigestMatch;

  if (!fresh) {
    const changedTotal = diff.modified.length + diff.added.length + diff.deleted.length;
    const sample = [...diff.modified, ...diff.added, ...diff.deleted].slice(0, 5).join(', ');
    violations.push({
      code: 'RECEIPT_STALE',
      severity: 'critical',
      message: `Workspace changed after receipt was recorded (${changedTotal} file(s): ${sample}). Re-run verification commands.`,
    });
  }

  const createdMs = Date.parse(receipt.createdAt);
  const ageSeconds = Number.isFinite(createdMs)
    ? Math.max(0, Math.round((Date.now() - createdMs) / 1000))
    : 0;

  if (
    typeof policy.maxAgeSeconds === 'number' &&
    ageSeconds > policy.maxAgeSeconds
  ) {
    violations.push({
      code: 'RECEIPT_EXPIRED',
      severity: 'high',
      message: `Receipt is ${ageSeconds}s old, exceeding max age of ${policy.maxAgeSeconds}s.`,
    });
  }

  for (const cmd of receipt.commands) {
    if (cmd.exitCode !== 0) {
      violations.push({
        code: 'COMMAND_FAILED',
        severity: 'critical',
        message: `Recorded command "${cmd.command}" exited with status ${cmd.exitCode}.`,
      });
    }
    if (cmd.filterFlags.length > 0) {
      violations.push({
        code: 'FILTERED_TEST_RUN',
        severity: 'high',
        message: `Command "${cmd.command}" narrowed test execution using ${cmd.filterFlags.join(', ')}.`,
      });
    }
  }

  if (policy.requiredCommands && policy.requiredCommands.length > 0) {
    for (const reqCmd of policy.requiredCommands) {
      const match = receipt.commands.find((c) => commandMatchesRequirement(c, reqCmd));
      if (!match) {
        violations.push({
          code: 'REQUIRED_COMMAND_MISSING',
          severity: 'high',
          message: `Required verification command "${reqCmd}" was not recorded in receipt.`,
        });
      } else if (match.exitCode !== 0) {
        violations.push({
          code: 'REQUIRED_COMMAND_FAILED',
          severity: 'critical',
          message: `Required verification command "${reqCmd}" failed (exit ${match.exitCode}).`,
        });
      }
    }
  }

  const testRecords = receipt.commands.filter((c) => c.telemetry.passed !== null);
  const totalPassed = testRecords.reduce((sum, c) => sum + (c.telemetry.passed ?? 0), 0);
  const totalSkipped = testRecords.reduce((sum, c) => sum + (c.telemetry.skipped ?? 0), 0);

  if (typeof policy.minTests === 'number' && totalPassed < policy.minTests) {
    violations.push({
      code: 'MIN_TESTS_NOT_MET',
      severity: 'high',
      message: `Expected at least ${policy.minTests} passing tests, recorded ${totalPassed}.`,
    });
  }

  if (typeof policy.maxSkipped === 'number' && totalSkipped > policy.maxSkipped) {
    violations.push({
      code: 'MAX_SKIPPED_EXCEEDED',
      severity: 'high',
      message: `Recorded ${totalSkipped} skipped test(s), exceeding limit of ${policy.maxSkipped}.`,
    });
  }

  return {
    validIntegrity,
    validHmac,
    fresh,
    ageSeconds,
    treeDigestMatch,
    diff,
    violations,
  };
}
