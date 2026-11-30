import type { TestRunnerKind, TestTelemetry } from './types.js';

const ANSI_REGEX = /\x1B\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '');
}

const FILTER_FLAG_PATTERNS: Array<{ flag: string; regex: RegExp }> = [
  { flag: '--test-name-pattern', regex: /(?:^|\s)(--test-name-pattern(?:=|\s+\S+))/ },
  { flag: '--grep', regex: /(?:^|\s)(--grep(?:=|\s+\S+)|-g\s+\S+)/ },
  { flag: '-k', regex: /(?:^|\s)(-k\s+\S+)/ },
  { flag: '--filter', regex: /(?:^|\s)(--filter(?:=|\s+\S+))/ },
  { flag: '-t', regex: /(?:^|\s)(-t\s+\S+)/ },
  { flag: '--runTestsByPath', regex: /(?:^|\s)(--runTestsByPath\b)/ },
];

/**
 * Detects test-filtering flags in a shell command that narrow test execution scope.
 */
export function detectCommandFilterFlags(command: string): string[] {
  const hits: string[] = [];
  for (const item of FILTER_FLAG_PATTERNS) {
    const match = item.regex.exec(command);
    if (match) {
      hits.push(match[1].trim());
    }
  }
  return hits;
}

/**
 * Normalizes a command string for fuzzy matching across quotes and extra whitespace.
 */
export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

function emptyTelemetry(runner: TestRunnerKind): TestTelemetry {
  return {
    runner,
    passed: null,
    failed: null,
    skipped: null,
    todo: null,
    total: null,
    testFiles: null,
    errors: null,
    warnings: null,
    coveragePct: null,
  };
}

function extractCoveragePct(text: string): number | null {
  // Jest / Vitest table: "All files | 92.5 |"
  const tableMatch = /All files\s*\|\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (tableMatch) return Number(tableMatch[1]);
  // pytest-cov: "TOTAL   120   10   92%"
  const pytestCov = /^TOTAL\s+\d+\s+\d+\s+(\d+(?:\.\d+)?)%/m.exec(text);
  if (pytestCov) return Number(pytestCov[1]);
  // Generic: "Coverage: 88.4%"
  const genericCov = /coverage[:\s]+(\d+(?:\.\d+)?)%/i.exec(text);
  if (genericCov) return Number(genericCov[1]);
  return null;
}

function parseNodeTest(text: string): TestTelemetry | null {
  const testsMatch = /^[ \t]*(?:ℹ|i|#)\s*tests\s+(\d+)/m.exec(text);
  const passMatch = /^[ \t]*(?:ℹ|i|#)\s*pass\s+(\d+)/m.exec(text);
  const failMatch = /^[ \t]*(?:ℹ|i|#)\s*fail\s+(\d+)/m.exec(text);
  const skippedMatch = /^[ \t]*(?:ℹ|i|#)\s*skipped\s+(\d+)/m.exec(text);
  const todoMatch = /^[ \t]*(?:ℹ|i|#)\s*todo\s+(\d+)/m.exec(text);
  const suitesMatch = /^[ \t]*(?:ℹ|i|#)\s*suites\s+(\d+)/m.exec(text);

  if (!testsMatch || !passMatch) return null;

  const total = Number(testsMatch[1]);
  const passed = Number(passMatch[1]);
  const failed = failMatch ? Number(failMatch[1]) : Math.max(0, total - passed);
  const skipped = skippedMatch ? Number(skippedMatch[1]) : 0;
  const todo = todoMatch ? Number(todoMatch[1]) : 0;

  return {
    runner: 'node-test',
    passed,
    failed,
    skipped,
    todo,
    total,
    testFiles: suitesMatch ? Number(suitesMatch[1]) : null,
    errors: failed,
    warnings: null,
    coveragePct: extractCoveragePct(text),
  };
}

function parseJestOrVitest(command: string, text: string): TestTelemetry | null {
  const testsLine = /Tests:?\s+((?:\d+\s+(?:passed|failed|skipped|todo|total)[^\r\n]*))/i.exec(
    text
  );
  if (!testsLine) return null;

  const line = testsLine[1];
  const passed = /(\d+)\s+passed/i.exec(line)?.[1];
  const failed = /(\d+)\s+failed/i.exec(line)?.[1];
  const skipped = /(\d+)\s+skipped/i.exec(line)?.[1];
  const todo = /(\d+)\s+todo/i.exec(line)?.[1];
  const total = /(\d+)\s+total/i.exec(line)?.[1];
  const filesLine = /Test Files[:\s]+(\d+)\s+(?:passed|total)/i.exec(text) ??
    /Test Suites:\s+.*?(\d+)\s+total/i.exec(text);

  const isVitest = /vitest/i.test(command) || /Test Files/i.test(text);
  const p = passed ? Number(passed) : 0;
  const f = failed ? Number(failed) : 0;
  const s = skipped ? Number(skipped) : 0;
  const td = todo ? Number(todo) : 0;

  return {
    runner: isVitest ? 'vitest' : 'jest',
    passed: p,
    failed: f,
    skipped: s,
    todo: td,
    total: total ? Number(total) : p + f + s + td,
    testFiles: filesLine ? Number(filesLine[1]) : null,
    errors: f,
    warnings: null,
    coveragePct: extractCoveragePct(text),
  };
}

function parsePytest(text: string): TestTelemetry | null {
  // Matches summary lines like: "=== 14 passed, 1 skipped in 0.42s ==="
  const summaryMatch = /=+\s*([0-9a-zA-Z,\s]+?)\s+in\s+\d+(?:\.\d+)?s\s*=+/.exec(text);
  if (!summaryMatch) return null;

  const segment = summaryMatch[1];
  const passed = Number(/(\d+)\s+passed/.exec(segment)?.[1] ?? 0);
  const failed = Number(/(\d+)\s+failed/.exec(segment)?.[1] ?? 0);
  const errors = Number(/(\d+)\s+errors?/.exec(segment)?.[1] ?? 0);
  const skipped = Number(/(\d+)\s+skipped/.exec(segment)?.[1] ?? 0);
  const xfailed = Number(/(\d+)\s+xfailed/.exec(segment)?.[1] ?? 0);
  const total = passed + failed + errors + skipped + xfailed;

  if (total === 0 && !/no tests ran/i.test(segment)) return null;

  return {
    runner: 'pytest',
    passed,
    failed: failed + errors,
    skipped: skipped + xfailed,
    todo: 0,
    total,
    testFiles: null,
    errors: failed + errors,
    warnings: /(\d+)\s+warnings?/.exec(segment)?.[1]
      ? Number(/(\d+)\s+warnings?/.exec(segment)![1])
      : null,
    coveragePct: extractCoveragePct(text),
  };
}

function parseUnittest(text: string): TestTelemetry | null {
  const ranMatch = /Ran\s+(\d+)\s+tests?\s+in\s+/i.exec(text);
  if (!ranMatch) return null;

  const total = Number(ranMatch[1]);
  const failedMatch = /failures=(\d+)/i.exec(text);
  const errorMatch = /errors=(\d+)/i.exec(text);
  const skippedMatch = /skipped=(\d+)/i.exec(text);

  const failures = failedMatch ? Number(failedMatch[1]) : 0;
  const errors = errorMatch ? Number(errorMatch[1]) : 0;
  const skipped = skippedMatch ? Number(skippedMatch[1]) : 0;
  const failed = failures + errors;
  const passed = Math.max(0, total - failed - skipped);

  return {
    runner: 'unittest',
    passed,
    failed,
    skipped,
    todo: 0,
    total,
    testFiles: null,
    errors: failed,
    warnings: null,
    coveragePct: extractCoveragePct(text),
  };
}

function parseCargoTest(text: string): TestTelemetry | null {
  const matches = [
    ...text.matchAll(
      /test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/g
    ),
  ];
  if (matches.length === 0) return null;

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const m of matches) {
    passed += Number(m[1]);
    failed += Number(m[2]);
    skipped += Number(m[3]);
  }

  return {
    runner: 'cargo-test',
    passed,
    failed,
    skipped,
    todo: 0,
    total: passed + failed + skipped,
    testFiles: matches.length,
    errors: failed,
    warnings: null,
    coveragePct: extractCoveragePct(text),
  };
}

function parseGoTest(text: string): TestTelemetry | null {
  const passCount = [...text.matchAll(/^---\s+PASS:/gm)].length;
  const failCount = [...text.matchAll(/^---\s+FAIL:/gm)].length;
  const skipCount = [...text.matchAll(/^---\s+SKIP:/gm)].length;
  const pkgLines = [...text.matchAll(/^(ok|FAIL)\s+\S+/gm)].length;
  if (passCount + failCount + skipCount === 0 && pkgLines === 0) return null;

  const total = passCount + failCount + skipCount;
  return {
    runner: 'go-test',
    passed: total > 0 ? passCount : null,
    failed: total > 0 ? failCount : null,
    skipped: total > 0 ? skipCount : null,
    todo: 0,
    total: total > 0 ? total : null,
    testFiles: pkgLines > 0 ? pkgLines : null,
    errors: failCount,
    warnings: null,
    coveragePct: extractCoveragePct(text),
  };
}

function parseTsc(command: string, text: string, exitCode: number): TestTelemetry | null {
  if (!/\btsc\b|typecheck/i.test(command) && !/error TS\d+:/i.test(text)) {
    return null;
  }
  const tsErrors = [...text.matchAll(/error TS\d+:/g)].length;
  const foundMatch = /Found\s+(\d+)\s+errors?/i.exec(text);
  const errors = foundMatch ? Number(foundMatch[1]) : exitCode === 0 ? 0 : tsErrors || 1;
  return {
    ...emptyTelemetry('tsc'),
    errors,
    warnings: 0,
  };
}

/**
 * Parses stdout/stderr from common test runners and typecheckers into structured telemetry.
 */
export function parseCommandTelemetry(
  command: string,
  stdout: string,
  stderr: string,
  exitCode: number
): TestTelemetry {
  const combined = stripAnsi(`${stdout}\n${stderr}`);

  const parsed =
    parseNodeTest(combined) ??
    parseJestOrVitest(command, combined) ??
    parsePytest(combined) ??
    parseUnittest(combined) ??
    parseCargoTest(combined) ??
    parseGoTest(combined) ??
    parseTsc(command, combined, exitCode);

  if (parsed) {
    return parsed;
  }

  return {
    ...emptyTelemetry('generic'),
    errors: exitCode === 0 ? 0 : null,
    coveragePct: extractCoveragePct(combined),
  };
}
