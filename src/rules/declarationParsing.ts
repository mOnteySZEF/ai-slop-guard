/**
 * Locates simple local variable declarations for the unused-variable rule.
 *
 * Parsing is regex- and bracket-based and deliberately narrow: whenever the
 * shape or the scope of a declaration is uncertain it is skipped, because a
 * missed finding is acceptable while a false one is not.
 */
import type { SourceFile } from '../core/source';

/** Half-open offset range into the scanned text. */
export interface Span {
  start: number;
  end: number;
}

/** A declaration of exactly one name, as written in the source. */
export interface Declaration {
  name: string;
  nameStart: number;
  /** First character of the statement: keyword, modifier, type or (Python) the name itself. */
  statementStart: number;
  /** End of the statement's last token, excluding a terminating `;`. */
  statementEnd: number;
  /** Absent for declarations without a value (`let x;`, `local x`). */
  initializer?: Span;
}

/** Cheap pre-check deciding whether a name deserves a full parse. */
export type CandidateFilter = (name: string) => boolean;

/**
 * Finds the single-name local declarations of `file` whose name passes
 * `isCandidate`. Unsupported languages yield nothing.
 */
export function findDeclarations(file: SourceFile, isCandidate: CandidateFilter): Declaration[] {
  switch (file.language) {
    case 'typescript':
    case 'javascript':
      return findJsDeclarations(file, isCandidate);
    case 'python':
      return findPythonDeclarations(file, isCandidate);
    case 'csharp':
    case 'java':
      return findTypedDeclarations(file, isCandidate);
    case 'lua':
      return findLuaDeclarations(file, isCandidate);
    default:
      return [];
  }
}

const LUA_BLOCK_OPENERS: ReadonlySet<string> = new Set(['function', 'if', 'do', 'repeat']);
const LUA_BLOCK_CLOSERS: ReadonlySet<string> = new Set(['end', 'until']);

/**
 * Change in Lua block nesting caused by a keyword. `for` and `while` are not
 * counted because their bodies always open with `do`.
 */
export function luaBlockDelta(word: string): number {
  if (LUA_BLOCK_OPENERS.has(word)) {
    return 1;
  }
  return LUA_BLOCK_CLOSERS.has(word) ? -1 : 0;
}

// ------------------------------------------------------------------ shared scanning

const OPENERS = '([{';
const CLOSERS = ')]}';
const OPENER_OF: ReadonlyMap<string, string> = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
]);

/** Where a scan stopped: `end` is just after the last token, `at` is the terminator's offset. */
interface Stop {
  end: number;
  at: number;
}

interface OpenBracket {
  char: string;
  offset: number;
}

function* matchesOf(re: RegExp, text: string): Generator<RegExpExecArray> {
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    yield m;
  }
}

function isLineBreak(ch: string | undefined): boolean {
  return ch === '\n' || ch === '\r';
}

/** True for the `\r` of a `\r\n` pair, so that each line break is examined once. */
function isFirstHalfOfCrlf(code: string, i: number): boolean {
  return code[i] === '\r' && code[i + 1] === '\n';
}

/** First offset at or after `from` that is neither whitespace nor comment. */
function skipSpace(file: SourceFile, from: number, crossLines = true): number {
  const text = file.noComments;
  let i = from;
  while (i < text.length && /\s/.test(text[i]) && (crossLines || !isLineBreak(text[i]))) {
    i++;
  }
  return i;
}

function stopAt(file: SourceFile, from: number, at: number): Stop {
  const text = file.noComments;
  let end = at;
  while (end > from && /\s/.test(text[end - 1])) {
    end--;
  }
  return { end, at };
}

/** Line breaks inside multi-line strings and block comments do not end statements. */
function isMaskedBreak(file: SourceFile, offset: number): boolean {
  return file.stringAt(offset) !== undefined || file.commentAt(offset) !== undefined;
}

function previousCodeIndex(code: string, offset: number): number {
  let i = offset - 1;
  while (i >= 0 && /\s/.test(code[i])) {
    i--;
  }
  return i;
}

function previousWord(code: string, offset: number): string {
  const end = previousCodeIndex(code, offset) + 1;
  let start = end;
  while (start > 0 && /[\w$]/.test(code[start - 1])) {
    start--;
  }
  return code.slice(start, end);
}

/** For every offset (ascending), the brackets open at that point, outermost first. */
function enclosingBrackets(code: string, offsets: readonly number[]): OpenBracket[][] {
  const result: OpenBracket[][] = [];
  const stack: OpenBracket[] = [];
  for (let i = 0; i < code.length && result.length < offsets.length; i++) {
    while (result.length < offsets.length && offsets[result.length] <= i) {
      result.push([...stack]);
    }
    const ch = code[i];
    if (OPENERS.includes(ch)) {
      stack.push({ char: ch, offset: i });
    } else if (OPENER_OF.has(ch) && stack[stack.length - 1]?.char === OPENER_OF.get(ch)) {
      stack.pop();
    }
  }
  while (result.length < offsets.length) {
    result.push([...stack]);
  }
  return result;
}

const HEADER_LIMIT = 400;

/** Whitespace-normalised code between the previous statement boundary and the `{` at `brace`. */
function blockHeader(code: string, brace: number): string {
  const limit = Math.max(0, brace - HEADER_LIMIT);
  let depth = 0;
  let i = brace - 1;
  for (; i >= limit; i--) {
    const ch = code[i];
    if (ch === ')' || ch === ']') {
      depth++;
    } else if (ch === '(' || ch === '[') {
      if (depth === 0) {
        break;
      }
      depth--;
    } else if (depth === 0 && (ch === ';' || ch === '{' || ch === '}')) {
      break;
    }
  }
  return code
    .slice(i + 1, brace)
    .replace(/\s+/g, ' ')
    .trim();
}

type HeaderOf = (brace: number) => string;

/** {@link blockHeader} memoised per brace, since declarations in the same blocks share their headers. */
function blockHeaders(code: string): HeaderOf {
  const cache = new Map<number, string>();
  return (brace) => {
    let header = cache.get(brace);
    if (header === undefined) {
      header = blockHeader(code, brace);
      cache.set(brace, header);
    }
    return header;
  };
}

/**
 * True when a `,` is followed by another declarator (`let a = 1, b`) rather
 * than by a generic argument (`new Map<string, number>()`).
 */
const DECLARATOR_AHEAD = /^\s*(?:[[{]|[A-Za-z_$][\w$]*[ \t]*(?:[=,;:!\r\n]|$))/;

function declaratorFollows(code: string, comma: number): boolean {
  return DECLARATOR_AHEAD.test(code.slice(comma + 1, comma + 200));
}

// ------------------------------------------------------------------ TypeScript / JavaScript

const JS_DECLARATION_RE = /^[ \t]*(const|let|var)[ \t]+([A-Za-z_$][\w$]*)(?![\w$])/gm;
/** Top-level `import`/`export` at column 0 (dynamic `import(…)` and `import.meta` excluded). */
const JS_MODULE_RE = /^(?:import|export)(?![\w$])(?![ \t]*[(.])/m;
const JS_VALUE_OPEN_END = /(?:[=+\-*/%&|^!~<>?:,.([{]|\b(?:typeof|instanceof|in|of|new|await|void|delete|yield|as|satisfies))$/;
const JS_TYPE_OPEN_END = /(?:[=|&,:<([{.?]|=>|\b(?:keyof|typeof|extends|infer|is|readonly|unique))$/;
const JS_VALUE_CONTINUATION = /^(?:[.?:+\-*/%&|^=<>,([`]|!=|(?:in|instanceof|as|satisfies)(?![\w$]))/;
const JS_TYPE_CONTINUATION = /^(?:[|&.<?:=]|extends(?![\w$]))/;
const JS_INCREMENT = /(?:\+\+|--)$/;
const JS_LEADING_INCREMENT = /^(?:\+\+|--)/;

type JsMode = 'type' | 'value';

interface JsMatch {
  keyword: string;
  keywordStart: number;
  name: string;
  nameStart: number;
}

function findJsDeclarations(file: SourceFile, isCandidate: CandidateFilter): Declaration[] {
  const found: JsMatch[] = [];
  for (const m of matchesOf(JS_DECLARATION_RE, file.codeOnly)) {
    const [whole, keyword, name] = m;
    if (isCandidate(name)) {
      found.push({ keyword, name, keywordStart: m.index + whole.indexOf(keyword), nameStart: m.index + whole.length - name.length });
    }
  }
  if (found.length === 0) {
    return [];
  }
  const isModule = JS_MODULE_RE.test(file.codeOnly);
  const frames = enclosingBrackets(file.codeOnly, found.map((f) => f.keywordStart));
  const headerOf = blockHeaders(file.codeOnly);
  const result: Declaration[] = [];
  found.forEach((match, i) => {
    const declaration = jsScopeAllows(file, match, frames[i], isModule, headerOf) ? parseJsDeclaration(file, match) : undefined;
    if (declaration) {
      result.push(declaration);
    }
  });
  return result;
}

/**
 * Rejects exported and ambient declarations, `for (…)` heads and – in scripts,
 * where top-level bindings are globals shared with other scripts – anything
 * not provably local.
 */
function jsScopeAllows(file: SourceFile, match: JsMatch, frames: readonly OpenBracket[], isModule: boolean, headerOf: HeaderOf): boolean {
  if (/^(?:export|declare)$/.test(previousWord(file.codeOnly, match.keywordStart))) {
    return false;
  }
  if (frames.length > 0 && frames[frames.length - 1].char !== '{') {
    return false;
  }
  const headers = frames.filter((f) => f.char === '{').map((f) => headerOf(f.offset));
  if (headers.some((h) => /\bdeclare\b/.test(h))) {
    return false;
  }
  if (isModule) {
    return true;
  }
  return match.keyword === 'var' ? headers.some(isJsFunctionHeader) : headers.length > 0;
}

function isJsFunctionHeader(header: string): boolean {
  return /\bfunction\b.*\)$/.test(header) || header.endsWith('=>');
}

function parseJsDeclaration(file: SourceFile, match: JsMatch): Declaration | undefined {
  const code = file.codeOnly;
  let declaredEnd = match.nameStart + match.name.length;
  let boundary = skipSpace(file, declaredEnd, false);
  if (code[boundary] === ':' && file.language === 'typescript') {
    const type = scanJs(file, boundary + 1, 'type');
    if (!type) {
      return undefined;
    }
    declaredEnd = type.end;
    boundary = type.at;
  }
  const base = { name: match.name, nameStart: match.nameStart, statementStart: match.keywordStart };
  if (code[boundary] === '=' && code[boundary + 1] !== '=' && code[boundary + 1] !== '>') {
    const start = skipSpace(file, boundary + 1);
    const value = start < code.length ? scanJs(file, start, 'value') : undefined;
    return value && value.end > start ? { ...base, statementEnd: value.end, initializer: { start, end: value.end } } : undefined;
  }
  if (match.keyword === 'const' || !jsStatementEndsAt(file, boundary)) {
    return undefined;
  }
  return { ...base, statementEnd: declaredEnd };
}

function jsStatementEndsAt(file: SourceFile, offset: number): boolean {
  const ch = file.codeOnly[offset];
  if (ch === undefined || ch === ';' || ch === '}') {
    return true;
  }
  return isLineBreak(ch) && !jsContinues(file, offset, 'value');
}

/**
 * Scans a type annotation (up to its `=`) or an initializer (up to the end
 * of the statement, honouring ASI). Returns `undefined` when another
 * declarator follows or the shape is not understood.
 */
function scanJs(file: SourceFile, from: number, mode: JsMode): Stop | undefined {
  const code = file.codeOnly;
  const typeMode = mode === 'type';
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (ch === '=' && code[i + 1] === '>') {
      i++;
      continue;
    }
    if (OPENERS.includes(ch) || (typeMode && ch === '<')) {
      depth++;
      continue;
    }
    if (CLOSERS.includes(ch) || (typeMode && ch === '>')) {
      if (depth === 0) {
        return ch === '>' ? undefined : stopAt(file, from, i);
      }
      depth--;
      continue;
    }
    if (depth > 0) {
      continue;
    }
    if (ch === ';' || (typeMode && ch === '=')) {
      return stopAt(file, from, i);
    }
    if (ch === ',' && (typeMode || declaratorFollows(code, i))) {
      return undefined;
    }
    if (isLineBreak(ch) && !isFirstHalfOfCrlf(code, i) && !isMaskedBreak(file, i) && !jsContinues(file, i, mode)) {
      return stopAt(file, from, i);
    }
  }
  return stopAt(file, from, code.length);
}

/** Decides whether the statement continues past the line break at `breakOffset` (no ASI). */
function jsContinues(file: SourceFile, breakOffset: number, mode: JsMode): boolean {
  const line = file.lineAt(breakOffset);
  if (!file.isCodeLine(line)) {
    return true;
  }
  const lineStart = file.lineStart(line);
  const before = file.noComments.slice(lineStart, breakOffset).trimEnd();
  if (!file.stringAt(lineStart + before.length - 1)) {
    if (JS_INCREMENT.test(before)) {
      return false;
    }
    if ((mode === 'type' ? JS_TYPE_OPEN_END : JS_VALUE_OPEN_END).test(before)) {
      return true;
    }
  }
  const next = file.nextCodeLine(line);
  if (next < 0) {
    return false;
  }
  const after = file.noCommentsLineText(next).trimStart();
  if (JS_LEADING_INCREMENT.test(after)) {
    return false;
  }
  return (mode === 'type' ? JS_TYPE_CONTINUATION : JS_VALUE_CONTINUATION).test(after);
}

// ------------------------------------------------------------------ Python

const PY_ASSIGNMENT_RE = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*(:(?!=)|=(?!=))/gm;
const PY_KEYWORDS: ReadonlySet<string> = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'case',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'match',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);
/** Characters that turn a following `=` into a comparison or augmented assignment. */
const PY_COMPOUND_EQUALS_PREFIX = /[=!<>:+\-*/%&|^@]/;

type PythonMode = 'annotation' | 'value';

function findPythonDeclarations(file: SourceFile, isCandidate: CandidateFilter): Declaration[] {
  const result: Declaration[] = [];
  let functionStatements: boolean[] | undefined;
  for (const m of matchesOf(PY_ASSIGNMENT_RE, file.codeOnly)) {
    const [whole, name, operator] = m;
    if (!isCandidate(name) || PY_KEYWORDS.has(name)) {
      continue;
    }
    const nameStart = m.index + whole.indexOf(name);
    const line = file.lineAt(nameStart);
    functionStatements ??= pythonFunctionStatementLines(file);
    if (!functionStatements[line]) {
      continue;
    }
    const declaration = parsePythonAssignment(file, name, nameStart, m.index + whole.length - operator.length);
    if (declaration) {
      result.push(declaration);
    }
  }
  return result;
}

function parsePythonAssignment(file: SourceFile, name: string, nameStart: number, operatorAt: number): Declaration | undefined {
  const code = file.codeOnly;
  let equals = operatorAt;
  if (code[operatorAt] === ':') {
    const annotation = scanPython(file, operatorAt + 1, 'annotation');
    if (!annotation) {
      return undefined;
    }
    equals = annotation.at;
  }
  const start = skipSpace(file, equals + 1, false);
  if (start >= code.length || isLineBreak(code[start]) || code[start] === '\\') {
    return undefined;
  }
  const value = scanPython(file, start, 'value');
  if (!value || value.end <= start) {
    return undefined;
  }
  return { name, nameStart, statementStart: nameStart, statementEnd: value.end, initializer: { start, end: value.end } };
}

/** Scans an annotation up to its `=`, or a value up to the end of the logical line. */
function scanPython(file: SourceFile, from: number, mode: PythonMode): Stop | undefined {
  const code = file.codeOnly;
  const valueMode = mode === 'value';
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (OPENERS.includes(ch)) {
      depth++;
      continue;
    }
    if (CLOSERS.includes(ch)) {
      if (depth === 0) {
        return undefined;
      }
      depth--;
      continue;
    }
    if (depth > 0) {
      continue;
    }
    if (ch === '=' && code[i + 1] !== '=' && !PY_COMPOUND_EQUALS_PREFIX.test(code[i - 1] ?? ' ')) {
      return valueMode ? undefined : stopAt(file, from, i);
    }
    if (ch === ';') {
      return valueMode ? stopAt(file, from, i) : undefined;
    }
    if (isLineBreak(ch) && !isMaskedBreak(file, i) && !file.codeLineText(file.lineAt(i)).trimEnd().endsWith('\\')) {
      return valueMode ? stopAt(file, from, i) : undefined;
    }
  }
  return valueMode ? stopAt(file, from, code.length) : undefined;
}

type PythonScope = 'module' | 'class' | 'function';

/**
 * Per line: true when a statement (logical line) starts there whose nearest
 * enclosing `def`/`class`, found by indentation, is a `def`.
 */
function pythonFunctionStatementLines(file: SourceFile): boolean[] {
  const code = file.codeOnly;
  const result: boolean[] = [];
  const open: Array<{ indent: number; scope: PythonScope }> = [];
  let depth = 0;
  let continued = false;
  for (let line = 0; line < file.lineCount; line++) {
    const start = file.lineStart(line);
    const text = code.slice(start, file.lineEnd(line));
    const string = file.stringAt(start);
    const logical = depth === 0 && !continued && !(string && string.start < start) && text.trim() !== '';
    result.push(false);
    if (logical) {
      const indent = file.indentWidth(line);
      while (open.length > 0 && open[open.length - 1].indent >= indent) {
        open.pop();
      }
      const enclosing = open[open.length - 1]?.scope ?? 'module';
      result[line] = enclosing === 'function';
      open.push({ indent, scope: scopeOpenedBy(text) ?? enclosing });
    }
    depth = bracketDepthAfter(text, depth);
    continued = text.trimEnd().endsWith('\\');
  }
  return result;
}

function scopeOpenedBy(line: string): PythonScope | undefined {
  if (/^\s*(?:async\s+)?def\b/.test(line)) {
    return 'function';
  }
  return /^\s*class\b/.test(line) ? 'class' : undefined;
}

function bracketDepthAfter(text: string, depth: number): number {
  let result = depth;
  for (const ch of text) {
    if (OPENERS.includes(ch)) {
      result++;
    } else if (CLOSERS.includes(ch)) {
      result = Math.max(0, result - 1);
    }
  }
  return result;
}

// ------------------------------------------------------------------ Lua

const LUA_LOCAL_RE = /^[ \t]*local[ \t]+([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])[ \t]*(=(?!=)|;|$)/gm;
const LUA_WORD_RE = /[A-Za-z_][A-Za-z0-9_]*/y;
const LUA_KEYWORDS: ReadonlySet<string> = new Set([
  'and',
  'break',
  'do',
  'else',
  'elseif',
  'end',
  'false',
  'for',
  'function',
  'goto',
  'if',
  'in',
  'local',
  'nil',
  'not',
  'or',
  'repeat',
  'return',
  'then',
  'true',
  'until',
  'while',
]);
/** Keywords that, outside any bracket or block, begin the next statement. */
const LUA_STATEMENT_KEYWORDS: ReadonlySet<string> = new Set([
  'break',
  'do',
  'else',
  'elseif',
  'end',
  'for',
  'goto',
  'if',
  'local',
  'repeat',
  'return',
  'then',
  'until',
  'while',
]);
const LUA_VALUE_OPEN_END = /(?:[+\-*/%^#<>=~,.([{:]|\b(?:and|or|not))$/;
const LUA_CONTINUATION = /^(?:[+\-*/%^<>=~.:]|(?:and|or)(?![A-Za-z0-9_]))/;
/** A line starting like this would be parsed as a call/index of the previous line's value. */
const LUA_AMBIGUOUS_START = /^[({"'[]/;
const LUA_NAME_CONTINUATION = /^[=,<]/;

type LuaVerdict = 'continue' | 'end' | 'ambiguous';

function findLuaDeclarations(file: SourceFile, isCandidate: CandidateFilter): Declaration[] {
  const result: Declaration[] = [];
  for (const m of matchesOf(LUA_LOCAL_RE, file.codeOnly)) {
    const [whole, name, operator] = m;
    if (!isCandidate(name) || LUA_KEYWORDS.has(name)) {
      continue;
    }
    const keywordAt = whole.indexOf('local');
    const statementStart = m.index + keywordAt;
    const nameStart = m.index + whole.indexOf(name, keywordAt + 'local'.length);
    const base = { name, nameStart, statementStart };
    if (operator === '=') {
      const start = skipSpace(file, m.index + whole.length);
      const value = start < file.text.length ? scanLua(file, start) : undefined;
      if (value && value.end > start) {
        result.push({ ...base, statementEnd: value.end, initializer: { start, end: value.end } });
      }
    } else if (operator === ';' || !luaNameContinues(file, nameStart)) {
      result.push({ ...base, statementEnd: nameStart + name.length });
    }
  }
  return result;
}

function luaNameContinues(file: SourceFile, nameStart: number): boolean {
  const next = file.nextCodeLine(file.lineAt(nameStart));
  return next >= 0 && LUA_NAME_CONTINUATION.test(file.noCommentsLineText(next).trimStart());
}

/** Scans a Lua expression list of one value up to the end of its statement. */
function scanLua(file: SourceFile, from: number): Stop | undefined {
  const code = file.codeOnly;
  let depth = 0;
  let blocks = 0;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (/[A-Za-z_]/.test(ch) && !/[A-Za-z0-9_]/.test(code[i - 1] ?? ' ')) {
      LUA_WORD_RE.lastIndex = i;
      const word = LUA_WORD_RE.exec(code)?.[0] ?? ch;
      if (depth === 0 && blocks === 0 && LUA_STATEMENT_KEYWORDS.has(word)) {
        return stopAt(file, from, i);
      }
      blocks += luaBlockDelta(word);
      if (blocks < 0) {
        return undefined;
      }
      i += word.length - 1;
      continue;
    }
    if (OPENERS.includes(ch)) {
      depth++;
      continue;
    }
    if (CLOSERS.includes(ch)) {
      if (depth === 0) {
        return undefined;
      }
      depth--;
      continue;
    }
    if (depth > 0 || blocks > 0) {
      continue;
    }
    if (ch === ';') {
      return stopAt(file, from, i);
    }
    if (ch === ',') {
      return undefined;
    }
    if (isLineBreak(ch) && !isFirstHalfOfCrlf(code, i) && !isMaskedBreak(file, i)) {
      const verdict = luaContinuation(file, i);
      if (verdict === 'ambiguous') {
        return undefined;
      }
      if (verdict === 'end') {
        return stopAt(file, from, i);
      }
    }
  }
  return stopAt(file, from, code.length);
}

function luaContinuation(file: SourceFile, breakOffset: number): LuaVerdict {
  const line = file.lineAt(breakOffset);
  if (!file.isCodeLine(line)) {
    return 'continue';
  }
  const lineStart = file.lineStart(line);
  const before = file.noComments.slice(lineStart, breakOffset).trimEnd();
  if (!file.stringAt(lineStart + before.length - 1) && LUA_VALUE_OPEN_END.test(before)) {
    return 'continue';
  }
  const next = file.nextCodeLine(line);
  if (next < 0) {
    return 'end';
  }
  const after = file.noCommentsLineText(next).trimStart();
  if (LUA_AMBIGUOUS_START.test(after)) {
    return 'ambiguous';
  }
  return LUA_CONTINUATION.test(after) ? 'continue' : 'end';
}

// ------------------------------------------------------------------ C# / Java

const CSHARP_DECLARATION_RE =
  /^[ \t]*()(var|bool|byte|sbyte|char|decimal|double|dynamic|float|int|long|nint|nuint|object|short|string|uint|ulong|ushort)(?![\w])/gm;
const JAVA_DECLARATION_RE = /^[ \t]*((?:final[ \t]+)?)(var|boolean|byte|char|short|int|long|float|double|[A-Z][A-Za-z0-9_]*)(?![\w$])/gm;
const TYPED_NAME_RE = /^[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(?![=>])/;
const ARRAY_SUFFIX_RE = /^[ \t]*\[[ \t,]*\]/;
const CSHARP_TYPE_HEADER = /\b(?:class|struct|interface|record|enum|namespace)\b/;
const JAVA_TYPE_HEADER = /\b(?:class|interface|enum|record)\b|@interface/;
const KEYWORD_BLOCK_HEADER =
  /^(?:else|try|finally|do|unsafe|checked|unchecked|static|synchronized|catch|(?:(?:public|protected|internal|private)\s+)*(?:get|set|init|add|remove))$/;
const CONTROL_BLOCK_HEADER = /^(?:else\s+)?(?:if|for|foreach|while|switch|catch|using|lock|fixed|synchronized|try)\b.*\)$/;
const CASE_LABEL = /^(?:case\b.*|default\s*):$/;
const METHOD_HEADER =
  /[\w>\]?]\s+[A-Za-z_]\w*\s*(?:<[^()]*>)?\s*\([^()]*(?:\([^()]*\)[^()]*)*\)(?:\s*throws\s+[\w.,\s]+)?(?:\s*:\s*(?:base|this)\s*\(.*\))?(?:\s*where\s.*)?$/;

interface TypedHead {
  name: string;
  nameStart: number;
  statementStart: number;
  valueStart: number;
}

function findTypedDeclarations(file: SourceFile, isCandidate: CandidateFilter): Declaration[] {
  const java = file.language === 'java';
  const heads: TypedHead[] = [];
  for (const m of matchesOf(java ? JAVA_DECLARATION_RE : CSHARP_DECLARATION_RE, file.codeOnly)) {
    const [whole, modifier, type] = m;
    const typeEnd = m.index + whole.length;
    const head = parseTypedTail(file, typeEnd, type, java);
    if (head && isCandidate(head.name)) {
      heads.push({ ...head, statementStart: typeEnd - type.length - modifier.length });
    }
  }
  if (heads.length === 0) {
    return [];
  }
  const frames = enclosingBrackets(file.codeOnly, heads.map((h) => h.statementStart));
  const headerOf = blockHeaders(file.codeOnly);
  const result: Declaration[] = [];
  heads.forEach((head, i) => {
    if (!startsTypedStatement(file, head.statementStart) || !inCodeBlock(frames[i], java, headerOf)) {
      return;
    }
    const value = scanBraced(file, head.valueStart);
    if (value && value.end > head.valueStart) {
      result.push({
        name: head.name,
        nameStart: head.nameStart,
        statementStart: head.statementStart,
        statementEnd: value.end,
        initializer: { start: head.valueStart, end: value.end },
      });
    }
  });
  return result;
}

/**
 * Parses what follows the type keyword: type arguments (Java), a nullable
 * marker (C#) and array brackets, then `NAME =`.
 */
function parseTypedTail(file: SourceFile, from: number, type: string, java: boolean): Omit<TypedHead, 'statementStart'> | undefined {
  const code = file.codeOnly;
  let i = from;
  if (type !== 'var') {
    if (java && code[i] === '<') {
      i = skipTypeArguments(code, i);
      if (i < 0) {
        return undefined;
      }
    } else if (!java && code[i] === '?') {
      i++;
    }
    i += arraySuffixLength(code, i);
  }
  const tail = TYPED_NAME_RE.exec(code.slice(i, i + 256));
  if (!tail) {
    return undefined;
  }
  return { name: tail[1], nameStart: i + tail[0].indexOf(tail[1]), valueStart: skipSpace(file, i + tail[0].length) };
}

function arraySuffixLength(code: string, from: number): number {
  let length = 0;
  for (let m = ARRAY_SUFFIX_RE.exec(code.slice(from, from + 32)); m; m = ARRAY_SUFFIX_RE.exec(code.slice(from + length, from + length + 32))) {
    length += m[0].length;
  }
  return length;
}

/** Offset after the `>` closing the type arguments that open at `start`, or -1. */
function skipTypeArguments(code: string, start: number): number {
  let depth = 0;
  const limit = Math.min(code.length, start + 256);
  for (let i = start; i < limit; i++) {
    const ch = code[i];
    if (ch === '<') {
      depth++;
    } else if (ch === '>') {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    } else if (isLineBreak(ch) || !/[\w .,?[\]&]/.test(ch)) {
      return -1;
    }
  }
  return -1;
}

/** Code before C# preprocessor lines (`#region`, `#if DEBUG` …) decides whether a statement starts. */
function startsTypedStatement(file: SourceFile, offset: number): boolean {
  const code = file.codeOnly;
  let prev = previousCodeIndex(code, offset);
  while (prev >= 0 && file.language === 'csharp' && file.codeLineText(file.lineAt(prev)).trimStart().startsWith('#')) {
    prev = previousCodeIndex(code, file.lineStart(file.lineAt(prev)));
  }
  if (prev < 0) {
    return false;
  }
  const ch = code[prev];
  if (ch === ';' || ch === '{' || ch === '}') {
    return true;
  }
  return ch === ':' && CASE_LABEL.test(file.codeLineText(file.lineAt(prev)).trim());
}

/** Local scope heuristic: directly inside a method-like block, nested at least two braces deep. */
function inCodeBlock(frames: readonly OpenBracket[], java: boolean, headerOf: HeaderOf): boolean {
  const nearest = frames[frames.length - 1];
  if (!nearest || nearest.char !== '{' || frames.filter((f) => f.char === '{').length < 2) {
    return false;
  }
  return isCodeBlockHeader(withoutLeadingAttributes(headerOf(nearest.offset), java), java);
}

const JAVA_ANNOTATION_NAME = /^@(?!interface\b)[\w.]+\s*/;

/**
 * Drops the C# attribute sections (`[Route("…")]`) or Java annotations
 * (`@Deprecated(since = "9")`) in front of a declaration header, so that their
 * arguments are not mistaken for a parameter list.
 */
function withoutLeadingAttributes(header: string, java: boolean): string {
  let rest = header;
  for (;;) {
    let end: number;
    if (java) {
      const name = JAVA_ANNOTATION_NAME.exec(rest);
      if (!name) {
        return rest;
      }
      end = rest[name[0].length] === '(' ? closingIndex(rest, name[0].length) + 1 : name[0].length;
    } else {
      end = rest.startsWith('[') ? closingIndex(rest, 0) + 1 : 0;
    }
    if (end <= 0) {
      return rest;
    }
    rest = rest.slice(end).trimStart();
  }
}

/** Index of the bracket closing the one at `open` in a short header string, or -1. */
function closingIndex(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (OPENERS.includes(text[i])) {
      depth++;
    } else if (CLOSERS.includes(text[i]) && --depth === 0) {
      return i;
    }
  }
  return -1;
}

function isCodeBlockHeader(header: string, java: boolean): boolean {
  const signature = header.split('(')[0];
  if ((java ? JAVA_TYPE_HEADER : CSHARP_TYPE_HEADER).test(signature) || /\bnew\b/.test(signature)) {
    return false;
  }
  return (
    header === '' ||
    KEYWORD_BLOCK_HEADER.test(header) ||
    CASE_LABEL.test(header) ||
    /(?:=>|->)$/.test(header) ||
    CONTROL_BLOCK_HEADER.test(header) ||
    METHOD_HEADER.test(header)
  );
}

/** Scans a C#/Java initializer up to its terminating `;`. */
function scanBraced(file: SourceFile, from: number): Stop | undefined {
  const code = file.codeOnly;
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (OPENERS.includes(ch)) {
      depth++;
    } else if (CLOSERS.includes(ch)) {
      if (depth === 0) {
        return undefined;
      }
      depth--;
    } else if (depth === 0 && ch === ';') {
      return stopAt(file, from, i);
    } else if (depth === 0 && ch === ',' && declaratorFollows(code, i)) {
      return undefined;
    }
  }
  return undefined;
}
