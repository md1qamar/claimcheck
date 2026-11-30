# claimcheck

**Zero-LLM proof-carrying PR gate for AI coding agents: hash-bound execution receipts, stale-run detection, AST claim fact-checking, and test-integrity diff auditing.**

100% local execution. Zero paid APIs or cloud dependencies. Backed by the TypeScript Compiler AST, a Python structural parser, SHA-256 workspace tree digests, and unified diff analysis.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Agent Skills Standard](https://img.shields.io/badge/Agent_Skills-SKILL.md-black.svg)](./SKILL.md)
[![SARIF 2.1.0](https://img.shields.io/badge/SARIF-2.1.0-38bdf8.svg)](#output-formats)

---

## Why claimcheck?

AI coding agents frequently open pull requests or declare tasks complete with confident claims that break down under inspection:

1. **Stale test evidence** — an agent runs `npm test`, then makes "one quick edit" afterward and ships the old passing output.
2. **Hallucinated files, symbols, flags, or routes** — a PR summary cites `` `verifyToken()` `` in `` `src/auth.ts` ``, a CLI flag `--strict`, or an endpoint `POST /api/v1/verify` that does not exist or lives in a different file.
3. **Unbacked or inflated counts** — a report claims *"all 24 tests pass, 0 errors"* without matching test-runner telemetry.
4. **Silent test weakening** — a diff hides failing checks by adding `.skip` / `.only`, deleting assertions, replacing checks with tautologies (`expect(true).toBe(true)`), adding `--grep` / `-k` filters, or relaxing `"strict": false`.

`claimcheck` closes this trust gap deterministically without asking an LLM to grade another LLM.

---

## Quick Start

```bash
git clone https://github.com/md1qamar/claimcheck.git
cd claimcheck
npm install
npm run build
```

### 1. Execute checks and seal a hash-bound receipt

```bash
node dist/cli.js run -c "npm run typecheck" -c "npm test"
```

Verified output on this repository:

```text
claimcheck run :: PASS (2 command(s) recorded)
Receipt: .claimcheck/receipt.json
Tree SHA-256: 8e637dc78c69bdbbff84be3074317183d7adf1e535705fd6213f87a6652ba483
Receipt Hash: dca69f454b5f6f9beb906bbc92bedee512e6086a58437172dbf393bf3ba5d69f
  - [OK] npm run typecheck (4976ms)
  - [OK] npm test (18210ms) [passed=13, failed=0, skipped=0]
```

### 2. Run the proof-carrying PR gate

```bash
node dist/cli.js gate \
  --text 'Implemented `runAndRecord()` in `src/receipt.ts` and `verifyClaims()` in `src/claims.ts`. `npm run typecheck` passes with 0 errors and `npm test` passes (13/13 tests passed, 0 skipped).' \
  --require "npm run typecheck" \
  --require "npm test" \
  --no-color
```

Verified output:

```text
claimcheck v0.1.0 :: PASS (Proof Score 100/100)
Score breakdown: base=100, receipt=-0, claims=-0, diff=-0
Receipt: .claimcheck/receipt.json [FRESH & INTACT, age=1s, treeMatch=true]
Claims: 10 checked (10 verified, 0 contradicted, 0 stale, 0 unproven, 0 tampered)
  [VERIFIED] C-001 (line 1, file-exists): src/receipt.ts
    evidence: File exists at src/receipt.ts.
  [VERIFIED] C-002 (line 1, file-exists): src/claims.ts
    evidence: File exists at src/claims.ts.
  [VERIFIED] C-003 (line 1, command-pass): npm run typecheck
    evidence: Command "npm run typecheck" exited 0 in 4976ms (fresh tree 8e637dc78c).
  [VERIFIED] C-004 (line 1, command-pass): npm test
    evidence: Command "npm test" exited 0 in 18210ms (fresh tree 8e637dc78c).
  [VERIFIED] C-005 (line 1, symbol-exists): runAndRecord
    evidence: Verified function "runAndRecord" at src/receipt.ts:83.
  [VERIFIED] C-006 (line 1, symbol-exists): verifyClaims
    evidence: Verified function "verifyClaims" at src/claims.ts:398.
  [VERIFIED] C-007 (line 1, command-pass): test suite
    evidence: Command "npm test" exited 0 in 18210ms (fresh tree 8e637dc78c).
  [VERIFIED] C-008 (line 1, test-count): tests-passed
    evidence: Telemetry confirmed 13 passed, 0 failed, 0 skipped.
  [VERIFIED] C-009 (line 1, error-count): errors
    evidence: Telemetry confirmed 0 error(s) across 2 command(s).
  [VERIFIED] C-010 (line 1, skipped-count): skipped
    evidence: Telemetry confirmed 0 skipped test(s).
Diff Integrity: 0 file(s), 0 test file(s), assertions +0/-0, findings=0
```

---

## CLI Commands

| Command | Purpose |
| --- | --- |
| `claimcheck run [dir] -c "<cmd>"` | Run verification commands, parse runner telemetry, and seal `.claimcheck/receipt.json` with a SHA-256 tree manifest (plus optional `--hmac-key`). |
| `claimcheck verify-receipt [dir]` | Verify receipt hash integrity, optional HMAC signature, live workspace freshness, max age, required commands, and test count thresholds. |
| `claimcheck check-claims [dir]` | Extract claims from `--claims <file>`, `--text "<md>"`, or `--stdin` and verify against AST symbols, git diff, and the receipt. |
| `claimcheck check-diff [dir]` | Audit unified git diff (`--base`, `--staged`, or `--diff-file`) for `.skip`, `.only`, deleted assertions, tautologies, filtered test scripts, and relaxed compiler/CI gates. |
| `claimcheck gate [dir]` | Run the unified receipt + claim + diff-integrity gate and output a deterministic `0-100` Proof Score and `PASS` / `WARN` / `FAIL` verdict. |
| `claimcheck init [dir]` | Scaffold a starter `.claimcheck.json` policy file. |

---

## Output Formats

`claimcheck gate` supports four output formats via `--format`:

- `pretty` — Terminal summary with score breakdown, claim proof matrix, and remediation hints.
- `json` — Structured report for scripts and custom gates.
- `markdown` — GitHub PR comment / step summary table with Proof Matrix.
- `sarif` — Valid SARIF 2.1.0 report for GitHub Code Scanning.

---

## Supported Test Runners & Languages

- **Test & Check Telemetry**: `node --test` (spec & TAP), `vitest`, `jest`, `pytest`, `unittest`, `go test`, `cargo test`, `tsc` (plus coverage extraction).
- **AST & Symbol Indexing**: TypeScript / JavaScript (`typescript` compiler AST: functions, classes, methods, interfaces, types, enums, variables, re-exports, CLI flags, HTTP routes) and Python (`class`, `def`, `async def`, decorators, CLI flags).

---

## Architecture

| Module | Responsibility |
| --- | --- |
| [`src/manifest.ts`](./src/manifest.ts) | `.gitignore`-aware deterministic file walker, SHA-256 tree digest, manifest diffing, and git metadata collection. |
| [`src/telemetry.ts`](./src/telemetry.ts) | Multi-runner stdout/stderr parser and narrowed test-filter detector (`--grep`, `-k`, `--test-name-pattern`). |
| [`src/receipt.ts`](./src/receipt.ts) | Command runner, canonical receipt hashing, optional HMAC-SHA256 signing, and live workspace freshness verification. |
| [`src/indexer.ts`](./src/indexer.ts) | TypeScript Compiler AST and Python structural symbol/route/flag indexer with git diff status. |
| [`src/claims.ts`](./src/claims.ts) | Markdown claim extractor and ground-truth fact-checker (`VERIFIED`, `UNPROVEN`, `STALE`, `CONTRADICTED`, `TAMPERED`). |
| [`src/diffAudit.ts`](./src/diffAudit.ts) | Unified diff parser and anti-gaming test-integrity auditor. |
| [`src/gate.ts`](./src/gate.ts) | Unified scoring engine (`0-100`), `.claimcheck.json` loader, and threshold policy evaluator. |
| [`src/formatters.ts`](./src/formatters.ts) | Pretty terminal, JSON, Markdown PR matrix, and SARIF 2.1.0 formatters. |
| [`src/cli.ts`](./src/cli.ts) | CLI entry point exposing `run`, `verify-receipt`, `check-claims`, `check-diff`, `gate`, and `init`. |

---

## Agent Skill Integration (`SKILL.md`)

`claimcheck` ships with an open-standard [`SKILL.md`](./SKILL.md) compatible with Antigravity, Claude Code, Cursor, and Codex so coding agents automatically seal a fresh receipt and verify their PR summary before declaring completion.

---

## License

[MIT License](./LICENSE) — Copyright (c) 2026 md1qamar
