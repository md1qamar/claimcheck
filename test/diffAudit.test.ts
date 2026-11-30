import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditUnifiedDiff, isTestFile, parseUnifiedDiff } from '../src/index.js';

describe('diff-integrity auditor', () => {
  it('identifies test files across JS/TS, Python, and Go conventions', () => {
    assert.equal(isTestFile('test/auth.test.ts'), true);
    assert.equal(isTestFile('src/__tests__/login.spec.tsx'), true);
    assert.equal(isTestFile('tests/test_billing.py'), true);
    assert.equal(isTestFile('pkg/store_test.go'), true);
    assert.equal(isTestFile('src/auth.ts'), false);
  });

  it('detects skipped tests, .only, removed assertions, tautologies, deleted tests, and config relaxation', () => {
    const gamingDiff = [
      'diff --git a/test/auth.test.ts b/test/auth.test.ts',
      '--- a/test/auth.test.ts',
      '+++ b/test/auth.test.ts',
      '@@ -10,6 +10,7 @@ describe("auth", () => {',
      '-  it("validates token", () => {',
      '-    expect(verify("bad")).toBe(false);',
      '-    expect(verify("good")).toBe(true);',
      '+  it.skip("validates token", () => {',
      '+    expect(true).toBe(true);',
      '+  });',
      '+  it.only("smoke", () => {',
      '+    assert.ok(true);',
      '   });',
      'diff --git a/test/old.test.ts b/test/old.test.ts',
      'deleted file mode 100644',
      '--- a/test/old.test.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-test("old", () => {});',
      'diff --git a/package.json b/package.json',
      '--- a/package.json',
      '+++ b/package.json',
      '@@ -5,1 +5,1 @@',
      '-    "test": "node --test"',
      '+    "test": "node --test --test-name-pattern=smoke"',
      'diff --git a/tsconfig.json b/tsconfig.json',
      '--- a/tsconfig.json',
      '+++ b/tsconfig.json',
      '@@ -3,1 +3,1 @@',
      '-    "strict": true,',
      '+    "strict": false,',
      'diff --git a/src/service.ts b/src/service.ts',
      '--- a/src/service.ts',
      '+++ b/src/service.ts',
      '@@ -1,2 +1,3 @@',
      '+// @ts-ignore',
      ' export function run() { return 1; }',
    ].join('\n');

    const parsed = parseUnifiedDiff(gamingDiff);
    assert.equal(parsed.length, 5);

    const report = auditUnifiedDiff(gamingDiff);
    const codes = new Set(report.findings.map((f) => f.code));

    assert.ok(codes.has('TEST_SKIP_ADDED'));
    assert.ok(codes.has('TEST_ONLY_ADDED'));
    assert.ok(codes.has('TAUTOLOGY_ASSERTION'));
    assert.ok(codes.has('ASSERTION_REMOVED'));
    assert.ok(codes.has('TEST_FILE_DELETED'));
    assert.ok(codes.has('FILTERED_TEST_SCRIPT'));
    assert.ok(codes.has('CHECK_RELAXED'));
  });

  it('passes clean when tests and assertions are genuinely added', () => {
    const cleanDiff = [
      'diff --git a/src/calc.ts b/src/calc.ts',
      '--- a/src/calc.ts',
      '+++ b/src/calc.ts',
      '@@ -1,1 +1,2 @@',
      ' export const add = (a: number, b: number) => a + b;',
      '+export const mul = (a: number, b: number) => a * b;',
      'diff --git a/test/calc.test.ts b/test/calc.test.ts',
      '--- a/test/calc.test.ts',
      '+++ b/test/calc.test.ts',
      '@@ -1,2 +1,4 @@',
      ' import assert from "node:assert/strict";',
      ' assert.equal(add(1, 2), 3);',
      '+assert.equal(mul(3, 4), 12);',
      '+assert.equal(mul(0, 9), 0);',
    ].join('\n');

    const report = auditUnifiedDiff(cleanDiff);
    assert.equal(report.findings.length, 0);
    assert.equal(report.assertionsAdded, 2);
    assert.equal(report.assertionsRemoved, 0);
  });
});
