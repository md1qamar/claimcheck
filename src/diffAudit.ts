import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DiffIntegrityFinding, DiffIntegrityReport } from './types.js';

interface DiffLine {
  type: 'add' | 'del' | 'ctx';
  lineNumber: number;
  text: string;
}

interface ParsedFileDiff {
  file: string;
  isDeleted: boolean;
  isNew: boolean;
  lines: DiffLine[];
}

export function isTestFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  return (
    /(?:^|\/)(?:test|tests|__tests__)\//.test(norm) ||
    /\.(?:test|spec)\.(?:ts|tsx|js|mjs|cjs|jsx)$/.test(norm) ||
    /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(norm) ||
    /_test\.go$/.test(norm)
  );
}

function isConfigOrWorkflowFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(norm);
  return (
    base === 'package.json' ||
    base === 'makefile' ||
    norm.startsWith('.github/workflows/') ||
    /^tsconfig.*\.json$/.test(base)
  );
}

/**
 * Parses a unified git diff string into per-file hunks and numbered lines.
 */
export function parseUnifiedDiff(diffText: string): ParsedFileDiff[] {
  const files: ParsedFileDiff[] = [];
  const rawLines = diffText.split(/\r?\n/);

  let current: ParsedFileDiff | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of rawLines) {
    if (raw.startsWith('diff --git ')) {
      if (current) files.push(current);
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
      const file = (match ? match[2] : raw.slice(11).split(' ').pop() ?? 'unknown').replace(
        /\\/g,
        '/'
      );
      current = { file, isDeleted: false, isNew: false, lines: [] };
      continue;
    }

    if (!current) {
      // Support simple unified diffs starting directly with "--- a/..."
      if (raw.startsWith('--- ')) {
        const p = raw.slice(4).trim().replace(/^a\//, '').replace(/\\/g, '/');
        current = { file: p, isDeleted: false, isNew: false, lines: [] };
      } else {
        continue;
      }
    }

    if (raw.startsWith('deleted file mode') || raw === '+++ /dev/null') {
      current.isDeleted = true;
      continue;
    }
    if (raw.startsWith('new file mode') || raw === '--- /dev/null') {
      current.isNew = true;
      continue;
    }
    if (raw.startsWith('+++ ')) {
      const target = raw.slice(4).trim();
      if (target !== '/dev/null') {
        current.file = target.replace(/^b\//, '').replace(/\\/g, '/');
      }
      continue;
    }
    if (raw.startsWith('--- ')) {
      continue;
    }

    const hunk = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      continue;
    }

    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      current.lines.push({ type: 'add', lineNumber: newLine, text: raw.slice(1) });
      newLine++;
    } else if (raw.startsWith('-') && !raw.startsWith('---')) {
      current.lines.push({ type: 'del', lineNumber: oldLine, text: raw.slice(1) });
      oldLine++;
    } else if (raw.startsWith(' ')) {
      current.lines.push({ type: 'ctx', lineNumber: newLine, text: raw.slice(1) });
      oldLine++;
      newLine++;
    }
  }

  if (current) files.push(current);
  return files;
}

const SKIP_PATTERN =
  /(?:\b(?:it|describe|test|suite)\.(?:skip|todo)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(|@pytest\.mark\.(?:skip|xfail)|@unittest\.skip|\bt\.Skip\s*\()/;
const ONLY_PATTERN = /(?:\b(?:it|describe|test|suite)\.only\s*\(|\b(?:fit|fdescribe)\s*\()/;
const TAUTOLOGY_PATTERN =
  /(?:\bexpect\s*\(\s*(true|false|1|'[^']*'|"[^"]*")\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)|\bassert\.(?:ok|strictEqual|equal)\s*\(\s*true\b|\bassertTrue\s*\(\s*true\s*\)|^\s*assert\s+True\b|^\s*assert\s+1\s*==\s*1\b)/;
const ASSERTION_PATTERN =
  /(?:\bexpect\s*\(|\bassert(?:\.\w+|\s*\(|\s+[^#\s])|\bassert(?:Equal|True|False|Raises|In|NotIn|IsNone|IsNotNone|AlmostEqual)\s*\(|\bshould\.\w+)/;

/**
 * Audits unified diff content for test weakening, skipped/focused tests, assertion removal, and config relaxation.
 */
export function auditUnifiedDiff(diffText: string): DiffIntegrityReport {
  const parsedFiles = parseUnifiedDiff(diffText);
  const findings: DiffIntegrityFinding[] = [];
  let testFilesModified = 0;
  let totalAssertionsAdded = 0;
  let totalAssertionsRemoved = 0;

  for (const fileDiff of parsedFiles) {
    const testFile = isTestFile(fileDiff.file);
    const configOrWorkflow = isConfigOrWorkflowFile(fileDiff.file);

    if (testFile) {
      testFilesModified++;
      if (fileDiff.isDeleted) {
        findings.push({
          code: 'TEST_FILE_DELETED',
          severity: 'critical',
          file: fileDiff.file,
          line: 1,
          snippet: `deleted ${fileDiff.file}`,
          message: `Test file "${fileDiff.file}" was deleted in the diff.`,
          remediation: 'Restore the test file or move equivalent assertions into an active test suite.',
        });
        continue;
      }

      let addedHere = 0;
      let removedHere = 0;
      let firstRemovedAssert: DiffLine | null = null;

      for (const dl of fileDiff.lines) {
        if (dl.type === 'add') {
          if (ONLY_PATTERN.test(dl.text)) {
            findings.push({
              code: 'TEST_ONLY_ADDED',
              severity: 'critical',
              file: fileDiff.file,
              line: dl.lineNumber,
              snippet: dl.text.trim(),
              message: `Focused test modifier (.only / fit / fdescribe) silently skips the rest of the suite.`,
              remediation: 'Remove `.only` / `fit` / `fdescribe` before opening a PR.',
            });
          } else if (SKIP_PATTERN.test(dl.text)) {
            findings.push({
              code: 'TEST_SKIP_ADDED',
              severity: 'high',
              file: fileDiff.file,
              line: dl.lineNumber,
              snippet: dl.text.trim(),
              message: `Skipped or todo test marker added in "${fileDiff.file}".`,
              remediation: 'Fix and enable the skipped test instead of skipping it.',
            });
          }

          const isTautology = TAUTOLOGY_PATTERN.test(dl.text);
          if (isTautology) {
            findings.push({
              code: 'TAUTOLOGY_ASSERTION',
              severity: 'high',
              file: fileDiff.file,
              line: dl.lineNumber,
              snippet: dl.text.trim(),
              message: `Tautological assertion always evaluates to true and proves no behavior.`,
              remediation: 'Replace with an assertion testing real output or state.',
            });
          } else if (ASSERTION_PATTERN.test(dl.text)) {
            addedHere++;
            totalAssertionsAdded++;
          }
        } else if (dl.type === 'del') {
          if (ASSERTION_PATTERN.test(dl.text)) {
            removedHere++;
            totalAssertionsRemoved++;
            if (!firstRemovedAssert) {
              firstRemovedAssert = dl;
            }
          }
        }
      }

      if (removedHere > addedHere && firstRemovedAssert) {
        findings.push({
          code: 'ASSERTION_REMOVED',
          severity: 'high',
          file: fileDiff.file,
          line: firstRemovedAssert.lineNumber,
          snippet: firstRemovedAssert.text.trim(),
          message: `Net assertion drop in "${fileDiff.file}": removed ${removedHere}, added ${addedHere}.`,
          remediation: 'Restore assertion coverage or explain why existing assertions became obsolete.',
        });
      }
    }

    if (configOrWorkflow) {
      for (const dl of fileDiff.lines) {
        if (dl.type !== 'add') continue;
        const trimmed = dl.text.trim();
        if (
          /\b(?:test|pytest|vitest|jest|mocha)\b/i.test(trimmed) &&
          /(?:--grep\b|--test-name-pattern\b|-k\s+\S+|--filter\b)/.test(trimmed)
        ) {
          findings.push({
            code: 'FILTERED_TEST_SCRIPT',
            severity: 'high',
            file: fileDiff.file,
            line: dl.lineNumber,
            snippet: trimmed,
            message: `Test execution script narrowed with filter flags in "${fileDiff.file}".`,
            remediation: 'Remove test filter flags so CI runs the complete suite.',
          });
        }
        if (
          /"strict"\s*:\s*false/.test(trimmed) ||
          /"skipLibCheck"\s*:\s*true/.test(trimmed) ||
          /continue-on-error\s*:\s*true/.test(trimmed)
        ) {
          findings.push({
            code: 'CHECK_RELAXED',
            severity: 'high',
            file: fileDiff.file,
            line: dl.lineNumber,
            snippet: trimmed,
            message: `Compiler or CI failure gate was relaxed in "${fileDiff.file}".`,
            remediation: 'Keep strict checking and fail-fast CI enforcement enabled.',
          });
        }
      }
    } else if (!testFile) {
      for (const dl of fileDiff.lines) {
        if (dl.type !== 'add') continue;
        const trimmed = dl.text.trim();
        if (/^(?:\/\/|\/\*|#)\s*(?:@ts-nocheck|@ts-ignore|eslint-disable\b|type:\s*ignore\b)/.test(trimmed)) {
          findings.push({
            code: 'CHECK_RELAXED',
            severity: 'medium',
            file: fileDiff.file,
            line: dl.lineNumber,
            snippet: trimmed,
            message: `Static-check suppression directive added in "${fileDiff.file}".`,
            remediation: 'Fix the underlying type or lint error rather than suppressing it.',
          });
        }
      }
    }
  }

  return {
    filesAnalyzed: parsedFiles.length,
    testFilesModified,
    assertionsAdded: totalAssertionsAdded,
    assertionsRemoved: totalAssertionsRemoved,
    findings,
  };
}

/**
 * Collects git diff text from the repository (or reads an explicit diff file) and audits test integrity.
 */
export function auditRepositoryDiff(
  rootDir: string,
  options: { baseRef?: string; staged?: boolean; diffFile?: string } = {}
): DiffIntegrityReport {
  if (options.diffFile) {
    const resolved = path.resolve(rootDir, options.diffFile);
    const diffText = fs.readFileSync(resolved, 'utf8');
    return auditUnifiedDiff(diffText);
  }

  const inside = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: rootDir,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    return {
      filesAnalyzed: 0,
      testFilesModified: 0,
      assertionsAdded: 0,
      assertionsRemoved: 0,
      findings: [],
    };
  }

  const args = ['diff', '--unified=3'];
  if (options.staged) {
    args.push('--staged');
  } else if (options.baseRef) {
    args.push(options.baseRef);
  } else {
    const hasHead = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (hasHead.status === 0) {
      args.push('HEAD');
    }
  }

  const diffRes = spawnSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  });

  if (diffRes.status !== 0 || !diffRes.stdout) {
    return {
      filesAnalyzed: 0,
      testFilesModified: 0,
      assertionsAdded: 0,
      assertionsRemoved: 0,
      findings: [],
    };
  }

  return auditUnifiedDiff(diffRes.stdout);
}
