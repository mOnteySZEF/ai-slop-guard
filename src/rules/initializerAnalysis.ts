/**
 * Classifies variable initializers by what evaluating them can do, so the
 * unused-variable rule knows whether a declaration can be dropped outright,
 * reduced to its call, or has to be left to a human.
 */
import type { SourceFile } from '../core/source';
import type { CanonicalLanguage } from '../core/types';
import { luaBlockDelta } from './declarationParsing';

/**
 * - `literal`   – evaluation cannot have side effects (plain strings, numbers,
 *                 keyword literals and containers made only of those)
 * - `function`  – a function, arrow or lambda expression; creating it runs no user code
 * - `reference` – an identifier or member chain; a getter could still run
 * - `call`      – a call, `new` or `await` chain that is valid as an expression statement
 * - `other`     – anything else (operators, conditionals, interpolation, …)
 */
export type InitializerKind = 'literal' | 'function' | 'reference' | 'call' | 'other';

const JS_LITERALS: ReadonlySet<string> = new Set(['true', 'false', 'null', 'undefined']);
const KEYWORD_LITERALS: Readonly<Partial<Record<CanonicalLanguage, ReadonlySet<string>>>> = {
  typescript: JS_LITERALS,
  javascript: JS_LITERALS,
  python: new Set(['True', 'False', 'None']),
  csharp: new Set(['true', 'false', 'null', 'default']),
  java: new Set(['true', 'false', 'null']),
  lua: new Set(['true', 'false', 'nil']),
};

/** Words that look like identifiers but cannot start a side-effect-free reference or a keepable call. */
const NOT_A_PRIMARY: ReadonlySet<string> = new Set([
  'and',
  'as',
  'async',
  'await',
  'base',
  'checked',
  'class',
  'default',
  'delete',
  'function',
  'import',
  'in',
  'instanceof',
  'is',
  'lambda',
  'nameof',
  'new',
  'not',
  'or',
  'ref',
  'sizeof',
  'stackalloc',
  'super',
  'switch',
  'throw',
  'typeof',
  'unchecked',
  'void',
  'with',
  'yield',
]);

const AWAIT_LANGUAGES: ReadonlySet<CanonicalLanguage> = new Set(['typescript', 'javascript', 'csharp', 'python']);
const NEW_LANGUAGES: ReadonlySet<CanonicalLanguage> = new Set(['typescript', 'javascript', 'csharp', 'java']);
const OPTIONAL_CHAIN_LANGUAGES: ReadonlySet<CanonicalLanguage> = new Set(['typescript', 'javascript', 'csharp']);
const GENERIC_NEW_LANGUAGES: ReadonlySet<CanonicalLanguage> = new Set(['typescript', 'csharp', 'java']);

/**
 * Bracket groups nested deeper than this are not entered: each level costs a
 * scan for its closing bracket and a few stack frames, and no hand-written
 * initializer worth classifying nests this deep.
 */
const MAX_NESTING = 64;

const IDENTIFIER_RE = /[A-Za-z_$][\w$]*/y;
const NUMBER_RE =
  /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d[\d_]*)?|\.\d[\d_]*(?:[eE][+-]?\d[\d_]*)?)[a-zA-Z]{0,3}(?![\w$])/y;
const LUA_WORD_RE = /[A-Za-z_][A-Za-z0-9_]*/g;

/** Classifies the initializer occupying `[start, end)` of `file`. */
export function classifyInitializer(file: SourceFile, start: number, end: number, language: CanonicalLanguage): InitializerKind {
  const reader = (): Reader => new Reader(file, start, end, language);
  if (readLiteralExpression(reader())) {
    return 'literal';
  }
  if (readFunction(reader())) {
    return 'function';
  }
  return readChain(reader()) ?? 'other';
}

/**
 * Token-level cursor over `[pos, end)`. Whitespace is skipped on the
 * comment-free text (strings are not whitespace there); words and
 * punctuation are read from `codeOnly`, so string contents never match.
 */
class Reader {
  pos: number;

  constructor(
    readonly file: SourceFile,
    start: number,
    readonly end: number,
    readonly language: CanonicalLanguage,
    readonly nesting = 0,
  ) {
    this.pos = start;
  }

  skip(): void {
    const text = this.file.noComments;
    while (this.pos < this.end && /\s/.test(text[this.pos])) {
      this.pos++;
    }
  }

  done(): boolean {
    this.skip();
    return this.pos >= this.end;
  }

  peek(): string {
    this.skip();
    return this.pos < this.end ? this.file.codeOnly[this.pos] : '';
  }

  eat(token: string): boolean {
    this.skip();
    if (this.pos + token.length > this.end || !this.file.codeOnly.startsWith(token, this.pos)) {
      return false;
    }
    this.pos += token.length;
    return true;
  }

  peekWord(): string | undefined {
    this.skip();
    IDENTIFIER_RE.lastIndex = this.pos;
    const word = IDENTIFIER_RE.exec(this.file.codeOnly)?.[0];
    return word !== undefined && this.pos + word.length <= this.end ? word : undefined;
  }

  word(): string | undefined {
    const word = this.peekWord();
    if (word !== undefined) {
      this.pos += word.length;
    }
    return word;
  }

  eatWord(expected: string): boolean {
    if (this.peekWord() !== expected) {
      return false;
    }
    this.pos += expected.length;
    return true;
  }

  /** Skips the bracketed group starting here. */
  bracket(): boolean {
    return this.enter() !== undefined;
  }

  /** Skips the bracketed group starting here and returns a reader for its inside. */
  enter(): Reader | undefined {
    this.skip();
    if (this.nesting >= MAX_NESTING) {
      return undefined;
    }
    const close = this.file.findMatchingBracket(this.pos);
    if (close < 0 || close >= this.end) {
      return undefined;
    }
    const inner = new Reader(this.file, this.pos + 1, close, this.language, this.nesting + 1);
    this.pos = close + 1;
    return inner;
  }

  /** Reads a number literal at the cursor. */
  number(): boolean {
    this.skip();
    NUMBER_RE.lastIndex = this.pos;
    const match = NUMBER_RE.exec(this.file.codeOnly)?.[0];
    if (match === undefined || this.pos + match.length > this.end) {
      return false;
    }
    this.pos += match.length;
    return true;
  }

  /** Reads a string literal without interpolation at the cursor. */
  plainString(): boolean {
    this.skip();
    const token = this.file.stringAt(this.pos);
    if (!token || token.start !== this.pos || token.end > this.end) {
      return false;
    }
    if (!isPlainString(this.file.text.slice(token.start, token.end), this.language)) {
      return false;
    }
    this.pos = token.end;
    return true;
  }
}

function isPlainString(raw: string, language: CanonicalLanguage): boolean {
  switch (language) {
    case 'typescript':
    case 'javascript':
      return !raw.startsWith('`') || (raw.length > 1 && raw.endsWith('`'));
    case 'python':
      return !/^[A-Za-z]*[fFtT]/.test(raw) || !raw.includes('{');
    case 'csharp':
      return !/^@?\$/.test(raw) || !raw.includes('{');
    default:
      return true;
  }
}

// ------------------------------------------------------------------ literals

function readLiteralExpression(r: Reader): boolean {
  if (r.language === 'python') {
    return !r.done() && readEntries(r, '(');
  }
  return readLiteral(r) && r.done();
}

function readLiteral(r: Reader): boolean {
  if (r.plainString()) {
    if (r.language === 'python') {
      skipAdjacentStrings(r);
    }
    return true;
  }
  if (r.number()) {
    return true;
  }
  const word = r.peekWord();
  if (word !== undefined) {
    return KEYWORD_LITERALS[r.language]?.has(word) === true && r.eatWord(word);
  }
  const ch = r.peek();
  if (ch === '-' || ch === '+') {
    return r.eat(ch) && r.number();
  }
  if (ch === '(' || ch === '{' || (ch === '[' && r.language !== 'lua' && r.language !== 'java')) {
    const inner = r.enter();
    return inner !== undefined && readEntries(inner, ch);
  }
  return false;
}

/** Python concatenates adjacent string literals (`"a" "b"`). */
function skipAdjacentStrings(r: Reader): void {
  let more = r.plainString();
  while (more) {
    more = r.plainString();
  }
}

/** Reads a separated list of container entries until the reader is exhausted. */
function readEntries(r: Reader, open: string): boolean {
  while (!r.done()) {
    if (!readEntry(r, open)) {
      return false;
    }
    if (!r.done() && !r.eat(',') && !(r.language === 'lua' && r.eat(';'))) {
      return false;
    }
  }
  return true;
}

function readEntry(r: Reader, open: string): boolean {
  if (open !== '{') {
    return readLiteral(r);
  }
  switch (r.language) {
    case 'typescript':
    case 'javascript':
      return (r.word() !== undefined || r.plainString() || r.number()) && r.eat(':') && readLiteral(r);
    case 'python':
      return readLiteral(r) && (!r.eat(':') || readLiteral(r));
    case 'lua':
      return readLuaField(r);
    default:
      return readLiteral(r);
  }
}

function readLuaField(r: Reader): boolean {
  if (r.peek() === '[') {
    const key = r.enter();
    return key !== undefined && readLiteral(key) && key.done() && r.eat('=') && readLiteral(r);
  }
  const start = r.pos;
  if (r.word() !== undefined && r.peek() === '=' && !r.eat('==')) {
    return r.eat('=') && readLiteral(r);
  }
  r.pos = start;
  return readLiteral(r);
}

// ------------------------------------------------------------------ functions

function readFunction(r: Reader): boolean {
  switch (r.language) {
    case 'typescript':
    case 'javascript':
      return readJsFunction(r);
    case 'csharp':
      return readCSharpFunction(r);
    case 'java':
      return readArrow(r, '->');
    case 'python':
      return readLambda(r);
    case 'lua':
      return readLuaFunction(r);
    default:
      return false;
  }
}

/** `(…) =>` / `x =>` / `(…): T =>` (TS); everything after the arrow is the body. */
function readArrow(r: Reader, arrow: string): boolean {
  if (r.peek() === '(') {
    return r.bracket() && (r.eat(arrow) || (r.language === 'typescript' && r.peek() === ':'));
  }
  return r.word() !== undefined && r.eat(arrow);
}

function readJsFunction(r: Reader): boolean {
  r.eatWord('async');
  if (!r.eatWord('function')) {
    return readArrow(r, '=>');
  }
  r.eat('*');
  if (r.peek() !== '(') {
    r.word();
  }
  return r.peek() === '(' && r.bracket() && r.peek() === '{' && r.bracket() && r.done();
}

function readCSharpFunction(r: Reader): boolean {
  if (r.eatWord('delegate')) {
    return (r.peek() !== '(' || r.bracket()) && r.peek() === '{' && r.bracket() && r.done();
  }
  let modifier = r.peekWord();
  while (modifier === 'async' || modifier === 'static') {
    r.eatWord(modifier);
    modifier = r.peekWord();
  }
  return readArrow(r, '=>');
}

/**
 * Python evaluates parameter defaults when the lambda is created, so those are
 * excluded. A top-level comma after the body makes the value a tuple
 * (`lambda: 1, load()`) whose other items are evaluated right away.
 */
function readLambda(r: Reader): boolean {
  if (!r.eatWord('lambda')) {
    return false;
  }
  const code = r.file.codeOnly;
  const colon = code.indexOf(':', r.pos);
  return colon >= 0 && colon < r.end && !/[=([{]/.test(code.slice(r.pos, colon)) && !hasTopLevelComma(code, colon + 1, r.end);
}

function hasTopLevelComma(code: string, start: number, end: number): boolean {
  let depth = 0;
  for (let i = start; i < end; i++) {
    const ch = code[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
    } else if (ch === ',' && depth === 0) {
      return true;
    }
  }
  return false;
}

function readLuaFunction(r: Reader): boolean {
  if (!r.eatWord('function') || r.peek() !== '(' || !r.bracket()) {
    return false;
  }
  const close = luaBlockEnd(r.file.codeOnly, r.pos, r.end);
  if (close < 0) {
    return false;
  }
  r.pos = close;
  return r.done();
}

/** Offset after the `end` closing the block already open at `from`, or -1. */
function luaBlockEnd(code: string, from: number, end: number): number {
  let depth = 1;
  LUA_WORD_RE.lastIndex = from;
  for (let m = LUA_WORD_RE.exec(code); m && m.index < end; m = LUA_WORD_RE.exec(code)) {
    depth += luaBlockDelta(m[0]);
    if (depth === 0) {
      return m.index + m[0].length;
    }
  }
  return -1;
}

// ------------------------------------------------------------------ calls and references

/** Reads `await? (new Type<…>(…) | name) (.name | (…) | […])*` covering the whole initializer. */
function readChain(r: Reader): 'call' | 'reference' | undefined {
  const awaited = AWAIT_LANGUAGES.has(r.language) && r.eatWord('await');
  let endsWithCall = false;
  let computed = false;
  if (NEW_LANGUAGES.has(r.language) && r.eatWord('new')) {
    if (!readTypeName(r) || r.peek() !== '(' || !r.bracket()) {
      return undefined;
    }
    endsWithCall = true;
    computed = true;
  } else {
    const primary = r.word();
    if (primary === undefined || NOT_A_PRIMARY.has(primary) || KEYWORD_LITERALS[r.language]?.has(primary)) {
      return undefined;
    }
  }
  for (;;) {
    if (r.eat('.') || (OPTIONAL_CHAIN_LANGUAGES.has(r.language) && r.eat('?.'))) {
      if (r.word() === undefined) {
        return undefined;
      }
      endsWithCall = false;
    } else if (r.language === 'lua' && r.peek() === ':') {
      if (!r.eat(':') || r.word() === undefined || r.peek() !== '(') {
        return undefined;
      }
    } else if (r.peek() === '(' || r.peek() === '[') {
      endsWithCall = r.peek() === '(';
      computed = true;
      if (!r.bracket()) {
        return undefined;
      }
    } else {
      break;
    }
  }
  if (!r.done()) {
    return undefined;
  }
  if (endsWithCall || awaited) {
    return 'call';
  }
  return computed ? undefined : 'reference';
}

/** Reads a (qualified, optionally generic) type name after `new`. */
function readTypeName(r: Reader): boolean {
  if (r.word() === undefined) {
    return false;
  }
  while (r.eat('.')) {
    if (r.word() === undefined) {
      return false;
    }
  }
  if (r.peek() !== '<') {
    return true;
  }
  if (!GENERIC_NEW_LANGUAGES.has(r.language)) {
    return false;
  }
  const close = typeArgumentsEnd(r.file.codeOnly, r.pos, r.end);
  if (close < 0) {
    return false;
  }
  r.pos = close;
  return true;
}

function typeArgumentsEnd(code: string, start: number, end: number): number {
  let depth = 0;
  for (let i = start; i < end; i++) {
    const ch = code[i];
    if (ch === '<') {
      depth++;
    } else if (ch === '>') {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    } else if (!/[\w\s.,?[\]]/.test(ch)) {
      return -1;
    }
  }
  return -1;
}
