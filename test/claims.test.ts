import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  buildRepoIndex,
  extractClaims,
  runAndRecord,
  verifyClaims,
  verifyReceipt,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'claimcheck-claims-'): string {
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

describe('AST indexing & claim verification', () => {
  it('indexes TS and Python symbols, routes, and CLI flags and verifies accurate vs hallucinated claims', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'py'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'src', 'auth.ts'),
      [
        'export interface TokenPayload { sub: string; }',
        'export class AuthService {',
        '  verifyToken(token: string): boolean { return token.length > 0; }',
        '}',
        'export const hashSecret = (s: string): string => s;',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(dir, 'src', 'server.ts'),
      [
        'const app = { post: (_p: string, _h: unknown) => {} };',
        "app.post('/api/v1/verify', () => {});",
        "const flag = '--strict';",
        'void flag;',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(dir, 'py', 'worker.py'),
      [
        'class JobRunner:',
        '    def dispatch_job(self, job_id):',
        '        return job_id',
        '',
        'def parse_manifest(raw):',
        '    return raw',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(dir, 'sample.test.mjs'),
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('one', () => assert.equal(1, 1));\ntest('two', () => assert.equal(2, 2));\n",
      'utf8'
    );

    const runRes = runAndRecord(dir, ['node --test sample.test.mjs']);
    const freshness = verifyReceipt(dir, runRes.receipt);
    const index = buildRepoIndex(dir);

    const prMarkdown = [
      '# Summary',
      '- Added `AuthService` and `verifyToken()` in `src/auth.ts`.',
      '- Added `dispatch_job()` in `py/worker.py` and route `POST /api/v1/verify`.',
      '- Supported `--strict` CLI flag.',
      '- `node --test sample.test.mjs` passes (2/2 tests passed, 0 skipped).',
      '- Hallucinated: updated `src/missing.ts`, called `nonExistentHelper()` in `src/auth.ts`, and 10 tests passed.',
      '```ts',
      '// Fenced code block should be ignored: `fakeExampleFile.ts` `ghostFn()`',
      '```',
    ].join('\n');

    const extracted = extractClaims(prMarkdown);
    assert.ok(!extracted.some((c) => c.subject.includes('fakeExampleFile')));

    const verified = verifyClaims(extracted, index, runRes.receipt, freshness);
    const bySubject = (subj: string) => verified.find((v) => v.claim.subject === subj);

    assert.equal(bySubject('AuthService')?.status, 'VERIFIED');
    assert.equal(bySubject('verifyToken')?.status, 'VERIFIED');
    assert.equal(bySubject('dispatch_job')?.status, 'VERIFIED');
    assert.equal(bySubject('POST /api/v1/verify')?.status, 'VERIFIED');
    assert.equal(bySubject('--strict')?.status, 'VERIFIED');
    assert.equal(bySubject('node --test sample.test.mjs')?.status, 'VERIFIED');
    assert.equal(bySubject('skipped')?.status, 'VERIFIED');

    assert.equal(bySubject('src/missing.ts')?.status, 'CONTRADICTED');
    assert.equal(bySubject('nonExistentHelper')?.status, 'CONTRADICTED');

    const testCountClaims = verified.filter((v) => v.claim.kind === 'test-count');
    assert.equal(testCountClaims[0]?.status, 'VERIFIED'); // 2/2 tests passed
    assert.equal(testCountClaims[1]?.status, 'CONTRADICTED'); // 10 tests passed
  });

  it('catches wrong-file symbol attribution and stale/unproven git diff file-changed claims', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function alphaFn() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export function betaFn() { return 2; }\n');

    execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'tester'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

    // Modify ONLY src/a.ts
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function alphaFn() { return 42; }\n');

    const index = buildRepoIndex(dir);
    const claims = extractClaims(
      [
        '- Modified `src/a.ts` (`alphaFn()`).',
        '- Modified `src/b.ts` and moved `alphaFn()` into `src/b.ts`.',
        '- All tests pass.',
      ].join('\n')
    );

    const results = verifyClaims(claims, index, null, null);
    const aChange = results.find(
      (r) => r.claim.kind === 'file-changed' && r.claim.subject === 'src/a.ts'
    );
    const bChange = results.find(
      (r) => r.claim.kind === 'file-changed' && r.claim.subject === 'src/b.ts'
    );
    const wrongAttr = results.find(
      (r) => r.claim.kind === 'symbol-exists' && r.claim.subject === 'alphaFn' && r.claim.contextFile === 'src/b.ts'
    );
    const testClaim = results.find((r) => r.claim.kind === 'command-pass');

    assert.equal(aChange?.status, 'VERIFIED');
    assert.equal(bChange?.status, 'CONTRADICTED');
    assert.equal(wrongAttr?.status, 'CONTRADICTED');
    assert.equal(testClaim?.status, 'UNPROVEN');
  });
});
