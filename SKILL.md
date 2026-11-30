---
name: claimcheck
description: Record tamper-evident SHA-256 verification receipts and fact-check PR or task-completion claims against live AST symbols, file hashes, and test-integrity diffs before reporting completion.
---

# claimcheck — Proof-Carrying Completion Gate

Use `claimcheck` before opening a pull request or writing any final summary claiming that tests pass, checks are green, or files and symbols were created or modified.

## Mandatory Pre-Completion Workflow

1. **Record fresh evidence after your final code edit**:
   ```bash
   npx claimcheck run -c "npm run typecheck" -c "npm test"
   ```
   This seals `.claimcheck/receipt.json` with a canonical SHA-256 workspace tree digest, exact per-file hashes, command exit codes, and parsed test-runner counts.

2. **Fact-check your PR description or final summary**:
   ```bash
   npx claimcheck gate --claims PR_SUMMARY.md --require "npm run typecheck" --require "npm test" --strict
   ```
   Or pipe inline claims:
   ```bash
   npx claimcheck gate --text "Updated \`src/auth.ts\` (\`verifyToken()\`). \`npm test\` passes (14 tests passed, 0 skipped)."
   ```

3. **Never ship stale or weakened verification**:
   - If you edit any file after `claimcheck run`, the receipt becomes `STALE` — re-run `claimcheck run` before reporting completion.
   - Never add `.skip`, `.only`, `xit`, `--grep`, `-k`, or remove assertions to make checks pass (`claimcheck` flags test-integrity violations in the git diff).
   - Never cite file paths, function names, CLI flags, routes, or test counts without verifying them against the `claimcheck gate` proof matrix.

## Output Formats

- Terminal report: `--format pretty` (default)
- Machine-readable JSON: `--format json`
- GitHub PR comment / step summary: `--format markdown`
- GitHub Code Scanning SARIF 2.1.0: `--format sarif`
