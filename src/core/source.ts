/**
 * `SourceFile` – an immutable, pre-analysed view of a document that every rule
 * receives. It bundles the lexer output with line bookkeeping and a few masked
 * copies of the text that make regex-based rules safe:
 *
 *  - `codeOnly`   – comments AND strings replaced by spaces (line breaks kept)
 *  - `noComments` – only comments replaced by spaces
 *
 * All masked strings have exactly the same length and line structure as
 * `text`, so offsets found in them are valid offsets into `text`.
 */
import { lex, type JsxChildContainer, type RawComment, type Region, type StringToken } from './lexer';
import { isJsLike, resolveLanguage } from './languages';
import type { CanonicalLanguage, Position } from './types';

export interface CommentInfo extends RawComment {
  /** Index in `SourceFile.comments`. */
  index: number;
  startLine: number;
  endLine: number;
  /** Raw comment text including delimiters. */
  raw: string;
  /**
   * Inner text with delimiters removed. For block comments, decorative leading
   * `*` on continuation lines and leading/trailing empty lines are removed.
   * Lines are joined with `\n` and right-trimmed; leading indentation is kept.
   */
  content: string;
  contentLines: string[];
  /** Code precedes the comment on its first line (`foo(); // bar`). */
  trailing: boolean;
  /** Code follows the comment on its last line (`foo(/* x *\/ 1)`). */
  codeAfter: boolean;
  /** Tool directive (eslint-disable, @ts-ignore, noqa, pragma, region, shebang, slop-guard-* …). */
  directive: boolean;
  /** Copyright / license header. */
  license: boolean;
}

/**
 * Consecutive standalone line comments on adjacent lines, or a single block /
 * trailing comment. Directives and license headers are never part of a group.
 */
export interface CommentGroup {
  comments: CommentInfo[];
  kind: 'line' | 'block';
  language: CanonicalLanguage;
  isDoc: boolean;
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  /** True for a single comment that has code before it on the same line. */
  trailing: boolean;
  /** True when code follows the (last) comment on its line. */
  codeAfter: boolean;
  /** All content lines of all comments, in order. */
  lines: string[];
}

const DIRECTIVE_RE = new RegExp(
  [
    '^!', // shebang (#!/usr/bin/env …) and /*! preserved */
    '^\\s*(?:eslint|global\\s|globals\\s|jshint|jslint|jscs|istanbul\\s|c8\\s|v8\\s|node:coverage\\s|prettier-ignore|biome-ignore|deno-lint|deno-fmt|oxlint|tslint|stylelint)',
    '^\\s*\\$Flow(?:FixMe|Ignore|ExpectedError|Issue)\\b',
    '^\\s*@(?:ts-|flow|jsx|refresh|vite-ignore|preserve|license|__PURE__|format|noformat|generated|internal|deprecated)',
    '^\\s*#__PURE__',
    '^\\s*(?:webpack[A-Z]|webpackChunkName|webpackIgnore|webpackMode)',
    '^\\s*(?:noinspection|ReSharper\\s|resharper\\s|@formatter:|language=|NOSONAR|nosonar|nolint|swiftlint|clang-format|checkstyle:|CHECKSTYLE)',
    '^\\s*(?:#\\s*)?(?:region|endregion)\\b', // not `#?\s*`: two adjacent `\s*` backtrack quadratically on a long blank line
    '^\\s*(?:pylint|pyright|mypy|isort|fmt|flake8|ruff|bandit|coverage)\\s*:',
    '\\bpylint:\\s*(?:disable|enable|skip-file)\\b', // pylint reads it anywhere in a comment
    '^\\s*LINT\\.(?:IfChange|ThenChange)\\b', // Google's IfChange/ThenChange lint markers
    '^\\s*type\\s*:',
    '^\\s*(?:noqa|nosec|pragma)\\b',
    '-\\*-.*-\\*-', // # -*- coding: utf-8 -*-
    '^\\s*(?:vim?|ex)\\s*:',
    '^\\s*(?:luacheck|selene|stylua)\\s*:',
    '^\\s*@diagnostic\\b',
    '^\\s*(?:SPDX-License-Identifier|(?:#\\s*)?sourceMappingURL|#\\s*sourceURL)',
    '^\\s*<(?:reference|auto-generated|amd-module|amd-dependency)\\b',
    '^\\s*/\\s*<reference',
    '^\\s*slop-guard-',
  ].join('|'),
);

/**
 * CSpell directives (`cspell:words`, `CSPELL:disable`, `spell-checker: ignore`,
 * `spell:disable-next-line`) and its Emacs-style `LocalWords:` list. CSpell
 * finds them on any line of a comment, the directives in any case
 * (`/\b(?:spell-?checker|c?spell)::?(.*)/gi` and `/\b(LocalWords:?.*)/g` in CSpell 4.10).
 * It acts on a directive word and, with `validateDirectives`, reports any
 * other word (`[-\w]+`) after the colon as an unknown directive.
 */
const CSPELL_DIRECTIVE_RE = /\b(?:spell-?checker|c?spell)::?\s*[-\w]/i;
const CSPELL_LOCAL_WORDS_RE = /\bLocalWords/;

/**
 * How TypeScript finds `@ts-ignore` / `@ts-expect-error` in a block comment:
 * at the start of its last line, `*` and `/` skipped (scanner
 * `commentDirectiveRegExMultiLine`). JSDoc ending ` * @ts-ignore *\/` is one.
 */
const TS_BLOCK_DIRECTIVE_RE = /^(?:\/|\*)*\s*@(?:ts-expect-error|ts-ignore)/;

const LICENSE_RE = /\bcopyright\b|\blicen[cs]ed?\b|\bspdx\b|\(c\)\s*\d{4}|©/i;

/** Identifier character class (letters, digits, combining marks, `_`, `$`, ZWNJ/ZWJ). */
const WORD_CHAR = '[\\p{L}\\p{N}\\p{M}_$\\u200c\\u200d]';

const OPENERS = '([{';
const CLOSERS = ')]}';

/** Distance between the snapshots of {@link SourceFile.openBracketsAt}. */
const BRACKET_CHECKPOINT = 256;

function pushBracket(stack: string, ch: string): string {
  if (OPENERS.includes(ch)) {
    return stack + ch;
  }
  const closer = CLOSERS.indexOf(ch);
  if (closer !== -1) {
    const idx = stack.lastIndexOf(OPENERS[closer]);
    return idx === -1 ? stack : stack.slice(0, idx);
  }
  return stack;
}

function blank(s: string): string {
  return s.replace(/[^\r\n]/g, ' ');
}

function isBlank(s: string): boolean {
  return s.trim().length === 0;
}

/** What String#trim removes (`/\s/`): ECMAScript white space and line terminators. */
export function isTrimSpace(ch: number): boolean {
  return (
    (ch >= 9 && ch <= 13) ||
    ch === 32 ||
    ch === 0xa0 ||
    ch === 0x1680 ||
    (ch >= 0x2000 && ch <= 0x200a) ||
    ch === 0x2028 ||
    ch === 0x2029 ||
    ch === 0x202f ||
    ch === 0x205f ||
    ch === 0x3000 ||
    ch === 0xfeff
  );
}

/** Offsets of the first and last non-blank character of every line (-1 when the line is blank). */
interface LineExtents {
  first: Int32Array;
  last: Int32Array;
}

/** True when CSpell reads a directive in the comment content `content` (see {@link CSPELL_DIRECTIVE_RE}). */
function isCSpellDirective(content: string): boolean {
  return CSPELL_DIRECTIVE_RE.test(content) || CSPELL_LOCAL_WORDS_RE.test(content);
}

/**
 * True when TypeScript reads the block comment `raw` as `@ts-ignore` /
 * `@ts-expect-error` (see {@link TS_BLOCK_DIRECTIVE_RE}): its last line, as
 * the scanner splits lines (LF, CR, U+2028, U+2029), trimmed at the start.
 * The line is found by a backward scan, so a long comment stays linear.
 */
function isTypeScriptBlockDirective(c: RawComment, raw: string): boolean {
  if (c.kind !== 'block' || !isJsLike(c.language)) {
    return false;
  }
  let lineStart = raw.length;
  while (lineStart > 0 && !isTypeScriptLineBreak(raw.charCodeAt(lineStart - 1))) {
    lineStart--;
  }
  return TS_BLOCK_DIRECTIVE_RE.test(raw.slice(lineStart).trimStart());
}

/** A line break for the TypeScript scanner: LF, CR, U+2028, U+2029. */
function isTypeScriptLineBreak(ch: number): boolean {
  return ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029;
}

export interface SourceFileOptions {
  /** JSX/TSX syntax allowed. */
  jsx?: boolean;
  fileName?: string;
}

export class SourceFile {
  readonly text: string;
  readonly language: CanonicalLanguage;
  readonly jsx: boolean;
  readonly fileName: string | undefined;
  /** Dominant line break of the file. */
  readonly eol: '\n' | '\r\n';
  /** Offset of the first character of every line. */
  readonly lineStarts: readonly number[];
  readonly comments: readonly CommentInfo[];
  readonly strings: readonly StringToken[];
  readonly regions: readonly Region[];
  readonly codeOnly: string;
  readonly noComments: string;
  readonly commentGroups: readonly CommentGroup[];
  /** `{…}` expression containers that are children of JSX elements, sorted by start. */
  readonly jsxChildContainers: readonly JsxChildContainer[];
  private readonly jsxContainerByStart: ReadonlyMap<number, JsxChildContainer>;

  constructor(text: string, language: CanonicalLanguage, options: SourceFileOptions = {}) {
    this.text = text;
    this.language = language;
    this.jsx = options.jsx ?? false;
    this.fileName = options.fileName;
    this.lineStarts = computeLineStarts(text);
    const crlf = (text.match(/\r\n/g) ?? []).length;
    const lf = (text.match(/\n/g) ?? []).length - crlf;
    this.eol = crlf > lf ? '\r\n' : '\n';

    const lexed = lex(text, language, this.jsx);
    this.strings = lexed.strings;
    this.regions = lexed.regions;
    this.jsxChildContainers = lexed.jsxChildContainers;
    this.jsxContainerByStart = new Map(lexed.jsxChildContainers.map((c) => [c.start, c]));

    // Masked copies of the text.
    const commentParts: string[] = [];
    let cursor = 0;
    for (const c of lexed.comments) {
      commentParts.push(text.slice(cursor, c.start), blank(text.slice(c.start, c.end)));
      cursor = c.end;
    }
    commentParts.push(text.slice(cursor));
    this.noComments = commentParts.join('');

    const tokens: Array<{ start: number; end: number }> = [...lexed.comments, ...lexed.strings].sort((a, b) => a.start - b.start);
    const codeParts: string[] = [];
    cursor = 0;
    for (const tok of tokens) {
      if (tok.start < cursor) {
        continue; // defensive: tokens never overlap
      }
      codeParts.push(text.slice(cursor, tok.start), blank(text.slice(tok.start, tok.end)));
      cursor = tok.end;
    }
    codeParts.push(text.slice(cursor));
    this.codeOnly = codeParts.join('');

    this.comments = lexed.comments.map((c, index) => this.enrichComment(c, index));
    this.markLicenseHeader();
    this.commentGroups = this.buildGroups();
  }

  /** Creates a source file from a VS Code language id; `undefined` for unsupported languages. */
  static fromVscodeLanguage(text: string, vscodeLanguageId: string, fileName?: string): SourceFile | undefined {
    const info = resolveLanguage(vscodeLanguageId);
    if (!info) {
      return undefined;
    }
    return new SourceFile(text, info.language, { jsx: info.jsx, fileName });
  }

  // ------------------------------------------------------------------ lines

  get lineCount(): number {
    return this.lineStarts.length;
  }

  /** 0-based line containing `offset` (clamped). */
  lineAt(offset: number): number {
    const starts = this.lineStarts;
    if (offset <= 0) {
      return 0;
    }
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }

  positionAt(offset: number): Position {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    const line = this.lineAt(clamped);
    return { line, character: clamped - this.lineStarts[line] };
  }

  offsetAt(position: Position): number {
    const line = Math.max(0, Math.min(position.line, this.lineCount - 1));
    return Math.min(this.lineStart(line) + Math.max(0, position.character), this.lineEnd(line));
  }

  lineStart(line: number): number {
    return this.lineStarts[line];
  }

  /** Offset of the end of the line, before its line break. */
  lineEnd(line: number): number {
    const next = line + 1 < this.lineStarts.length ? this.lineStarts[line + 1] : this.text.length;
    let end = next;
    if (end > this.lineStarts[line] && this.text.charCodeAt(end - 1) === 10) {
      end--;
    }
    if (end > this.lineStarts[line] && this.text.charCodeAt(end - 1) === 13) {
      end--;
    }
    return end;
  }

  /** Offset after the line break of `line` (or the end of the text for the last line). */
  lineEndWithBreak(line: number): number {
    return line + 1 < this.lineStarts.length ? this.lineStarts[line + 1] : this.text.length;
  }

  lineText(line: number): string {
    return this.text.slice(this.lineStart(line), this.lineEnd(line));
  }

  /** The line with comments and strings blanked out. */
  codeLineText(line: number): string {
    return this.codeOnly.slice(this.lineStart(line), this.lineEnd(line));
  }

  /** The line with comments blanked out (strings kept). */
  noCommentsLineText(line: number): string {
    return this.noComments.slice(this.lineStart(line), this.lineEnd(line));
  }

  isBlankLine(line: number): boolean {
    return line >= 0 && line < this.lineCount ? this.lineExtents('text').first[line] === -1 : isBlank(this.lineText(line));
  }

  /** True when the line contains anything besides comments and whitespace (strings count as code). */
  isCodeLine(line: number): boolean {
    return line >= 0 && line < this.lineCount ? this.lineExtents('noComments').first[line] !== -1 : !isBlank(this.noCommentsLineText(line));
  }

  /** True when the line has a comment but no code. */
  isCommentOnlyLine(line: number): boolean {
    return !this.isBlankLine(line) && !this.isCodeLine(line);
  }

  /** Leading whitespace of the line. */
  indentOf(line: number): string {
    return /^[ \t]*/.exec(this.lineText(line))![0];
  }

  /** Visual indentation width (tabs count as `tabSize`). */
  indentWidth(line: number, tabSize = 4): number {
    let width = 0;
    for (const ch of this.indentOf(line)) {
      width += ch === '\t' ? tabSize - (width % tabSize) : 1;
    }
    return width;
  }

  /** Nearest line before `line` that contains code, or -1. */
  previousCodeLine(line: number): number {
    for (let l = line - 1; l >= 0; l--) {
      if (this.isCodeLine(l)) {
        return l;
      }
    }
    return -1;
  }

  /** Nearest line after `line` that contains code, or -1. */
  nextCodeLine(line: number): number {
    for (let l = line + 1; l < this.lineCount; l++) {
      if (this.isCodeLine(l)) {
        return l;
      }
    }
    return -1;
  }

  // ------------------------------------------------------------------ tokens

  /** Language of the region containing `offset` (differs from `language` only in HTML). */
  languageAt(offset: number): CanonicalLanguage {
    return this.regionAt(offset)?.language ?? this.language;
  }

  /** Region containing `offset`; offsets at or past the end map to the last region. */
  regionAt(offset: number): Region | undefined {
    return findContaining(this.regions, offset) ?? this.regions[this.regions.length - 1];
  }

  /**
   * The JSX child container `{…}` that holds exactly the text `[start, end)`
   * with only spaces or tabs around it on the same line(s), e.g. the braces of
   * `{/* note *\/}` – or `undefined`.
   */
  jsxChildContainerAround(start: number, end: number): JsxChildContainer | undefined {
    if (this.jsxChildContainers.length === 0) {
      return undefined;
    }
    const isSpace = (offset: number): boolean => this.text[offset] === ' ' || this.text[offset] === '\t';
    let open = start - 1;
    while (open >= 0 && isSpace(open)) {
      open--;
    }
    const container = this.jsxContainerByStart.get(open);
    if (!container) {
      return undefined;
    }
    let close = end;
    while (close < this.text.length && isSpace(close)) {
      close++;
    }
    return container.end === close + 1 ? container : undefined;
  }

  /** Comment containing `offset`, if any. */
  commentAt(offset: number): CommentInfo | undefined {
    return findContaining(this.comments, offset);
  }

  /** Comments that start in `[start, end)`, in order. */
  commentsStartingIn(start: number, end: number): CommentInfo[] {
    let lo = 0;
    let hi = this.comments.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.comments[mid].start < start) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const found: CommentInfo[] = [];
    for (let i = lo; i < this.comments.length && this.comments[i].start < end; i++) {
      found.push(this.comments[i]);
    }
    return found;
  }

  /** String-like token (string, template segment, regex literal) containing `offset`, if any. */
  stringAt(offset: number): StringToken | undefined {
    return findContaining(this.strings, offset);
  }

  /** True when `offset` is real code (not inside a comment or string). */
  isCode(offset: number): boolean {
    return !this.commentAt(offset) && !this.stringAt(offset);
  }

  /**
   * Given the offset of a bracket in code, returns the offset of the matching
   * bracket (forward for `([{`, backward for `)]}`), or -1. Brackets inside
   * comments and strings are ignored.
   */
  findMatchingBracket(offset: number): number {
    const ch = this.codeOnly[offset];
    if (ch === undefined || !(OPENERS.includes(ch) || CLOSERS.includes(ch))) {
      return -1;
    }
    return this.bracketPairs()[offset];
  }

  private bracketPairsCache: Int32Array | undefined;

  /**
   * For every bracket in `codeOnly`, the offset of its partner (or -1), built
   * once in linear time. Matches what a scan from the bracket would find:
   * the scan fails at the first mismatched bracket, so every bracket still
   * open at that point has no partner.
   */
  private bracketPairs(): Int32Array {
    if (!this.bracketPairsCache) {
      const code = this.codeOnly;
      const pairs = new Int32Array(code.length).fill(-1);
      pairBrackets(code, pairs, OPENERS, CLOSERS, 1);
      pairBrackets(code, pairs, CLOSERS, OPENERS, -1);
      this.bracketPairsCache = pairs;
    }
    return this.bracketPairsCache;
  }

  /**
   * Offsets of whole-word occurrences of `name`.
   * `in: 'noComments'` (default) also matches inside strings – conservative for
   * "is it used?" questions; `'code'` only matches real code.
   */
  wordOccurrences(name: string, options: { in?: 'noComments' | 'code' | 'text' } = {}): number[] {
    const haystack = options.in === 'code' ? this.codeOnly : options.in === 'text' ? this.text : this.noComments;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<!${WORD_CHAR})${escaped}(?!${WORD_CHAR})`, 'gu');
    const result: number[] = [];
    for (let m = re.exec(haystack); m; m = re.exec(haystack)) {
      result.push(m.index);
    }
    return result;
  }

  /**
   * Number of whole-word occurrences of `name` outside comments (strings
   * included) – same semantics as `wordOccurrences(name).length`, but backed
   * by an index built once per file, so it is cheap to call per identifier.
   */
  wordCount(name: string): number {
    if (!this.wordIndex) {
      this.wordIndex = new Map();
      const re = new RegExp(`${WORD_CHAR}+`, 'gu');
      for (let m = re.exec(this.noComments); m; m = re.exec(this.noComments)) {
        this.wordIndex.set(m[0], (this.wordIndex.get(m[0]) ?? 0) + 1);
      }
    }
    return this.wordIndex.get(name) ?? 0;
  }

  private wordIndex: Map<string, number> | undefined;

  /**
   * The brackets that are open at `offset` in code (innermost last), e.g.
   * `"({"` inside `foo(() => { here })`. Brackets in comments and strings are
   * ignored; unbalanced closers are tolerated.
   */
  openBracketsAt(offset: number): string {
    const snapshots = this.bracketSnapshots();
    const code = this.codeOnly;
    const end = Math.max(0, Math.min(offset, code.length));
    const k = Math.floor(end / BRACKET_CHECKPOINT);
    let stack = snapshots[k];
    for (let i = k * BRACKET_CHECKPOINT; i < end; i++) {
      stack = pushBracket(stack, code[i]);
    }
    return stack;
  }

  private bracketSnapshotsCache: string[] | undefined;

  /**
   * Open-bracket stack before every {@link BRACKET_CHECKPOINT}-th offset,
   * computed lazily, so a lookup costs O(1) amortised even on minified lines.
   */
  private bracketSnapshots(): string[] {
    if (!this.bracketSnapshotsCache) {
      const snapshots: string[] = [];
      const code = this.codeOnly;
      let stack = '';
      for (let i = 0; i < code.length; i++) {
        if (i % BRACKET_CHECKPOINT === 0) {
          snapshots.push(stack);
        }
        stack = pushBracket(stack, code[i]);
      }
      if (code.length % BRACKET_CHECKPOINT === 0) {
        snapshots.push(stack);
      }
      this.bracketSnapshotsCache = snapshots;
    }
    return this.bracketSnapshotsCache;
  }

  private readonly lineExtentsCache: { text?: LineExtents; noComments?: LineExtents } = {};

  /**
   * Per line of `text` or `noComments`: the offsets of its first and last
   * non-blank character (blank as in String#trim), built once in linear time.
   */
  private lineExtents(of: 'text' | 'noComments'): LineExtents {
    let extents = this.lineExtentsCache[of];
    if (!extents) {
      const s = of === 'text' ? this.text : this.noComments;
      const count = this.lineStarts.length;
      const first = new Int32Array(count).fill(-1);
      const last = new Int32Array(count).fill(-1);
      for (let line = 0; line < count; line++) {
        const end = this.lineEnd(line);
        let k = this.lineStarts[line];
        while (k < end && isTrimSpace(s.charCodeAt(k))) {
          k++;
        }
        if (k < end) {
          first[line] = k;
          let e = end - 1;
          while (e > k && isTrimSpace(s.charCodeAt(e))) {
            e--;
          }
          last[line] = e;
        }
      }
      extents = { first, last };
      this.lineExtentsCache[of] = extents;
    }
    return extents;
  }

  // ------------------------------------------------------------------ internals

  private enrichComment(c: RawComment, index: number): CommentInfo {
    const text = this.text;
    const startLine = this.lineAt(c.start);
    const endLine = this.lineAt(Math.max(c.start, c.end - 1));
    const raw = text.slice(c.start, c.end);
    const contentLines = extractContentLines(c, text);
    const firstContent = contentLines.find((l) => l.trim().length > 0) ?? '';
    // Code before the comment on its first line, or after it on its last line
    // (per-line extents, so many comments on one long line stay linear).
    const code = this.lineExtents('noComments');
    let trailing = code.first[startLine] !== -1 && code.first[startLine] < c.start;
    let codeAfter = code.last[endLine] >= c.end;
    // A JSX comment container `{/* … */}` alone on its line is a standalone comment.
    const container = this.jsxChildContainerAround(c.start, c.end);
    if (container) {
      const all = this.lineExtents('text');
      const blankBefore = all.first[startLine] === -1 || all.first[startLine] >= container.start;
      if (blankBefore && all.last[endLine] < container.end) {
        trailing = false;
        codeAfter = false;
      }
    }
    const shebang = c.start === 0 && raw.startsWith('#!');
    const content = contentLines.join('\n');
    return {
      ...c,
      index,
      startLine,
      endLine,
      raw,
      content,
      contentLines,
      trailing,
      codeAfter,
      directive: shebang || raw.startsWith('/*!') || DIRECTIVE_RE.test(firstContent) || isCSpellDirective(content) || isTypeScriptBlockDirective(c, raw),
      license: false,
    };
  }

  /** Marks the leading comment block(s) of the file as license headers when they mention a license. */
  private markLicenseHeader(): void {
    const comments = this.comments as CommentInfo[];
    let i = 0;
    while (i < comments.length) {
      const c = comments[i];
      // Only comments before the first line of code qualify.
      const firstCodeLine = this.firstCodeLine();
      if (firstCodeLine !== -1 && c.startLine >= firstCodeLine) {
        break;
      }
      // Collect the contiguous run of comments starting at i.
      let j = i;
      while (j + 1 < comments.length && comments[j + 1].startLine <= comments[j].endLine + 1) {
        j++;
      }
      const run = comments.slice(i, j + 1);
      if (run.some((r) => LICENSE_RE.test(r.content))) {
        for (const r of run) {
          r.license = true;
        }
      }
      i = j + 1;
    }
  }

  private firstCodeLineCache: number | undefined;

  private firstCodeLine(): number {
    if (this.firstCodeLineCache === undefined) {
      this.firstCodeLineCache = -1;
      for (let l = 0; l < this.lineCount; l++) {
        if (this.isCodeLine(l)) {
          this.firstCodeLineCache = l;
          break;
        }
      }
    }
    return this.firstCodeLineCache;
  }

  private buildGroups(): CommentGroup[] {
    const groups: CommentGroup[] = [];
    let current: CommentInfo[] = [];
    const flush = (): void => {
      if (current.length > 0) {
        groups.push(makeGroup(current));
        current = [];
      }
    };
    for (const c of this.comments) {
      if (c.directive || c.license) {
        flush();
        continue;
      }
      const standaloneLine = c.kind === 'line' && !c.trailing && !c.codeAfter;
      if (!standaloneLine) {
        flush();
        groups.push(makeGroup([c]));
        continue;
      }
      const prev = current[current.length - 1];
      if (prev && (prev.endLine + 1 !== c.startLine || prev.language !== c.language || prev.isDoc !== c.isDoc)) {
        flush();
      }
      current.push(c);
    }
    flush();
    return groups;
  }
}

function makeGroup(comments: CommentInfo[]): CommentGroup {
  const first = comments[0];
  const last = comments[comments.length - 1];
  return {
    comments,
    kind: first.kind,
    language: first.language,
    isDoc: first.isDoc,
    start: first.start,
    end: last.end,
    startLine: first.startLine,
    endLine: last.endLine,
    trailing: comments.length === 1 && first.trailing,
    codeAfter: last.codeAfter,
    lines: comments.flatMap((c) => c.contentLines),
  };
}

/**
 * Records in `pairs`, for every bracket from `openers`, the partner from
 * `closers` that a scan in `direction` reaches at depth zero.
 */
function pairBrackets(code: string, pairs: Int32Array, openers: string, closers: string, direction: 1 | -1): void {
  const stack: number[] = [];
  const first = direction === 1 ? 0 : code.length - 1;
  for (let i = first; i >= 0 && i < code.length; i += direction) {
    const ch = code[i];
    if (openers.includes(ch)) {
      stack.push(i);
      continue;
    }
    const closer = closers.indexOf(ch);
    if (closer === -1 || stack.length === 0) {
      continue;
    }
    const top = stack[stack.length - 1];
    if (openers.indexOf(code[top]) === closer) {
      stack.pop();
      pairs[top] = i;
    } else {
      stack.length = 0;
    }
  }
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        i++;
      }
      starts.push(i + 1);
    } else if (ch === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function findContaining<T extends { start: number; end: number }>(items: readonly T[], offset: number): T | undefined {
  let lo = 0;
  let hi = items.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const item = items[mid];
    if (offset < item.start) {
      hi = mid - 1;
    } else if (offset >= item.end) {
      lo = mid + 1;
    } else {
      return item;
    }
  }
  return undefined;
}

/** Strips comment delimiters and decoration, returning right-trimmed content lines. */
function extractContentLines(c: RawComment, text: string): string[] {
  if (c.kind === 'line') {
    let body = text.slice(c.start, c.end);
    if (c.start === 0 && body.startsWith('#!')) {
      return [body.slice(1).trimEnd()]; // keep "!" so the directive regex recognises it
    }
    switch (c.language) {
      case 'python':
        body = body.replace(/^#+/, '');
        break;
      case 'lua':
        body = body.replace(/^-{2,}/, '');
        break;
      default:
        body = body.replace(/^\/{2,}/, '');
        break;
    }
    return [body.trimEnd()];
  }
  let inner = text.slice(c.contentStart, c.contentEnd);
  if (c.language !== 'html' && c.language !== 'lua') {
    inner = inner.replace(/^\*+/, ''); // /** doc and /*** banners
  }
  const rawLines = inner.split(/\r\n|\r|\n/);
  // Strip `*` gutters only from star-decorated blocks; otherwise a leading `*`
  // is content (e.g. commented-out CSS `* { margin: 0 }`).
  const continuation = rawLines.slice(1).filter((l) => l.trim().length > 0);
  const starred = continuation.length > 0 && continuation.every((l) => /^\s*\*(?!\/)/.test(l));
  const lines = rawLines.map((line, i) => {
    let l = line;
    if (i > 0 && starred) {
      l = l.replace(/^\s*\*(?!\/)\s?/, '');
    }
    return l.trimEnd();
  });
  if (lines.length > 1 && lines[lines.length - 1].trim() === '*') {
    lines[lines.length - 1] = '';
  }
  while (lines.length > 1 && lines[0].trim() === '') {
    lines.shift();
  }
  while (lines.length > 1 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }
  return lines;
}
