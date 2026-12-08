/**
 * Publishes scan results as editor squiggles / Problems panel entries.
 */
import * as vscode from 'vscode';
import type { Issue, RuleId, Severity } from '../core';
import { DIAGNOSTIC_SOURCE } from '../services/config';
import { safeHandler, type ScanEntry, type ScanService } from '../services/scanService';

const RULE_DOCS_URL = 'https://github.com/mOnteySZEF/ai-slop-guard#';

const UNNECESSARY_RULES: ReadonlySet<RuleId> = new Set<RuleId>(['commented-out-code', 'unused-import', 'unused-variable', 'obvious-comment']);

const SEVERITIES: Readonly<Record<Severity, vscode.DiagnosticSeverity>> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  information: vscode.DiagnosticSeverity.Information,
  hint: vscode.DiagnosticSeverity.Hint,
};

/** Engine and VS Code share the 0-based line / UTF-16 column convention, so this is a plain copy. */
export function toVscodeRange(issue: Issue): vscode.Range {
  const { start, end } = issue.range;
  return new vscode.Range(start.line, start.character, end.line, end.character);
}

/** Diagnostic with a link to the rule documentation; removable code and comments get the faded "unnecessary" style. */
export function toDiagnostic(issue: Issue): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(toVscodeRange(issue), issue.message, SEVERITIES[issue.severity]);
  diagnostic.source = DIAGNOSTIC_SOURCE;
  diagnostic.code = { value: issue.ruleId, target: vscode.Uri.parse(RULE_DOCS_URL + issue.ruleId) };
  if (UNNECESSARY_RULES.has(issue.ruleId)) {
    diagnostic.tags = [vscode.DiagnosticTag.Unnecessary];
  }
  return diagnostic;
}

/** The rule id a diagnostic of ours was created for. */
export function diagnosticRuleId(diagnostic: vscode.Diagnostic): string | undefined {
  if (diagnostic.source !== DIAGNOSTIC_SOURCE) {
    return undefined;
  }
  const code = diagnostic.code;
  return typeof code === 'object' ? String(code.value) : code === undefined ? undefined : String(code);
}

/** True when `diagnostic` was created from `issue` (same rule and range). */
export function diagnosticMatchesIssue(diagnostic: vscode.Diagnostic, issue: Issue): boolean {
  return diagnosticRuleId(diagnostic) === issue.ruleId && diagnostic.range.isEqual(toVscodeRange(issue));
}

/** Mirrors every cached scan entry into a diagnostic collection, updating only entries that changed. */
export class DiagnosticsPublisher implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection('ai-slop-guard');
  private readonly published = new Map<string, ScanEntry>();
  private readonly subscription: vscode.Disposable;

  constructor(
    private readonly scans: ScanService,
    log: vscode.LogOutputChannel,
  ) {
    this.subscription = scans.onDidChangeResults(safeHandler(log, 'diagnostics update', () => this.sync()));
    this.sync();
  }

  dispose(): void {
    this.subscription.dispose();
    this.collection.dispose();
    this.published.clear();
  }

  private sync(): void {
    if (!this.scans.config.diagnosticsEnabled) {
      if (this.published.size > 0) {
        this.collection.clear();
        this.published.clear();
      }
      return;
    }
    const current = new Map(this.scans.allEntries().map((entry): [string, ScanEntry] => [entry.uri.toString(), entry]));
    for (const [key, entry] of this.published) {
      if (!current.has(key)) {
        this.collection.delete(entry.uri);
        this.published.delete(key);
      }
    }
    for (const [key, entry] of current) {
      if (this.published.get(key) !== entry) {
        this.collection.set(entry.uri, entry.result.issues.map(toDiagnostic));
        this.published.set(key, entry);
      }
    }
  }
}
