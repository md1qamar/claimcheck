import type {
  ClaimVerification,
  CommandRecord,
  ExtractedClaim,
  FreshnessReport,
  RepoIndex,
  VerificationReceipt,
} from './types.js';
import { normalizeCommand } from './telemetry.js';

const FILE_EXT_REGEX =
  /\.(?:ts|tsx|js|mjs|cjs|jsx|py|json|yml|yaml|md|toml|sh|ps1|css|html|go|rs|sql|txt)$/i;

const KNOWN_SPECIAL_FILENAMES = new Set([
  'dockerfile',
  'makefile',
  'license',
  'readme',
  '.gitignore',
]);

const NOISE_IDENTIFIERS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'void',
  'string',
  'number',
  'boolean',
  'object',
  'array',
  'promise',
  'record',
  'error',
  'pass',
  'warn',
  'fail',
  'json',
  'sarif',
  'markdown',
  'typescript',
  'javascript',
  'python',
  'node',
  'npm',
  'pnpm',
  'yarn',
  'git',
  'main',
  'head',
]);

function stripFencedCodeBlocks(markdown: string): Array<{ lineNum: number; text: string }> {
  const lines = markdown.split(/\r?\n/);
  const result: Array<{ lineNum: number; text: string }> = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      result.push({ lineNum: i + 1, text: line });
    }
  }
  return result;
}

function isLikelyFilePath(token: string): boolean {
  if (!token || token.startsWith('-') || token.includes(' ')) return false;
  if (/^https?:\/\//i.test(token)) return false;
  if (token.includes('*') || token.includes('...')) return false;
  if (token.startsWith('/') && !token.startsWith('/etc') && !token.includes('.')) return false;
  const cleaned = token.replace(/^\.\//, '');
  const lowerBase = cleaned.split('/').pop()?.toLowerCase() ?? '';
  if (KNOWN_SPECIAL_FILENAMES.has(lowerBase)) return true;
  if (FILE_EXT_REGEX.test(cleaned)) return true;
  if (cleaned.includes('/') && /^[A-Za-z0-9_.\-/]+$/.test(cleaned)) return true;
  return false;
}

function detectFileVerb(line: string, tokenIdx: number): ExtractedClaim['expectedVerb'] {
  const prefix = line.slice(Math.max(0, tokenIdx - 50), tokenIdx).toLowerCase();
  if (/\b(?:deleted|removed|dropped|eliminated)\b/.test(prefix)) return 'deleted';
  if (/\b(?:created|added|wrote|introduced)\b/.test(prefix)) return 'added';
  if (/\b(?:modified|updated|edited|refactored|changed|fixed|patched)\b/.test(prefix)) {
    return 'modified';
  }
  return 'referenced';
}

function isLikelySymbol(token: string): boolean {
  if (!token || token.includes(' ') || token.includes('/')) return false;
  if (token.startsWith('-') || token.startsWith('.')) return false;
  const cleaned = token.replace(/\(\)$/, '');
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(cleaned)) {
    return false;
  }
  const baseName = cleaned.includes('.') ? cleaned.split('.')[1] : cleaned;
  if (baseName.length < 3 || NOISE_IDENTIFIERS.has(baseName.toLowerCase())) {
    return false;
  }
  const hasCallParens = token.endsWith('()');
  const hasCamelOrPascalOrSnake =
    /[a-z][A-Z]/.test(baseName) || /^[A-Z][a-zA-Z0-9]+$/.test(baseName) || baseName.includes('_');
  return hasCallParens || hasCamelOrPascalOrSnake;
}

function isLikelyCommand(token: string): boolean {
  return /^(?:npm|pnpm|yarn|npx|node|python|pytest|py|tsc|cargo|go|make|vitest|jest|eslint|ruff|claimcheck)\b/i.test(
    token.trim()
  );
}

/**
 * Extracts structured, verifiable claims from Markdown PR summaries or agent reports.
 */
export function extractClaims(markdownText: string): ExtractedClaim[] {
  const claims: ExtractedClaim[] = [];
  const seen = new Set<string>();
  let seq = 1;

  function pushClaim(claim: Omit<ExtractedClaim, 'id'>): void {
    const key = `${claim.kind}::${claim.subject}::${claim.contextFile ?? ''}::${claim.expectedNumber ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    claims.push({ id: `C-${String(seq++).padStart(3, '0')}`, ...claim });
  }

  const lines = stripFencedCodeBlocks(markdownText);

  for (const { lineNum, text } of lines) {
    const trimmed = text.trim();
    if (!trimmed) continue;

    // 1. Collect backticked tokens on this line first so we know file context for symbols.
    const backticks: Array<{ token: string; index: number }> = [];
    for (const m of text.matchAll(/`([^`\r\n]+)`/g)) {
      backticks.push({ token: m[1].trim(), index: m.index ?? 0 });
    }

    const lineFiles: string[] = [];

    for (const bt of backticks) {
      const tok = bt.token;

      // Explicit HTTP route inside backticks: `POST /api/users` or `/api/v1/receipts`
      const routeMatch = /^(?:(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?(\/(?:api|v\d+|auth|users|items|health|verify|webhooks?)[A-Za-z0-9_./:-]*)$/i.exec(
        tok
      );
      if (routeMatch) {
        pushClaim({
          kind: 'http-route',
          rawText: trimmed,
          line: lineNum,
          subject: routeMatch[1] ? `${routeMatch[1].toUpperCase()} ${routeMatch[2]}` : routeMatch[2],
        });
        continue;
      }

      // CLI flag inside backticks: `--strict`
      if (/^--[a-z][a-z0-9-]{1,40}$/.test(tok)) {
        pushClaim({
          kind: 'cli-flag',
          rawText: trimmed,
          line: lineNum,
          subject: tok,
        });
        continue;
      }

      // Command inside backticks paired with pass/fail claim on the same line
      if (isLikelyCommand(tok)) {
        const afterOrWhole = trimmed.toLowerCase();
        if (/\b(?:pass(?:es|ed|ing)?|succeed(?:s|ed)?|green|ok|clean|0\s+errors?)\b/.test(afterOrWhole)) {
          pushClaim({
            kind: 'command-pass',
            rawText: trimmed,
            line: lineNum,
            subject: normalizeCommand(tok),
          });
        }
        continue;
      }

      // File path inside backticks
      if (isLikelyFilePath(tok)) {
        const normalizedFile = tok.replace(/^\.\//, '').replace(/\\/g, '/');
        lineFiles.push(normalizedFile);
        const verb = detectFileVerb(text, bt.index);
        const kind =
          verb === 'deleted'
            ? 'file-deleted'
            : verb === 'added' || verb === 'modified'
            ? 'file-changed'
            : 'file-exists';
        pushClaim({
          kind,
          rawText: trimmed,
          line: lineNum,
          subject: normalizedFile,
          expectedVerb: verb,
        });
      }
    }

    // 2. Symbol claims (run in second pass so uniqueLineFiles[0] provides context file if present)
    const uniqueLineFiles = [...new Set(lineFiles)];
    for (const bt of backticks) {
      const tok = bt.token;
      if (isLikelyFilePath(tok) || isLikelyCommand(tok) || /^--/.test(tok) || tok.startsWith('/')) {
        continue;
      }
      if (isLikelySymbol(tok)) {
        const hasContextVerb =
          tok.endsWith('()') ||
          /\b(?:function|method|class|interface|type|helper|symbol|export(?:s|ed)?|added|updated|refactored|implemented|called|moved)\b/i.test(
            trimmed
          );
        if (hasContextVerb) {
          pushClaim({
            kind: 'symbol-exists',
            rawText: trimmed,
            line: lineNum,
            subject: tok.replace(/\(\)$/, ''),
            ...(uniqueLineFiles.length === 1 ? { contextFile: uniqueLineFiles[0] } : {}),
          });
        }
      }
    }

    // 3. Prose pass claims ("all tests pass", "typecheck passes", "build succeeds")
    if (/\b(?:all\s+)?(?:unit\s+)?tests?\s+(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?)\b/i.test(trimmed)) {
      pushClaim({
        kind: 'command-pass',
        rawText: trimmed,
        line: lineNum,
        subject: '__any_test__',
      });
    }
    if (/\btypecheck(?:ing)?\s+(?:pass(?:es|ed)?|clean|succeed(?:s|ed)?|0\s+errors?)\b/i.test(trimmed)) {
      pushClaim({
        kind: 'command-pass',
        rawText: trimmed,
        line: lineNum,
        subject: '__typecheck__',
      });
    }
    if (/\bbuild\s+(?:pass(?:es|ed)?|succeed(?:s|ed)?|clean)\b/i.test(trimmed)) {
      pushClaim({
        kind: 'command-pass',
        rawText: trimmed,
        line: lineNum,
        subject: '__build__',
      });
    }

    // 4. Quantitative claims: "24/24 tests pass", "18 tests passed"
    const ratioMatch = /\b(\d+)\s*\/\s*(\d+)\s+(?:unit\s+)?tests?\s*(?:pass(?:ed|ing)?|ok|green)\b/i.exec(
      trimmed
    );
    if (ratioMatch) {
      pushClaim({
        kind: 'test-count',
        rawText: trimmed,
        line: lineNum,
        subject: 'tests-passed',
        expectedNumber: Number(ratioMatch[1]),
        expectedTotal: Number(ratioMatch[2]),
      });
    } else {
      const countMatch = /\b(\d+)\s+(?:unit\s+)?tests?\s+(?:pass(?:ed|ing)?|succeeded)\b/i.exec(trimmed);
      if (countMatch) {
        pushClaim({
          kind: 'test-count',
          rawText: trimmed,
          line: lineNum,
          subject: 'tests-passed',
          expectedNumber: Number(countMatch[1]),
        });
      }
    }

    const zeroErrMatch = /\b(\d+|zero)\s+(?:type\s+|lint\s+|compile\s+)?(?:errors?|failures?)\b/i.exec(
      trimmed
    );
    if (zeroErrMatch) {
      const count = zeroErrMatch[1].toLowerCase() === 'zero' ? 0 : Number(zeroErrMatch[1]);
      pushClaim({
        kind: 'error-count',
        rawText: trimmed,
        line: lineNum,
        subject: 'errors',
        expectedNumber: count,
      });
    }

    const skipMatch = /\b(\d+|zero)\s+skipped(?:\s+tests?)?\b/i.exec(trimmed);
    if (skipMatch) {
      const count = skipMatch[1].toLowerCase() === 'zero' ? 0 : Number(skipMatch[1]);
      pushClaim({
        kind: 'skipped-count',
        rawText: trimmed,
        line: lineNum,
        subject: 'skipped',
        expectedNumber: count,
      });
    }

    const covMatch = /(?:(\d+(?:\.\d+)?)%\s+(?:test\s+)?coverage|coverage(?:\s+of|:)?\s+(\d+(?:\.\d+)?)%)/i.exec(
      trimmed
    );
    if (covMatch) {
      const pct = Number(covMatch[1] ?? covMatch[2]);
      pushClaim({
        kind: 'coverage-pct',
        rawText: trimmed,
        line: lineNum,
        subject: 'coverage',
        expectedNumber: pct,
      });
    }
  }

  return claims;
}

function resolveFileMatch(index: RepoIndex, target: string): string | null {
  if (index.files.has(target)) return target;
  const suffix = `/${target}`;
  const matches = [...index.files].filter((f) => f === target || f.endsWith(suffix));
  return matches.length === 1 ? matches[0] : null;
}

function findMatchingCommand(receipt: VerificationReceipt, subject: string): CommandRecord | undefined {
  if (subject === '__any_test__') {
    return receipt.commands.find(
      (c) =>
        c.telemetry.passed !== null ||
        /\b(?:test|pytest|vitest|jest|mocha|unittest)\b/i.test(c.command)
    );
  }
  if (subject === '__typecheck__') {
    return receipt.commands.find(
      (c) => c.telemetry.runner === 'tsc' || /\b(?:typecheck|tsc|mypy|pyright)\b/i.test(c.command)
    );
  }
  if (subject === '__build__') {
    return receipt.commands.find((c) => /\b(?:build|tsc|compile)\b/i.test(c.command));
  }
  const reqNorm = normalizeCommand(subject).toLowerCase();
  const stripRun = (s: string) => s.replace(/^npm\s+run\s+/, 'npm ');
  return receipt.commands.find((c) => {
    const rec = c.normalizedCommand.toLowerCase();
    return rec === reqNorm || stripRun(rec) === stripRun(reqNorm);
  });
}

function checkReceiptState(
  receipt: VerificationReceipt | null,
  freshness: FreshnessReport | null
): { ok: true } | { ok: false; status: 'UNPROVEN' | 'TAMPERED' | 'STALE'; reason: string } {
  if (!receipt || !freshness) {
    return {
      ok: false,
      status: 'UNPROVEN',
      reason: 'No verification receipt found. Run `claimcheck run -- <commands>` first.',
    };
  }
  if (!freshness.validIntegrity || freshness.validHmac === false) {
    return {
      ok: false,
      status: 'TAMPERED',
      reason: 'Verification receipt failed integrity/HMAC verification.',
    };
  }
  if (!freshness.fresh) {
    const changed = [
      ...freshness.diff.modified,
      ...freshness.diff.added,
      ...freshness.diff.deleted,
    ];
    return {
      ok: false,
      status: 'STALE',
      reason: `Workspace changed after receipt was recorded (${changed.slice(0, 4).join(', ')}).`,
    };
  }
  return { ok: true };
}

/**
 * Fact-checks extracted claims against the live repository AST index and verification receipt.
 */
export function verifyClaims(
  claims: ExtractedClaim[],
  index: RepoIndex,
  receipt: VerificationReceipt | null,
  freshness: FreshnessReport | null
): ClaimVerification[] {
  const results: ClaimVerification[] = [];
  const hasActiveGitDiff =
    index.gitChangedFiles.available &&
    index.gitChangedFiles.added.size +
      index.gitChangedFiles.modified.size +
      index.gitChangedFiles.deleted.size >
      0;

  for (const claim of claims) {
    if (claim.kind === 'file-exists') {
      const resolved = resolveFileMatch(index, claim.subject);
      if (resolved) {
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `File exists at ${resolved}.`,
        });
      } else {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'high',
          evidence: `Cited file "${claim.subject}" does not exist in workspace.`,
          remediation: `Fix or remove the reference to "${claim.subject}".`,
        });
      }
      continue;
    }

    if (claim.kind === 'file-deleted') {
      const resolved = resolveFileMatch(index, claim.subject);
      if (!resolved) {
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `File "${claim.subject}" is absent from workspace.`,
        });
      } else {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'high',
          evidence: `Claimed "${claim.subject}" was deleted, but ${resolved} still exists.`,
          remediation: `Remove "${resolved}" or correct the summary claim.`,
        });
      }
      continue;
    }

    if (claim.kind === 'file-changed') {
      const resolved = resolveFileMatch(index, claim.subject);
      if (!resolved) {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'high',
          evidence: `Claimed ${claim.expectedVerb ?? 'changed'} file "${claim.subject}" does not exist.`,
          remediation: `Verify the exact path of "${claim.subject}".`,
        });
      } else if (
        hasActiveGitDiff &&
        !index.gitChangedFiles.added.has(resolved) &&
        !index.gitChangedFiles.modified.has(resolved)
      ) {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'medium',
          evidence: `File "${resolved}" exists, but was not added or modified in the active git diff.`,
          remediation: `Stage/modify "${resolved}" or remove the inaccurate change claim.`,
        });
      } else {
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `File "${resolved}" verified${hasActiveGitDiff ? ' in git diff' : ' on disk'}.`,
        });
      }
      continue;
    }

    if (claim.kind === 'symbol-exists') {
      const lookupName = claim.subject.includes('.')
        ? claim.subject.split('.').pop()!
        : claim.subject;
      const matches = index.symbolsByName.get(lookupName) ?? [];
      if (matches.length === 0) {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'high',
          evidence: `Symbol "${claim.subject}" was not found in TS/JS/Python AST index.`,
          remediation: `Update symbol name "${claim.subject}" to match the real implementation.`,
        });
        continue;
      }
      if (claim.contextFile) {
        const resolvedCtx = resolveFileMatch(index, claim.contextFile);
        const inCtx = resolvedCtx ? matches.filter((m) => m.file === resolvedCtx) : [];
        if (resolvedCtx && inCtx.length === 0) {
          const actualLocs = matches.slice(0, 3).map((m) => `${m.file}:${m.line}`).join(', ');
          results.push({
            claim,
            status: 'CONTRADICTED',
            severity: 'high',
            evidence: `Symbol "${claim.subject}" was not found in ${resolvedCtx} (found in ${actualLocs}).`,
            remediation: `Correct the file or symbol attribution on line ${claim.line}.`,
          });
          continue;
        }
        const target = inCtx[0] ?? matches[0];
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `Verified ${target.kind} "${target.name}" at ${target.file}:${target.line}.`,
        });
      } else {
        const target = matches[0];
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `Verified ${target.kind} "${target.name}" at ${target.file}:${target.line}.`,
        });
      }
      continue;
    }

    if (claim.kind === 'cli-flag') {
      const flagHits = index.flags.filter((f) => f.flag === claim.subject);
      if (flagHits.length > 0 || index.flags.length === 0) {
        results.push({
          claim,
          status: flagHits.length > 0 ? 'VERIFIED' : 'UNPROVEN',
          severity: 'low',
          evidence:
            flagHits.length > 0
              ? `Flag ${claim.subject} found at ${flagHits[0].file}:${flagHits[0].line}.`
              : `No CLI flag definitions indexed to verify ${claim.subject}.`,
        });
      } else {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'medium',
          evidence: `CLI flag "${claim.subject}" was not found in indexed source files.`,
          remediation: `Ensure CLI parses "${claim.subject}" or remove the claim.`,
        });
      }
      continue;
    }

    if (claim.kind === 'http-route') {
      const parts = claim.subject.split(' ');
      const method = parts.length === 2 ? parts[0] : null;
      const routePath = parts.length === 2 ? parts[1] : parts[0];
      const hit = index.routes.find(
        (r) => r.path === routePath && (!method || r.method === method)
      );
      if (hit) {
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `Route ${hit.method} ${hit.path} verified at ${hit.file}:${hit.line}.`,
        });
      } else {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'high',
          evidence: `Route "${claim.subject}" not found in indexed router definitions.`,
          remediation: `Verify the HTTP route path and method in source code.`,
        });
      }
      continue;
    }

    // Receipt-backed claims below: command-pass, test-count, error-count, skipped-count, coverage-pct
    const state = checkReceiptState(receipt, freshness);
    if (!state.ok) {
      results.push({
        claim,
        status: state.status,
        severity: state.status === 'TAMPERED' ? 'critical' : 'high',
        evidence: state.reason,
        remediation: 'Run `claimcheck run -- <commands>` after your final edit.',
      });
      continue;
    }

    const activeReceipt = receipt!;

    if (claim.kind === 'command-pass') {
      const cmd = findMatchingCommand(activeReceipt, claim.subject);
      if (!cmd) {
        results.push({
          claim,
          status: 'UNPROVEN',
          severity: 'high',
          evidence: `No receipt record found for "${claim.subject}".`,
          remediation: `Record the check with \`claimcheck run -- "${claim.subject}"\`.`,
        });
      } else if (cmd.exitCode !== 0) {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'critical',
          evidence: `Command "${cmd.command}" failed with exit code ${cmd.exitCode}.`,
          remediation: `Fix the failing check and re-run \`claimcheck run\`.`,
        });
      } else if (claim.subject === '__any_test__' && cmd.filterFlags.length > 0) {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'high',
          evidence: `Claimed all tests pass, but "${cmd.command}" used filter ${cmd.filterFlags.join(', ')}.`,
          remediation: 'Run the full unfiltered test suite.',
        });
      } else {
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `Command "${cmd.command}" exited 0 in ${cmd.durationMs}ms (fresh tree ${activeReceipt.manifest.treeDigest.slice(0, 10)}).`,
        });
      }
      continue;
    }

    if (claim.kind === 'test-count') {
      const testCmds = activeReceipt.commands.filter((c) => c.telemetry.passed !== null);
      if (testCmds.length === 0) {
        results.push({
          claim,
          status: 'UNPROVEN',
          severity: 'high',
          evidence: 'Receipt contains no parsed test runner telemetry to verify test counts.',
          remediation: 'Run a test command producing structured counts (node --test, vitest, jest, pytest, etc.).',
        });
        continue;
      }
      const actualPassed = testCmds.reduce((s, c) => s + (c.telemetry.passed ?? 0), 0);
      const actualFailed = testCmds.reduce((s, c) => s + (c.telemetry.failed ?? 0), 0);
      const actualSkipped = testCmds.reduce((s, c) => s + (c.telemetry.skipped ?? 0), 0);
      const expected = claim.expectedNumber ?? 0;

      if (actualFailed > 0 || actualPassed < expected || (claim.expectedTotal !== undefined && actualPassed !== claim.expectedTotal)) {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'critical',
          evidence: `Claimed ${expected}${claim.expectedTotal ? '/' + claim.expectedTotal : ''} passing tests, but receipt recorded ${actualPassed} passed, ${actualFailed} failed, ${actualSkipped} skipped.`,
          remediation: 'Update the test count claim or fix failing/missing tests.',
        });
      } else {
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `Telemetry confirmed ${actualPassed} passed, ${actualFailed} failed, ${actualSkipped} skipped.`,
        });
      }
      continue;
    }

    if (claim.kind === 'error-count') {
      const errorCmds = activeReceipt.commands.filter((c) => c.telemetry.errors !== null);
      const anyFailed = activeReceipt.commands.some((c) => c.exitCode !== 0);
      const totalErrors = errorCmds.reduce((s, c) => s + (c.telemetry.errors ?? 0), 0);
      const expected = claim.expectedNumber ?? 0;

      if (anyFailed || (errorCmds.length > 0 && totalErrors !== expected)) {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'critical',
          evidence: `Claimed ${expected} errors, but receipt recorded ${totalErrors} error(s) (non-zero exit: ${anyFailed}).`,
          remediation: 'Resolve all errors and re-run verification.',
        });
      } else if (errorCmds.length === 0) {
        results.push({
          claim,
          status: 'UNPROVEN',
          severity: 'medium',
          evidence: 'No error-reporting telemetry recorded to verify error count.',
        });
      } else {
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `Telemetry confirmed ${totalErrors} error(s) across ${errorCmds.length} command(s).`,
        });
      }
      continue;
    }

    if (claim.kind === 'skipped-count') {
      const testCmds = activeReceipt.commands.filter((c) => c.telemetry.skipped !== null);
      if (testCmds.length === 0) {
        results.push({
          claim,
          status: 'UNPROVEN',
          severity: 'medium',
          evidence: 'No test runner skipped count found in receipt.',
        });
        continue;
      }
      const totalSkipped = testCmds.reduce((s, c) => s + (c.telemetry.skipped ?? 0), 0);
      const expected = claim.expectedNumber ?? 0;
      if (totalSkipped > expected) {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'high',
          evidence: `Claimed ${expected} skipped tests, but receipt recorded ${totalSkipped} skipped.`,
          remediation: 'Enable skipped tests or update the summary accurately.',
        });
      } else {
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `Telemetry confirmed ${totalSkipped} skipped test(s).`,
        });
      }
      continue;
    }

    if (claim.kind === 'coverage-pct') {
      const covCmd = activeReceipt.commands.find((c) => c.telemetry.coveragePct !== null);
      if (!covCmd || covCmd.telemetry.coveragePct === null) {
        results.push({
          claim,
          status: 'UNPROVEN',
          severity: 'medium',
          evidence: 'No coverage percentage found in receipt command outputs.',
          remediation: 'Include coverage reporting in `claimcheck run`.',
        });
      } else if (covCmd.telemetry.coveragePct < (claim.expectedNumber ?? 0)) {
        results.push({
          claim,
          status: 'CONTRADICTED',
          severity: 'high',
          evidence: `Claimed ${claim.expectedNumber}% coverage, but recorded coverage is ${covCmd.telemetry.coveragePct}%.`,
        });
      } else {
        results.push({
          claim,
          status: 'VERIFIED',
          severity: 'low',
          evidence: `Telemetry confirmed ${covCmd.telemetry.coveragePct}% coverage.`,
        });
      }
    }
  }

  return results;
}
