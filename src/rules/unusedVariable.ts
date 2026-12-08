import { removeStatementEdit } from '../core/fixes';
import { t } from '../core/i18n';
import { isJsLike } from '../core/languages';
import { safeRegExp } from '../core/options';
import type { CommentInfo, SourceFile } from '../core/source';
import type { CanonicalLanguage, Finding, Fix, FixSafety, Rule, ScanOptions } from '../core/types';
import { findDeclarations, type Declaration } from './declarationParsing';
import { WORD_CHAR_CLASS } from './identifierUsage';
import { classifyInitializer } from './initializerAnalysis';

const LANGUAGES: readonly CanonicalLanguage[] = ['typescript', 'javascript', 'python', 'csharp', 'java', 'lua'];

const NEVER_REPORTED: ReadonlySet<string> = new Set(['_', 'self', 'this']);

/** A direct `eval(…)`; member calls such as `page.$eval(…)` or `window.eval(…)` cannot see locals. */
const JS_DIRECT_EVAL = /(?<![\w$])(?<!\.\s*)eval\s*\(/;

/**
 * Files that read locals without naming them (`locals()`, frame inspection,
 * `eval`/`exec` of computed source) or that deliberately silence
 * unused-variable warnings are skipped entirely.
 */
const OPT_OUT_PATTERNS: Readonly<Partial<Record<CanonicalLanguage, RegExp>>> = {
  typescript: JS_DIRECT_EVAL,
  javascript: JS_DIRECT_EVAL,
  python:
    /\b(?:locals|vars)\s*\(\s*\)|(?<!\.\s*)\b(?:eval|exec)\s*\(|\b(?:__builtins__|builtins)\s*\.\s*(?:eval|exec)\b|\bf_locals\b|\b_getframe\b|\bcurrentframe\b/,
  lua: /\bdebug\s*\.\s*getlocal\b/,
  csharp: /#\s*pragma\s+warning\s+disable(?:[ \t]*$|[^\r\n]*\b(?:CS0168|CS0219|IDE0059)\b)/m,
  java: /@SuppressWarnings\s*\([^)]*\bunused\b/,
};

/**
 * A sloppy-mode `with (obj)` statement: `var x = 1` inside it assigns `obj.x`
 * when that property exists. Matched on code only, so prose does not count.
 */
const JS_WITH_STATEMENT = /(?<![\w$])(?<!\.\s*)with\s*\(/;

const WORD_RE = new RegExp(`${WORD_CHAR_CLASS}+`, 'gu');
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i;
/** `require("x")` / `require "x"` with only string arguments (code view: strings blanked). */
const REQUIRE_CODE_RE = /^require\s*\(?\s*\)?$/;
const REQUIRE_TEXT_RE = /^require\s*\(?\s*["'`[]/;
const SILENCING_DIRECTIVE_RE =
  /\b(?:noqa|eslint|ts-ignore|ts-expect-error|tslint|jshint|biome-ignore|oxlint|deno-lint|pylint|pyright|mypy|ruff|luacheck|selene|diagnostic|NOSONAR|nolint|noinspection|ReSharper)\b|\btype:\s*ignore\b/i;
/** Directives that cover exactly the line after them. */
const NEXT_LINE_DIRECTIVE_RE =
  /(?:eslint|oxlint)-disable-next-line\b|\btslint\s*:\s*disable-next-line\b|\bpylint\s*:\s*disable-next\b|@diagnostic\s+disable-next-line\b|\bdeno-lint-ignore(?![-\w])/i;
/**
 * Directives that cover the next statement, past blank and comment lines:
 * TypeScript looks for `@ts-ignore` above `//` lines, Biome, JetBrains and
 * ReSharper suppress the next syntax node.
 */
const NEXT_STATEMENT_DIRECTIVE_RE = /@ts-(?:ignore|expect-error)\b|\bbiome-ignore(?![-\w])|\bnoinspection\b|\bReSharper\s+disable\s+once\b/i;
/** Directives that cover only the line they are on. */
const SAME_LINE_DIRECTIVE_RE =
  /(?:eslint|oxlint)-disable-line\b|\btslint\s*:\s*disable-line\b|\bjshint\s+ignore\s*:\s*line\b|@diagnostic\s+disable-line\b|\bnoqa\b|\btype\s*:\s*ignore\b|\bpyright\s*:\s*ignore\b|\bNOSONAR\b/i;
/** Directives that switch warnings off or on from where they stand, even after code. */
const REGION_DIRECTIVE_RE =
  /(?:eslint|oxlint)-(?:disable|enable)(?![-\w])|\btslint\s*:\s*(?:disable|enable)(?![-\w])|\bjshint\s+ignore\s*:\s*(?:start|end)\b|\bReSharper\s+(?:disable|restore)\s+(?!once\b)/i;

/**
 * Reports simple local variables whose name occurs nowhere else in the file
 * (strings count as a use, comments do not).
 */
export const unusedVariableRule: Rule = {
  id: 'unused-variable',
  languages: LANGUAGES,
  check(file, options) {
    if (!LANGUAGES.includes(file.language) || DECLARATION_FILE_RE.test(file.fileName ?? '') || optsOut(file)) {
      return [];
    }
    const directives = toolDirectives(file);
    const declarations = findDeclarations(file, unusedNameFilter(file, options)).filter(
      (declaration) => !isRequireBinding(file, declaration) && !isAnnotated(file, declaration, directives.covered),
    );
    const plans = declarations.map((declaration) => planFix(file, declaration, directives.anchors));
    const removed = new RemovedStatements(file, declarations, plans);
    return declarations.map((declaration, i) => toFinding(declaration, finalFix(file, declaration, plans[i], removed)));
  },
};

/**
 * Standalone directives that switch another tool's unused-variable warnings
 * off for the rest of the file rather than for one line. Such files are
 * skipped like C# files with `#pragma warning disable CS0219`.
 */
const FILE_SILENCING_DIRECTIVES: readonly RegExp[] = [
  /^\s*(?:eslint|oxlint)-disable(?![-\w])(?:\s*(?:--.*)?$|.*\bno-unused-vars\b)/,
  /^\s*jshint\b.*\bunused\s*:\s*false\b/,
  /^\s*(?:flake8|ruff)\s*:\s*noqa\b(?!\s*:)|^\s*ruff\s*:\s*noqa\s*:.*\bF841\b/,
  /^\s*pylint\s*:\s*disable\s*=.*\b(?:unused-variable|W0612|all)\b/,
  /^\s*pyright\s*:.*\breportUnusedVariable\s*=\s*false\b/,
  /^\s*luacheck\s*:\s*(?:ignore\s*$|ignore\b.*(?<!\d)(?:211|21|2)(?!\d)|no\s+unused\b)/,
  /^\s*@diagnostic\s+disable\s*(?:$|:.*\bunused-local\b)/,
  /^\s*ReSharper\s+disable\s+(?!once\b).*\bUnusedVariable\b/,
];

function optsOut(file: SourceFile): boolean {
  if (OPT_OUT_PATTERNS[file.language]?.test(file.noComments)) {
    return true;
  }
  if (file.language === 'javascript' && JS_WITH_STATEMENT.test(file.codeOnly)) {
    return true;
  }
  return file.comments.some((c) => c.directive && !c.trailing && FILE_SILENCING_DIRECTIVES.some((re) => re.test(c.content)));
}

/** True for names that occur exactly once and may be reported. */
function unusedNameFilter(file: SourceFile, options: ScanOptions): (name: string) => boolean {
  const counts = wordCounts(file.noComments);
  const mentioned = wordsUsedInComments(file);
  const ignored = safeRegExp(options.unusedIgnorePattern);
  return (name) =>
    counts.get(name) === 1 && !mentioned.has(name) && !NEVER_REPORTED.has(name) && !ignored?.test(name) && !isImplicitlyUsed(file, name);
}

/**
 * Counts all words in one pass. A word is a maximal run of the characters
 * `SourceFile.wordOccurrences` treats as identifier characters, so a count
 * of 1 means exactly `wordOccurrences(name).length === 1` without one
 * full-text search per declaration.
 */
function wordCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [word] of text.matchAll(WORD_RE)) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
}

/**
 * Words that count as a use although they sit in a comment: names in
 * directives (`@jsx h`, `eslint-disable-line no-unused-vars`), names inside
 * the braces of JSDoc comments (`@type {typeof DEFAULTS}`, `{@link LIMIT}`,
 * which the TypeScript checker resolves – prose and `@see NAME` it does not)
 * and, in JSX files, everything in trailing comments – the lexer reads JSX
 * text such as `<a>https://example.com/{path}</a>` or `<p>Use /* to match</p>`
 * as one.
 */
function wordsUsedInComments(file: SourceFile): Set<string> {
  const words = new Set<string>();
  for (const comment of file.comments) {
    let text: string | undefined;
    if (comment.directive || (file.jsx && comment.trailing)) {
      text = comment.raw;
    } else if (comment.isDoc && isJsLike(comment.language)) {
      text = bracedText(comment.raw);
    }
    if (text) {
      wordCounts(text).forEach((_, word) => words.add(word));
    }
  }
  return words;
}

/** The parts of `text` inside (possibly nested) curly braces, joined by spaces. */
function bracedText(text: string): string {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{' && depth++ === 0) {
      start = i + 1;
    } else if (text[i] === '}' && depth > 0 && --depth === 0) {
      parts.push(text.slice(start, i));
    }
  }
  if (depth > 0) {
    parts.push(text.slice(start));
  }
  return parts.join(' ');
}

/** Where other tools' directives (`# noqa`, `// eslint-disable-next-line` …) apply. */
interface ToolDirectives {
  /** Lines whose declarations a directive silences. */
  covered: Set<number>;
  /**
   * Sorted lines holding, after code, a directive that reaches past its own
   * line (`x = 1; // @ts-expect-error`): deleting such a line would lift the
   * suppression of the code after it.
   */
  anchors: number[];
}

type DirectiveScope = 'own-line' | 'next-line' | 'next-statement' | 'onwards';

/**
 * Collects the directives that silence another tool's warnings, each within
 * that tool's own scope – see {@link directiveScope}. Slop Guard's own
 * suppressions are left to the scanner.
 */
function toolDirectives(file: SourceFile): ToolDirectives {
  const covered = new Set<number>();
  const anchors: number[] = [];
  const nextCodeLine = forwardNextCodeLine(file);
  for (const comment of file.comments) {
    if (!comment.directive || !SILENCING_DIRECTIVE_RE.test(comment.content)) {
      continue;
    }
    const { startLine, endLine } = comment;
    const scope = directiveScope(comment);
    switch (scope) {
      case 'own-line':
        covered.add(startLine).add(endLine);
        break;
      case 'next-line':
        covered.add(endLine + 1);
        break;
      case 'next-statement':
        covered.add(nextCodeLine(endLine));
        break;
      case 'onwards':
        covered.add(startLine).add(endLine).add(endLine + 1);
        break;
    }
    if (scope !== 'own-line' && comment.trailing) {
      anchors.push(startLine);
    }
    if (scope !== 'own-line' && comment.codeAfter) {
      anchors.push(endLine);
    }
  }
  return { covered, anchors };
}

/**
 * What a directive covers: `eslint-disable-line`, `# noqa` and other
 * directives after code (`x = 1  # pylint: disable=…`) cover their own line;
 * `eslint-disable-next-line` and its kin exactly the line after them, also
 * when they follow code; `@ts-expect-error` and friends the next line of code.
 * Region directives (`/* eslint-disable no-console *\/`) and other standalone
 * ones (`# pylint: disable=…`, `-- luacheck: ignore 212`) mark the declaration
 * right below them as deliberate.
 */
function directiveScope(comment: CommentInfo): DirectiveScope {
  const { content } = comment;
  if (NEXT_LINE_DIRECTIVE_RE.test(content)) {
    return 'next-line';
  }
  if (NEXT_STATEMENT_DIRECTIVE_RE.test(content)) {
    return 'next-statement';
  }
  if (SAME_LINE_DIRECTIVE_RE.test(content)) {
    return 'own-line';
  }
  if (REGION_DIRECTIVE_RE.test(content)) {
    return 'onwards';
  }
  return comment.trailing || comment.codeAfter ? 'own-line' : 'next-line';
}

/** True when a sorted list holds a line in `first..last`. */
function hasLineIn(sorted: readonly number[], first: number, last: number): boolean {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < first) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < sorted.length && sorted[lo] <= last;
}

/**
 * `file.nextCodeLine` for non-decreasing lines in linear total time, so that
 * a run of thousands of directive lines is not rescanned once per directive.
 */
function forwardNextCodeLine(file: SourceFile): (line: number) => number {
  let from = Infinity;
  let next = -1;
  return (line) => {
    // No code line lies strictly between `from` and `next` (or after `from` when `next` is -1).
    if (line < from || (next >= 0 && next <= line)) {
      from = line;
      next = file.nextCodeLine(line);
    }
    return next;
  };
}

/** A directive covering the line where the declaration or its name starts marks it as deliberate. */
function isAnnotated(file: SourceFile, declaration: Declaration, annotated: ReadonlySet<number>): boolean {
  return annotated.has(file.lineAt(declaration.statementStart)) || annotated.has(file.lineAt(declaration.nameStart));
}

/** `const x = require("y")` and `local x = require "y"` belong to the unused-import rule. */
function isRequireBinding(file: SourceFile, declaration: Declaration): boolean {
  const value = declaration.initializer;
  if (!value) {
    return false;
  }
  return REQUIRE_CODE_RE.test(file.codeOnly.slice(value.start, value.end)) && REQUIRE_TEXT_RE.test(file.noComments.slice(value.start, value.end));
}

/**
 * Names that tooling or the runtime reads without a visible reference:
 * Python dunders (`__tracebackhide__`), Lua's `_ENV` and React for the classic JSX transform.
 */
function isImplicitlyUsed(file: SourceFile, name: string): boolean {
  switch (file.language) {
    case 'python':
      return /^__\w+__$/.test(name);
    case 'lua':
      return name === '_ENV';
    default:
      return file.jsx && name === 'React';
  }
}

function toFinding(declaration: Declaration, fix: Fix | undefined): Finding {
  return {
    start: declaration.nameStart,
    end: declaration.nameStart + declaration.name.length,
    message: t('"{0}" is declared but never used', declaration.name),
    key: declaration.name,
    fix,
  };
}

/** A fix as first planned for one declaration, before its neighbours are considered. */
interface PlannedFix {
  fix: Fix;
  /** True when the fix deletes the whole statement (rather than keeping its call). */
  removesStatement: boolean;
}

function planFix(file: SourceFile, declaration: Declaration, anchors: readonly number[]): PlannedFix | undefined {
  const { initializer } = declaration;
  const kind = initializer ? classifyInitializer(file, initializer.start, initializer.end, file.language) : 'literal';
  const [first, last] = statementLines(file, declaration);
  const removable = !hasLineIn(anchors, first, last);
  switch (kind) {
    case 'literal':
    case 'function':
      return removable ? removeDeclaration(file, declaration, 'safe') : undefined;
    case 'reference':
      return removable ? removeDeclaration(file, declaration, 'review') : undefined;
    case 'call':
      return initializer && keepInitializer(file, declaration, initializer.start);
    default:
      return undefined;
  }
}

function removeDeclaration(file: SourceFile, declaration: Declaration, safety: FixSafety): PlannedFix | undefined {
  const edit = removeStatementEdit(file, declaration.statementStart, declaration.statementEnd);
  return edit && { fix: { title: t('Remove unused variable "{0}"', declaration.name), safety, edits: [edit] }, removesStatement: true };
}

/**
 * Drops only the binding (`const x = `), leaving the call as an expression
 * statement. Call chains never start with a bracket, so this cannot create an
 * ASI hazard in semicolon-free JavaScript.
 */
function keepInitializer(file: SourceFile, declaration: Declaration, valueStart: number): PlannedFix | undefined {
  if (!occupiesOwnLines(file, declaration)) {
    return undefined;
  }
  const fix: Fix = {
    title: t('Remove unused variable "{0}" but keep the call', declaration.name),
    safety: 'review',
    edits: [{ start: declaration.statementStart, end: valueStart, newText: '' }],
  };
  return { fix, removesStatement: false };
}

function occupiesOwnLines(file: SourceFile, declaration: Declaration): boolean {
  const { statementStart, statementEnd } = declaration;
  const startLine = file.lineAt(statementStart);
  if (file.noComments.slice(file.lineStart(startLine), statementStart).trim() !== '') {
    return false;
  }
  const code = file.codeOnly;
  let end = statementEnd;
  while (code[end] === ' ' || code[end] === '\t') {
    end++;
  }
  if (code[end] === ';') {
    end++;
  }
  return file.noComments.slice(end, file.lineEnd(file.lineAt(statementEnd))).trim() === '';
}

// ------------------------------------------------------------------ neighbouring removals

/**
 * The declarations whose planned fix deletes the statement, by line, with
 * memoised walks across runs of them – so that a file with thousands of
 * consecutive removable declarations is still processed in linear time.
 */
class RemovedStatements {
  private readonly lastLineOf = new Map<number, number>();
  private readonly firstLineOf = new Map<number, number>();
  private readonly keptAfter = new Map<number, number>();
  private readonly openBefore = new Map<number, boolean>();

  constructor(
    private readonly file: SourceFile,
    declarations: readonly Declaration[],
    plans: ReadonlyArray<PlannedFix | undefined>,
  ) {
    declarations.forEach((declaration, i) => {
      if (plans[i]?.removesStatement) {
        const [first, last] = statementLines(file, declaration);
        this.lastLineOf.set(first, last);
        this.firstLineOf.set(last, first);
      }
    });
  }

  /** First line of the removed statement ending on `line`, if any. */
  startingFrom(line: number): number | undefined {
    return this.firstLineOf.get(line);
  }

  /** First code line after `line` that does not start a removed statement (-1 at the end of the file). */
  keptLineAfter(line: number): number {
    const skipped: number[] = [];
    let next = this.file.nextCodeLine(line);
    for (let end = this.lastLineOf.get(next); end !== undefined; end = this.lastLineOf.get(next)) {
      const known = this.keptAfter.get(next);
      if (known !== undefined) {
        next = known;
        break;
      }
      skipped.push(next);
      next = this.file.nextCodeLine(end);
    }
    skipped.forEach((first) => this.keptAfter.set(first, next));
    return next;
  }

  /**
   * True when `line`, or a line before the removed statements ending on it,
   * fails `ends` – i.e. some line that may end up right before the gap left
   * by the removals does not end its statement.
   */
  leavesOpenLine(line: number, ends: (line: number) => boolean): boolean {
    const visited: number[] = [];
    let open = false;
    for (let prev = line; prev >= 0; ) {
      const known = this.openBefore.get(prev);
      if (known !== undefined) {
        open = known;
        break;
      }
      if (!ends(prev)) {
        open = true;
        break;
      }
      const first = this.firstLineOf.get(prev);
      if (first === undefined) {
        break;
      }
      visited.push(prev);
      prev = this.file.previousCodeLine(first);
    }
    visited.forEach((last) => this.openBefore.set(last, open));
    return open;
  }
}

function statementLines(file: SourceFile, declaration: Declaration): [number, number] {
  return [file.lineAt(declaration.statementStart), file.lineAt(Math.max(declaration.statementStart, declaration.statementEnd - 1))];
}

/**
 * Each removal is planned for its declaration alone; this checks what
 * deleting it – possibly together with the declarations around it – does to
 * the code left behind.
 */
function finalFix(file: SourceFile, declaration: Declaration, plan: PlannedFix | undefined, removed: RemovedStatements): Fix | undefined {
  if (!plan?.removesStatement) {
    return plan?.fix;
  }
  const [first, last] = statementLines(file, declaration);
  switch (file.language) {
    case 'python':
      return closesEmptiedBlock(file, first, last, removed) ? withPass(file, plan.fix, first, last) : plan.fix;
    case 'typescript':
    case 'javascript':
    case 'lua':
      return mergesNeighbours(file, first, last, removed) ? undefined : plan.fix;
    default:
      return plan.fix;
  }
}

/**
 * True when the statement on `first..last` ends its Python block and every
 * statement before it in that block is removed too, so deleting them all
 * would leave the block empty. Only the last statement of a block walks
 * back, which keeps the total work linear.
 */
function closesEmptiedBlock(file: SourceFile, first: number, last: number, removed: RemovedStatements): boolean {
  const indent = file.indentWidth(first);
  const next = file.nextCodeLine(last);
  if (next >= 0 && file.indentWidth(next) >= indent) {
    return false;
  }
  let prev = file.previousCodeLine(first);
  for (let start = removed.startingFrom(prev); start !== undefined && file.indentWidth(start) === indent; start = removed.startingFrom(prev)) {
    prev = file.previousCodeLine(start);
  }
  return prev >= 0 && file.indentWidth(prev) < indent && file.noCommentsLineText(prev).trimEnd().endsWith(':');
}

function withPass(file: SourceFile, fix: Fix, first: number, last: number): Fix {
  const start = file.lineStart(first) + file.indentOf(first).length;
  return { ...fix, edits: [{ start, end: file.lineEnd(last), newText: 'pass' }] };
}

/** Lines starting like this continue the expression on the line above them (no ASI). */
const JS_MERGING_START = /^(?:[([`/<]|[+-](?![+-]))/;
/** Lua reads `f\n(g)()` as one call. */
const LUA_MERGING_START = /^\(/;

/**
 * True when deleting the statement on `first..last` (and any removed
 * declarations next to it) could join the code before it with a following
 * line that starts with `(`, `[`, a template literal …: semicolon-free
 * `a = b\n(c)()` is the call `b(c)()`.
 */
function mergesNeighbours(file: SourceFile, first: number, last: number, removed: RemovedStatements): boolean {
  const next = removed.keptLineAfter(last);
  const merging = file.language === 'lua' ? LUA_MERGING_START : JS_MERGING_START;
  if (next < 0 || !merging.test(file.noCommentsLineText(next).trimStart())) {
    return false;
  }
  return removed.leavesOpenLine(file.previousCodeLine(first), (line) => endsStatement(file, line));
}

/** True when `line` ends with a `;` (or, outside Lua, opens a block), after which no expression continues. */
function endsStatement(file: SourceFile, line: number): boolean {
  const text = file.noCommentsLineText(line).trimEnd();
  return text.endsWith(';') || (file.language !== 'lua' && text.endsWith('{'));
}
