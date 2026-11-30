import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  formatGateReport,
  runAndRecord,
  runGate,
} from '../src/index.js';
import { runCli } from '../src/cli.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'claimcheck-gate-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('end-to-end gate and CLI', () => {
  it('evaluates a verified PR as PASS (100/100) and renders json, markdown, and sarif outputs', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'billing.ts'),
      'export function computeFee(cents: number): number { return Math.round(cents * 0.03); }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'test', 'billing.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('fee', () => assert.equal(3, 3));\n",
      'utf8'
    );

    runAndRecord(dir, ['node --test test/billing.test.mjs']);

    const prText = [
      '- Added `computeFee()` in `src/billing.ts`.',
      '- `node --test test/billing.test.mjs` passes (1/1 tests passed, 0 skipped).',
    ].join('\n');

    const report = runGate(dir, {
      claimsText: prText,
      requiredCommands: ['node --test test/billing.test.mjs'],
      minTests: 1,
      maxSkipped: 0,
    });

    assert.equal(report.verdict, 'PASS');
    assert.equal(report.score, 100);
    assert.equal(report.claimsSummary.total, 6);
    assert.equal(report.claimsSummary.verified, 6);
    assert.equal(report.failReasons.length, 0);

    const md = formatGateReport(report, 'markdown', false);
    assert.ok(md.includes('**PASS** (100/100)'));
    assert.ok(md.includes('Claim Proof Matrix'));

    const sarif = JSON.parse(formatGateReport(report, 'sarif', false)) as {
      version: string;
      runs: Array<{ tool: { driver: { name: string } }; results: unknown[] }>;
    };
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].tool.driver.name, 'claimcheck');
    assert.equal(sarif.runs[0].results.length, 0);
  });

  it('rejects a PR when code changes after verification or claims are fabricated', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export function boot() { return 1; }\n');
    fs.writeFileSync(
      path.join(dir, 'app.test.mjs'),
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('boot', () => assert.equal(1, 1));\n"
    );

    runAndRecord(dir, ['node --test app.test.mjs']);
    // Post-test edit makes receipt STALE
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export function boot() { return 2; }\n');

    const report = runGate(dir, {
      claimsText: '- Updated `src/app.ts` (`ghostFn()`). All tests pass.',
    });

    assert.equal(report.verdict, 'FAIL');
    assert.ok(report.score < 70);
    assert.ok(report.claimsSummary.stale >= 1);
    assert.ok(report.claimsSummary.contradicted >= 1);

    const sarif = JSON.parse(formatGateReport(report, 'sarif', false)) as {
      runs: Array<{ results: Array<{ ruleId: string }> }>;
    };
    assert.ok(sarif.runs[0].results.some((r) => r.ruleId === 'RECEIPT_STALE'));
  });

  it('executes CLI subcommands init, run, verify-receipt, check-claims, check-diff, and gate', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'core.ts'), 'export function ping() { return "pong"; }\n');
    fs.writeFileSync(
      path.join(dir, 'core.test.mjs'),
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ping', () => assert.equal('pong', 'pong'));\n"
    );
    fs.writeFileSync(
      path.join(dir, 'PR.md'),
      '- Implemented `ping()` in `src/core.ts`.\n- `node --test core.test.mjs` passes (1 tests passed).\n'
    );

    assert.equal(runCli(['init', dir]), 0);
    assert.ok(fs.existsSync(path.join(dir, '.claimcheck.json')));

    assert.equal(runCli(['run', dir, '-c', 'node --test core.test.mjs']), 0);
    assert.equal(
      runCli(['verify-receipt', dir, '--require', 'node --test core.test.mjs', '--min-tests', '1']),
      0
    );
    assert.equal(runCli(['check-claims', dir, '--claims', 'PR.md']), 0);
    assert.equal(runCli(['check-diff', dir]), 0);

    // Override config requiredCommands via CLI --require so single recorded command satisfies gate
    assert.equal(
      runCli([
        'gate',
        dir,
        '--claims',
        'PR.md',
        '--require',
        'node --test core.test.mjs',
        '--no-color',
      ]),
      0
    );

    // Also test compiled bin invocation directly via Node child process
    const cliDist = path.resolve('dist/cli.js');
    const stdout = execFileSync(
      process.execPath,
      [cliDist, 'gate', dir, '--claims', 'PR.md', '--require', 'node --test core.test.mjs', '--format', 'json'],
      { encoding: 'utf8' }
    );
    const jsonOut = JSON.parse(stdout) as { verdict: string; score: number };
    assert.equal(jsonOut.verdict, 'PASS');
    assert.equal(jsonOut.score, 100);
  });
});
