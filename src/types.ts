/**
 * Core type definitions for claimcheck.
 */

export type OutputFormat = 'pretty' | 'json' | 'markdown' | 'sarif';

export type Verdict = 'PASS' | 'WARN' | 'FAIL';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface FileDigestEntry {
  path: string;
  sha256: string;
  bytes: number;
}

export interface GitState {
  isRepo: boolean;
  branch: string | null;
  headCommit: string | null;
  dirty: boolean;
  diffDigest: string | null;
}

export interface WorkspaceManifest {
  rootDir: string;
  generatedAt: string;
  fileCount: number;
  treeDigest: string;
  files: Record<string, FileDigestEntry>;
  git: GitState;
}

export interface ManifestComparison {
  matches: boolean;
  modified: string[];
  added: string[];
  deleted: string[];
}

export type TestRunnerKind =
  | 'node-test'
  | 'vitest'
  | 'jest'
  | 'pytest'
  | 'unittest'
  | 'go-test'
  | 'cargo-test'
  | 'tsc'
  | 'generic';

export interface TestTelemetry {
  runner: TestRunnerKind;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  todo: number | null;
  total: number | null;
  testFiles: number | null;
  errors: number | null;
  warnings: number | null;
  coveragePct: number | null;
}

export interface CommandRecord {
  command: string;
  normalizedCommand: string;
  exitCode: number;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
  timedOut: boolean;
  stdoutTail: string;
  stderrTail: string;
  telemetry: TestTelemetry;
  filterFlags: string[];
}

export interface VerificationReceipt {
  schemaVersion: '1.0.0';
  receiptId: string;
  createdAt: string;
  nodeVersion: string;
  platform: string;
  manifest: {
    fileCount: number;
    treeDigest: string;
    files: Record<string, FileDigestEntry>;
    git: GitState;
  };
  commands: CommandRecord[];
  receiptHash: string;
  hmacSignature?: string;
}

export interface PolicyRequirements {
  requiredCommands?: string[];
  minTests?: number;
  maxSkipped?: number;
  maxAgeSeconds?: number;
  hmacKey?: string;
  requireHmac?: boolean;
}

export interface PolicyViolation {
  code: string;
  severity: Severity;
  message: string;
}

export interface FreshnessReport {
  validIntegrity: boolean;
  validHmac: boolean | null;
  fresh: boolean;
  ageSeconds: number;
  treeDigestMatch: boolean;
  diff: ManifestComparison;
  violations: PolicyViolation[];
}

export type SymbolKind =
  | 'function'
  | 'class'
  | 'method'
  | 'interface'
  | 'type'
  | 'enum'
  | 'variable';

export interface SymbolEntry {
  name: string;
  kind: SymbolKind;
  file: string;
  line: number;
  exported: boolean;
  parent?: string;
}

export interface FlagEntry {
  flag: string;
  file: string;
  line: number;
}

export interface RouteEntry {
  method: string;
  path: string;
  file: string;
  line: number;
}

export interface RepoIndex {
  rootDir: string;
  files: Set<string>;
  symbols: SymbolEntry[];
  symbolsByName: Map<string, SymbolEntry[]>;
  flags: FlagEntry[];
  routes: RouteEntry[];
  scripts: Record<string, string>;
  gitChangedFiles: {
    added: Set<string>;
    modified: Set<string>;
    deleted: Set<string>;
    available: boolean;
  };
}

export type ClaimKind =
  | 'file-exists'
  | 'file-changed'
  | 'file-deleted'
  | 'symbol-exists'
  | 'command-pass'
  | 'test-count'
  | 'error-count'
  | 'skipped-count'
  | 'coverage-pct'
  | 'cli-flag'
  | 'http-route';

export type ClaimStatus =
  | 'VERIFIED'
  | 'UNPROVEN'
  | 'STALE'
  | 'CONTRADICTED'
  | 'TAMPERED';

export interface ExtractedClaim {
  id: string;
  kind: ClaimKind;
  rawText: string;
  line: number;
  subject: string;
  contextFile?: string;
  expectedNumber?: number;
  expectedTotal?: number;
  expectedVerb?: 'added' | 'modified' | 'deleted' | 'referenced';
}

export interface ClaimVerification {
  claim: ExtractedClaim;
  status: ClaimStatus;
  severity: Severity;
  evidence: string;
  remediation?: string;
}

export type DiffRuleCode =
  | 'TEST_SKIP_ADDED'
  | 'TEST_ONLY_ADDED'
  | 'ASSERTION_REMOVED'
  | 'TAUTOLOGY_ASSERTION'
  | 'TEST_FILE_DELETED'
  | 'FILTERED_TEST_SCRIPT'
  | 'CHECK_RELAXED';

export interface DiffIntegrityFinding {
  code: DiffRuleCode;
  severity: Severity;
  file: string;
  line: number;
  snippet: string;
  message: string;
  remediation: string;
}

export interface DiffIntegrityReport {
  filesAnalyzed: number;
  testFilesModified: number;
  assertionsAdded: number;
  assertionsRemoved: number;
  findings: DiffIntegrityFinding[];
}

export interface ClaimcheckConfig {
  receiptPath?: string;
  requiredCommands?: string[];
  minTests?: number;
  maxSkipped?: number;
  maxAgeSeconds?: number;
  minScore?: number;
  failOn?: Severity | 'none';
  allowUnproven?: boolean;
  ignore?: string[];
}

export interface ScoreBreakdown {
  base: number;
  receiptPenalty: number;
  claimPenalty: number;
  diffPenalty: number;
  finalScore: number;
}

export interface GateReport {
  version: string;
  generatedAt: string;
  rootDir: string;
  verdict: Verdict;
  score: number;
  breakdown: ScoreBreakdown;
  receiptPath: string | null;
  receiptFound: boolean;
  freshness: FreshnessReport | null;
  claimsSummary: {
    total: number;
    verified: number;
    unproven: number;
    stale: number;
    contradicted: number;
    tampered: number;
  };
  claims: ClaimVerification[];
  diffIntegrity: DiffIntegrityReport;
  counts: Record<Severity, number>;
  failReasons: string[];
}
