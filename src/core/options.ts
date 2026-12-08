import { RULE_META } from './ruleMeta';
import type { RuleId, ScanOptions, Severity } from './types';

export const DEFAULT_CONSOLE_METHODS: readonly string[] = [
  'log',
  'debug',
  'info',
  'trace',
  'dir',
  'dirxml',
  'table',
  'time',
  'timeEnd',
  'timeLog',
  'count',
  'countReset',
  'group',
  'groupCollapsed',
  'groupEnd',
];

/**
 * What counts as a reference: `#123`, `ABC-123`, `gh-123` / `GH4447` / `bpo-1234`,
 * a URL, or an owner or ticket in parentheses right after the marker:
 * `TODO(alice)`, `TODO(@bob)`, `TODO(alice@example.com)`, `TODO(b/123456)`,
 * `TODO(alice, bob)`. The pattern is matched against the text from the marker on.
 */
export const DEFAULT_TODO_REFERENCE_PATTERN =
  '(#\\d+|\\b[A-Z][A-Z0-9]+-\\d+\\b|\\b(?:[Gg][Hh]|bpo)-?\\d+\\b|https?://|^\\W*[A-Za-z]+\\s*\\(@?[\\w.@/:-]+(?:,\\s*@?[\\w.@/:-]+)*\\))';

export function defaultOptions(): ScanOptions {
  return {
    severities: {},
    consoleMethods: [...DEFAULT_CONSOLE_METHODS],
    flagPrint: true,
    todoRequireReference: false,
    todoReferencePattern: DEFAULT_TODO_REFERENCE_PATTERN,
    customPhrases: [],
    checkDocComments: false,
    unusedIgnorePattern: '^_',
  };
}

/** Effective severity for a rule, or `undefined` when the rule is switched off. */
export function effectiveSeverity(options: ScanOptions, ruleId: RuleId): Severity | undefined {
  const setting = options.severities[ruleId] ?? RULE_META[ruleId].defaultSeverity;
  return setting === 'off' ? undefined : setting;
}

/**
 * Compiles a user-supplied regex source, returning `undefined` (instead of
 * throwing) when it is invalid.
 */
export function safeRegExp(source: string, flags = ''): RegExp | undefined {
  if (!source) {
    return undefined;
  }
  try {
    return new RegExp(source, flags);
  } catch {
    return undefined;
  }
}
