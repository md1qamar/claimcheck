import fs from 'node:fs';
import path from 'node:path';
import { extractClaims, verifyClaims } from './claims.js';
import { auditRepositoryDiff } from './diffAudit.js';
import { buildRepoIndex } from './indexer.js';
import { toPosixPath } from './manifest.js';
import {
  DEFAULT_RECEIPT_REL_PATH,
  loadReceipt,
  verifyReceipt,
} from './receipt.js';
import type {
  ClaimVerification,
  ClaimcheckConfig,
  FreshnessReport,
  GateReport,
  PolicyRequirements,
  ScoreBreakdown,
  Severity,
  Verdict,
  VerificationReceipt,
} from './types.js';

export const CLAIMCHECK_VERSION = '0.1.0';

const SEVERITY_RANK: Record<Severity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const SEVERITY_PENALTY: Record<Severity, number> = {
  critical: 30,
  high: 15,
  medium: 7,
  low: 2,
};

export interface GateOptions {
  receiptPath?: string;
  claimsText?: string;
  claimsFile?: string;
  baseRef?: string;
  staged?: boolean;
  diffFile?: string;
  hmacKey?: string;
  requireHmac?: boolean;
  requiredCommands?: string[];
  minTests?: number;
  maxSkipped?: number;
  maxAgeSeconds?: number;
  minScore?: number;
  failOn?: Severity | 'none';
  allowUnproven?: boolean;
  extraIgnore?: string[];
}

/**
 * Loads optional .claimcheck.json configuration from rootDir if present.
 */
export function loadConfig(rootDir: string): ClaimcheckConfig {
  const cfgPath = path.join(path.resolve(rootDir), '.claimcheck.json');
  if (!fs.existsSync(cfgPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as ClaimcheckConfig;
    return raw && typeof raw === 'object' ? raw : {};
  } catch (err) {
    throw new Error(
      `Failed to parse .claimcheck.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function meetsFailThreshold(sev: Severity, failOn: Severity | 'none'): boolean {
  if (failOn === 'none') return false;
  return SEVERITY_RANK[sev] >= SEVERITY_RANK[failOn];
}

/**
 * Evaluates the complete proof-carrying PR gate: receipt freshness, PR claims, and diff integrity.
 */
export function runGate(rootDir: string, options: GateOptions = {}): GateReport {
  const resolvedRoot = path.resolve(rootDir);
  const config = loadConfig(resolvedRoot);

  const receiptRel = options.receiptPath ?? config.receiptPath ?? DEFAULT_RECEIPT_REL_PATH;
  const resolvedReceiptPath = path.resolve(resolvedRoot, receiptRel);
  const receiptPosixRel = toPosixPath(path.relative(resolvedRoot, resolvedReceiptPath));

  const failOn: Severity | 'none' = options.failOn ?? config.failOn ?? 'high';
  const minScore = options.minScore ?? config.minScore ?? 70;
  const allowUnproven = options.allowUnproven ?? config.allowUnproven ?? false;
  const extraIgnore = options.extraIgnore ?? config.ignore ?? [];

  const policy: PolicyRequirements = {
    requiredCommands: options.requiredCommands ?? config.requiredCommands,
    minTests: options.minTests ?? config.minTests,
    maxSkipped: options.maxSkipped ?? config.maxSkipped,
    maxAgeSeconds: options.maxAgeSeconds ?? config.maxAgeSeconds,
    hmacKey: options.hmacKey,
    requireHmac: options.requireHmac,
  };

  let receipt: VerificationReceipt | null = null;
  let freshness: FreshnessReport | null = null;
  let receiptFound = false;
  let receiptParseError: string | null = null;

  if (fs.existsSync(resolvedReceiptPath)) {
    receiptFound = true;
    try {
      receipt = loadReceipt(resolvedReceiptPath);
      freshness = verifyReceipt(resolvedRoot, receipt, policy, {
        extraIgnore,
        receiptRelPath: receiptPosixRel,
      });
    } catch (err) {
      receiptParseError = err instanceof Error ? err.message : String(err);
    }
  }

  let claimsText = options.claimsText ?? '';
  if (!claimsText && options.claimsFile) {
    const claimsFullPath = path.resolve(resolvedRoot, options.claimsFile);
    claimsText = fs.readFileSync(claimsFullPath, 'utf8');
  }

  const index = buildRepoIndex(resolvedRoot, {
    baseRef: options.baseRef,
    extraIgnore,
  });

  const extractedClaims = claimsText.trim() ? extractClaims(claimsText) : [];
  const claimVerifications: ClaimVerification[] = verifyClaims(
    extractedClaims,
    index,
    receipt,
    freshness
  );

  const diffIntegrity = auditRepositoryDiff(resolvedRoot, {
    baseRef: options.baseRef,
    staged: options.staged,
    diffFile: options.diffFile,
  });

  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  const failReasons: string[] = [];

  let receiptPenalty = 0;
  if (receiptParseError) {
    counts.critical++;
    receiptPenalty += SEVERITY_PENALTY.critical;
    failReasons.push(`Invalid receipt file: ${receiptParseError}`);
  } else if (!receiptFound) {
    const receiptRequired =
      Boolean(policy.requiredCommands?.length) ||
      typeof policy.minTests === 'number' ||
      Boolean(policy.requireHmac);
    if (receiptRequired) {
      counts.critical++;
      receiptPenalty += SEVERITY_PENALTY.critical;
      failReasons.push(
        `Required verification receipt missing at ${receiptPosixRel}.`
      );
    }
  } else if (freshness) {
    for (const v of freshness.violations) {
      counts[v.severity]++;
      receiptPenalty += SEVERITY_PENALTY[v.severity];
      if (meetsFailThreshold(v.severity, failOn)) {
        failReasons.push(`[${v.code}] ${v.message}`);
      }
    }
  }

  let claimPenalty = 0;
  const claimsSummary = {
    total: claimVerifications.length,
    verified: 0,
    unproven: 0,
    stale: 0,
    contradicted: 0,
    tampered: 0,
  };

  for (const cv of claimVerifications) {
    if (cv.status === 'VERIFIED') {
      claimsSummary.verified++;
      continue;
    }
    if (cv.status === 'UNPROVEN') {
      claimsSummary.unproven++;
      if (!allowUnproven) {
        counts[cv.severity]++;
        claimPenalty += SEVERITY_PENALTY[cv.severity];
        if (meetsFailThreshold(cv.severity, failOn)) {
          failReasons.push(`[CLAIM:${cv.claim.id}] ${cv.evidence}`);
        }
      }
      continue;
    }
    if (cv.status === 'STALE') claimsSummary.stale++;
    else if (cv.status === 'CONTRADICTED') claimsSummary.contradicted++;
    else if (cv.status === 'TAMPERED') claimsSummary.tampered++;

    counts[cv.severity]++;
    claimPenalty += SEVERITY_PENALTY[cv.severity];
    if (meetsFailThreshold(cv.severity, failOn)) {
      failReasons.push(`[CLAIM:${cv.claim.id}] ${cv.evidence}`);
    }
  }

  let diffPenalty = 0;
  for (const df of diffIntegrity.findings) {
    counts[df.severity]++;
    diffPenalty += SEVERITY_PENALTY[df.severity];
    if (meetsFailThreshold(df.severity, failOn)) {
      failReasons.push(`[${df.code}] ${df.file}:${df.line} - ${df.message}`);
    }
  }

  const finalScore = Math.max(0, 100 - receiptPenalty - claimPenalty - diffPenalty);
  if (finalScore < minScore) {
    failReasons.push(`Proof Score ${finalScore}/100 is below minimum threshold ${minScore}/100.`);
  }

  const hasAnyWarning =
    counts.critical + counts.high + counts.medium + counts.low > 0 || finalScore < 100;

  const verdict: Verdict =
    failReasons.length > 0 ? 'FAIL' : hasAnyWarning ? 'WARN' : 'PASS';

  const breakdown: ScoreBreakdown = {
    base: 100,
    receiptPenalty,
    claimPenalty,
    diffPenalty,
    finalScore,
  };

  return {
    version: CLAIMCHECK_VERSION,
    generatedAt: new Date().toISOString(),
    rootDir: resolvedRoot,
    verdict,
    score: finalScore,
    breakdown,
    receiptPath: receiptFound ? receiptPosixRel : null,
    receiptFound,
    freshness,
    claimsSummary,
    claims: claimVerifications,
    diffIntegrity,
    counts,
    failReasons,
  };
}
