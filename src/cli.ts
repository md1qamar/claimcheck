#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { extractClaims, verifyClaims } from './claims.js';
import { auditRepositoryDiff } from './diffAudit.js';
import {
  formatClaimSubject,
  formatFreshnessPretty,
  formatGateReport,
} from './formatters.js';
import { CLAIMCHECK_VERSION, loadConfig, runGate } from './gate.js';
import { buildRepoIndex } from './indexer.js';
import { toPosixPath } from './manifest.js';
import {
  DEFAULT_RECEIPT_REL_PATH,
  loadReceipt,
  runAndRecord,
  verifyReceipt,
} from './receipt.js';
import type { OutputFormat, Severity } from './types.js';

function printHelp(): void {
  console.log(`claimcheck v${CLAIMCHECK_VERSION} — Zero-LLM Proof-Carrying PR & Verification Receipt Gate

Usage:
  claimcheck <command> [options]

Commands:
  run [dir] -c "<cmd>" [-c "<cmd2>"] [-- <cmd>]   Execute checks & seal SHA-256 receipt
  verify-receipt [dir]                            Verify receipt integrity, freshness & policy
  check-claims [dir] --claims <file>              Fact-check Markdown claims against AST & receipt
  check-diff [dir]                                Audit git diff for test-weakening / gaming
  gate [dir]                                      Run complete receipt + claims + diff gate
  init [dir]                                      Create starter .claimcheck.json policy

Common Options:
  --receipt <path>        Receipt path (default: .claimcheck/receipt.json)
  --out <path>            Output receipt path for \`run\`
  --claims <file>         Markdown file containing PR / completion claims
  --text <markdown>       Inline claim text
  --stdin                 Read claim markdown from stdin
  --base <ref>            Git base ref for diff/change checks (e.g., origin/main)
  --staged                Audit staged git diff
  --diff-file <path>      Audit an explicit unified diff file
  --require <cmd>         Require recorded passing command (repeatable)
  --min-tests <n>         Require at least N passing tests in receipt
  --max-skipped <n>       Fail if skipped tests exceed N
  --max-age <seconds>     Fail if receipt is older than N seconds
  --min-score <0-100>     Minimum Proof Score for \`gate\` (default: 70)
  --fail-on <severity>    critical | high | medium | low | none (default: high)
  --strict                Equivalent to --fail-on medium --min-score 95
  --allow-unproven        Do not fail on UNPROVEN claims
  --hmac-key <secret>     Optional local HMAC-SHA256 signing/verification key
  --require-hmac          Require valid HMAC signature on receipt
  --format <fmt>          pretty | json | markdown | sarif (default: pretty)
  --no-color              Disable ANSI color output
  -h, --help              Show help
  -v, --version           Show version`);
}

interface ParsedArgs {
  command: string;
  positional: string[];
  cmds: string[];
  requires: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const dashIdx = argv.indexOf('--');
  const mainArgs = dashIdx >= 0 ? argv.slice(0, dashIdx) : argv;
  const tailTokens = dashIdx >= 0 ? argv.slice(dashIdx + 1) : [];

  const cmds: string[] = [];
  if (tailTokens.length > 0) {
    let bucket: string[] = [];
    for (const tok of tailTokens) {
      if (tok === '--') {
        if (bucket.length > 0) {
          cmds.push(bucket.join(' '));
          bucket = [];
        }
      } else {
        bucket.push(tok);
      }
    }
    if (bucket.length > 0) {
      cmds.push(bucket.join(' '));
    }
  }

  const requires: string[] = [];
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < mainArgs.length; i++) {
    const arg = mainArgs[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '-v' || arg === '--version') {
      flags.version = true;
    } else if (arg === '--no-color') {
      flags.noColor = true;
    } else if (arg === '--staged' || arg === '--stdin' || arg === '--strict' || arg === '--allow-unproven' || arg === '--require-hmac' || arg === '--allow-side-effects' || arg === '--force') {
      flags[arg.slice(2)] = true;
    } else if (arg === '-c' || arg === '--cmd') {
      const val = mainArgs[++i];
      if (!val) throw new Error(`Missing value after ${arg}`);
      cmds.push(val);
    } else if (arg === '--require') {
      const val = mainArgs[++i];
      if (!val) throw new Error('Missing value after --require');
      requires.push(val);
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = mainArgs[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new Error(`Missing value after --${key}`);
        }
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }

  const command = positional.shift() ?? '';
  return { command, positional, cmds, requires, flags };
}

function parseNumberFlag(val: string | boolean | undefined, name: string): number | undefined {
  if (val === undefined || typeof val === 'boolean') return undefined;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid numeric value for --${name}: ${val}`);
  }
  return num;
}

function getStringFlag(val: string | boolean | undefined): string | undefined {
  return typeof val === 'string' ? val : undefined;
}

function getFormat(flags: Record<string, string | boolean>): OutputFormat {
  const fmt = getStringFlag(flags.format) ?? 'pretty';
  if (fmt === 'pretty' || fmt === 'json' || fmt === 'markdown' || fmt === 'sarif') {
    return fmt;
  }
  throw new Error(`Unsupported --format "${fmt}". Expected pretty | json | markdown | sarif.`);
}

export function runCli(argv: string[]): number {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  if (parsed.flags.version) {
    console.log(CLAIMCHECK_VERSION);
    return 0;
  }
  if (parsed.flags.help || !parsed.command) {
    printHelp();
    return parsed.command ? 0 : 0;
  }

  const targetDir = path.resolve(parsed.positional[0] ?? '.');
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    console.error(`Directory does not exist: ${targetDir}`);
    return 2;
  }

  const useColor = !parsed.flags.noColor && Boolean(process.stdout.isTTY);
  const format = getFormat(parsed.flags);
  const hmacKey = getStringFlag(parsed.flags['hmac-key']) ?? process.env.CLAIMCHECK_HMAC_KEY;

  if (parsed.command === 'init') {
    const cfgPath = path.join(targetDir, '.claimcheck.json');
    if (fs.existsSync(cfgPath) && !parsed.flags.force) {
      console.error(`.claimcheck.json already exists (pass --force to overwrite).`);
      return 1;
    }
    const starter = {
      receiptPath: DEFAULT_RECEIPT_REL_PATH,
      requiredCommands: ['npm run typecheck', 'npm test'],
      minTests: 1,
      maxSkipped: 0,
      minScore: 80,
      failOn: 'high',
    };
    fs.writeFileSync(cfgPath, JSON.stringify(starter, null, 2) + '\n', 'utf8');
    console.log(`Created ${cfgPath}`);
    return 0;
  }

  if (parsed.command === 'run') {
    if (parsed.cmds.length === 0) {
      console.error('Error: `run` requires at least one command via `-c "<cmd>"` or `-- <cmd>`.');
      return 2;
    }
    const outPath = getStringFlag(parsed.flags.out) ?? getStringFlag(parsed.flags.receipt);
    const timeoutMs = parseNumberFlag(parsed.flags['timeout-ms'], 'timeout-ms');
    const result = runAndRecord(targetDir, parsed.cmds, {
      outPath,
      hmacKey,
      timeoutMs,
      allowSideEffects: Boolean(parsed.flags['allow-side-effects']),
    });

    if (format === 'json') {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const icon = result.allPassed ? 'PASS' : 'FAIL';
      console.log(
        `claimcheck run :: ${icon} (${result.receipt.commands.length} command(s) recorded)`
      );
      console.log(`Receipt: ${result.receiptPath}`);
      console.log(`Tree SHA-256: ${result.receipt.manifest.treeDigest}`);
      console.log(`Receipt Hash: ${result.receipt.receiptHash}`);
      for (const cmd of result.receipt.commands) {
        const tel =
          cmd.telemetry.passed !== null
            ? ` [passed=${cmd.telemetry.passed}, failed=${cmd.telemetry.failed}, skipped=${cmd.telemetry.skipped}]`
            : '';
        console.log(
          `  - [${cmd.exitCode === 0 ? 'OK' : `EXIT ${cmd.exitCode}`}] ${cmd.command} (${cmd.durationMs}ms)${tel}`
        );
      }
      if (result.mutatedDuringRun.length > 0) {
        console.log(
          `Warning: ${result.mutatedDuringRun.length} file(s) changed during run: ${result.mutatedDuringRun.join(', ')}`
        );
      }
    }
    return result.allPassed ? 0 : 1;
  }

  if (parsed.command === 'verify-receipt') {
    const config = loadConfig(targetDir);
    const receiptPath = path.resolve(
      targetDir,
      getStringFlag(parsed.flags.receipt) ?? config.receiptPath ?? DEFAULT_RECEIPT_REL_PATH
    );
    if (!fs.existsSync(receiptPath)) {
      console.error(`Receipt not found: ${receiptPath}`);
      return 1;
    }
    const receipt = loadReceipt(receiptPath);
    const freshness = verifyReceipt(
      targetDir,
      receipt,
      {
        requiredCommands:
          parsed.requires.length > 0 ? parsed.requires : config.requiredCommands,
        minTests: parseNumberFlag(parsed.flags['min-tests'], 'min-tests') ?? config.minTests,
        maxSkipped: parseNumberFlag(parsed.flags['max-skipped'], 'max-skipped') ?? config.maxSkipped,
        maxAgeSeconds: parseNumberFlag(parsed.flags['max-age'], 'max-age') ?? config.maxAgeSeconds,
        hmacKey,
        requireHmac: Boolean(parsed.flags['require-hmac']),
      },
      {
        extraIgnore: config.ignore,
        receiptRelPath: toPosixPath(path.relative(targetDir, receiptPath)),
      }
    );

    if (format === 'json') {
      console.log(JSON.stringify(freshness, null, 2));
    } else {
      console.log(formatFreshnessPretty(freshness, receiptPath, useColor));
    }
    return freshness.validIntegrity &&
      freshness.fresh &&
      freshness.validHmac !== false &&
      freshness.violations.length === 0
      ? 0
      : 1;
  }

  if (parsed.command === 'check-diff') {
    const diffReport = auditRepositoryDiff(targetDir, {
      baseRef: getStringFlag(parsed.flags.base),
      staged: Boolean(parsed.flags.staged),
      diffFile: getStringFlag(parsed.flags['diff-file']),
    });
    if (format === 'json') {
      console.log(JSON.stringify(diffReport, null, 2));
    } else {
      console.log(
        `claimcheck check-diff :: ${diffReport.findings.length === 0 ? 'CLEAN' : 'ISSUES FOUND'}`
      );
      console.log(
        `Files: ${diffReport.filesAnalyzed} | Test files: ${diffReport.testFilesModified} | Assertions: +${diffReport.assertionsAdded}/-${diffReport.assertionsRemoved}`
      );
      for (const f of diffReport.findings) {
        console.log(`  [${f.severity.toUpperCase()}] ${f.code} ${f.file}:${f.line} — ${f.message}`);
      }
    }
    const hasBlocking = diffReport.findings.some(
      (f) => f.severity === 'critical' || f.severity === 'high'
    );
    return hasBlocking ? 1 : 0;
  }

  if (parsed.command === 'check-claims' || parsed.command === 'gate') {
    let claimsText = getStringFlag(parsed.flags.text);
    const claimsFile = getStringFlag(parsed.flags.claims);
    if (!claimsText && parsed.flags.stdin) {
      claimsText = fs.readFileSync(0, 'utf8');
    }

    if (parsed.command === 'check-claims' && !claimsText && !claimsFile) {
      console.error('Error: `check-claims` requires `--claims <file>`, `--text "<md>"`, or `--stdin`.');
      return 2;
    }

    if (parsed.command === 'check-claims') {
      const resolvedText = claimsText ?? fs.readFileSync(path.resolve(targetDir, claimsFile!), 'utf8');
      const config = loadConfig(targetDir);
      const receiptPath = path.resolve(
        targetDir,
        getStringFlag(parsed.flags.receipt) ?? config.receiptPath ?? DEFAULT_RECEIPT_REL_PATH
      );
      const receipt = fs.existsSync(receiptPath) ? loadReceipt(receiptPath) : null;
      const freshness = receipt
        ? verifyReceipt(
            targetDir,
            receipt,
            { hmacKey, requireHmac: Boolean(parsed.flags['require-hmac']) },
            {
              extraIgnore: config.ignore,
              receiptRelPath: toPosixPath(path.relative(targetDir, receiptPath)),
            }
          )
        : null;
      const index = buildRepoIndex(targetDir, {
        baseRef: getStringFlag(parsed.flags.base),
        extraIgnore: config.ignore,
      });
      const extracted = extractClaims(resolvedText);
      const verified = verifyClaims(extracted, index, receipt, freshness);

      if (format === 'json') {
        console.log(JSON.stringify({ claims: verified }, null, 2));
      } else {
        console.log(`claimcheck check-claims :: ${verified.length} claim(s) evaluated`);
        for (const cv of verified) {
          console.log(
            `  [${cv.status}] ${cv.claim.id} (line ${cv.claim.line}, ${cv.claim.kind}): ${formatClaimSubject(cv.claim.subject)} — ${cv.evidence}`
          );
        }
      }
      const allowUnproven = Boolean(parsed.flags['allow-unproven']);
      const failed = verified.some(
        (c) =>
          c.status === 'CONTRADICTED' ||
          c.status === 'TAMPERED' ||
          c.status === 'STALE' ||
          (!allowUnproven && c.status === 'UNPROVEN')
      );
      return failed ? 1 : 0;
    }

    const strict = Boolean(parsed.flags.strict);
    const failOnFlag = getStringFlag(parsed.flags['fail-on']) as Severity | 'none' | undefined;
    const report = runGate(targetDir, {
      receiptPath: getStringFlag(parsed.flags.receipt),
      claimsText,
      claimsFile,
      baseRef: getStringFlag(parsed.flags.base),
      staged: Boolean(parsed.flags.staged),
      diffFile: getStringFlag(parsed.flags['diff-file']),
      hmacKey,
      requireHmac: Boolean(parsed.flags['require-hmac']),
      requiredCommands: parsed.requires.length > 0 ? parsed.requires : undefined,
      minTests: parseNumberFlag(parsed.flags['min-tests'], 'min-tests'),
      maxSkipped: parseNumberFlag(parsed.flags['max-skipped'], 'max-skipped'),
      maxAgeSeconds: parseNumberFlag(parsed.flags['max-age'], 'max-age'),
      minScore:
        parseNumberFlag(parsed.flags['min-score'], 'min-score') ?? (strict ? 95 : undefined),
      failOn: failOnFlag ?? (strict ? 'medium' : undefined),
      allowUnproven: Boolean(parsed.flags['allow-unproven']),
    });

    console.log(formatGateReport(report, format, useColor));
    return report.verdict === 'FAIL' ? 1 : 0;
  }

  console.error(`Unknown command: ${parsed.command}`);
  printHelp();
  return 2;
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('cli.js') || process.argv[1].endsWith('cli.ts'));
if (isDirectRun) {
  process.exit(runCli(process.argv.slice(2)));
}
