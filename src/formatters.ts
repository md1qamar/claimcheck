import type {
  ClaimStatus,
  FreshnessReport,
  GateReport,
  OutputFormat,
  Severity,
} from './types.js';

interface AnsiPalette {
  reset: string;
  bold: string;
  dim: string;
  red: string;
  green: string;
  yellow: string;
  cyan: string;
}

function makePalette(useColor: boolean): AnsiPalette {
  if (!useColor) {
    return { reset: '', bold: '', dim: '', red: '', green: '', yellow: '', cyan: '' };
  }
  return {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    cyan: '\x1b[36m',
  };
}

function statusColor(status: ClaimStatus, p: AnsiPalette): string {
  if (status === 'VERIFIED') return p.green;
  if (status === 'UNPROVEN' || status === 'STALE') return p.yellow;
  return p.red;
}

export function formatClaimSubject(subject: string): string {
  if (subject === '__any_test__') return 'test suite';
  if (subject === '__typecheck__') return 'typecheck';
  if (subject === '__build__') return 'build';
  return subject;
}

function sevColor(sev: Severity, p: AnsiPalette): string {
  if (sev === 'critical' || sev === 'high') return p.red;
  if (sev === 'medium') return p.yellow;
  return p.dim;
}

export function formatPrettyGate(report: GateReport, useColor = true): string {
  const p = makePalette(useColor);
  const verdictTone =
    report.verdict === 'PASS' ? p.green : report.verdict === 'WARN' ? p.yellow : p.red;

  const lines: string[] = [];
  lines.push(
    `${p.bold}claimcheck v${report.version}${p.reset} :: ${verdictTone}${p.bold}${report.verdict}${p.reset} (Proof Score ${report.score}/100)`
  );
  lines.push(
    `${p.dim}Score breakdown: base=${report.breakdown.base}, receipt=-${report.breakdown.receiptPenalty}, claims=-${report.breakdown.claimPenalty}, diff=-${report.breakdown.diffPenalty}${p.reset}`
  );

  if (report.receiptFound && report.freshness) {
    const f = report.freshness;
    const stateLabel =
      f.validIntegrity && f.fresh && f.validHmac !== false
        ? `${p.green}FRESH & INTACT${p.reset}`
        : `${p.red}INVALID / STALE${p.reset}`;
    lines.push(
      `Receipt: ${report.receiptPath} [${stateLabel}, age=${f.ageSeconds}s, treeMatch=${f.treeDigestMatch}]`
    );
    for (const v of f.violations) {
      lines.push(
        `  ${sevColor(v.severity, p)}[${v.severity.toUpperCase()}] ${v.code}${p.reset}: ${v.message}`
      );
    }
  } else {
    lines.push(`Receipt: ${p.dim}none found${p.reset}`);
  }

  if (report.claims.length > 0) {
    const s = report.claimsSummary;
    lines.push(
      `Claims: ${s.total} checked (${s.verified} verified, ${s.contradicted} contradicted, ${s.stale} stale, ${s.unproven} unproven, ${s.tampered} tampered)`
    );
    for (const cv of report.claims) {
      const tone = statusColor(cv.status, p);
      lines.push(
        `  ${tone}[${cv.status}]${p.reset} ${cv.claim.id} (line ${cv.claim.line}, ${cv.claim.kind}): ${formatClaimSubject(cv.claim.subject)}`
      );
      lines.push(`    ${p.dim}evidence:${p.reset} ${cv.evidence}`);
      if (cv.remediation) {
        lines.push(`    ${p.cyan}fix:${p.reset} ${cv.remediation}`);
      }
    }
  }

  const d = report.diffIntegrity;
  lines.push(
    `Diff Integrity: ${d.filesAnalyzed} file(s), ${d.testFilesModified} test file(s), assertions +${d.assertionsAdded}/-${d.assertionsRemoved}, findings=${d.findings.length}`
  );
  for (const df of d.findings) {
    lines.push(
      `  ${sevColor(df.severity, p)}[${df.severity.toUpperCase()}] ${df.code}${p.reset} ${df.file}:${df.line}`
    );
    lines.push(`    ${df.message}`);
    lines.push(`    > ${df.snippet}`);
    lines.push(`    ${p.cyan}fix:${p.reset} ${df.remediation}`);
  }

  if (report.failReasons.length > 0) {
    lines.push(`${p.red}${p.bold}Blocking Reasons:${p.reset}`);
    for (const r of report.failReasons) {
      lines.push(`  - ${r}`);
    }
  }

  return lines.join('\n');
}

export function formatMarkdownGate(report: GateReport): string {
  const badge =
    report.verdict === 'PASS'
      ? 'PASS'
      : report.verdict === 'WARN'
      ? 'WARN'
      : 'FAIL';

  const lines: string[] = [];
  lines.push(`## claimcheck Verification Report — **${badge}** (${report.score}/100)`);
  lines.push('');
  lines.push('| Dimension | Status | Penalty |');
  lines.push('| --- | --- | --- |');
  lines.push(
    `| Receipt & Freshness | ${
      report.receiptFound && report.freshness
        ? report.freshness.fresh && report.freshness.validIntegrity
          ? 'FRESH & INTACT'
          : 'STALE / INVALID'
        : 'Not Present'
    } | -${report.breakdown.receiptPenalty} |`
  );
  lines.push(
    `| PR Claims (${report.claimsSummary.total}) | ${report.claimsSummary.verified} verified, ${report.claimsSummary.contradicted} contradicted, ${report.claimsSummary.stale} stale, ${report.claimsSummary.unproven} unproven | -${report.breakdown.claimPenalty} |`
  );
  lines.push(
    `| Test-Integrity Diff | ${report.diffIntegrity.findings.length} finding(s), assertions +${report.diffIntegrity.assertionsAdded}/-${report.diffIntegrity.assertionsRemoved} | -${report.breakdown.diffPenalty} |`
  );

  if (report.claims.length > 0) {
    lines.push('');
    lines.push('### Claim Proof Matrix');
    lines.push('');
    lines.push('| ID | Line | Kind | Subject | Status | Evidence |');
    lines.push('| --- | ---: | --- | --- | --- | --- |');
    for (const cv of report.claims) {
      const safeSubject = formatClaimSubject(cv.claim.subject).replace(/\|/g, '\\|');
      const safeEvidence = cv.evidence.replace(/\|/g, '\\|');
      lines.push(
        `| ${cv.claim.id} | ${cv.claim.line} | ${cv.claim.kind} | \`${safeSubject}\` | **${cv.status}** | ${safeEvidence} |`
      );
    }
  }

  if (report.diffIntegrity.findings.length > 0) {
    lines.push('');
    lines.push('### Test-Integrity Findings');
    lines.push('');
    for (const df of report.diffIntegrity.findings) {
      lines.push(
        `- **[${df.severity.toUpperCase()}] ${df.code}** (\`${df.file}:${df.line}\`): ${df.message}`
      );
    }
  }

  if (report.failReasons.length > 0) {
    lines.push('');
    lines.push('### Blocking Reasons');
    lines.push('');
    for (const reason of report.failReasons) {
      lines.push(`- ${reason}`);
    }
  }

  return lines.join('\n');
}

function severityToSarifLevel(sev: Severity): 'error' | 'warning' | 'note' {
  if (sev === 'critical' || sev === 'high') return 'error';
  if (sev === 'medium') return 'warning';
  return 'note';
}

export function formatSarifGate(report: GateReport): string {
  const results: Array<Record<string, unknown>> = [];

  if (report.freshness) {
    for (const v of report.freshness.violations) {
      results.push({
        ruleId: v.code,
        level: severityToSarifLevel(v.severity),
        message: { text: v.message },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: report.receiptPath ?? '.claimcheck/receipt.json' },
              region: { startLine: 1 },
            },
          },
        ],
      });
    }
  }

  for (const cv of report.claims) {
    if (cv.status === 'VERIFIED') continue;
    results.push({
      ruleId: `CLAIM_${cv.status}`,
      level: severityToSarifLevel(cv.severity),
      message: { text: `${cv.claim.subject}: ${cv.evidence}` },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: 'PR_CLAIMS.md' },
            region: { startLine: cv.claim.line },
          },
        },
      ],
    });
  }

  for (const df of report.diffIntegrity.findings) {
    results.push({
      ruleId: df.code,
      level: severityToSarifLevel(df.severity),
      message: { text: df.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: df.file },
            region: { startLine: Math.max(1, df.line) },
          },
        },
      ],
    });
  }

  const sarif = {
    $schema:
      'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'claimcheck',
            version: report.version,
            informationUri: 'https://github.com/md1qamar/claimcheck',
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}

export function formatGateReport(
  report: GateReport,
  format: OutputFormat,
  useColor = true
): string {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (format === 'markdown') return formatMarkdownGate(report);
  if (format === 'sarif') return formatSarifGate(report);
  return formatPrettyGate(report, useColor);
}

export function formatFreshnessPretty(
  freshness: FreshnessReport,
  receiptPath: string,
  useColor = true
): string {
  const p = makePalette(useColor);
  const ok =
    freshness.validIntegrity &&
    freshness.fresh &&
    freshness.validHmac !== false &&
    freshness.violations.length === 0;
  const lines = [
    `${p.bold}claimcheck verify-receipt${p.reset} :: ${ok ? p.green : p.red}${ok ? 'VALID' : 'INVALID'}${p.reset}`,
    `Receipt: ${receiptPath}`,
    `Integrity: ${freshness.validIntegrity} | HMAC: ${freshness.validHmac ?? 'none'} | Fresh: ${freshness.fresh} | Age: ${freshness.ageSeconds}s`,
  ];
  for (const v of freshness.violations) {
    lines.push(
      `  ${sevColor(v.severity, p)}[${v.severity.toUpperCase()}] ${v.code}${p.reset}: ${v.message}`
    );
  }
  return lines.join('\n');
}
