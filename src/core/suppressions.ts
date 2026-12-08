/**
 * Inline suppression comments, ESLint-style:
 *
 *   // slop-guard-ignore-file [rule-id …]
 *   // slop-guard-ignore-next-line [rule-id …]
 *   foo(); // slop-guard-ignore-line [rule-id …]
 *   // slop-guard-disable [rule-id …]   …   // slop-guard-enable [rule-id …]
 *
 * Without rule ids the directive applies to all rules. Anything after `--`
 * is treated as a free-text reason. The directive must start the comment (or
 * follow another tool's directive in the same comment, as in
 * `# noqa: T201 # slop-guard-ignore-line`), so prose that merely mentions it
 * has no effect. `disable-next-line` / `disable-line` are accepted as aliases.
 */
import { isRuleId } from './ruleMeta';
import type { SourceFile } from './source';
import type { RuleId } from './types';

type RuleSet = Set<RuleId> | 'all';

interface DisabledRange {
  startLine: number;
  endLine: number;
  rules: RuleSet;
  /** Rules re-enabled inside a range that disables all rules. */
  except: ReadonlySet<RuleId>;
}

type OpenRange = Omit<DisabledRange, 'endLine'>;

const DIRECTIVE_RE =
  /(?:^|(?:#|\/\/|--)\s*)slop-guard-(ignore-file|ignore-next-line|ignore-line|disable-next-line|disable-line|disable|enable)(?![\w-])([^\r\n]*)/;

const ALIASES: Readonly<Record<string, string>> = { 'disable-next-line': 'ignore-next-line', 'disable-line': 'ignore-line' };

function parseRuleList(rest: string): RuleSet {
  const body = rest.split('--')[0].replace(/-->\s*$/, '').replace(/\*\/\s*$/, '');
  const ids = body
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s): s is RuleId => s.length > 0 && isRuleId(s));
  return ids.length > 0 ? new Set(ids) : 'all';
}

/** True when `prefix` leaves no double quote or backtick open (a `'` is too often an apostrophe). */
function outsideQuotes(prefix: string): boolean {
  return ['"', '`'].every((q) => prefix.split(q).length % 2 === 1);
}

function covers(set: RuleSet, ruleId: RuleId): boolean {
  return set === 'all' || set.has(ruleId);
}

function rangeCovers(range: DisabledRange, ruleId: RuleId): boolean {
  return covers(range.rules, ruleId) && !range.except.has(ruleId);
}

export class Suppressions {
  private readonly fileRules: RuleSet[] = [];
  private readonly lineRules = new Map<number, RuleSet[]>();
  private readonly ranges: DisabledRange[] = [];

  constructor(file: SourceFile) {
    let open: OpenRange[] = [];
    for (const comment of file.comments) {
      const content = comment.content.trimStart();
      const match = DIRECTIVE_RE.exec(content);
      if (!match) {
        continue;
      }
      // Later in the comment only after another tool's directive
      // (`# noqa: T201  # slop-guard-ignore-line`), never in prose that
      // quotes one (`opt out with "# slop-guard-ignore-file"`).
      if (match.index > 0 && !(comment.directive && outsideQuotes(content.slice(0, match.index)))) {
        continue;
      }
      const rules = parseRuleList(match[2]);
      switch (ALIASES[match[1]] ?? match[1]) {
        case 'ignore-file':
          this.fileRules.push(rules);
          break;
        case 'ignore-next-line':
          this.addLine(comment.endLine + 1, rules);
          break;
        case 'ignore-line':
          this.addLine(comment.startLine, rules);
          break;
        case 'disable':
          open.push({ startLine: comment.startLine, rules, except: new Set() });
          break;
        case 'enable':
          open = this.enable(open, rules, comment.endLine);
          break;
      }
    }
    for (const o of open) {
      this.ranges.push({ ...o, endLine: Number.MAX_SAFE_INTEGER });
    }
  }

  /** True when every rule is disabled for the whole file. */
  get fileIgnoredEntirely(): boolean {
    return this.fileRules.some((r) => r === 'all');
  }

  isSuppressed(ruleId: RuleId, line: number): boolean {
    if (this.fileRules.some((r) => covers(r, ruleId))) {
      return true;
    }
    const lineSets = this.lineRules.get(line);
    if (lineSets?.some((r) => covers(r, ruleId))) {
      return true;
    }
    return this.ranges.some((r) => line >= r.startLine && line <= r.endLine && rangeCovers(r, ruleId));
  }

  /**
   * Re-enables `rules` on `line`: every open range covering one of them ends
   * there; whatever it disabled besides those rules stays disabled after it.
   * Returns the ranges that remain open.
   */
  private enable(open: readonly OpenRange[], rules: RuleSet, line: number): OpenRange[] {
    const stillOpen: OpenRange[] = [];
    for (const o of open) {
      const affected = rules === 'all' || [...rules].some((r) => covers(o.rules, r) && !o.except.has(r));
      if (!affected) {
        stillOpen.push(o);
        continue;
      }
      this.ranges.push({ ...o, endLine: line });
      if (rules === 'all') {
        continue;
      }
      if (o.rules === 'all') {
        stillOpen.push({ startLine: line + 1, rules: 'all', except: new Set([...o.except, ...rules]) });
      } else {
        const remaining = new Set([...o.rules].filter((r) => !rules.has(r)));
        if (remaining.size > 0) {
          stillOpen.push({ startLine: line + 1, rules: remaining, except: o.except });
        }
      }
    }
    return stillOpen;
  }

  private addLine(line: number, rules: RuleSet): void {
    const list = this.lineRules.get(line) ?? [];
    list.push(rules);
    this.lineRules.set(line, list);
  }
}
