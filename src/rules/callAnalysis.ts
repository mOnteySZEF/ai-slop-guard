/**
 * Call-site analysis shared by rules that report or remove function calls:
 * locating a method call's receiver, finding the `if` conditions that guard
 * it, deciding whether evaluating an argument list can have side effects, and
 * removing a call only where it forms a statement of its own.
 *
 * Everything works on `SourceFile.codeOnly`, so brackets, operators and
 * keywords inside comments and string literals are never mistaken for code.
 */
import { deleteLinesEdit, removeStatementEdit } from '../core/fixes';
import { editMovesPragma } from '../core/promotion';
import type { SourceFile } from '../core/source';
import type { CanonicalLanguage, OffsetEdit } from '../core/types';

const IDENTIFIER_CHAR_RE = /[\p{L}\p{N}_$]/u;
const WHITESPACE_RE = /\s/;

/** True for characters that can appear in an identifier of the supported languages. */
export function isIdentifierChar(ch: string | undefined): boolean {
  return ch !== undefined && IDENTIFIER_CHAR_RE.test(ch);
}

/** Offset of the closest non-whitespace character before `offset`, or -1. */
export function previousNonSpace(text: string, offset: number): number {
  let i = Math.min(offset, text.length) - 1;
  while (i >= 0 && WHITESPACE_RE.test(text[i])) {
    i--;
  }
  return i;
}

/** Offset of the first non-whitespace character at or after `offset` (`text.length` when there is none). */
export function nextNonSpace(text: string, offset: number): number {
  let i = Math.max(0, offset);
  while (i < text.length && WHITESPACE_RE.test(text[i])) {
    i++;
  }
  return i;
}

/** The identifier that ends right before `offset`, ignoring whitespace – `def` in `def print(`. */
export function wordBefore(text: string, offset: number): string {
  const end = previousNonSpace(text, offset) + 1;
  let start = end;
  while (start > 0 && isIdentifierChar(text[start - 1])) {
    start--;
  }
  return text.slice(start, end);
}

// ------------------------------------------------------------------ pattern search

/**
 * Searches one text for a global regular expression range by range – the
 * script regions of an HTML file, in ascending order – with the matches that
 * `re.exec` started at each range's start would give. Such a search runs past
 * the range's end to the next match, or to the end of the text, and repeating
 * it for every range costs the length of the text per range; here the match
 * found past one range is kept for the ranges after it, so that ascending
 * ranges are searched in a single pass. Patterns must not match empty text.
 */
export class RangeMatcher {
  /** Leftmost match at or after `searchedFrom` (`null`: none); `undefined` before the first search. */
  private found: RegExpExecArray | null | undefined;
  private searchedFrom = 0;

  constructor(
    private readonly re: RegExp,
    private readonly text: string,
  ) {}

  /** Matches starting in `[from, to)`, in order. */
  *matchesIn(from: number, to: number): Generator<RegExpExecArray> {
    for (let m = this.firstFrom(from); m && m.index < to; m = this.firstFrom(m.index + Math.max(1, m[0].length))) {
      yield m;
    }
  }

  /** The leftmost match starting at or after `from`. Whether a match starts at an offset does not depend on where the search began. */
  private firstFrom(from: number): RegExpExecArray | null {
    const known = this.found;
    if (known === undefined || from < this.searchedFrom || (known !== null && known.index < from)) {
      this.re.lastIndex = from;
      this.found = this.re.exec(this.text);
      this.searchedFrom = from;
    }
    return this.found ?? null;
  }
}

/** Matches of the global regular expression `re` that start in `[from, to)` of `text`. */
export function matchesIn(re: RegExp, text: string, from = 0, to = text.length): Generator<RegExpExecArray> {
  return new RangeMatcher(re, text).matchesIn(from, to);
}

// ------------------------------------------------------------------ nesting

const depthCache = new WeakMap<SourceFile, Int32Array>();

function bracketDelta(ch: string): number {
  if (ch === '(' || ch === '[' || ch === '{') {
    return 1;
  }
  return ch === ')' || ch === ']' || ch === '}' ? -1 : 0;
}

function lineStartDepths(file: SourceFile): Int32Array {
  const cached = depthCache.get(file);
  if (cached) {
    return cached;
  }
  const depths = new Int32Array(file.lineCount);
  const code = file.codeOnly;
  let depth = 0;
  for (let line = 0; line < file.lineCount; line++) {
    depths[line] = depth;
    const end = file.lineEndWithBreak(line);
    for (let i = file.lineStart(line); i < end; i++) {
      depth = Math.max(0, depth + bracketDelta(code[i]));
    }
  }
  depthCache.set(file, depths);
  return depths;
}

/** Long lines (minified code) keep a depth checkpoint every this many characters, so no query scans more. */
const CHECKPOINT_INTERVAL = 512;
const checkpointCache = new WeakMap<SourceFile, Map<number, Int32Array>>();

/** Bracket depth at every `CHECKPOINT_INTERVAL`-th character of `line`. */
function lineCheckpoints(file: SourceFile, line: number): Int32Array {
  let lines = checkpointCache.get(file);
  if (!lines) {
    lines = new Map();
    checkpointCache.set(file, lines);
  }
  const cached = lines.get(line);
  if (cached) {
    return cached;
  }
  const start = file.lineStart(line);
  const end = file.lineEndWithBreak(line);
  const checkpoints = new Int32Array(Math.floor((end - start) / CHECKPOINT_INTERVAL) + 1);
  const code = file.codeOnly;
  let depth = lineStartDepths(file)[line];
  for (let i = start; i < end; i++) {
    if ((i - start) % CHECKPOINT_INTERVAL === 0) {
      checkpoints[(i - start) / CHECKPOINT_INTERVAL] = depth;
    }
    depth = Math.max(0, depth + bracketDelta(code[i]));
  }
  lines.set(line, checkpoints);
  return checkpoints;
}

/** Number of brackets of any kind open at `offset`, ignoring comments and strings. */
export function nestingDepth(file: SourceFile, offset: number): number {
  const line = file.lineAt(offset);
  const lineStart = file.lineStart(line);
  const checkpoint = Math.floor((offset - lineStart) / CHECKPOINT_INTERVAL);
  let depth = checkpoint > 0 ? lineCheckpoints(file, line)[checkpoint] : lineStartDepths(file)[line];
  const code = file.codeOnly;
  for (let i = lineStart + checkpoint * CHECKPOINT_INTERVAL; i < offset; i++) {
    depth = Math.max(0, depth + bracketDelta(code[i]));
  }
  return depth;
}

/**
 * True when a logical Python line starts on `line`: false for blank and
 * comment-only lines and for continuation lines of strings or bracketed expressions.
 */
export function startsLogicalLine(file: SourceFile, line: number): boolean {
  if (!file.isCodeLine(line)) {
    return false;
  }
  const first = file.lineStart(line) + file.indentOf(line).length;
  const literal = file.stringAt(first);
  return !(literal && literal.start < file.lineStart(line)) && nestingDepth(file, first) === 0;
}

// ------------------------------------------------------------------ guards

/** `{` offsets with their matching `}` (text length when unclosed) and innermost enclosing `{` index. */
interface BraceTree {
  opens: number[];
  closes: number[];
  parents: number[];
}

const braceCache = new WeakMap<SourceFile, BraceTree>();
const headerLineCache = new WeakMap<SourceFile, Int32Array>();
const PYTHON_IF_RE = /^\s*(?:el)?if\b(.*)/;
const PYTHON_INLINE_IF_RE = /^\s*(?:el)?if\b(.*):\s*$/;
const PYTHON_FUNCTION_RE = /^\s*(?:async\s+)?def\b/;

function braceTree(file: SourceFile): BraceTree {
  const cached = braceCache.get(file);
  if (cached) {
    return cached;
  }
  const tree: BraceTree = { opens: [], closes: [], parents: [] };
  const stack: number[] = [];
  const code = file.codeOnly;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '{') {
      tree.parents.push(stack.length > 0 ? stack[stack.length - 1] : -1);
      stack.push(tree.opens.length);
      tree.opens.push(i);
      tree.closes.push(code.length);
    } else if (code[i] === '}' && stack.length > 0) {
      tree.closes[stack.pop()!] = i;
    }
  }
  braceCache.set(file, tree);
  return tree;
}

/** Blocks examined around a statement: deeper nesting is generated code, and walking it per call is quadratic. */
const MAX_ENCLOSING_BRACES = 64;

/** Offsets of the `{` of the innermost blocks enclosing `offset` (at most `MAX_ENCLOSING_BRACES`), innermost first. */
function enclosingBraces(file: SourceFile, offset: number): number[] {
  const { opens, closes, parents } = braceTree(file);
  let lo = 0;
  let hi = opens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (opens[mid] < offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const braces: number[] = [];
  for (let i = lo - 1; i >= 0 && braces.length < MAX_ENCLOSING_BRACES; i = parents[i]) {
    if (closes[i] > offset) {
      braces.push(opens[i]);
    }
  }
  return braces;
}

/** Condition of the `if (…)` whose closing `)` is at `close`, or `undefined` for other parenthesised code. */
function ifCondition(file: SourceFile, close: number): string | undefined {
  const open = file.findMatchingBracket(close);
  return open >= 0 && wordBefore(file.codeOnly, open) === 'if' ? file.noComments.slice(open + 1, close) : undefined;
}

const DIRECTIVE_RE = /^\s*#\s*(if|elif|else|endif)\b(.*)$/;
const CONDITIONAL_ATTRIBUTE_RE = /\[\s*(?:System\s*\.\s*Diagnostics\s*\.\s*)?Conditional(?:Attribute)?\s*\(\s*"([^"]*)"/g;
const directiveCache = new WeakMap<SourceFile, ReadonlyArray<string | undefined>>();

/** For every line, the conditions of the enclosing `#if` / `#elif` branches (C#), or `undefined` outside them. */
function directiveConditions(file: SourceFile): ReadonlyArray<string | undefined> {
  const cached = directiveCache.get(file);
  if (cached) {
    return cached;
  }
  const conditions: Array<string | undefined> = [];
  const branches: string[] = [];
  for (let line = 0; line < file.lineCount; line++) {
    const directive = DIRECTIVE_RE.exec(file.noCommentsLineText(line));
    if (directive) {
      if (directive[1] !== 'if') {
        branches.pop();
      }
      if (directive[1] !== 'endif') {
        branches.push(directive[1] === 'else' ? '' : directive[2]);
      }
    }
    conditions.push(branches.some((branch) => branch !== '') ? branches.join(' ') : undefined);
  }
  directiveCache.set(file, conditions);
  return conditions;
}

/** Declaration text before the `{` at `brace`, back to the end of the previous statement or block – attributes included. */
function declarationHead(file: SourceFile, brace: number): string {
  const code = file.codeOnly;
  let i = brace - 1;
  while (i >= 0 && code[i] !== ';' && code[i] !== '{' && code[i] !== '}') {
    i--;
  }
  return file.noComments.slice(i + 1, brace);
}

/** C# guards: `#if DEBUG` regions and methods marked `[Conditional("DEBUG")]`. */
function csharpGuards(file: SourceFile, offset: number, braces: readonly number[]): string[] {
  const guards: string[] = [];
  const directive = directiveConditions(file)[file.lineAt(offset)];
  if (directive !== undefined) {
    guards.push(directive);
  }
  for (const brace of braces) {
    for (const m of declarationHead(file, brace).matchAll(CONDITIONAL_ATTRIBUTE_RE)) {
      guards.push(m[1]);
    }
  }
  return guards;
}

/**
 * How far before `&&` the condition of `cond && call()` is read: enough for
 * any switch, and bounded so that minified lines – `a&&console.log(1);` many
 * times over – are not read from their start for every call.
 */
const MAX_AND_GUARD_LENGTH = 200;

function braceGuards(file: SourceFile, offset: number): string[] {
  const code = file.codeOnly;
  const before = previousNonSpace(code, offset);
  const guards: Array<string | undefined> = [];
  if (code[before] === ')') {
    guards.push(ifCondition(file, before));
  } else if (code[before] === '&' && code[before - 1] === '&') {
    const lineStart = file.lineStart(file.lineAt(before));
    guards.push(file.noComments.slice(Math.max(lineStart, before - 1 - MAX_AND_GUARD_LENGTH), before - 1));
  }
  const braces = enclosingBraces(file, offset);
  for (const brace of braces) {
    const head = previousNonSpace(code, brace);
    if (code[head] === ')') {
      guards.push(ifCondition(file, head));
    }
  }
  if (file.languageAt(offset) === 'csharp') {
    guards.push(...csharpGuards(file, offset, braces));
  }
  return guards.filter((guard): guard is string => guard !== undefined);
}

/**
 * For every line, the nearest earlier logical Python line indented less – the
 * header of its block – or -1 at module level. One pass with an indentation stack.
 */
function pythonHeaderLines(file: SourceFile): Int32Array {
  const cached = headerLineCache.get(file);
  if (cached) {
    return cached;
  }
  const headers = new Int32Array(file.lineCount).fill(-1);
  const open: number[] = [];
  const indentOfOpen = (k: number): number => file.indentWidth(open[k]);
  for (let line = 0; line < file.lineCount; line++) {
    const indent = file.indentWidth(line);
    const logical = startsLogicalLine(file, line);
    while (logical && open.length > 0 && indentOfOpen(open.length - 1) >= indent) {
      open.pop();
    }
    let k = open.length - 1;
    while (k >= 0 && indentOfOpen(k) >= indent) {
      k--;
    }
    headers[line] = k >= 0 ? open[k] : -1;
    if (logical) {
      open.push(line);
    }
  }
  headerLineCache.set(file, headers);
  return headers;
}

/**
 * Headers of the Python blocks enclosing the line of `offset`, innermost first
 * (comments blanked). With `withinFunction`, the walk ends at the enclosing
 * `def`, whose body runs elsewhere; class bodies run where they stand.
 */
export function* pythonHeaders(file: SourceFile, offset: number, withinFunction: boolean): Generator<string> {
  const headers = pythonHeaderLines(file);
  for (let l = headers[file.lineAt(offset)]; l >= 0; l = headers[l]) {
    const header = file.noCommentsLineText(l);
    if (withinFunction && PYTHON_FUNCTION_RE.test(header)) {
      return;
    }
    yield header;
  }
}

function pythonGuards(file: SourceFile, offset: number): string[] {
  const guards: string[] = [];
  const lineStart = file.lineStart(file.lineAt(offset));
  const colon = previousNonSpace(file.noComments, offset);
  // `if cond: stmt` – only a statement right after the colon qualifies, and testing that first
  // spares reading the line from its start for every statement of `if x: a(); b(); …`.
  const afterColon = colon >= lineStart && file.noComments[colon] === ':';
  const inline = afterColon ? PYTHON_INLINE_IF_RE.exec(file.noComments.slice(lineStart, offset)) : null;
  if (inline) {
    guards.push(inline[1]);
  }
  for (const header of pythonHeaders(file, offset, false)) {
    const condition = PYTHON_IF_RE.exec(header);
    if (condition) {
      guards.push(condition[1]);
    }
  }
  return guards;
}

/**
 * Conditions of the `if` statements guarding the statement at `offset`,
 * innermost first: enclosing `if (…) { … }` blocks, a brace-less `if (…)`,
 * a `cond && call()` prefix, or enclosing Python `if …:` blocks – also around
 * the enclosing `def`, which then only exists when the condition holds.
 * Comments are blanked; string literals are kept.
 */
export function guardingConditions(file: SourceFile, offset: number): string[] {
  return file.languageAt(offset) === 'python' ? pythonGuards(file, offset) : braceGuards(file, offset);
}

const PYTHON_TRY_RE = /^\s*try\s*:/;

/** True for the `{` of a `try { … }` or `try (resources) { … }` block. */
function opensTryBlock(file: SourceFile, brace: number): boolean {
  const code = file.codeOnly;
  const before = previousNonSpace(code, brace);
  if (code[before] === ')') {
    const open = file.findMatchingBracket(before);
    return open >= 0 && wordBefore(code, open) === 'try';
  }
  return wordBefore(code, brace) === 'try';
}

/**
 * True when the statement at `offset` lies in the body of a `try` block, so
 * that an exception raised while evaluating it is observed by a handler.
 */
export function insideTryBody(file: SourceFile, offset: number): boolean {
  if (file.languageAt(offset) === 'python') {
    for (const header of pythonHeaders(file, offset, true)) {
      if (PYTHON_TRY_RE.test(header)) {
        return true;
      }
    }
    return false;
  }
  return enclosingBraces(file, offset).some((brace) => opensTryBlock(file, brace));
}

// ------------------------------------------------------------------ receivers

/**
 * Start of the receiver of the member access whose `.` is at `dot`: `e` in
 * `e.printStackTrace()`, `ex.getCause()` in `ex.getCause().printStackTrace()`,
 * including a leading `new`. Returns -1 when the receiver is not a chain of
 * names, calls and index expressions (e.g. a parenthesised expression).
 */
export function receiverStart(file: SourceFile, dot: number): number {
  const code = file.codeOnly;
  let i = previousNonSpace(code, dot);
  for (;;) {
    if (i < 0) {
      return -1;
    }
    if (code[i] === ')' || code[i] === ']') {
      const open = file.findMatchingBracket(i);
      if (open < 0) {
        return -1;
      }
      i = previousNonSpace(code, open);
      continue;
    }
    if (!isIdentifierChar(code[i])) {
      return -1;
    }
    let start = i;
    while (start > 0 && isIdentifierChar(code[start - 1])) {
      start--;
    }
    const before = previousNonSpace(code, start);
    if (before >= 0 && code[before] === '.') {
      i = previousNonSpace(code, before);
      continue;
    }
    return wordBefore(code, start) === 'new' ? previousNonSpace(code, start) - 2 : start;
  }
}

// ------------------------------------------------------------------ side effects

type CallFamily = 'js' | 'python' | 'csharp' | 'java' | 'lua';

interface PureCalls {
  /** Free functions, e.g. `String(x)`, `len(x)`. */
  functions: ReadonlySet<string>;
  /** Dotted names, e.g. `JSON.stringify`. */
  qualified: ReadonlySet<string>;
  /** Methods that are pure on any receiver, e.g. `.toString()`. */
  methods: ReadonlySet<string>;
  /** Methods that are pure only on a literal receiver, e.g. Python `", ".join(names)`. */
  literalMethods: ReadonlySet<string>;
  /** Methods running a callback: pure only when the callback is written inline (its body is checked too). */
  callbacks: ReadonlySet<string>;
}

const NONE: ReadonlySet<string> = new Set();

const PURE_CALLS: Readonly<Record<CallFamily, PureCalls>> = {
  js: {
    functions: new Set(['String', 'Number', 'Boolean', 'parseInt', 'parseFloat', 'isNaN', 'isFinite']),
    qualified: new Set([
      'JSON.stringify',
      'Object.keys',
      'Object.values',
      'Object.entries',
      'Array.isArray',
      'Array.from',
      'util.inspect',
      'Number.isNaN',
      'Math.round',
      'Math.floor',
      'Math.ceil',
      'Math.abs',
      'Math.min',
      'Math.max',
      'Date.now',
      'performance.now',
    ]),
    methods: new Set([
      'toString',
      'toFixed',
      'toPrecision',
      'toUpperCase',
      'toLowerCase',
      'trim',
      'toISOString',
      'toLocaleString',
      'join',
      'slice',
      'keys',
      'values',
      'entries',
      'includes',
      'indexOf',
    ]),
    literalMethods: NONE,
    callbacks: new Set(['map', 'filter']),
  },
  python: {
    functions: new Set(['str', 'repr', 'len', 'type', 'format', 'int', 'float', 'bool', 'round', 'abs', 'isinstance', 'id', 'hex']),
    qualified: new Set(['json.dumps', 'pprint.pformat', 'time.time', 'time.perf_counter']),
    methods: new Set(['format', 'keys', 'values', 'items', 'upper', 'lower', 'strip']),
    literalMethods: new Set(['join']),
    callbacks: NONE,
  },
  csharp: {
    functions: NONE,
    qualified: new Set([
      'string.Format',
      'String.Format',
      'string.Join',
      'String.Join',
      'string.Concat',
      'String.Concat',
      'JsonSerializer.Serialize',
      'JsonConvert.SerializeObject',
    ]),
    methods: new Set(['ToString', 'GetType', 'ToUpper', 'ToLower', 'ToUpperInvariant', 'ToLowerInvariant', 'Trim']),
    literalMethods: NONE,
    callbacks: new Set(['Select', 'Where']),
  },
  java: {
    functions: NONE,
    qualified: new Set([
      'String.format',
      'String.valueOf',
      'String.join',
      'Arrays.toString',
      'Arrays.deepToString',
      'Objects.toString',
      'Integer.toString',
      'Long.toString',
      'Double.toString',
    ]),
    methods: new Set(['toString', 'getMessage', 'getLocalizedMessage', 'getClass', 'getName', 'getSimpleName', 'length', 'size', 'isEmpty', 'name', 'ordinal']),
    literalMethods: NONE,
    callbacks: NONE,
  },
  lua: {
    functions: new Set(['tostring', 'tonumber', 'type', 'inspect']),
    qualified: new Set(['string.format', 'string.rep', 'table.concat', 'os.time', 'os.clock', 'os.date']),
    methods: new Set(['format', 'rep', 'upper', 'lower', 'len', 'sub']),
    literalMethods: NONE,
    callbacks: NONE,
  },
};

/** Assignment operators, but not `==`, `===`, `!=`, `!==`, `<=`, `>=` or `=>`. */
const ASSIGNMENT = String.raw`(?:^|[^=!<>])=(?![=>])|<<=|>>>?=`;

const EFFECT_OPERATORS: Readonly<Record<CallFamily, RegExp | undefined>> = {
  js: new RegExp(String.raw`\+\+|--|${ASSIGNMENT}|\b(?:await|yield|new|delete)\b`),
  csharp: new RegExp(String.raw`\+\+|--|${ASSIGNMENT}|\b(?:await|new)\b`),
  java: new RegExp(String.raw`\+\+|--|${ASSIGNMENT}|\bnew\b`),
  python: /:=|\b(?:await|yield)\b/,
  lua: undefined,
};

/** Words that may precede `(` without making it a call. */
const NOT_CALLEES: ReadonlySet<string> = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'throw',
  'typeof',
  'void',
  'in',
  'of',
  'instanceof',
  'function',
  'async',
  'not',
  'and',
  'or',
  'is',
  'lambda',
  'else',
  'elif',
  'sizeof',
  'nameof',
  'default',
  'checked',
  'unchecked',
  'when',
  'case',
  'with',
  'assert',
]);

function callFamily(language: CanonicalLanguage): CallFamily | undefined {
  switch (language) {
    case 'typescript':
    case 'javascript':
      return 'js';
    case 'python':
    case 'csharp':
    case 'java':
    case 'lua':
      return language;
    default:
      return undefined;
  }
}

function calleeStart(code: string, last: number, family: CallFamily): number {
  let i = last;
  while (i > 0) {
    const prev = code[i - 1];
    if (isIdentifierChar(prev) || prev === '.' || prev === '?' || (family === 'lua' && prev === ':')) {
      i--;
    } else {
      break;
    }
  }
  return i;
}

function hasInlineCallback(code: string, paren: number): boolean {
  let depth = 0;
  for (let i = paren; i < code.length; i++) {
    if (code[i] === '(') {
      depth++;
    } else if (code[i] === ')' && --depth === 0) {
      return /=>|->|\blambda\b|\bfunction\b/.test(code.slice(paren + 1, i));
    }
  }
  return false;
}

/** True when the `(` at `paren` is grouping, or a call of a function known to be pure. */
function isPureParen(code: string, paren: number, family: CallFamily): boolean {
  let last = previousNonSpace(code, paren);
  if (last < 0) {
    return true;
  }
  if (family === 'js' && code[last] === '.' && code[last - 1] === '?') {
    last = previousNonSpace(code, last - 1); // optional call `f?.()`
  }
  const ch = code[last];
  if (ch === ')' || ch === ']') {
    return false;
  }
  if (ch === '>') {
    return code[last - 1] === '=' || code[last - 1] === '-';
  }
  if (!isIdentifierChar(ch)) {
    return true;
  }
  const start = calleeStart(code, last, family);
  const chain = code.slice(start, last + 1).replace(/\?/g, '').replace(/:/g, '.');
  if (NOT_CALLEES.has(chain) || wordBefore(code, start) === 'function') {
    return true;
  }
  const pure = PURE_CALLS[family];
  const name = chain.slice(chain.lastIndexOf('.') + 1);
  if (!chain.includes('.')) {
    return pure.functions.has(name);
  }
  if (chain.startsWith('.') && pure.literalMethods.has(name)) {
    return true;
  }
  if (pure.qualified.has(chain.replace(/^\./, ''))) {
    return true;
  }
  if (pure.callbacks.has(name)) {
    return hasInlineCallback(code, paren);
  }
  return pure.methods.has(name);
}

/** Python comprehensions, generator expressions and `*` unpacking iterate – and may exhaust – an iterator. */
const PYTHON_ITERATION_RE = /\bfor\b|(?:^|[[(,{])\s*\*(?!\*)/;

/** True for a JS spread (`[...it]`, `f(...it)`) that iterates its operand; object spread `{...o}` does not. */
function hasJsIteratingSpread(code: string): boolean {
  const open: string[] = [];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      open.push(ch);
    } else if (ch === ')' || ch === ']' || ch === '}') {
      open.pop();
    } else if (ch === '.' && code.startsWith('...', i)) {
      if (open[open.length - 1] !== '{') {
        return true;
      }
      i += 2;
    }
  }
  return false;
}

/** True when evaluating `code` may consume an iterator or generator, which removal would leave unconsumed. */
function iteratesArguments(code: string, family: CallFamily): boolean {
  if (family === 'js') {
    return hasJsIteratingSpread(code);
  }
  return family === 'python' && PYTHON_ITERATION_RE.test(code);
}

/**
 * True when evaluating `code` (an argument list with comments and strings
 * blanked) may have side effects: increments, assignments, `await`/`yield`,
 * `new`, `delete`, iteration that may exhaust an iterator (spread,
 * comprehensions), or calls of anything but a small allow-list of pure helpers.
 */
export function hasSideEffects(code: string, language: CanonicalLanguage): boolean {
  const family = callFamily(language);
  if (!family) {
    return true;
  }
  if (EFFECT_OPERATORS[family]?.test(code) || iteratesArguments(code, family)) {
    return true;
  }
  for (let paren = code.indexOf('('); paren !== -1; paren = code.indexOf('(', paren + 1)) {
    if (!isPureParen(code, paren, family)) {
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ argument code

function firstStringAfter(file: SourceFile, offset: number): number {
  const strings = file.strings;
  let lo = 0;
  let hi = strings.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (strings[mid].start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** Number of `{` that open an interpolation hole in `literal` (0 when it is not interpolated). */
function interpolationOpener(literal: string, language: CanonicalLanguage): number {
  if (language === 'python') {
    return /^[A-Za-z]*[fFtT][A-Za-z]*['"]/.test(literal) ? 1 : 0;
  }
  if (language === 'csharp') {
    const prefix = /^@?(\$+)@?"/.exec(literal);
    return prefix ? prefix[1].length : 0;
  }
  return 0;
}

function interpolationHoles(literal: string, opener: number): string[] {
  const holes: string[] = [];
  let i = 0;
  while (i < literal.length) {
    if (literal[i] !== '{') {
      i++;
      continue;
    }
    let run = 0;
    while (literal[i + run] === '{') {
      run++;
    }
    i += run;
    const opens = opener === 1 ? run % 2 === 1 : run >= opener;
    if (!opens) {
      continue;
    }
    const start = i;
    let depth = 1;
    while (i < literal.length && depth > 0) {
      if (literal[i] === '{') {
        depth++;
      } else if (literal[i] === '}') {
        depth--;
      }
      i++;
    }
    holes.push(literal.slice(start, depth === 0 ? i - 1 : i));
  }
  return holes;
}

/**
 * Code of the argument list between the brackets at `open` and `close`, with
 * comments and string literals blanked, followed by the expressions embedded
 * in interpolated strings (Python f-strings, C# `$"…"`), which are code too.
 * JS template literals need no extra step: their `${…}` parts are already code.
 */
export function argumentCode(file: SourceFile, open: number, close: number): string {
  const parts = [file.codeOnly.slice(open + 1, close)];
  for (let i = firstStringAfter(file, open); i < file.strings.length && file.strings[i].start < close; i++) {
    const token = file.strings[i];
    const literal = file.text.slice(token.start, token.end);
    const opener = interpolationOpener(literal, token.language);
    if (opener > 0) {
      parts.push(...interpolationHoles(literal, opener));
    }
  }
  return parts.join('\n');
}

/** True when a JS template literal between `open` and `close` is tagged – `tag\`…\`` calls `tag`. */
function hasTaggedTemplate(file: SourceFile, open: number, close: number): boolean {
  for (let i = firstStringAfter(file, open); i < file.strings.length && file.strings[i].start < close; i++) {
    const token = file.strings[i];
    if (file.text[token.start] !== '`') {
      continue;
    }
    const before = file.codeOnly[previousNonSpace(file.codeOnly, token.start)];
    if (isIdentifierChar(before) || before === ')' || before === ']') {
      return true;
    }
  }
  return false;
}

const LITERAL_RE = /^(?:[-+]?\d[\d_.eExXa-fA-F]*|true|false|null|undefined|nil|None|True|False)$/;

/** True when the arguments between `open` and `close` are nothing but literals, so evaluating them cannot throw. */
export function hasOnlyLiteralArguments(file: SourceFile, open: number, close: number): boolean {
  return argumentCode(file, open, close)
    .split(/[\s,]+/)
    .every((token) => token === '' || LITERAL_RE.test(token));
}

/**
 * True when evaluating the arguments between the brackets at `open` and
 * `close` may have side effects (see {@link hasSideEffects}), including the
 * expressions in interpolated strings and calls of JS template tags.
 */
export function argumentsHaveSideEffects(file: SourceFile, open: number, close: number): boolean {
  const language = file.languageAt(open);
  if (hasSideEffects(argumentCode(file, open, close), language)) {
    return true;
  }
  return (language === 'javascript' || language === 'typescript') && hasTaggedTemplate(file, open, close);
}

// ------------------------------------------------------------------ statement removal

const JS_CONTINUATION = new Set(['.', '(', '[', '`', '?', ':', '+', '-', '*', '/', '%', '&', '|', '^', '<', '>', '=', ',', '!']);
const LUA_CONTINUATION = new Set(['.', '(', '[', '{', ':', '"', "'", '+', '-', '*', '/', '%', '^', '<', '>', '=', '~', ',']);
const LUA_OPEN_LINE_END_RE =
  /(?:[=,([{+\-*/%^#<>~.]|(?<![\p{L}\p{N}_])(?:return|and|or|not|local|function|in|until|if|elseif|while))$/u;

function continuesOnNextLine(file: SourceFile, next: number, language: CanonicalLanguage): boolean {
  const ch = file.noComments[next];
  if (language === 'lua') {
    return LUA_CONTINUATION.has(ch) || /^(?:and|or)(?![\p{L}\p{N}_])/u.test(file.noComments.slice(next, next + 4));
  }
  return JS_CONTINUATION.has(ch);
}

/**
 * True when nothing after `end` can make the call part of a larger
 * expression: C# and Java need the closing `;`; JavaScript and Lua must not
 * continue with an operator or bracket on the following line.
 */
function terminatesStatement(file: SourceFile, end: number, language: CanonicalLanguage, regionEnd: number): boolean {
  if (language === 'python') {
    return true;
  }
  const next = nextNonSpace(file.noComments, end);
  const needsSemicolon = language === 'csharp' || language === 'java';
  if (next >= regionEnd) {
    return !needsSemicolon;
  }
  if (file.noComments[next] === ';') {
    return true;
  }
  if (needsSemicolon) {
    return false;
  }
  return file.lineAt(next) === file.lineAt(end) || !continuesOnNextLine(file, next, language);
}

function luaPredecessorAllowsRemoval(file: SourceFile, start: number): boolean {
  const prev = file.previousCodeLine(file.lineAt(start));
  return prev < 0 || !LUA_OPEN_LINE_END_RE.test(file.noCommentsLineText(prev).trimEnd());
}

/** True when a line starting at `next` would continue an unterminated line before it (`(`, `[`, a template, `+x` …). */
function continuesPreviousLine(file: SourceFile, next: number, language: CanonicalLanguage): boolean {
  if (language === 'lua') {
    return continuesOnNextLine(file, next, language);
  }
  const ch = file.noComments[next];
  const prefixUpdate = (ch === '+' || ch === '-') && file.noComments[next + 1] === ch;
  return ch !== '!' && !prefixUpdate && JS_CONTINUATION.has(ch);
}

/**
 * True when removing the statement `[start, end)` would join its neighbours
 * into one expression: in `a = b⏎console.log(x);⏎(f)()` automatic semicolon
 * insertion separates `b` from `(f)()` only because of the call between them.
 */
function joinsNeighbours(file: SourceFile, start: number, end: number, language: CanonicalLanguage): boolean {
  if (language !== 'javascript' && language !== 'typescript' && language !== 'lua') {
    return false;
  }
  const region = file.regionAt(start);
  const text = file.noComments;
  const prev = previousNonSpace(text, start);
  if (prev < (region?.start ?? 0) || text[prev] === ';' || (language !== 'lua' && (text[prev] === '{' || text[prev] === ':'))) {
    return false;
  }
  let next = nextNonSpace(text, end);
  if (text[next] === ';') {
    next = nextNonSpace(text, next + 1);
  }
  return next < (region?.end ?? text.length) && file.lineAt(next) > file.lineAt(end) && continuesPreviousLine(file, next, language);
}

/** Half-open offset range. */
type Span = readonly [start: number, end: number];

const templateHoleCache = new WeakMap<SourceFile, Span[]>();

/** The outermost `${…}` holes of JS template literals, sorted, as spans between the template segments around them. */
function templateHoles(file: SourceFile): Span[] {
  const cached = templateHoleCache.get(file);
  if (cached) {
    return cached;
  }
  const holes: Span[] = [];
  const opened: number[] = [];
  for (const token of file.strings) {
    if (token.language !== 'javascript' && token.language !== 'typescript') {
      continue;
    }
    const first = file.text[token.start];
    const open = first === '}' ? opened.pop() : undefined;
    if (open !== undefined) {
      while (holes.length > 0 && holes[holes.length - 1][0] > open) {
        holes.pop(); // nested in the hole that closes here
      }
      holes.push([open, token.start]);
    }
    if ((first === '`' || first === '}') && file.text.startsWith('${', token.end - 2)) {
      opened.push(token.end);
    }
  }
  templateHoleCache.set(file, holes);
  return holes;
}

/**
 * True when `offset` is in expression position although no `(` or `[` is
 * open: inside a template literal's `${…}`, or in a `{…}` that is assigned
 * (`onClick={…}` in JSX, `x = {…}`), where removing the expression would leave
 * an empty `${}` or `={}`.
 */
function inExpressionBraces(file: SourceFile, offset: number): boolean {
  const holes = templateHoles(file);
  let lo = 0;
  let hi = holes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (holes[mid][0] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo > 0 && offset < holes[lo - 1][1]) {
    return true;
  }
  const brace = enclosingBraces(file, offset)[0];
  return brace !== undefined && file.codeOnly[previousNonSpace(file.codeOnly, brace)] === '=';
}

/**
 * True when C# preprocessor directives (`#if UNITY_EDITOR`) precede the
 * statement and the code before them does not end a statement or block – the
 * statement may then be the body of a brace-less `if`.
 */
function followsOpenDirective(file: SourceFile, start: number): boolean {
  let prev = file.previousCodeLine(file.lineAt(start));
  if (prev < 0 || !file.noCommentsLineText(prev).trimStart().startsWith('#')) {
    return false;
  }
  while (prev >= 0 && file.noCommentsLineText(prev).trimStart().startsWith('#')) {
    prev = file.previousCodeLine(prev);
  }
  return prev >= 0 && !/[;{}]\s*$/.test(file.noCommentsLineText(prev));
}

/** True for the first statement of an HTML `<script>` region, whose predecessor line is the tag itself. */
function opensEmbeddedRegion(file: SourceFile, start: number): boolean {
  const region = file.regionAt(start);
  if (file.language !== 'html' || !region || region.start === 0) {
    return false;
  }
  const line = file.lineAt(start);
  return file.lineAt(region.start) < line && file.codeOnly.slice(region.start, file.lineStart(line)).trim() === '';
}

/**
 * Deletes the lines of the first statement of an HTML `<script>` region.
 * `undefined` when other code shares those lines, when a block comment crosses
 * their first or last line (`log(1); /* note` … `*\/ foo();` – deleting the
 * lines would cut it in half), or when a tool directive is on them or between
 * the tag and the statement (`// eslint-disable-next-line` would move on to
 * the next statement), or when a string literal after it would become the
 * script's directive prologue (`'use strict'`).
 */
function ownLinesEdit(file: SourceFile, start: number, end: number): OffsetEdit | undefined {
  const startLine = file.lineAt(start);
  if (file.noComments.slice(file.lineStart(startLine), start).trim() !== '') {
    return undefined;
  }
  const code = file.codeOnly;
  let e = end;
  while (code[e] === ' ' || code[e] === '\t') {
    e++;
  }
  if (code[e] === ';') {
    e++;
  }
  const endLine = file.lineAt(Math.max(start, e - 1));
  if (file.noComments.slice(e, file.lineEnd(endLine)).trim() !== '') {
    return undefined;
  }
  const from = file.lineStart(startLine);
  const to = file.lineEnd(endLine);
  const regionStart = file.regionAt(start)?.start ?? 0;
  const crossing = file.commentAt(from);
  if (crossing && crossing.start < from) {
    return undefined;
  }
  const comments = file.commentsStartingIn(Math.min(regionStart, from), to);
  if (comments.some((c) => c.end > to || c.directive)) {
    return undefined;
  }
  const edit = deleteLinesEdit(file, startLine, endLine);
  return editMovesPragma(file, edit) ? undefined : edit;
}

/**
 * Removes the call expression `[start, end)` when it is a statement of its
 * own: not nested in brackets or template holes, not continued on the next
 * line, not the body of a brace-less `if`, and not the only thing keeping its
 * neighbours apart. Returns `undefined` whenever removal could change
 * behaviour or break the syntax; see `removeStatementEdit` for the
 * line-level checks and Python's `pass` insertion.
 */
export function removeCallStatementEdit(file: SourceFile, start: number, end: number): OffsetEdit | undefined {
  const language = file.languageAt(start);
  const regionEnd = file.regionAt(start)?.end ?? file.text.length;
  if (!terminatesStatement(file, end, language, regionEnd) || joinsNeighbours(file, start, end, language)) {
    return undefined;
  }
  if ((language === 'python' || language === 'lua') && nestingDepth(file, start) > 0) {
    return undefined;
  }
  if (language === 'lua' && !luaPredecessorAllowsRemoval(file, start)) {
    return undefined;
  }
  if ((language === 'javascript' || language === 'typescript') && inExpressionBraces(file, start)) {
    return undefined;
  }
  if (language === 'csharp' && followsOpenDirective(file, start)) {
    return undefined;
  }
  if (opensEmbeddedRegion(file, start)) {
    return ownLinesEdit(file, start, end);
  }
  return removeStatementEdit(file, start, end);
}
