import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  loadReceipt,
  parseCommandTelemetry,
  runAndRecord,
  verifyReceipt,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'claimcheck-receipt-'): string {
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

describe('telemetry parsing', () => {
  it('parses node --test output counts', () => {
    const out = [
      '✔ passes basic math (1.2ms)',
      'ℹ tests 14',
      'ℹ suites 3',
      'ℹ pass 14',
      'ℹ fail 0',
      'ℹ skipped 0',
      'ℹ todo 0',
    ].join('\n');
    const tel = parseCommandTelemetry('node --test', out, '', 0);
    assert.equal(tel.runner, 'node-test');
    assert.equal(tel.passed, 14);
    assert.equal(tel.failed, 0);
    assert.equal(tel.skipped, 0);
    assert.equal(tel.total, 14);
    assert.equal(tel.testFiles, 3);
  });

  it('parses vitest, pytest, unittest, cargo, go, and tsc outputs', () => {
    const vitest = parseCommandTelemetry(
      'npx vitest run',
      'Test Files  4 passed (4)\nTests  22 passed | 1 skipped (23)\nAll files | 91.5 |',
      '',
      0
    );
    assert.equal(vitest.runner, 'vitest');
    assert.equal(vitest.passed, 22);
    assert.equal(vitest.skipped, 1);
    assert.equal(vitest.coveragePct, 91.5);

    const pytest = parseCommandTelemetry(
      'pytest',
      '=== 18 passed, 2 skipped, 1 warnings in 0.44s ===',
      '',
      0
    );
    assert.equal(pytest.runner, 'pytest');
    assert.equal(pytest.passed, 18);
    assert.equal(pytest.skipped, 2);
    assert.equal(pytest.warnings, 1);

    const unittest = parseCommandTelemetry(
      'python -m unittest',
      '',
      'Ran 9 tests in 0.012s\n\nOK (skipped=1)',
      0
    );
    assert.equal(unittest.runner, 'unittest');
    assert.equal(unittest.total, 9);
    assert.equal(unittest.skipped, 1);
    assert.equal(unittest.passed, 8);

    const cargo = parseCommandTelemetry(
      'cargo test',
      'test result: ok. 11 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out',
      '',
      0
    );
    assert.equal(cargo.runner, 'cargo-test');
    assert.equal(cargo.passed, 11);
    assert.equal(cargo.skipped, 1);

    const go = parseCommandTelemetry(
      'go test ./...',
      '--- PASS: TestAdd (0.00s)\n--- SKIP: TestSlow (0.00s)\nok  example.com/pkg 0.01s',
      '',
      0
    );
    assert.equal(go.runner, 'go-test');
    assert.equal(go.passed, 1);
    assert.equal(go.skipped, 1);

    const tsc = parseCommandTelemetry(
      'npm run typecheck',
      'src/a.ts(3,5): error TS2322: Type string is not assignable.\nFound 1 error in the same file.',
      '',
      2
    );
    assert.equal(tsc.runner, 'tsc');
    assert.equal(tsc.errors, 1);
  });
});

describe('receipt recording and freshness verification', () => {
  it('seals a valid receipt and detects post-run file mutations as stale', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'math.mjs'),
      'export function add(a, b) { return a + b; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'math.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from './src/math.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
      'utf8'
    );

    const runRes = runAndRecord(dir, ['node --test math.test.mjs']);
    assert.equal(runRes.allPassed, true);
    assert.equal(runRes.receipt.commands[0].telemetry.passed, 1);

    const freshReport = verifyReceipt(dir, runRes.receipt, {
      requiredCommands: ['node --test math.test.mjs'],
      minTests: 1,
      maxSkipped: 0,
    });
    assert.equal(freshReport.validIntegrity, true);
    assert.equal(freshReport.fresh, true);
    assert.equal(freshReport.violations.length, 0);

    // Mutate file AFTER tests ran -> receipt must turn STALE
    fs.writeFileSync(
      path.join(dir, 'src', 'math.mjs'),
      'export function add(a, b) { return a - b; }\n',
      'utf8'
    );
    const staleReport = verifyReceipt(dir, runRes.receipt);
    assert.equal(staleReport.validIntegrity, true);
    assert.equal(staleReport.fresh, false);
    assert.deepEqual(staleReport.diff.modified, ['src/math.mjs']);
    assert.ok(staleReport.violations.some((v) => v.code === 'RECEIPT_STALE'));
  });

  it('detects manual tampering and verifies optional HMAC signatures', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'ok.mjs'), 'console.log("ℹ tests 3\\nℹ pass 3\\nℹ fail 0");\n');

    const secret = 'local-test-hmac-key-2026';
    const runRes = runAndRecord(dir, ['node ok.mjs'], { hmacKey: secret });

    const validHmac = verifyReceipt(dir, runRes.receipt, { hmacKey: secret });
    assert.equal(validHmac.validIntegrity, true);
    assert.equal(validHmac.validHmac, true);

    const wrongHmac = verifyReceipt(dir, runRes.receipt, { hmacKey: 'wrong-key' });
    assert.equal(wrongHmac.validHmac, false);
    assert.ok(wrongHmac.violations.some((v) => v.code === 'HMAC_INVALID'));

    // Tamper with receipt on disk
    const loaded = loadReceipt(runRes.receiptPath);
    loaded.commands[0].telemetry.passed = 999;
    const tampered = verifyReceipt(dir, loaded, { hmacKey: secret });
    assert.equal(tampered.validIntegrity, false);
    assert.ok(tampered.violations.some((v) => v.code === 'RECEIPT_TAMPERED'));
  });

  it('flags filtered test runs and missing required commands', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'sample.test.mjs'),
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('only one', () => assert.equal(1, 1));\n"
    );

    const res = runAndRecord(dir, ['node --test --test-name-pattern=only sample.test.mjs']);
    const report = verifyReceipt(dir, res.receipt, {
      requiredCommands: ['npm run typecheck'],
      minTests: 5,
    });
    const codes = new Set(report.violations.map((v) => v.code));
    assert.ok(codes.has('FILTERED_TEST_RUN'));
    assert.ok(codes.has('REQUIRED_COMMAND_MISSING'));
    assert.ok(codes.has('MIN_TESTS_NOT_MET'));
  });
});
