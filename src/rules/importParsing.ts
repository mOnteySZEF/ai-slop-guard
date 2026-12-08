/**
 * Recognises import-like statements and the names they bind, per language:
 *
 *  - TypeScript / JavaScript: ES `import` declarations (default, namespace,
 *    named, `type` modifiers, attributes), TS `import x = require("y")` and
 *    simple CommonJS `const x = require("y")` / `const { a, b: c } = require("y")`;
 *  - Python: `import a.b as c, d` and `from m import a, (b as c)`;
 *  - Java: `import a.b.C;` and `import static a.b.C.m;`;
 *  - C#: alias directives `using Alias = Some.Type;`;
 *  - Lua: `local x = require("x")`.
 *
 * Parsing works on `SourceFile.noComments`, so comments never interfere, and
 * candidates are located in `codeOnly`, so text inside strings is never taken
 * for a statement. Anything unusual (wildcards, side-effect imports, rest
 * patterns, string specifiers, line continuations…) yields no statement at
 * all: a missed import is harmless, a misread one is not.
 */
import type { SourceFile } from '../core/source';
import type { CanonicalLanguage } from '../core/types';
import { WORD_CHAR_CLASS } from './identifierUsage';

/** One name introduced by an import statement. */
export interface ImportBinding {
  kind: 'binding';
  /** Local name the import brings into scope. */
  name: string;
  /** Start of the specifier text, e.g. of `b as c`, `* as ns` or `type A`. */
  start: number;
  /** End (exclusive) of the specifier text. */
  end: number;
  /** Module the name comes from, e.g. `react`, `..models`, `java.util.List`. */
  module: string;
  /**
   * Binds the module as a whole: ES default or namespace import
   * (`import X from`, `import * as X from`), `import X = require()` or
   * `const X = require()`.
   */
  defaultOrNamespace: boolean;
  /** Python `import a as a` / `from m import a as a`, the explicit re-export idiom. */
  reexportAlias: boolean;
}

/** A braced ES named-import list, `{ a, b as c }`. */
export interface ImportGroup {
  kind: 'group';
  /** Offset of `{`. */
  start: number;
  /** Offset after `}`. */
  end: number;
  items: ImportBinding[];
}

/** An element of a comma-separated import list. */
export type ImportItem = ImportBinding | ImportGroup;

/** A parsed import statement. */
export interface ImportStatement {
  /** Offset of the leading keyword (`import`, `from`, `const`, `using`, `local`). */
  start: number;
  /** Offset after the statement, including a semicolon on the same line. */
  end: number;
  /**
   * The statement's comma-separated list in source order: for ES imports the
   * default binding, namespace binding and named group; otherwise the bindings.
   */
  items: ImportItem[];
  /**
   * Inside a function, class or block rather than at module level – where an
   * import is often a deliberate lazy or side-effect load.
   */
  local: boolean;
  /**
   * Python only: inside an `if`, `try`, `with` or loop block of its own scope
   * (other than `if TYPE_CHECKING:`) – a version, platform or availability
   * dependent import such as `try: import x` / `except ImportError: …`.
   */
  conditional: boolean;
  /**
   * A run-time `require` call (CommonJS, Lua) rather than a declaration:
   * deleting it also stops the module from being evaluated, dropping its side
   * effects (polyfills, registrations, patches). TypeScript elides unused ES
   * imports and `import x = require()`, but never a `require` call.
   */
  loadsModule: boolean;
}

interface Placement {
  local: boolean;
  conditional: boolean;
}

type StatementFlags = Placement & Pick<ImportStatement, 'loadsModule'>;

interface Token {
  text: string;
  start: number;
  end: number;
}

interface DottedName {
  /** Full dotted text without whitespace, e.g. `os.path`. */
  text: string;
  first: Token;
  last: Token;
}

const IDENTIFIER_RE = new RegExp(`[\\p{L}_$]${WORD_CHAR_CLASS}*`, 'uy');
const HORIZONTAL_SPACE = new Set([' ', '\t', '\f', '\v', '\u00a0', '\ufeff']);
const JS_CONTINUATION_RE = /^[.([`+\-*/%,?=<>&|^!]/;
const LUA_CONTINUATION_RE = /^(?:[.:([{"'+\-*/%^<>=~,#&|]|(?:and|or)(?![\p{L}\p{N}_]))/u;
const CSHARP_ALIAS_TARGET_RE = /[\p{L}\p{N}\p{M}_@.:<>,?[\]\s]*;/uy;
const PYTHON_DEFINITION_RE = /^\s*(?:async\s+def|def|class)(?![\p{L}\p{N}_])/u;
const PYTHON_GUARD_RE = /^\s*(?:if|elif|else|try|except|finally|with|for|while|match|case|async\s+(?:with|for))(?![\p{L}\p{N}_])/u;
const PYTHON_TYPE_CHECKING_RE = /^\s*if\s+(?:typing\s*\.\s*)?TYPE_CHECKING\s*:/;
/**
 * Top-level lines of a re-export module: imports, docstrings (blank once
 * strings are masked), `__all__ = …` and aliases such as `JSONLexer = JsonLexer`.
 */
const PYTHON_REEXPORT_LINE_RE =
  /^(?:(?:from|import)(?![\p{L}\p{N}_])|__\w+__\s*(?::[^=]*)?\+?=|[\p{L}_][\p{L}\p{N}_]*\s*=\s*[\p{L}_][\p{L}\p{N}_.]*\s*$|\s*$)/u;

/**
 * Token reader over `noComments`. The position only advances when a token is
 * actually consumed, so after a failed `eat` it still points right behind the
 * last accepted token.
 */
class Cursor {
  constructor(
    private readonly file: SourceFile,
    public pos: number,
    /** Whether line breaks count as whitespace. */
    public multiline: boolean,
  ) {}

  private get code(): string {
    return this.file.noComments;
  }

  /** Offset of the next non-whitespace character (a line break when single-line). */
  private next(): number {
    const code = this.code;
    let p = this.pos;
    while (p < code.length) {
      const ch = code[p];
      if (HORIZONTAL_SPACE.has(ch) || (this.multiline && (ch === '\n' || ch === '\r'))) {
        p++;
      } else {
        break;
      }
    }
    return p;
  }

  peek(): string {
    return this.code[this.next()] ?? '';
  }

  eat(ch: string): boolean {
    const p = this.next();
    if (this.code[p] !== ch) {
      return false;
    }
    this.pos = p + 1;
    return true;
  }

  ident(): Token | undefined {
    const p = this.next();
    IDENTIFIER_RE.lastIndex = p;
    const match = IDENTIFIER_RE.exec(this.code);
    if (!match) {
      return undefined;
    }
    this.pos = p + match[0].length;
    return { text: match[0], start: p, end: this.pos };
  }

  peekIdent(): string | undefined {
    const saved = this.pos;
    const token = this.ident();
    this.pos = saved;
    return token?.text;
  }

  keyword(word: string): boolean {
    const saved = this.pos;
    if (this.ident()?.text === word) {
      return true;
    }
    this.pos = saved;
    return false;
  }

  /** A complete single- or double-quoted string literal; `text` is its raw content. */
  string(): Token | undefined {
    const p = this.next();
    const quote = this.code[p];
    if (quote !== '"' && quote !== "'") {
      return undefined;
    }
    const token = this.file.stringAt(p);
    if (!token || token.start !== p || token.end - p < 2 || this.file.text[token.end - 1] !== quote) {
      return undefined;
    }
    this.pos = token.end;
    return { text: this.file.text.slice(p + 1, token.end - 1), start: p, end: token.end };
  }

  /** Matches a sticky regex at the next token position. */
  match(re: RegExp): string | undefined {
    const p = this.next();
    re.lastIndex = p;
    const match = re.exec(this.code);
    if (!match) {
      return undefined;
    }
    this.pos = p + match[0].length;
    return match[0];
  }

  /** Consumes a `;` that follows on the same line. */
  optionalSemicolon(): boolean {
    let p = this.pos;
    while (HORIZONTAL_SPACE.has(this.code[p])) {
      p++;
    }
    if (this.code[p] !== ';') {
      return false;
    }
    this.pos = p + 1;
    return true;
  }

  /** Whitespace (or blanked comments) up to the end of the current line. */
  restOfLineIsBlank(): boolean {
    let p = this.pos;
    while (HORIZONTAL_SPACE.has(this.code[p])) {
      p++;
    }
    return p >= this.code.length || this.code[p] === '\n' || this.code[p] === '\r';
  }

  /** The code that follows, after any whitespace including line breaks. */
  upcoming(maxLength = 4): string {
    let p = this.pos;
    while (p < this.code.length && /\s/.test(this.code[p])) {
      p++;
    }
    return this.code.slice(p, p + maxLength);
  }
}

function binding(
  name: Token,
  start: number,
  end: number,
  flags: Partial<Pick<ImportBinding, 'defaultOrNamespace' | 'reexportAlias' | 'module'>> = {},
): ImportBinding {
  return {
    kind: 'binding',
    name: name.text,
    start,
    end,
    module: flags.module ?? '',
    defaultOrNamespace: flags.defaultOrNamespace ?? false,
    reexportAlias: flags.reexportAlias ?? false,
  };
}

/** All bindings of a list, including those inside groups, in source order. */
export function bindingsOf(items: readonly ImportItem[]): ImportBinding[] {
  return items.flatMap((item) => (item.kind === 'binding' ? [item] : item.items));
}

function statement(start: number, end: number, items: ImportItem[], module: string, flags: Partial<StatementFlags> = {}): ImportStatement {
  for (const b of bindingsOf(items)) {
    b.module ||= module;
  }
  return { start, end, items, local: flags.local ?? false, conditional: flags.conditional ?? false, loadsModule: flags.loadsModule ?? false };
}

function dottedName(c: Cursor): DottedName | undefined {
  const first = c.ident();
  if (!first) {
    return undefined;
  }
  const parts = [first.text];
  let last = first;
  for (;;) {
    const saved = c.pos;
    const next = c.eat('.') ? c.ident() : undefined;
    if (!next) {
      c.pos = saved;
      break;
    }
    parts.push(next.text);
    last = next;
  }
  return { text: parts.join('.'), first, last };
}

/**
 * True when the statement ends at the cursor: it was closed by `;`, or nothing
 * follows on its line and the next line does not continue the expression.
 */
function endsStatement(c: Cursor, continuation: RegExp): boolean {
  if (c.optionalSemicolon()) {
    return true;
  }
  return c.restOfLineIsBlank() && !continuation.test(c.upcoming());
}

// ------------------------------------------------------------------ ES modules

function esSpecifier(c: Cursor): ImportBinding | undefined {
  const words: Token[] = [];
  for (let word = c.ident(); word && words.length < 5; word = c.ident()) {
    words.push(word);
  }
  const texts = words.map((w) => w.text);
  const typed = texts[0] === 'type';
  let local: Token | undefined;
  if (words.length === 1 || (words.length === 2 && typed)) {
    local = words[words.length - 1];
  } else if ((words.length === 3 && texts[1] === 'as') || (words.length === 4 && typed && texts[2] === 'as')) {
    local = words[words.length - 1];
  }
  return local && binding(local, words[0].start, local.end);
}

function esGroup(c: Cursor): ImportGroup | undefined {
  const start = c.pos - 1;
  const items: ImportBinding[] = [];
  for (;;) {
    if (c.eat('}')) {
      return { kind: 'group', start, end: c.pos, items };
    }
    const item = esSpecifier(c);
    if (!item) {
      return undefined;
    }
    items.push(item);
    if (!c.eat(',') && c.peek() !== '}') {
      return undefined;
    }
  }
}

function esNamespaceOrGroup(c: Cursor): ImportItem | undefined {
  if (c.eat('{')) {
    return esGroup(c);
  }
  if (!c.eat('*')) {
    return undefined;
  }
  const star = c.pos - 1;
  const name = c.keyword('as') ? c.ident() : undefined;
  return name && binding(name, star, name.end, { defaultOrNamespace: true });
}

/** `import type …` – unless `type` is itself the default binding (`import type from "x"`). */
function startsTypeOnlyClause(c: Cursor): boolean {
  const next = c.peek();
  if (next === '{' || next === '*') {
    return true;
  }
  const word = c.peekIdent();
  return word !== undefined && word !== 'from';
}

/** Skips `with { type: "json" }` / `assert { … }`; false when malformed. */
function skipImportAttributes(c: Cursor): boolean {
  const saved = c.pos;
  const word = c.ident()?.text;
  if ((word !== 'with' && word !== 'assert') || !c.eat('{')) {
    c.pos = saved;
    return true;
  }
  for (;;) {
    if (c.eat('}')) {
      return true;
    }
    if (!c.ident() && !c.string() && !c.eat(':') && !c.eat(',')) {
      return false;
    }
  }
}

function importEquals(c: Cursor, start: number, name: Token): ImportStatement | undefined {
  if (!c.keyword('require') || !c.eat('(')) {
    return undefined;
  }
  const source = c.string();
  if (!source || !c.eat(')')) {
    return undefined;
  }
  c.optionalSemicolon();
  return statement(start, c.pos, [binding(name, name.start, name.end, { defaultOrNamespace: true })], source.text);
}

function esImport(file: SourceFile, start: number): ImportStatement | undefined {
  const c = new Cursor(file, start + 'import'.length, true);
  let head = c.ident();
  if (head?.text === 'type' && startsTypeOnlyClause(c)) {
    head = c.ident();
  }
  const items: ImportItem[] = [];
  if (head) {
    if (c.eat('=')) {
      return importEquals(c, start, head);
    }
    items.push(binding(head, head.start, head.end, { defaultOrNamespace: true }));
  }
  if (!head || c.eat(',')) {
    const rest = esNamespaceOrGroup(c);
    if (!rest) {
      return undefined;
    }
    items.push(rest);
  }
  if (!c.keyword('from')) {
    return undefined;
  }
  const source = c.string();
  if (!source || !skipImportAttributes(c)) {
    return undefined;
  }
  c.optionalSemicolon();
  return statement(start, c.pos, items, source.text);
}

function destructuredNames(c: Cursor): ImportBinding[] | undefined {
  const items: ImportBinding[] = [];
  for (;;) {
    if (c.eat('}')) {
      return items;
    }
    const key = c.ident();
    const local = key && c.eat(':') ? c.ident() : key;
    if (!key || !local) {
      return undefined;
    }
    items.push(binding(local, key.start, local.end));
    if (!c.eat(',') && c.peek() !== '}') {
      return undefined;
    }
  }
}

function commonJsRequire(file: SourceFile, start: number, keyword: string, local: boolean): ImportStatement | undefined {
  const c = new Cursor(file, start + keyword.length, true);
  let items: ImportItem[] | undefined;
  if (c.eat('{')) {
    items = destructuredNames(c);
  } else {
    const name = c.ident();
    items = name && [binding(name, name.start, name.end, { defaultOrNamespace: true })];
  }
  if (!items || !c.eat('=') || !c.keyword('require') || !c.eat('(')) {
    return undefined;
  }
  const source = c.string();
  if (!source || !c.eat(')') || !endsStatement(c, JS_CONTINUATION_RE)) {
    return undefined;
  }
  return statement(start, c.pos, items, source.text, { local, loadsModule: true });
}

/**
 * Bracket depth tracker over `codeOnly`, queried with non-decreasing offsets.
 * ES imports are only legal at the top level, which also keeps JSX text such
 * as `<pre>import x from "y"</pre>` from being taken for a statement.
 */
class NestingDepth {
  private pos = 0;
  private depth = 0;

  constructor(private readonly code: string) {}

  at(offset: number): number {
    for (; this.pos < offset; this.pos++) {
      const ch = this.code[this.pos];
      if (ch === '(' || ch === '[' || ch === '{') {
        this.depth++;
      } else if ((ch === ')' || ch === ']' || ch === '}') && this.depth > 0) {
        this.depth--;
      }
    }
    return this.depth;
  }
}

function jsParser(file: SourceFile): StatementParser {
  const nesting = new NestingDepth(file.codeOnly);
  return (start, keyword) => {
    const depth = nesting.at(start);
    if (keyword !== 'import') {
      return commonJsRequire(file, start, keyword, depth > 0);
    }
    return depth === 0 ? esImport(file, start) : undefined;
  };
}

// ------------------------------------------------------------------ Python

/**
 * Enclosing block headers of Python lines, judged by indentation. Lines must
 * be queried in non-decreasing order; every line is visited once, so a whole
 * file costs linear time however many imports a deep block holds.
 */
class PythonBlocks {
  /** Earlier logical lines that may still enclose what follows, with strictly increasing indentation. */
  private readonly open: Array<{ width: number; line: number }> = [];
  private next = 0;

  constructor(private readonly file: SourceFile) {}

  /**
   * Whether the statement at `offset` sits in a `def`/`class` body and whether
   * a guarding block of its own scope (`if`, `try`, `with`, a loop…) encloses it.
   */
  placement(offset: number): Placement {
    const line = this.file.lineAt(offset);
    this.advanceTo(line);
    const width = this.file.indentWidth(line);
    let conditional = false;
    for (let i = this.open.length - 1; i >= 0; i--) {
      if (this.open[i].width >= width) {
        continue;
      }
      const header = this.file.codeLineText(this.open[i].line);
      if (PYTHON_DEFINITION_RE.test(header)) {
        return { local: true, conditional };
      }
      conditional ||= PYTHON_GUARD_RE.test(header) && !PYTHON_TYPE_CHECKING_RE.test(header);
    }
    return { local: false, conditional };
  }

  private advanceTo(line: number): void {
    for (; this.next < line; this.next++) {
      if (!startsPythonLogicalLine(this.file, this.next)) {
        continue;
      }
      const width = this.file.indentWidth(this.next);
      while (this.open.length > 0 && this.open[this.open.length - 1].width >= width) {
        this.open.pop();
      }
      this.open.push({ width, line: this.next });
    }
  }
}

/** Code that is not the continuation of a string, a bracket or a backslash-joined line. */
function startsPythonLogicalLine(file: SourceFile, line: number): boolean {
  const first = file.lineStart(line) + file.indentOf(line).length;
  const continuesString = (file.stringAt(first)?.start ?? first) < first;
  if (!file.isCodeLine(line) || continuesString || file.openBracketsAt(first) !== '') {
    return false;
  }
  return line === 0 || !file.codeLineText(line - 1).trimEnd().endsWith('\\');
}

/**
 * True for a Python module whose top level holds nothing but imports,
 * docstrings and dunder assignments such as `__all__` – a module that only
 * exists to re-export names.
 */
export function isPythonImportsOnlyModule(file: SourceFile): boolean {
  if (file.language !== 'python') {
    return false;
  }
  for (let line = 0; line < file.lineCount; line++) {
    if (startsPythonLogicalLine(file, line) && !PYTHON_REEXPORT_LINE_RE.test(file.codeLineText(line))) {
      return false;
    }
  }
  return true;
}

function pythonEnd(c: Cursor, start: number, items: ImportItem[], module: string, blocks: PythonBlocks): ImportStatement | undefined {
  if (!c.optionalSemicolon() && !c.restOfLineIsBlank()) {
    return undefined;
  }
  return statement(start, c.pos, items, module, blocks.placement(start));
}

function pythonImport(file: SourceFile, start: number, blocks: PythonBlocks): ImportStatement | undefined {
  const c = new Cursor(file, start + 'import'.length, false);
  const items: ImportBinding[] = [];
  do {
    const path = dottedName(c);
    if (!path) {
      return undefined;
    }
    let name = path.first;
    let end = path.last.end;
    if (c.keyword('as')) {
      const alias = c.ident();
      if (!alias) {
        return undefined;
      }
      name = alias;
      end = alias.end;
    }
    const reexportAlias = name !== path.first && name.text === path.text;
    items.push(binding(name, path.first.start, end, { module: path.text, reexportAlias }));
  } while (c.eat(','));
  return pythonEnd(c, start, items, '', blocks);
}

/** `.`, `..pkg`, `pkg.mod` – the module part of a from-import. */
function pythonFromModule(c: Cursor): string | undefined {
  let dots = '';
  while (c.eat('.')) {
    dots += '.';
  }
  if (dots && c.peekIdent() === 'import') {
    return dots;
  }
  const path = dottedName(c);
  return path ? dots + path.text : undefined;
}

function pythonNames(c: Cursor, parenthesized: boolean): ImportBinding[] | undefined {
  const items: ImportBinding[] = [];
  do {
    if (parenthesized && items.length > 0 && c.peek() === ')') {
      break;
    }
    const name = c.ident();
    const local = name && c.keyword('as') ? c.ident() : name;
    if (!name || !local) {
      return undefined;
    }
    items.push(binding(local, name.start, local.end, { reexportAlias: local !== name && local.text === name.text }));
  } while (c.eat(','));
  return items;
}

function pythonFrom(file: SourceFile, start: number, blocks: PythonBlocks): ImportStatement | undefined {
  const c = new Cursor(file, start + 'from'.length, false);
  const module = pythonFromModule(c);
  if (module === undefined || !c.keyword('import')) {
    return undefined;
  }
  const parenthesized = c.eat('(');
  c.multiline = parenthesized;
  const items = pythonNames(c, parenthesized);
  if (!items || (parenthesized && !c.eat(')'))) {
    return undefined;
  }
  c.multiline = false;
  return pythonEnd(c, start, items, module, blocks);
}

function pythonParser(file: SourceFile): StatementParser {
  const blocks = new PythonBlocks(file);
  return (start, keyword) => (keyword === 'import' ? pythonImport(file, start, blocks) : pythonFrom(file, start, blocks));
}

// ------------------------------------------------------------------ Java, C#, Lua

function javaImport(file: SourceFile, start: number): ImportStatement | undefined {
  const c = new Cursor(file, start + 'import'.length, true);
  c.keyword('static');
  const path = dottedName(c);
  if (!path || !c.eat(';')) {
    return undefined;
  }
  return statement(start, c.pos, [binding(path.last, start, c.pos)], path.text);
}

function csharpAlias(file: SourceFile, start: number): ImportStatement | undefined {
  const c = new Cursor(file, start + 'using'.length, true);
  const alias = c.ident();
  if (!alias || alias.text === 'static' || !c.eat('=')) {
    return undefined;
  }
  const target = c.match(CSHARP_ALIAS_TARGET_RE)?.slice(0, -1).trim();
  if (!target) {
    return undefined;
  }
  return statement(start, c.pos, [binding(alias, start, c.pos)], target);
}

function luaRequire(file: SourceFile, start: number): ImportStatement | undefined {
  const c = new Cursor(file, start + 'local'.length, true);
  const name = c.ident();
  if (!name || !c.eat('=') || !c.keyword('require')) {
    return undefined;
  }
  const parenthesized = c.eat('(');
  const source = c.string();
  if (!source || (parenthesized && !c.eat(')')) || !endsStatement(c, LUA_CONTINUATION_RE)) {
    return undefined;
  }
  return statement(start, c.pos, [binding(name, start, c.pos)], source.text, { loadsModule: true });
}

// ------------------------------------------------------------------ entry point

type StatementParser = (start: number, keyword: string) => ImportStatement | undefined;

interface Grammar {
  /** Finds statement keywords at the start of a line or after `;`; group 1 is the keyword. */
  candidates: RegExp;
  parser(file: SourceFile): StatementParser;
}

function keywordsAtStatementStart(keywords: string): RegExp {
  return new RegExp(`(?:^|;)[ \\t\\ufeff]*(${keywords})(?![\\p{L}\\p{N}_$])`, 'gmu');
}

const GRAMMARS: Partial<Record<CanonicalLanguage, Grammar>> = {
  typescript: { candidates: keywordsAtStatementStart('import|const|let|var'), parser: jsParser },
  javascript: { candidates: keywordsAtStatementStart('import|const|let|var'), parser: jsParser },
  python: {
    candidates: keywordsAtStatementStart('import|from'),
    parser: pythonParser,
  },
  java: { candidates: keywordsAtStatementStart('import'), parser: (file) => (start) => javaImport(file, start) },
  csharp: { candidates: keywordsAtStatementStart('using'), parser: (file) => (start) => csharpAlias(file, start) },
  lua: { candidates: keywordsAtStatementStart('local'), parser: (file) => (start) => luaRequire(file, start) },
};

/**
 * Parses the import statements of a file in source order. Statements never
 * overlap. Returns an empty list for languages without import syntax.
 */
export function parseImports(file: SourceFile): ImportStatement[] {
  const grammar = GRAMMARS[file.language];
  if (!grammar) {
    return [];
  }
  const parse = grammar.parser(file);
  const statements: ImportStatement[] = [];
  let lastEnd = 0;
  for (const match of file.codeOnly.matchAll(grammar.candidates)) {
    const keyword = match[1];
    const start = match.index + match[0].length - keyword.length;
    if (start < lastEnd) {
      continue;
    }
    const parsed = parse(start, keyword);
    if (parsed) {
      statements.push(parsed);
      lastEnd = parsed.end;
    }
  }
  return statements;
}
