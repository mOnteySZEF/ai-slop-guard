/**
 * Runs all enabled rules over a {@link SourceFile} and post-processes their
 * findings: severity resolution, suppression comments, git line filtering,
 * de-duplication, stable ids and the Slop Score.
 */
import { ALL_RULES } from '../rules';
import { defaultOptions, effectiveSeverity } from './options';
import { RULE_META } from './ruleMeta';
import { computeScore } from './score';
import { SourceFile } from './source';
import { Suppressions } from './suppressions';
import type { Finding, Issue, LineRange, Rule, RuleError, ScanOptions, ScanResult } from './types';

function hashString(value: string): string {
  let h = 5381;
  for (let i = 0; i < value.length; i++) {
    h = ((h << 5) + h + value.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

function intersects(ranges: readonly LineRange[], startLine: number, endLine: number): boolean {
  return ranges.some((r) => startLine <= r.end && endLine >= r.start);
}

function makeSnippet(text: string): string {
  // Findings can span huge ranges; only the start can end up in the snippet.
  const firstLine = text.slice(0, 2000).split(/\r\n|\r|\n/).find((l) => l.trim().length > 0) ?? '';
  const trimmed = firstLine.trim().replace(/\s+/g, ' ');
  return trimmed.length > 80 ? `${trimmed.slice(0, 77)}…` : trimmed;
}

function ruleApplies(rule: Rule, file: SourceFile): boolean {
  if (rule.languages === 'all') {
    return true;
  }
  return file.regions.some((r) => (rule.languages as readonly string[]).includes(r.language));
}

/** Offsets `[start, end)` of a finding in the text. */
interface Span {
  start: number;
  end: number;
}

/**
 * Builds a test for whether `[start, end)` overlaps one of `spans`; an empty
 * range counts when it lies strictly inside one. The spans are sorted by start
 * and the furthest end of every prefix is kept, so each test is a binary search.
 */
function overlapTest(spans: readonly Span[]): (start: number, end: number) => boolean {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const starts = sorted.map((s) => s.start);
  const maxEnds: number[] = [];
  for (const s of sorted) {
    maxEnds.push(Math.max(s.end, maxEnds[maxEnds.length - 1] ?? -Infinity));
  }
  return (start, end) => {
    // Number of spans that start before `end`; any of them ending after `start` overlaps.
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] < end) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo > 0 && maxEnds[lo - 1] > start;
  };
}

/**
 * Removes the fix of every issue whose edits touch a finding of the same rule
 * that a slop-guard comment suppressed; the issues themselves stay. Rules do
 * not see suppressions, and a fix may be shared by sibling findings (one edit
 * drops every unused name of an import list), so without this the fix of a
 * sibling would still delete the code the user chose to keep.
 */
function dropFixesIntoSuppressed(issues: readonly Issue[], suppressed: readonly Span[]): void {
  if (suppressed.length === 0) {
    return;
  }
  const overlaps = overlapTest(suppressed);
  for (const issue of issues) {
    if (issue.fix?.edits.some((edit) => overlaps(edit.start, edit.end))) {
      issue.fix = undefined;
    }
  }
}

export function scan(file: SourceFile, options: ScanOptions = defaultOptions(), rules: readonly Rule[] = ALL_RULES): ScanResult {
  const suppressions = new Suppressions(file);
  const errors: RuleError[] = [];
  const issues: Issue[] = [];

  if (!suppressions.fileIgnoredEntirely) {
    for (const rule of rules) {
      const severity = effectiveSeverity(options, rule.id);
      if (!severity || !ruleApplies(rule, file)) {
        continue;
      }
      let findings: Finding[];
      try {
        findings = rule.check(file, options);
      } catch (error) {
        errors.push({ ruleId: rule.id, message: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const meta = RULE_META[rule.id];
      const seen = new Set<string>();
      const ruleIssues: Issue[] = [];
      const suppressed: Span[] = [];
      for (const finding of findings) {
        if (!Number.isFinite(finding.start) || !Number.isFinite(finding.end)) {
          continue; // a rule bug; positions built from it would break every consumer
        }
        const start = Math.max(0, Math.min(finding.start, file.text.length));
        const end = Math.max(start, Math.min(finding.end, file.text.length));
        const startPos = file.positionAt(start);
        const endPos = file.positionAt(end);
        if (suppressions.isSuppressed(rule.id, startPos.line)) {
          suppressed.push({ start, end });
          continue;
        }
        if (options.lineRanges && !intersects(options.lineRanges, startPos.line, endPos.line)) {
          continue;
        }
        const dedupeKey = `${start}:${end}:${finding.key ?? ''}`;
        if (seen.has(dedupeKey)) {
          continue;
        }
        seen.add(dedupeKey);
        ruleIssues.push({
          ...finding,
          start,
          end,
          id: '',
          ruleId: rule.id,
          category: meta.category,
          severity,
          range: { start: startPos, end: endPos },
          weight: finding.weight !== undefined && Number.isFinite(finding.weight) && finding.weight >= 0 ? finding.weight : meta.weight,
          snippet: makeSnippet(file.text.slice(start, end)),
        });
      }
      dropFixesIntoSuppressed(ruleIssues, suppressed);
      for (const issue of ruleIssues) {
        issues.push(issue);
      }
    }
  }

  issues.sort((a, b) => a.start - b.start || a.end - b.end || a.ruleId.localeCompare(b.ruleId));

  // Stable ids: independent of the absolute position so that edits elsewhere
  // in the file keep checkbox selections in the tree.
  const occurrences = new Map<string, number>();
  for (const issue of issues) {
    const normalized = file.text.slice(issue.start, Math.min(issue.end, issue.start + 400)).replace(/\s+/g, ' ').trim();
    const base = `${issue.ruleId}:${issue.key ?? ''}:${hashString(normalized)}`;
    const n = occurrences.get(base) ?? 0;
    occurrences.set(base, n + 1);
    issue.id = n === 0 ? base : `${base}#${n}`;
  }

  return {
    language: file.language,
    issues,
    score: computeScore(file, issues),
    errors,
    fileIgnored: suppressions.fileIgnoredEntirely,
  };
}

/**
 * Convenience wrapper: scans raw text given a VS Code language id.
 * Returns `undefined` for unsupported languages.
 */
export function scanText(
  text: string,
  vscodeLanguageId: string,
  options: ScanOptions = defaultOptions(),
  fileName?: string,
): (ScanResult & { file: SourceFile }) | undefined {
  const file = SourceFile.fromVscodeLanguage(text, vscodeLanguageId, fileName);
  if (!file) {
    return undefined;
  }
  return { ...scan(file, options), file };
}
