/**
 * Shared, VS Code–independent types for the AI Slop Guard analysis engine.
 *
 * Everything under `src/core` and `src/rules` must stay free of `vscode`
 * imports so it can be unit-tested in plain Node and reused by the CLI.
 */
import type { SourceFile } from './source';

/** Canonical language families understood by the lexer and the rules. */
export type CanonicalLanguage =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'csharp'
  | 'java'
  | 'lua'
  | 'html'
  | 'css'
  | 'scss'
  | 'less';

/** Tree-view grouping shown in the sidebar. */
export type Category = 'comments' | 'debug' | 'deadCode';

export type Severity = 'error' | 'warning' | 'information' | 'hint';
export type SeveritySetting = Severity | 'off';

export type RuleId =
  | 'ai-artifact-comment'
  | 'obvious-comment'
  | 'commented-out-code'
  | 'debug-statement'
  | 'empty-catch'
  | 'vague-todo'
  | 'unused-import'
  | 'unused-variable';

/**
 * `safe`   – behaviour-preserving, preselected for "Safe Auto-Fix".
 * `review` – very likely correct but worth a look (never preselected).
 */
export type FixSafety = 'safe' | 'review';

/** A text replacement expressed in UTF-16 offsets of the scanned text (end exclusive). */
export interface OffsetEdit {
  start: number;
  end: number;
  newText: string;
  /**
   * Set on edits that delete a statement from an indentation-delimited block
   * (Python). The fix engine never applies edits that together would delete
   * every statement of the block.
   */
  blockGuard?: BlockGuard;
  /**
   * Set on edits that delete a whole statement in JavaScript/TypeScript or
   * Lua. The fix engine never applies edits that together would let the
   * statements around them merge (`a = b` … `(c)()` → `b(c)()`).
   */
  mergeGuard?: MergeGuard;
}

/** Identifies the block a statement deletion belongs to; see {@link OffsetEdit.blockGuard}. */
export interface BlockGuard {
  /** Offset of the block's header line (`if x:`), unique per block. */
  block: number;
  /** Number of statements in the block (a lower bound). */
  statements: number;
}

/** The neighbourhood of a deleted statement; see {@link OffsetEdit.mergeGuard}. */
export interface MergeGuard {
  /** First and last line of the deleted statement (0-based). */
  startLine: number;
  endLine: number;
  /** Closest code line before / after it in the same region, or -1. */
  prevLine: number;
  nextLine: number;
  /** The previous line does not certainly end its statement. */
  prevOpen: boolean;
  /** The next line would continue whatever precedes it. */
  nextContinues: boolean;
}

export interface Fix {
  /** Short imperative label, e.g. "Remove console.log statement". */
  title: string;
  safety: FixSafety;
  /** Non-overlapping edits, all applied together or not at all. */
  edits: OffsetEdit[];
}

/** 0-based line / UTF-16 character position (same convention as VS Code). */
export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

/** 0-based inclusive line range. */
export interface LineRange {
  start: number;
  end: number;
}

/** What a rule reports. The scanner turns findings into {@link Issue}s. */
export interface Finding {
  /** Offset where the problem starts (inclusive). */
  start: number;
  /** Offset where the problem ends (exclusive). */
  end: number;
  /** Human readable, already translated via `t()` from `core/i18n`. */
  message: string;
  fix?: Fix;
  /** Optional override of the rule's default score weight. */
  weight?: number;
  /**
   * Optional discriminator that makes the issue id stable and unique,
   * e.g. the unused identifier's name.
   */
  key?: string;
}

export interface Issue extends Finding {
  /** Stable id (survives edits elsewhere in the file); used for tree checkboxes. */
  id: string;
  ruleId: RuleId;
  category: Category;
  severity: Severity;
  range: Range;
  weight: number;
  /** First line of the offending text, trimmed and shortened – for tree labels. */
  snippet: string;
}

/** Engine options. The extension maps VS Code settings onto this. */
export interface ScanOptions {
  severities: Partial<Record<RuleId, SeveritySetting>>;
  /** `console.<method>` names treated as debug leftovers (JS/TS). */
  consoleMethods: string[];
  /** Flag `print()` in Python and Lua. */
  flagPrint: boolean;
  /** When true, every TODO/FIXME without a reference is reported. */
  todoRequireReference: boolean;
  /** Regex source; a TODO matching it counts as having context. */
  todoReferencePattern: string;
  /** Extra regex sources (case-insensitive) that mark a comment as AI slop. */
  customPhrases: string[];
  /** Also analyse doc comments (JSDoc, `///`, `---`) for obvious content. */
  checkDocComments: boolean;
  /** Regex source; identifiers matching it are never reported as unused. */
  unusedIgnorePattern: string;
  /** If set, only issues touching one of these line ranges are reported (git diff mode). */
  lineRanges?: LineRange[];
}

export interface Rule {
  id: RuleId;
  /**
   * Languages the rule runs on. A rule also runs on an HTML file when one of
   * its embedded regions (e.g. a `<script>` block) has a listed language, so a
   * rule that does not list `html` must restrict itself to those regions.
   */
  languages: readonly CanonicalLanguage[] | 'all';
  check(file: SourceFile, options: ScanOptions): Finding[];
}

export interface RuleMeta {
  id: RuleId;
  category: Category;
  defaultSeverity: Severity;
  /** Score weight of a single finding at `information` severity. */
  weight: number;
  /** Short English title (translated by the UI layer). */
  title: string;
  /** Key under `aiSlopGuard.rules.*`. */
  settingKey: string;
}

export interface SlopScore {
  /** 0–100, higher is cleaner. */
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'E' | 'F';
  issueCount: number;
  weightedTotal: number;
  /** Non-blank lines used as the size denominator. */
  nonBlankLines: number;
  byCategory: Record<Category, number>;
}

export interface RuleError {
  ruleId: RuleId;
  message: string;
}

export interface ScanResult {
  language: CanonicalLanguage;
  issues: Issue[];
  score: SlopScore;
  /** Rules that threw; the scan continues without them. */
  errors: RuleError[];
  /** True when the whole file is suppressed with `slop-guard-ignore-file`. */
  fileIgnored: boolean;
}
