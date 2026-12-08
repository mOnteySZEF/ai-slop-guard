/**
 * A small, fault-tolerant lexer that only finds what the rules need:
 * comments, string-like literals (strings, template segments, regex literals)
 * and – for HTML – embedded `<script>` / `<style>` regions.
 *
 * It never throws: malformed input (unterminated strings/comments) simply
 * ends the token at the line end or at the end of the region.
 */
import type { CanonicalLanguage } from './types';

export interface RawComment {
  kind: 'line' | 'block';
  /** Offset of the first delimiter character. */
  start: number;
  /** Offset after the closing delimiter (line comments: before the line break). */
  end: number;
  /** Offset after the opening delimiter. */
  contentStart: number;
  /** Offset of the closing delimiter (line comments: same as `end`). */
  contentEnd: number;
  language: CanonicalLanguage;
  /** JSDoc `/** *\/`, C# `///`, Lua `---`, CSS `/** *\/`, SassDoc `///`. */
  isDoc: boolean;
}

export interface StringToken {
  start: number;
  end: number;
  language: CanonicalLanguage;
  /** Python only: a string that forms a whole expression statement (docstring-like). */
  docstring: boolean;
}

export interface Region {
  start: number;
  end: number;
  language: CanonicalLanguage;
}

/** A `{…}` expression container that is a child of a JSX element (not an attribute value). */
export interface JsxChildContainer {
  /** Offset of `{`. */
  start: number;
  /** Offset after `}`. */
  end: number;
  /**
   * The braces must stay when the comment inside goes:
   *  - non-blank JSX text precedes and follows the container and a line break
   *    touches it, so removing it would join the text lines with a space that
   *    is not rendered now (`Hello⏎{/* x *\/}⏎world` renders "Helloworld");
   *  - white space other than spaces and tabs (U+00A0, U+3000, U+2028 …)
   *    touches it on its line, which Babel renders and TypeScript trims, so
   *    removing the container's whole line could change the rendered text;
   *  - or spaces or tabs touch it that are rendered: they do not run on to a
   *    line break (`<b/> {/* x *\/}`, `Hello {/* x *\/}`), and a removal
   *    that took them along would drop them from the text.
   */
  separatesTextLines: boolean;
}

export interface LexResult {
  comments: RawComment[];
  strings: StringToken[];
  /** Non-overlapping, sorted, covering the whole text. */
  regions: Region[];
  /** JSX child expression containers, sorted by start. */
  jsxChildContainers: JsxChildContainer[];
}

/** Deepest JSX element / interpolation nesting the lexer follows (guards the call stack). */
const MAX_NESTING = 128;

const CH_TAB = 9;
const CH_LF = 10;
const CH_FF = 12;
const CH_CR = 13;
const CH_SPACE = 32;
const CH_DQUOTE = 34;
const CH_SQUOTE = 39;
const CH_STAR = 42;
const CH_SLASH = 47;
const CH_BACKSLASH = 92;
const CH_BACKTICK = 96;
const CH_LBRACE = 123;
const CH_RBRACE = 125;
/** U+0085 NEXT LINE. */
const CH_NEL = 0x85;
/** U+2028 LINE SEPARATOR. */
const CH_LS = 0x2028;
/** U+2029 PARAGRAPH SEPARATOR. */
const CH_PS = 0x2029;

const JS_REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
  'default',
]);

/** `<script type>` values that mean JavaScript (current and legacy MIME types). */
const JS_MIME_TYPES = new Set([
  'text/javascript',
  'application/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'application/x-javascript',
  'text/x-javascript',
  'text/jscript',
  'text/babel',
  'text/jsx',
]);

/** Statements whose parenthesised head may be followed directly by an expression statement. */
const JS_CONTROL_HEAD_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/** Keywords directly followed by a block (`else {`, `try {`, `catch {`, a class `static {` block). */
const JS_BLOCK_KEYWORDS = new Set(['else', 'try', 'finally', 'do', 'catch', 'static']);

/** Keywords followed by a destructuring pattern (`const { a } = b`). */
const JS_DECLARATION_KEYWORDS = new Set(['const', 'let', 'var']);

/** What a JavaScript `(` opens, so the `{` after its `)` can be classified. */
const PAREN_OTHER = 0; // a call, a method head or a grouping
const PAREN_CONTROL = 1; // `if (`, `while (`, `for (`, `with (`
const PAREN_BLOCK_HEAD = 2; // `catch (`, `switch (`
const PAREN_FUNCTION_DECLARATION = 3; // `function f(` at statement level
const PAREN_FUNCTION_EXPRESSION = 4; // `= function (`, `(function f(`
const PAREN_FUNCTION_UNKNOWN = 5; // `case 1: function f(` or `a ? b : function (`

/** What a `function` or `class` keyword starts (see `startsDeclaration`). */
const KIND_UNKNOWN = 0;
const KIND_DECLARATION = 1;
const KIND_EXPRESSION = 2;

/**
 * Flags of a JavaScript `{`. Whether a `/` after the matching `}` starts a
 * regex depends on them: `if (x) {} /re/.test(s)` but `({}) / 2`.
 */
const BRACE_STATEMENTS = 1; // holds statements (a block, a function or class body)
const BRACE_OBJECT_CONTENT = 2; // holds an expression (object literal, template hole, JSX container)
const BRACE_REGEX_AFTER = 4; // a statement ends at its `}`: a `/` after it starts a regex
const BRACE_DIVISION_AFTER = 8; // an expression ends at its `}`: a `/` after it divides
const BRACE_BLOCK = BRACE_STATEMENTS | BRACE_REGEX_AFTER;
const BRACE_OBJECT = BRACE_OBJECT_CONTENT | BRACE_DIVISION_AFTER;

/** An identifier or keyword in JavaScript code and the last significant character before it. */
interface Word {
  start: number;
  end: number;
  before: number;
}

/** The name of the C# directive at the start of the text, if it is one the lexer tracks. */
const CSHARP_DIRECTIVE_RE = /^#[^\S\r\n\u{85}\u{2028}\u{2029}]*(if|elif|else|endif|region|endregion|error|warning)(?![\p{L}\p{N}\p{M}\p{Pc}\p{Cf}])/u;

/** Directives that open, switch or close a conditional section. */
const CSHARP_CONDITIONAL_DIRECTIVES: ReadonlySet<string> = new Set(['if', 'elif', 'else', 'endif']);

/** Directives whose rest of line is a message (PP_Message), where `/*`, `//` and quotes are plain text. */
const CSHARP_MESSAGE_DIRECTIVES: ReadonlySet<string> = new Set(['region', 'endregion', 'error', 'warning']);

/**
 * LF or CR: a line break in every supported language, and the only ones that
 * start a new line in a SourceFile (as in VS Code). Java (JLS §3.4),
 * Python, Lua, CSS and HTML know no others.
 */
function isLineBreak(ch: number): boolean {
  return ch === CH_LF || ch === CH_CR;
}

/** U+2028 / U+2029: line terminators in JavaScript and C#, and part of a word in no language. */
function isUnicodeLineSeparator(ch: number): boolean {
  return ch === CH_LS || ch === CH_PS;
}

/**
 * An ECMAScript LineTerminator (LF, CR, U+2028, U+2029), which the TypeScript
 * scanner uses too: it ends a `//` comment and makes a regex literal invalid.
 * String literals may contain U+2028 / U+2029 since ES2019, so they end at
 * {@link isLineBreak} only.
 */
function isJsLineTerminator(ch: number): boolean {
  return isLineBreak(ch) || isUnicodeLineSeparator(ch);
}

/**
 * A C# new-line character (LF, CR, U+0085, U+2028, U+2029): it ends a `//`
 * comment, and a regular string or char literal cannot contain one (the
 * compiler reports the literal as unterminated there).
 */
function isCSharpNewLine(ch: number): boolean {
  return isJsLineTerminator(ch) || ch === CH_NEL;
}

/**
 * C# white space as Roslyn reads it (`SyntaxFacts.IsWhitespace`): space, TAB,
 * VT, FF, U+00A0, U+FEFF, U+001A and the Zs spaces. U+200B is a formatting
 * character (part of an identifier) and U+0085 a new line, so before a `#`
 * neither leaves the line a directive line.
 */
function isCSharpSpace(ch: number): boolean {
  return ch === CH_SPACE || ch === CH_TAB || ch === 11 || ch === CH_FF || ch === 0xa0 || ch === 0xfeff || ch === 0x1a || (isUnicodeSpace(ch) && ch !== CH_NEL && ch !== 0x200b);
}

/**
 * LF, CR or FF: what ends a `//` comment in SCSS (postcss-scss, dart-sass and
 * VS Code's SCSS service all count a form feed as a new line). Less ends one
 * at LF and CR only.
 */
function isScssLineBreak(ch: number): boolean {
  return isLineBreak(ch) || ch === CH_FF;
}

/**
 * What ends a line comment in `language`. Code after a U+2028 in JavaScript
 * is live even though VS Code shows it on the comment's line, so a comment
 * that ran on to the LF would let a fix delete it.
 */
function lineTerminatorOf(language: CanonicalLanguage): (ch: number) => boolean {
  switch (language) {
    case 'javascript':
    case 'typescript':
      return isJsLineTerminator;
    case 'csharp':
      return isCSharpNewLine;
    case 'scss':
      return isScssLineBreak;
    default:
      return isLineBreak;
  }
}

/**
 * Unicode white space beyond Latin-1: the Zs spaces (U+1680, U+2000–U+200A,
 * U+202F, U+205F, U+3000), which ECMAScript and C# skip between tokens, and
 * U+0085 and U+200B, which the TypeScript scanner skips too
 * (`isWhiteSpaceSingleLine`). CJK input methods type U+3000.
 */
function isUnicodeSpace(ch: number): boolean {
  return ch === CH_NEL || ch === 0x1680 || (ch >= 0x2000 && ch <= 0x200b) || ch === 0x202f || ch === 0x205f || ch === 0x3000;
}

/**
 * White space between tokens on one line, as the TypeScript scanner reads it
 * (`isWhiteSpaceSingleLine`): space, tab, VT, FF, U+00A0, U+FEFF and
 * {@link isUnicodeSpace}. TypeScript and esbuild also trim these at the line
 * edges of JSX text.
 */
function isSingleLineSpace(ch: number): boolean {
  return ch === CH_SPACE || ch === CH_TAB || ch === 11 || ch === CH_FF || ch === 0xa0 || ch === 0xfeff || isUnicodeSpace(ch);
}

/**
 * White space between tokens. Includes U+2028 / U+2029, which separate tokens
 * like a line break in JavaScript and C#, and the Unicode spaces of
 * {@link isUnicodeSpace} (elsewhere they are not valid outside strings and
 * comments, so skipping them changes nothing).
 */
function isWhitespace(ch: number): boolean {
  return isSingleLineSpace(ch) || ch === CH_LF || ch === CH_CR || isUnicodeLineSeparator(ch);
}

/**
 * A character of a JavaScript identifier or keyword. Every non-ASCII
 * character counts except white space and line terminators:
 * `x<U+2028>return /re/` is `x; return /re/`, and `return<U+3000>/re/`
 * returns a regex.
 */
function isIdentChar(ch: number): boolean {
  return (
    (ch >= 48 && ch <= 57) || // 0-9
    (ch >= 65 && ch <= 90) || // A-Z
    (ch >= 97 && ch <= 122) || // a-z
    ch === 95 || // _
    ch === 36 || // $
    (ch > 127 && !isWhitespace(ch))
  );
}

/**
 * A word character for CSS and Python prefix checks: every non-ASCII
 * character but U+2028 / U+2029 counts (CSS reads U+3000 as part of an
 * identifier, so `a<U+3000>url(` is no `url(` token).
 */
function isWordChar(ch: number): boolean {
  return (ch < 128 && isIdentChar(ch)) || (ch > 127 && !isUnicodeLineSeparator(ch));
}

/** WHATWG: what ends a tag name – TAB, LF, FF, CR (normalised to LF), space, `/` and `>`. */
function isHtmlTagNameEnd(ch: number): boolean {
  return ch === CH_TAB || ch === CH_LF || ch === CH_FF || ch === CH_CR || ch === CH_SPACE || ch === CH_SLASH || ch === 62;
}

/** An ASCII letter: what may follow `<` or `</` to start a tag in HTML. */
function isAsciiLetter(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

/** Elements whose content is not markup: script data, RAWTEXT, RCDATA and PLAINTEXT (scripting enabled, as in browsers). */
const HTML_RAW_TEXT_ELEMENTS: readonly string[] = ['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext'];

/** White space for Lua's `\z` escape (C `isspace`: space, TAB, LF, VT, FF, CR). */
function isLuaSpace(ch: number): boolean {
  return ch === CH_SPACE || (ch >= CH_TAB && ch <= CH_CR);
}

/** True when `text` has a JavaScript line terminator in `[from, to)`. */
function hasJsLineTerminator(text: string, from: number, to: number): boolean {
  return lineEndFrom(text, from, to, isJsLineTerminator) < to;
}

/** Offset of the next character at or after `from` for which `endsLine` holds (or `to`). */
function lineEndFrom(text: string, from: number, to: number, endsLine: (ch: number) => boolean = isLineBreak): number {
  for (let i = from; i < to; i++) {
    if (endsLine(text.charCodeAt(i))) {
      return i;
    }
  }
  return to;
}

class Lexer {
  readonly comments: RawComment[] = [];
  readonly strings: StringToken[] = [];
  readonly jsxChildContainers: JsxChildContainer[] = [];
  /** Start offsets where a JSX element was attempted and failed; parsing is deterministic, so they fail again. */
  private readonly jsxFailures = new Set<number>();
  /** Current JSX element nesting. */
  private jsxDepth = 0;
  /** Characters still allowed to be scanned by JSX attempts before JSX parsing is given up. */
  private jsxBudget: number;
  /** Set once the nesting or work limit is hit: no further JSX is recognised. */
  private jsxAborted = false;

  constructor(private readonly text: string) {
    this.jsxBudget = 8 * text.length + 100_000;
  }

  /** The identifier-like word ending at `end` (inclusive), not preceded by a member-access dot. */
  private keywordEndingAt(end: number, from: number): string | undefined {
    const text = this.text;
    let s = end;
    while (s > from && isIdentChar(text.charCodeAt(s - 1))) {
      s--;
    }
    // `a.return` / `a?.if` are property names; `...await x` is a spread.
    if (s > from && text.charCodeAt(s - 1) === 46 /* . */ && !(s - 1 > from && text.charCodeAt(s - 2) === 46)) {
      return undefined;
    }
    return text.slice(s, end + 1);
  }

  /** Offset of the last non-whitespace character before `offset` (or -1). */
  private previousNonSpace(offset: number, from: number): number {
    let k = offset - 1;
    while (k >= from && isWhitespace(this.text.charCodeAt(k))) {
      k--;
    }
    return k;
  }

  /** Records a line comment (or shebang) starting at `start`; it ends before the first line terminator of `language`. */
  private lineComment(start: number, delimiterLength: number, to: number, language: CanonicalLanguage, isDoc: boolean): number {
    const end = lineEndFrom(this.text, start + delimiterLength, to, lineTerminatorOf(language));
    this.comments.push({ kind: 'line', start, end, contentStart: start + delimiterLength, contentEnd: end, language, isDoc });
    return end;
  }

  private blockComment(
    start: number,
    open: string,
    close: string,
    to: number,
    language: CanonicalLanguage,
    isDoc: boolean,
  ): number {
    const contentStart = start + open.length;
    const closeAt = this.text.indexOf(close, contentStart);
    const closed = closeAt !== -1 && closeAt + close.length <= to;
    const contentEnd = closed ? closeAt : to;
    const end = closed ? closeAt + close.length : to;
    this.comments.push({ kind: 'block', start, end, contentStart, contentEnd, language, isDoc });
    return end;
  }

  private addString(start: number, end: number, language: CanonicalLanguage, docstring = false): void {
    if (end > start) {
      this.strings.push({ start, end, language, docstring });
    }
  }

  /**
   * Scans a quoted string with backslash escapes that cannot span lines
   * (unless the line break is escaped). Returns the offset after the string.
   * `endsLine` tells where an unterminated string stops: C# passes
   * {@link isCSharpNewLine}; JavaScript strings may contain U+2028 / U+2029.
   */
  private simpleString(start: number, quote: number, to: number, endsLine: (ch: number) => boolean = isLineBreak): number {
    const text = this.text;
    let i = start + 1;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch === CH_BACKSLASH) {
        // Escaped CRLF counts as one escaped line break.
        if (text.charCodeAt(i + 1) === CH_CR && text.charCodeAt(i + 2) === CH_LF) {
          i += 3;
        } else {
          i += 2;
        }
        continue;
      }
      if (ch === quote) {
        return i + 1;
      }
      if (endsLine(ch)) {
        return i; // unterminated – stop at the line end
      }
      i++;
    }
    return to;
  }

  // ---------------------------------------------------------------- C-like

  /**
   * Lexes C-like code. `jsx` enables JSX elements (always on for JavaScript,
   * on for TypeScript only in .tsx where `<T>x` type assertions are illegal).
   */
  lexCLike(from: number, to: number, language: CanonicalLanguage, jsx: boolean): void {
    this.cLikeRun(from, to, language, jsx, false);
  }

  /**
   * Core C-like scanner. With `stopAtUnmatchedBrace` it returns the offset of
   * the first `}` that closes an enclosing (JSX expression container) block;
   * otherwise it returns `to`.
   */
  private cLikeRun(from: number, to: number, language: CanonicalLanguage, jsx: boolean, stopAtUnmatchedBrace: boolean): number {
    const text = this.text;
    const js = language === 'typescript' || language === 'javascript';
    const csharp = language === 'csharp';
    const java = language === 'java';
    let i = from;
    let braceDepth = 0;
    const templateStack: number[] = [];
    const braceKinds: number[] = []; // per open `{` or `${` (JavaScript): its BRACE_* flags
    let lastSig = -1; // offset of the last significant (non-space, non-comment) character
    let jsxEnd = -1; // offset of the last character of the most recent JSX element
    let regexEnd = -1; // offset of the last character of the most recent regex literal
    const parenStack: number[] = []; // per open `(`: the PAREN_* kind of the head it belongs to
    let controlHeadEnd = -1; // offset of the `)` that closed the most recent control-statement head
    let parenCloseAt = -1; // offset of the most recent `)` …
    let parenCloseKind = PAREN_OTHER; // … and the kind of head it closed
    let braceCloseAt = -1; // offset of the most recent `}` that closed a brace (not a template hole) …
    let braceCloseKind = 0; // … and the BRACE_* flags of that brace
    const words: Word[] = []; // the last few identifiers and keywords (JavaScript)
    let conditionalDepth = 0; // C#: open `#if` sections

    if (js && from === 0 && text.startsWith('#!')) {
      i = this.lineComment(0, 2, to, language, false);
    }

    /** True when the character at `at` ends an operand (identifier, literal, `)` or `]`). */
    const endsOperand = (at: number): boolean => {
      const c = text.charCodeAt(at);
      if (isIdentChar(c)) {
        return !JS_REGEX_PRECEDING_KEYWORDS.has(this.keywordEndingAt(at, from) ?? '');
      }
      return c === 41 || c === 93 || c === CH_DQUOTE || c === CH_SQUOTE || c === CH_BACKTICK;
    };

    /** True where an expression may start, i.e. `/` begins a regex and `<` a JSX element. */
    const expressionAllowed = (): boolean => {
      if (lastSig < from) {
        return true;
      }
      if (lastSig === jsxEnd || lastSig === regexEnd) {
        return false; // `<a/> / 2`, `/a/ / 2`
      }
      const ch = text.charCodeAt(lastSig);
      if (isIdentChar(ch)) {
        return JS_REGEX_PRECEDING_KEYWORDS.has(this.keywordEndingAt(lastSig, from) ?? '');
      }
      if (ch === 41 /* ) */) {
        return lastSig === controlHeadEnd; // `if (x) /re/.test(s)`
      }
      if (ch === CH_RBRACE) {
        // After a block statement an expression statement may start (`if (x) {} /re/.test(s)`);
        // after an object literal or a function expression the slash divides.
        return lastSig === braceCloseAt && (braceCloseKind & BRACE_REGEX_AFTER) !== 0;
      }
      if ((ch === 43 || ch === 45) /* + - */ && text.charCodeAt(lastSig - 1) === ch) {
        return false; // `i++ / 2`
      }
      if (ch === 33 /* ! */) {
        const before = this.previousNonSpace(lastSig, from);
        return before < from || !endsOperand(before); // `a! / 2` is a TypeScript non-null assertion
      }
      // ] and literal ends mean the slash is a division operator.
      return !(ch === 93 || ch === CH_DQUOTE || ch === CH_SQUOTE || ch === CH_BACKTICK);
    };

    /**
     * True when the `/` at `at` follows the `}` of a brace that may close a
     * block or an expression (a class body, a `case x: {` block or a ternary
     * branch, a method body), and a regex literal could start there: the two
     * readings may disagree on every comment and string after it.
     */
    const ambiguousSlash = (at: number): boolean =>
      lastSig >= from &&
      lastSig === braceCloseAt &&
      ((braceCloseKind & (BRACE_REGEX_AFTER | BRACE_DIVISION_AFTER)) === 0 ||
        // `= {…}` may be a type literal that ends a TypeScript or Flow type alias
        // (`type Q = { a: 1 }`), after which a regex starts on the next line.
        ((braceCloseKind & BRACE_OBJECT_CONTENT) !== 0 && hasJsLineTerminator(text, lastSig + 1, at))) &&
      text.charCodeAt(lastSig) === CH_RBRACE &&
      this.regexLiteral(at, to) > 0;

    /**
     * Whether the `function` or `class` keyword `fn` starts a declaration
     * (`function f() {}` at statement level), an expression, or cannot be told
     * without parsing: after `:` it may follow `case x:` or a label as well as
     * a property name or `? a :`.
     */
    const startsDeclaration = (fn: Word): number => {
      let before = fn.before;
      const index = words.indexOf(fn);
      const modifier = index > 0 ? words[index - 1] : undefined;
      if (modifier && modifier.end - 1 === before && text.slice(modifier.start, modifier.end) === 'async') {
        before = modifier.before;
      }
      if (before < from) {
        return stopAtUnmatchedBrace ? KIND_EXPRESSION : KIND_DECLARATION; // a JSX expression container holds an expression
      }
      // After an operand only a line break (automatic semicolon insertion) lets a declaration start.
      const lineBreakBetween = hasJsLineTerminator(text, before + 1, fn.start);
      const afterOperand = lineBreakBetween ? KIND_DECLARATION : KIND_EXPRESSION;
      const c = text.charCodeAt(before);
      if (c === 59 /* ; */ || c === 41 /* ) */) {
        return KIND_DECLARATION;
      }
      if (c === 58 /* : */) {
        return KIND_UNKNOWN;
      }
      if (c === CH_LBRACE) {
        return ((braceKinds[braceKinds.length - 1] ?? 0) & BRACE_STATEMENTS) !== 0 ? KIND_DECLARATION : KIND_EXPRESSION;
      }
      if (c === CH_RBRACE) {
        const flags = before === braceCloseAt ? braceCloseKind : 0;
        return flags & BRACE_REGEX_AFTER ? KIND_DECLARATION : flags & BRACE_DIVISION_AFTER ? afterOperand : KIND_UNKNOWN;
      }
      if (isIdentChar(c)) {
        const word = this.keywordEndingAt(before, from) ?? '';
        if (word === 'export' || word === 'default' || word === 'else' || word === 'do') {
          return KIND_DECLARATION;
        }
        if (JS_REGEX_PRECEDING_KEYWORDS.has(word)) {
          return KIND_EXPRESSION;
        }
        // No operand ends right before `class` / `function` in valid code: the word is a
        // modifier (`abstract class`, `declare class`) or a decorator (`@dec class`), which
        // may head a declaration or an expression.
        return lineBreakBetween && text.charCodeAt(this.previousNonSpace(before - word.length + 1, from)) !== 64 /* @ */ ? KIND_DECLARATION : KIND_UNKNOWN;
      }
      if (before === regexEnd || before === jsxEnd || c === 93 /* ] */ || c === CH_DQUOTE || c === CH_SQUOTE || c === CH_BACKTICK) {
        return afterOperand;
      }
      if ((c === 43 || c === 45) /* + - */ && text.charCodeAt(before - 1) === c) {
        return lineBreakBetween ? KIND_UNKNOWN : KIND_EXPRESSION; // `a++` or a prefix `++`
      }
      return KIND_EXPRESSION; // `= function`, `(function`, `, function`, `? function` …
    };

    /** The `class` keyword of a class head that ends at `lastSig` (`class A`, `class A extends B`), if any. */
    const classHead = (): Word | undefined => {
      if (words.length === 0 || words[words.length - 1].end - 1 !== lastSig) {
        return undefined;
      }
      for (let k = words.length - 1; k >= 0 && k >= words.length - 4; k--) {
        const word = words[k];
        if (text.slice(word.start, word.end) === 'class') {
          return word;
        }
        if (k === 0 || word.before !== words[k - 1].end - 1) {
          return undefined; // something other than a word comes between
        }
      }
      return undefined;
    };

    /** The PAREN_* kind of the `(` about to be opened; `lastSig` still points before it. */
    const parenKind = (): number => {
      if (lastSig < from || !isIdentChar(text.charCodeAt(lastSig))) {
        return PAREN_OTHER;
      }
      const word = this.keywordEndingAt(lastSig, from);
      if (word === undefined) {
        return PAREN_OTHER; // `a.if(`
      }
      if (JS_CONTROL_HEAD_KEYWORDS.has(word)) {
        return PAREN_CONTROL;
      }
      if (word === 'catch' || word === 'switch') {
        return PAREN_BLOCK_HEAD;
      }
      const last = words[words.length - 1];
      if (!last || last.end - 1 !== lastSig) {
        return PAREN_OTHER;
      }
      let fn: Word | undefined;
      if (word === 'function') {
        fn = last;
      } else {
        // `function name(` or `function* name(`
        const previous = words[words.length - 2];
        let before = last.before;
        if (before >= from && text.charCodeAt(before) === CH_STAR) {
          before = this.previousNonSpace(before, from);
        }
        if (previous && previous.end - 1 === before && text.slice(previous.start, previous.end) === 'function') {
          fn = previous;
        }
      }
      if (!fn) {
        return PAREN_OTHER; // a call or a method head
      }
      const kind = startsDeclaration(fn);
      return kind === KIND_DECLARATION ? PAREN_FUNCTION_DECLARATION : kind === KIND_EXPRESSION ? PAREN_FUNCTION_EXPRESSION : PAREN_FUNCTION_UNKNOWN;
    };

    /** Records a `(` or `)` for {@link expressionAllowed}; `lastSig` must still point before it. */
    const trackParen = (ch: number, at: number): void => {
      if (ch === 40 /* ( */) {
        parenStack.push(parenKind());
        return;
      }
      const kind = parenStack.pop() ?? PAREN_OTHER;
      if (kind === PAREN_CONTROL) {
        controlHeadEnd = at;
      }
      parenCloseAt = at;
      parenCloseKind = kind;
    };

    /** The BRACE_* flags of the `{` about to be opened; `lastSig` still points before it. */
    const braceKind = (): number => {
      if (lastSig < from) {
        return stopAtUnmatchedBrace ? BRACE_OBJECT : BRACE_BLOCK;
      }
      if (lastSig === jsxEnd || lastSig === regexEnd) {
        return 0;
      }
      const parent = braceKinds[braceKinds.length - 1] ?? (stopAtUnmatchedBrace ? BRACE_OBJECT : BRACE_BLOCK);
      const c = text.charCodeAt(lastSig);
      switch (c) {
        case 41 /* ) */:
          if (lastSig !== parenCloseAt) {
            return BRACE_STATEMENTS;
          }
          switch (parenCloseKind) {
            case PAREN_CONTROL:
            case PAREN_BLOCK_HEAD:
            case PAREN_FUNCTION_DECLARATION:
              return BRACE_BLOCK;
            case PAREN_FUNCTION_EXPRESSION:
              return BRACE_STATEMENTS | BRACE_DIVISION_AFTER;
            default:
              return BRACE_STATEMENTS; // a method body, which no `/` may follow
          }
        case 59 /* ; */:
          return BRACE_BLOCK;
        case CH_LBRACE:
          return parent & BRACE_STATEMENTS ? BRACE_BLOCK : parent & BRACE_OBJECT_CONTENT ? BRACE_OBJECT : 0;
        case CH_RBRACE:
          return lastSig === braceCloseAt && braceCloseKind & BRACE_REGEX_AFTER ? BRACE_BLOCK : 0;
        case 62 /* > */:
          // An arrow function body; `class A<T> {` and `a > {}` stay open.
          return text.charCodeAt(lastSig - 1) === 61 /* = */ ? BRACE_BLOCK : 0;
        case 58 /* : */:
          // A property value; in statements `case x: {`, `label: {`, `a ? b : {` and `x: {…}` types differ.
          return parent & BRACE_OBJECT_CONTENT ? BRACE_OBJECT : 0;
        case CH_DQUOTE:
        case CH_SQUOTE:
        case CH_BACKTICK:
        case 93 /* ] */:
          return 0;
        default:
          break;
      }
      if (isIdentChar(c)) {
        const word = this.keywordEndingAt(lastSig, from);
        if (word === undefined) {
          return 0; // `a.b {`
        }
        if (JS_BLOCK_KEYWORDS.has(word)) {
          return BRACE_BLOCK;
        }
        if (JS_REGEX_PRECEDING_KEYWORDS.has(word) || JS_DECLARATION_KEYWORDS.has(word)) {
          return BRACE_OBJECT; // `return {`, `const {`
        }
        const classKeyword = classHead();
        if (classKeyword) {
          const kind = startsDeclaration(classKeyword);
          return kind === KIND_DECLARATION ? BRACE_BLOCK : kind === KIND_EXPRESSION ? BRACE_STATEMENTS | BRACE_DIVISION_AFTER : BRACE_STATEMENTS;
        }
        return BRACE_STATEMENTS; // interface, enum and namespace bodies, `class A<T> {`
      }
      return BRACE_OBJECT; // after an operator: `= {`, `({`, `[{`, `, {`, `? {`, `...{`
    };

    /** Scans a template literal segment starting at `segStart` (a backtick or a closing `}`). */
    const templateSegment = (segStart: number): number => {
      let k = segStart + 1;
      while (k < to) {
        const ch = text.charCodeAt(k);
        if (ch === CH_BACKSLASH) {
          k += 2;
          continue;
        }
        if (ch === CH_BACKTICK) {
          this.addString(segStart, k + 1, language);
          return k + 1;
        }
        if (ch === 36 /* $ */ && text.charCodeAt(k + 1) === CH_LBRACE) {
          this.addString(segStart, k + 2, language);
          templateStack.push(braceDepth);
          braceDepth++;
          braceKinds.push(BRACE_OBJECT);
          return k + 2;
        }
        k++;
      }
      this.addString(segStart, to, language);
      return to;
    };

    /**
     * C#: true when the token `[start, end)` begins inside an `#if` section and
     * runs past an `#if` / `#elif` / `#else` / `#endif` line. The compiler may
     * skip that section as text, and then the directive line is live and ends
     * it, so no lexing of the rest can be trusted.
     */
    const crossesConditional = (start: number, end: number): boolean => csharp && conditionalDepth > 0 && this.crossesConditionalDirective(start, end);

    while (i < to) {
      if (stopAtUnmatchedBrace && this.jsxAborted) {
        return to; // the enclosing JSX element fails anyway
      }
      const ch = text.charCodeAt(i);
      if (isWhitespace(ch)) {
        i++;
        continue;
      }

      if (ch === CH_SLASH) {
        const next = text.charCodeAt(i + 1);
        if (next === CH_SLASH) {
          const isDoc = csharp && text.charCodeAt(i + 2) === CH_SLASH && text.charCodeAt(i + 3) !== CH_SLASH;
          i = this.lineComment(i, 2, to, language, isDoc);
          continue;
        }
        if (next === CH_STAR) {
          const third = text.charCodeAt(i + 2);
          const fourth = text.charCodeAt(i + 3);
          const isDoc = third === CH_STAR && fourth !== CH_STAR && fourth !== CH_SLASH;
          const mark = this.comments.length;
          const end = this.blockComment(i, '/*', '*/', to, language, isDoc);
          if (crossesConditional(i, end)) {
            this.comments.length = mark;
            this.addString(i, to, language);
            return to;
          }
          i = end;
          continue;
        }
        if (js && expressionAllowed()) {
          const end = this.regexLiteral(i, to);
          if (end > 0) {
            this.addString(i, end, language);
            lastSig = end - 1;
            regexEnd = lastSig;
            i = end;
            continue;
          }
        } else if (js && ambiguousSlash(i)) {
          // Neither reading is safe to build on: the rest is one opaque literal,
          // so no comment in it is removed and no code in it is edited.
          this.addString(i, to, language);
          return to;
        }
        lastSig = i;
        i++;
        continue;
      }

      if (js) {
        if (ch === 60 /* < */ && jsx && expressionAllowed()) {
          const end = this.jsxElement(i, to, language);
          if (end > 0) {
            lastSig = end - 1;
            jsxEnd = end - 1;
            i = end;
            continue;
          }
        }
        if (ch === CH_BACKTICK) {
          i = templateSegment(i);
          lastSig = i - 1;
          continue;
        }
        if (ch === CH_LBRACE) {
          braceKinds.push(braceKind());
          braceDepth++;
          lastSig = i;
          i++;
          continue;
        }
        if (ch === CH_RBRACE) {
          if (templateStack.length > 0 && templateStack[templateStack.length - 1] === braceDepth - 1) {
            templateStack.pop();
            braceDepth--;
            braceKinds.pop();
            i = templateSegment(i);
            lastSig = i - 1;
            continue;
          }
          if (braceDepth === 0 && stopAtUnmatchedBrace) {
            return i;
          }
          braceDepth = Math.max(0, braceDepth - 1);
          braceCloseKind = braceKinds.pop() ?? 0;
          braceCloseAt = i;
          lastSig = i;
          i++;
          continue;
        }
        if (ch === 40 || ch === 41) {
          trackParen(ch, i);
        }
        if (isIdentChar(ch)) {
          let end = i + 1;
          while (end < to && isIdentChar(text.charCodeAt(end))) {
            end++;
          }
          words.push({ start: i, end, before: lastSig });
          if (words.length > 4) {
            words.shift();
          }
          lastSig = end - 1;
          i = end;
          continue;
        }
      }

      if (csharp) {
        if (ch === 35 /* # */ && this.startsCSharpLine(i, from)) {
          const directive = CSHARP_DIRECTIVE_RE.exec(text.slice(i, i + 64))?.[1];
          if (directive === 'if') {
            conditionalDepth++;
          } else if (directive === 'endif') {
            conditionalDepth = Math.max(0, conditionalDepth - 1);
          }
          i = this.csharpDirectiveLine(i, to, directive !== undefined && CSHARP_MESSAGE_DIRECTIVES.has(directive));
          lastSig = i - 1;
          continue;
        }
        const mark = this.strings.length;
        const end = this.csharpSpecialString(i, to);
        if (end > 0) {
          if (crossesConditional(i, end)) {
            this.strings.length = mark;
            this.addString(i, to, language);
            return to;
          }
          lastSig = end - 1;
          i = end;
          continue;
        }
      }

      if (java && ch === CH_DQUOTE && text.startsWith('"""', i)) {
        const end = this.tripleQuoted(i, '"""', to, true);
        this.addString(i, end, language);
        lastSig = end - 1;
        i = end;
        continue;
      }

      if (ch === CH_DQUOTE || ch === CH_SQUOTE) {
        const end = this.simpleString(i, ch, to, csharp ? isCSharpNewLine : isLineBreak);
        this.addString(i, end, language);
        lastSig = end - 1;
        i = end;
        continue;
      }

      lastSig = i;
      i++;
    }
    return to;
  }

  /**
   * C#: lexes the preprocessor directive line starting at the `#` at `start`
   * the way Roslyn does and returns the offset of its line end. Nothing on it
   * runs on to the next line: a `//` comment and `"…"` strings are its only
   * tokens (`/*`, `@"` and `'` are not), and after `#region`, `#endregion`,
   * `#error` and `#warning` (`message`) the rest of the line is plain text.
   */
  private csharpDirectiveLine(start: number, to: number, message: boolean): number {
    const text = this.text;
    const end = lineEndFrom(text, start, to, isCSharpNewLine);
    for (let k = start + 1; k < end && !message; ) {
      const c = text.charCodeAt(k);
      if (c === CH_SLASH && text.charCodeAt(k + 1) === CH_SLASH) {
        this.lineComment(k, 2, end, 'csharp', false);
        break;
      }
      if (c === CH_DQUOTE) {
        const close = this.simpleString(k, c, end, isCSharpNewLine);
        this.addString(k, close, 'csharp');
        k = close;
        continue;
      }
      k++;
    }
    return end;
  }

  /** C#: true when only white space precedes `at` on its line, so a `#` there starts a preprocessor directive. */
  private startsCSharpLine(at: number, from: number): boolean {
    let k = at - 1;
    while (k >= from && isCSharpSpace(this.text.charCodeAt(k))) {
      k--;
    }
    return k < from || isCSharpNewLine(this.text.charCodeAt(k));
  }

  /** C#: true when a line inside `[start, end)` (not its first) is an `#if`, `#elif`, `#else` or `#endif` directive. */
  private crossesConditionalDirective(start: number, end: number): boolean {
    const text = this.text;
    for (let k = start; k < end; k++) {
      if (!isCSharpNewLine(text.charCodeAt(k))) {
        continue;
      }
      let j = k + 1;
      while (j < end && isCSharpSpace(text.charCodeAt(j))) {
        j++;
      }
      if (j < end && text.charCodeAt(j) === 35 /* # */ && CSHARP_CONDITIONAL_DIRECTIVES.has(CSHARP_DIRECTIVE_RE.exec(text.slice(j, j + 64))?.[1] ?? '')) {
        return true;
      }
      k = j - 1;
    }
    return false;
  }

  /**
   * Parses a JSX element or fragment starting at `<`. Text children and quoted
   * attribute values become string tokens; `{…}` containers are lexed as code.
   * Returns the offset after the element, or -1 (with all tokens recorded
   * during the attempt rolled back) when the text is not a complete element –
   * e.g. a TSX generic `<T,>` or `<T extends U>`.
   */
  private jsxElement(start: number, to: number, language: CanonicalLanguage): number {
    if (this.jsxAborted || this.jsxFailures.has(start)) {
      return -1;
    }
    if (this.jsxDepth >= MAX_NESTING) {
      this.jsxAborted = true;
      return -1;
    }
    const commentMark = this.comments.length;
    const stringMark = this.strings.length;
    const containerMark = this.jsxChildContainers.length;
    this.jsxDepth++;
    const end = this.jsxElementBody(start, to, language);
    this.jsxDepth--;
    if (end < 0) {
      this.comments.length = commentMark;
      this.strings.length = stringMark;
      this.jsxChildContainers.length = containerMark;
      this.jsxFailures.add(start);
    }
    return end;
  }

  /**
   * True when, walking from `from` towards `limit` (exclusive) in `step`
   * direction over the white space TypeScript and esbuild trim at the edges of
   * JSX text lines ({@link isSingleLineSpace}: spaces, tabs, U+00A0, U+3000 …),
   * a line break comes next. U+2028 / U+2029 count: TypeScript trims JSX text
   * at them like at a line break.
   */
  private lineBreakAcrossSpaces(from: number, limit: number, step: 1 | -1): boolean {
    let k = from;
    while (k !== limit && isSingleLineSpace(this.text.charCodeAt(k))) {
      k += step;
    }
    return k !== limit && isJsLineTerminator(this.text.charCodeAt(k));
  }

  /**
   * True when white space that JSX may render touches a container on its
   * line, walking from `from` towards `limit` (exclusive, the edge of the
   * text child) in `step` direction:
   *  - spaces or tabs that do not run on to a LF or CR: Babel, TypeScript and
   *    esbuild keep them next to text on the same line and in a text child
   *    that has no line break (`<b/> {/* x *\/}` renders " "), so a removal
   *    that takes them along with the braces changes the text;
   *  - any other white space (U+00A0, U+3000, U+2028, FF …), right at the
   *    braces or after spaces: Babel keeps it in JSX text while TypeScript and
   *    esbuild trim it at line edges, and String#trim counts it as blank.
   */
  private renderedSpaceNext(from: number, limit: number, step: 1 | -1): boolean {
    const text = this.text;
    let k = from;
    while (k !== limit && (text.charCodeAt(k) === CH_SPACE || text.charCodeAt(k) === CH_TAB)) {
      k += step;
    }
    if (k === limit) {
      return k !== from; // only spaces between the braces and the edge of the text child
    }
    const ch = text.charCodeAt(k);
    if (isLineBreak(ch)) {
      return false; // spaces at a line edge: trimmed by every compiler
    }
    return k !== from || isWhitespace(ch);
  }

  /** Charges `cost` scanned characters to the JSX work budget; false (and JSX off) once it is used up. */
  private chargeJsx(cost: number): boolean {
    this.jsxBudget -= cost;
    if (this.jsxBudget < 0) {
      this.jsxAborted = true;
    }
    return !this.jsxAborted;
  }

  /** End of TSX type arguments `<…>` after a tag name (`<Select<Option> …>`), or -1. */
  private jsxTypeArgumentsEnd(start: number, to: number): number {
    const text = this.text;
    let depth = 0;
    const limit = Math.min(to, start + 2000);
    for (let k = start; k < limit; k++) {
      const c = text.charCodeAt(k);
      if (c === 60) {
        depth++;
      } else if (c === 62 && text.charCodeAt(k - 1) !== 61 /* `=>` */) {
        depth--;
        if (depth === 0) {
          return k + 1;
        }
      } else if (c === CH_DQUOTE || c === CH_SQUOTE) {
        k = this.simpleString(k, c, to) - 1;
      } else if (c === 59 /* ; */) {
        return -1;
      }
    }
    return -1;
  }

  private jsxElementBody(start: number, to: number, language: CanonicalLanguage): number {
    const text = this.text;
    const skipSpace = (k: number): number => {
      while (k < to && isWhitespace(text.charCodeAt(k))) {
        k++;
      }
      return k;
    };
    /** Like skipSpace, but also records `//` and `/* *\/` comments, which may sit between attributes. */
    const skipSpaceAndComments = (k: number): number => {
      for (;;) {
        k = skipSpace(k);
        if (k >= to || text.charCodeAt(k) !== CH_SLASH) {
          return k;
        }
        const next = text.charCodeAt(k + 1);
        if (next === CH_SLASH) {
          k = this.lineComment(k, 2, to, language, false);
        } else if (next === CH_STAR) {
          const third = text.charCodeAt(k + 2);
          const fourth = text.charCodeAt(k + 3);
          k = this.blockComment(k, '/*', '*/', to, language, third === CH_STAR && fourth !== CH_STAR && fourth !== CH_SLASH);
        } else {
          return k;
        }
      }
    };
    const isNameStart = (c: number): boolean => isIdentChar(c) && !(c >= 48 && c <= 57);
    const readName = (k: number): number => {
      while (k < to && (isIdentChar(text.charCodeAt(k)) || text[k] === '-' || text[k] === ':' || text[k] === '.')) {
        k++;
      }
      return k;
    };
    /** Lexes a `{…}` container starting at `{`; returns the offset after `}` or -1. */
    const container = (k: number): number => {
      const close = this.cLikeRun(k + 1, to, language, true, true);
      if (!this.chargeJsx(close - k)) {
        return -1;
      }
      return close < to && text.charCodeAt(close) === CH_RBRACE ? close + 1 : -1;
    };

    let i = skipSpace(start + 1);
    if (text.charCodeAt(i) !== 62 /* > */) {
      if (!isNameStart(text.charCodeAt(i))) {
        return -1;
      }
      i = skipSpace(readName(i));
      if (/^extends\s/.test(text.slice(i, i + 8))) {
        return -1; // TSX generic arrow function: <T extends U>(x) => …
      }
      if (language === 'typescript' && text.charCodeAt(i) === 60) {
        i = this.jsxTypeArgumentsEnd(i, to);
        if (i < 0) {
          return -1;
        }
      }
      // Attributes.
      for (;;) {
        i = skipSpaceAndComments(i);
        if (i >= to || !this.chargeJsx(1)) {
          return -1;
        }
        const c = text.charCodeAt(i);
        if (c === CH_SLASH && text.charCodeAt(i + 1) === 62) {
          return i + 2; // self-closing
        }
        if (c === 62) {
          i++;
          break;
        }
        if (c === CH_LBRACE) {
          i = container(i);
          if (i < 0) {
            return -1;
          }
          continue;
        }
        if (!isNameStart(c)) {
          return -1;
        }
        i = skipSpaceAndComments(readName(i));
        if (text.charCodeAt(i) !== 61 /* = */) {
          continue; // boolean attribute
        }
        i = skipSpaceAndComments(i + 1);
        const v = text.charCodeAt(i);
        if (v === CH_DQUOTE || v === CH_SQUOTE) {
          const close = text.indexOf(text[i], i + 1);
          if (close < 0 || close >= to) {
            return -1;
          }
          this.addString(i, close + 1, language);
          i = close + 1;
        } else if (v === CH_LBRACE) {
          i = container(i);
          if (i < 0) {
            return -1;
          }
        } else if (v === 60) {
          i = this.jsxElement(i, to, language);
          if (i < 0) {
            return -1;
          }
        } else {
          return -1;
        }
      }
    } else {
      i++; // fragment <>
    }

    return this.jsxChildren(i, to, language, container);
  }

  /** Lexes the children of an element from `from` up to and including its closing tag; returns the offset after it or -1. */
  private jsxChildren(from: number, to: number, language: CanonicalLanguage, container: (k: number) => number): number {
    const text = this.text;
    let i = from;
    let textStart = i;
    // Comment-only containers in a row, with only blank text between them, waiting
    // for the text after the last one: removing all of them joins the text before
    // the first with the text after the last. Does non-blank text precede the
    // run, and does a line break come between that text and the text after it?
    let run: { containers: JsxChildContainer[]; textBefore: boolean; lineBreak: boolean } | undefined;
    /**
     * Records the text child `[textStart, end)`; returns whether it may render
     * something. Only spaces, tabs, LF and CR count as blank: Babel keeps
     * U+00A0, U+3000, U+2028 … in JSX text, although TypeScript trims them.
     * `continuesRun`: a comment-only container comes next, so blank text
     * leaves the current run open.
     */
    const flushText = (end: number, continuesRun: boolean): boolean => {
      const segment = text.slice(textStart, end);
      const hasText = /[^ \t\r\n]/.test(segment);
      if (hasText) {
        this.addString(textStart, end, language);
      }
      if (run) {
        if (!hasText && continuesRun) {
          run.lineBreak ||= /[\r\n\u2028\u2029]/.test(segment);
          return false;
        }
        if (run.textBefore && hasText && (run.lineBreak || this.lineBreakAcrossSpaces(textStart, end, 1))) {
          for (const entry of run.containers) {
            entry.separatesTextLines = true;
          }
        }
        run = undefined;
      }
      return hasText;
    };
    while (i < to) {
      if (!this.chargeJsx(1)) {
        return -1;
      }
      const c = text.charCodeAt(i);
      if (c === CH_LBRACE) {
        const commentMark = this.comments.length;
        const open = i;
        const close = container(i);
        if (close < 0) {
          return -1;
        }
        const commentOnly = this.onlyCommentsIn(open + 1, close - 1, commentMark);
        const textBefore = flushText(open, commentOnly);
        const breakBefore = this.lineBreakAcrossSpaces(open - 1, textStart - 1, -1);
        const renderedAround = this.renderedSpaceNext(open - 1, textStart - 1, -1) || this.renderedSpaceNext(close, to, 1);
        const entry: JsxChildContainer = { start: open, end: close, separatesTextLines: renderedAround };
        this.jsxChildContainers.push(entry);
        if (commentOnly) {
          if (run) {
            run.containers.push(entry);
          } else {
            run = { containers: [entry], textBefore, lineBreak: breakBefore };
          }
        }
        i = close;
        textStart = i;
        continue;
      }
      if (c === 60) {
        let k = i + 1;
        while (k < to && isWhitespace(text.charCodeAt(k))) {
          k++;
        }
        if (text.charCodeAt(k) === CH_SLASH) {
          flushText(i, false);
          const close = text.indexOf('>', i);
          return close < 0 || close >= to ? -1 : close + 1;
        }
        const child = this.jsxElement(i, to, language);
        if (child > 0) {
          flushText(i, false);
          i = child;
          textStart = i;
          continue;
        }
      }
      i++;
    }
    return -1;
  }

  /** True when only white space and the comments recorded from index `commentMark` on fill `[from, to)`. */
  private onlyCommentsIn(from: number, to: number, commentMark: number): boolean {
    let k = from;
    for (let c = commentMark; c <= this.comments.length; c++) {
      const until = c < this.comments.length ? this.comments[c].start : to;
      for (; k < until; k++) {
        if (!isWhitespace(this.text.charCodeAt(k))) {
          return false;
        }
      }
      if (c < this.comments.length) {
        k = Math.max(k, this.comments[c].end);
      }
    }
    return true;
  }

  /** Returns the end offset of a JS regex literal at `start`, or -1 if it is not one. */
  private regexLiteral(start: number, to: number): number {
    const text = this.text;
    let i = start + 1;
    let inClass = false;
    const first = text.charCodeAt(i);
    if (first === CH_SLASH || first === CH_STAR || isJsLineTerminator(first) || i >= to) {
      return -1;
    }
    while (i < to) {
      const ch = text.charCodeAt(i);
      // A regex literal cannot contain a line terminator (U+2028 / U+2029 included), not even an escaped one.
      if (isJsLineTerminator(ch)) {
        return -1;
      }
      if (ch === CH_BACKSLASH) {
        if (isJsLineTerminator(text.charCodeAt(i + 1))) {
          return -1;
        }
        i += 2;
        continue;
      }
      if (ch === 91 /* [ */) {
        inClass = true;
      } else if (ch === 93 /* ] */) {
        inClass = false;
      } else if (ch === CH_SLASH && !inClass) {
        i++;
        while (i < to && isIdentChar(text.charCodeAt(i))) {
          i++; // flags
        }
        return i;
      }
      i++;
    }
    return -1;
  }

  /** Scans a string delimited by a triple quote; backslash escapes when `escapes` is true. */
  private tripleQuoted(start: number, delimiter: string, to: number, escapes: boolean): number {
    const text = this.text;
    let i = start + delimiter.length;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (escapes && ch === CH_BACKSLASH) {
        i += 2;
        continue;
      }
      if (text.startsWith(delimiter, i)) {
        return i + delimiter.length;
      }
      i++;
    }
    return to;
  }

  /**
   * C# raw (`"""`), verbatim (`@"`), interpolated (`$"`, `$@"`, `@$"`, `$$"""`) strings
   * and char literals are handled by the generic path. Returns -1 when `start`
   * does not begin one of the special forms.
   */
  private csharpSpecialString(start: number, to: number): number {
    const text = this.text;
    let i = start;
    let dollars = 0;
    let verbatim = false;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch === 36 /* $ */) {
        dollars++;
        i++;
      } else if (ch === 64 /* @ */ && !verbatim) {
        verbatim = true;
        i++;
      } else {
        break;
      }
    }
    if (text.charCodeAt(i) !== CH_DQUOTE) {
      return -1;
    }
    // A plain `"` without prefixes and not a raw literal goes through the generic path.
    let quotes = 0;
    while (text.charCodeAt(i + quotes) === CH_DQUOTE) {
      quotes++;
    }
    if (quotes >= 3) {
      // Raw string literal: closes with the same number of quotes.
      const delimiter = '"'.repeat(quotes);
      const closeAt = text.indexOf(delimiter, i + quotes);
      const end = closeAt === -1 || closeAt + quotes > to ? to : closeAt + quotes;
      this.addString(start, end, 'csharp');
      return end;
    }
    if (dollars === 0 && !verbatim) {
      return -1;
    }
    const end = this.csharpQuoted(i, to, verbatim, dollars > 0, 0);
    this.addString(start, end, 'csharp');
    return end;
  }

  /**
   * Scans a C# `"…"` body starting at the opening quote, honouring verbatim and
   * interpolation rules. `depth` counts enclosing interpolation holes.
   */
  private csharpQuoted(quoteAt: number, to: number, verbatim: boolean, interpolated: boolean, depth: number): number {
    const text = this.text;
    let i = quoteAt + 1;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (verbatim) {
        if (ch === CH_DQUOTE) {
          if (text.charCodeAt(i + 1) === CH_DQUOTE) {
            i += 2;
            continue;
          }
          return i + 1;
        }
      } else {
        if (ch === CH_BACKSLASH) {
          i += 2;
          continue;
        }
        if (ch === CH_DQUOTE) {
          return i + 1;
        }
        if (isCSharpNewLine(ch)) {
          return i;
        }
      }
      if (interpolated && ch === CH_LBRACE) {
        if (text.charCodeAt(i + 1) === CH_LBRACE) {
          i += 2;
          continue;
        }
        i = this.csharpInterpolationHole(i + 1, to, depth + 1);
        continue;
      }
      i++;
    }
    return to;
  }

  /** Skips an interpolation hole (after `{`) including nested strings; returns offset after `}`. */
  private csharpInterpolationHole(from: number, to: number, depth: number): number {
    const text = this.text;
    let braces = 1;
    let i = from;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch === CH_LBRACE) {
        braces++;
      } else if (ch === CH_RBRACE) {
        braces--;
        if (braces === 0) {
          return i + 1;
        }
      } else if (ch === CH_DQUOTE || ch === 36 || ch === 64) {
        // Nested string – scan it without recording a separate token.
        let j = i;
        let verbatim = false;
        let interpolated = false;
        while (text.charCodeAt(j) === 36 || text.charCodeAt(j) === 64) {
          if (text.charCodeAt(j) === 64) {
            verbatim = true;
          } else {
            interpolated = true;
          }
          j++;
        }
        if (text.charCodeAt(j) === CH_DQUOTE) {
          // Past the nesting limit, nested strings are scanned without their own holes.
          i = this.csharpQuoted(j, to, verbatim, interpolated && depth < MAX_NESTING, depth);
          continue;
        }
      } else if (ch === CH_SQUOTE) {
        i = this.simpleString(i, CH_SQUOTE, to, isCSharpNewLine);
        continue;
      }
      i++;
    }
    return to;
  }

  // ---------------------------------------------------------------- Python

  lexPython(from: number, to: number): void {
    const text = this.text;
    let i = from;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch === 35 /* # */) {
        // `#:` marks an attribute doc comment (Sphinx autodoc).
        i = this.lineComment(i, 1, to, 'python', text.charCodeAt(i + 1) === 58);
        continue;
      }
      if (ch === CH_DQUOTE || ch === CH_SQUOTE) {
        const start = this.pythonPrefixStart(i, from);
        const end = this.pythonString(start, i, to, 0);
        this.strings.push({ start, end, language: 'python', docstring: this.isStatementString(start, end, from, to) });
        i = end;
        continue;
      }
      i++;
    }
  }

  /** Start of the string prefix (r, b, u, f, t and combinations) directly before the quote at `quoteAt`. */
  private pythonPrefixStart(quoteAt: number, from: number): number {
    const text = this.text;
    let start = quoteAt;
    while (start > from && start > quoteAt - 3 && /[rRbBuUfFtT]/.test(text[start - 1])) {
      start--;
    }
    if (start < quoteAt && start > from && isWordChar(text.charCodeAt(start - 1))) {
      return quoteAt; // part of a longer identifier, not a prefix
    }
    return start;
  }

  /** Scans the Python string whose prefix starts at `start` and quote is at `quoteAt`; returns the offset after it. */
  private pythonString(start: number, quoteAt: number, to: number, depth: number): number {
    const text = this.text;
    const quote = text.charCodeAt(quoteAt);
    const delimiter = text[quoteAt].repeat(text.startsWith(text[quoteAt].repeat(3), quoteAt) ? 3 : 1);
    if (depth < MAX_NESTING && /[fFtT]/.test(text.slice(start, quoteAt))) {
      return this.pythonFString(quoteAt, delimiter, to, depth);
    }
    return delimiter.length === 3 ? this.tripleQuoted(quoteAt, delimiter, to, true) : this.simpleString(quoteAt, quote, to);
  }

  /**
   * Scans an f-string (or t-string) body after its opening quote. Replacement
   * fields may contain nested strings that reuse the same quote (PEP 701,
   * `f"{d["key"]}"`). A single-quoted f-string still ends at the line end.
   */
  private pythonFString(quoteAt: number, delimiter: string, to: number, depth: number): number {
    const text = this.text;
    const triple = delimiter.length === 3;
    let i = quoteAt + delimiter.length;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch === CH_BACKSLASH) {
        // A backslash does not escape a brace: `f"\{x}"` still has a replacement field.
        const next = text.charCodeAt(i + 1);
        i += next === CH_LBRACE || next === CH_RBRACE ? 1 : next === CH_CR && text.charCodeAt(i + 2) === CH_LF ? 3 : 2;
        continue;
      }
      if (text.startsWith(delimiter, i)) {
        return i + delimiter.length;
      }
      if (!triple && isLineBreak(ch)) {
        return i; // unterminated
      }
      if (ch === CH_LBRACE) {
        if (text.charCodeAt(i + 1) === CH_LBRACE) {
          i += 2;
          continue;
        }
        i = this.pythonReplacementField(i + 1, delimiter, to, depth);
        continue;
      }
      i++;
    }
    return to;
  }

  /**
   * Skips an f-string replacement field starting after its `{`. Returns the
   * offset after the closing `}`, or the offset of a line break (single-quoted
   * f-string) or closing delimiter that ends the f-string inside a format spec.
   */
  private pythonReplacementField(from: number, delimiter: string, to: number, depth: number): number {
    const text = this.text;
    const triple = delimiter.length === 3;
    let brackets = 0;
    let i = from;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (!triple && isLineBreak(ch)) {
        return i;
      }
      if (ch === CH_DQUOTE || ch === CH_SQUOTE) {
        i = this.pythonString(this.pythonPrefixStart(i, from), i, to, depth + 1);
        continue;
      }
      if (ch === 40 || ch === 91 || ch === CH_LBRACE) {
        brackets++;
      } else if (ch === 41 || ch === 93) {
        brackets = Math.max(0, brackets - 1);
      } else if (ch === CH_RBRACE) {
        if (brackets === 0) {
          return i + 1;
        }
        brackets--;
      } else if (ch === 58 /* : */ && brackets === 0) {
        return this.pythonFormatSpec(i + 1, delimiter, to, depth + 1);
      }
      i++;
    }
    return to;
  }

  /** Skips a format spec (`:>{width}`) up to and including the `}` that closes its field. */
  private pythonFormatSpec(from: number, delimiter: string, to: number, depth: number): number {
    const text = this.text;
    let i = from;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (text.startsWith(delimiter, i) || (delimiter.length === 1 && isLineBreak(ch))) {
        return i;
      }
      if (ch === CH_RBRACE) {
        return i + 1;
      }
      if (ch === CH_LBRACE && depth < MAX_NESTING) {
        i = this.pythonReplacementField(i + 1, delimiter, to, depth + 1);
        continue;
      }
      i++;
    }
    return to;
  }

  /** True when only whitespace precedes the string on its line and only whitespace/a comment follows it. */
  private isStatementString(start: number, end: number, from: number, to: number): boolean {
    const text = this.text;
    let k = start - 1;
    while (k >= from && (text.charCodeAt(k) === CH_SPACE || text.charCodeAt(k) === CH_TAB)) {
      k--;
    }
    if (k >= from && !isLineBreak(text.charCodeAt(k))) {
      return false;
    }
    let j = end;
    while (j < to && (text.charCodeAt(j) === CH_SPACE || text.charCodeAt(j) === CH_TAB)) {
      j++;
    }
    return j >= to || isLineBreak(text.charCodeAt(j)) || text.charCodeAt(j) === 35;
  }

  // ---------------------------------------------------------------- Lua

  lexLua(from: number, to: number): void {
    const text = this.text;
    let i = from;
    if (from === 0 && text.startsWith('#!')) {
      i = this.lineComment(0, 2, to, 'lua', false);
    }
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch === 45 /* - */ && text.charCodeAt(i + 1) === 45) {
        const level = this.luaLongBracketLevel(i + 2);
        if (level >= 0) {
          const open = '[' + '='.repeat(level) + '[';
          const close = ']' + '='.repeat(level) + ']';
          i = this.blockComment(i, '--' + open, close, to, 'lua', false);
          continue;
        }
        const isDoc = text.charCodeAt(i + 2) === 45 && text.charCodeAt(i + 3) !== 45;
        i = this.lineComment(i, 2, to, 'lua', isDoc);
        continue;
      }
      if (ch === 91 /* [ */) {
        const level = this.luaLongBracketLevel(i);
        if (level >= 0) {
          const close = ']' + '='.repeat(level) + ']';
          const closeAt = text.indexOf(close, i + level + 2);
          const end = closeAt === -1 || closeAt + close.length > to ? to : closeAt + close.length;
          this.addString(i, end, 'lua');
          i = end;
          continue;
        }
      }
      if (ch === CH_DQUOTE || ch === CH_SQUOTE) {
        const end = this.luaString(i, ch, to);
        this.addString(i, end, 'lua');
        i = end;
        continue;
      }
      i++;
    }
  }

  /**
   * Scans a quoted Lua string like llex.c `read_string`: `\z` skips the white
   * space after it, line breaks included (Lua 5.2+, LuaJIT); a backslash before
   * a line break escapes it, and LF CR or CR LF count as one line break.
   */
  private luaString(start: number, quote: number, to: number): number {
    const text = this.text;
    let i = start + 1;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch === CH_BACKSLASH) {
        const next = text.charCodeAt(i + 1);
        if (next === 122 /* z */) {
          i += 2;
          while (i < to && isLuaSpace(text.charCodeAt(i))) {
            i++;
          }
          continue;
        }
        if (isLineBreak(next)) {
          const after = text.charCodeAt(i + 2);
          i += isLineBreak(after) && after !== next ? 3 : 2;
          continue;
        }
        i += 2;
        continue;
      }
      if (ch === quote) {
        return i + 1;
      }
      if (isLineBreak(ch)) {
        return i; // unterminated – stop at the line end
      }
      i++;
    }
    return to;
  }

  /** If `[==[` starts at `at`, returns the number of `=`; otherwise -1. */
  private luaLongBracketLevel(at: number): number {
    const text = this.text;
    if (text.charCodeAt(at) !== 91) {
      return -1;
    }
    let level = 0;
    let k = at + 1;
    while (text.charCodeAt(k) === 61 /* = */) {
      level++;
      k++;
    }
    return text.charCodeAt(k) === 91 ? level : -1;
  }

  // ---------------------------------------------------------------- CSS / SCSS / Less

  lexStyle(from: number, to: number, language: CanonicalLanguage): void {
    const text = this.text;
    const lineComments = language === 'scss' || language === 'less';
    let i = from;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch === CH_BACKSLASH) {
        i += 2; // escaped character, e.g. the quote in `.a\"b`
        continue;
      }
      if (ch === CH_SLASH && text.charCodeAt(i + 1) === CH_STAR) {
        const third = text.charCodeAt(i + 2);
        const fourth = text.charCodeAt(i + 3);
        i = this.blockComment(i, '/*', '*/', to, language, third === CH_STAR && fourth !== CH_STAR && fourth !== CH_SLASH);
        continue;
      }
      if (lineComments && ch === CH_SLASH && text.charCodeAt(i + 1) === CH_SLASH) {
        // `///` is a SassDoc comment.
        const isDoc = text.charCodeAt(i + 2) === CH_SLASH && text.charCodeAt(i + 3) !== CH_SLASH;
        i = this.lineComment(i, 2, to, language, isDoc);
        continue;
      }
      if (ch === CH_DQUOTE || ch === CH_SQUOTE) {
        const end = this.simpleString(i, ch, to);
        this.addString(i, end, language);
        i = end;
        continue;
      }
      if ((ch === 117 || ch === 85) /* u U */ && /^url\(/i.test(text.slice(i, i + 4)) && (i === from || !isWordChar(text.charCodeAt(i - 1)))) {
        let k = i + 4;
        while (k < to && (text.charCodeAt(k) === CH_SPACE || text.charCodeAt(k) === CH_TAB)) {
          k++;
        }
        const q = text.charCodeAt(k);
        if (q !== CH_DQUOTE && q !== CH_SQUOTE) {
          const close = text.indexOf(')', k);
          const end = close === -1 || close >= to ? lineEndFrom(text, k, to) : close;
          this.addString(k, end, language);
          i = end;
          continue;
        }
      }
      i++;
    }
  }

  // ---------------------------------------------------------------- HTML

  lexHtml(regions: Region[]): void {
    const text = this.text;
    const to = text.length;
    let i = 0;
    let regionStart = 0;
    const pushRegion = (start: number, end: number, language: CanonicalLanguage): void => {
      if (end > start) {
        regions.push({ start, end, language });
      }
    };
    // The WHATWG tokenizer's data state: comments, bogus comments, end tags and
    // start tags are skipped whole, so `<script>` in an attribute value or in
    // `</script<script>` (one end tag) starts nothing.
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch !== 60 /* < */) {
        i++;
        continue;
      }
      const next = text.charCodeAt(i + 1);
      if (next === 33 /* ! */) {
        i = text.startsWith('<!--', i) ? this.htmlComment(i, to) : this.bogusCommentEnd(i + 2, to); // `<!DOCTYPE …>`, `<![CDATA[…>`
        continue;
      }
      if (next === 63 /* ? */) {
        i = this.bogusCommentEnd(i + 2, to);
        continue;
      }
      if (next === CH_SLASH) {
        const first = text.charCodeAt(i + 2);
        if (isAsciiLetter(first)) {
          const close = this.htmlTagEnd(this.htmlTagNameEnd(i + 2, to), to);
          if (close < 0) {
            break; // the rest of the document is inside this unterminated tag
          }
          i = close + 1;
        } else if (first === 62 /* > */) {
          i += 3; // `</>` is dropped
        } else if (i + 2 < to) {
          i = this.bogusCommentEnd(i + 2, to); // `</ x>`, `</1>`
        } else {
          i += 2;
        }
        continue;
      }
      if (!isAsciiLetter(next)) {
        i++;
        continue;
      }
      const nameEnd = this.htmlTagNameEnd(i + 1, to);
      const openEnd = this.htmlTagEnd(nameEnd, to);
      if (openEnd < 0) {
        break; // like a browser: the rest of the document is inside this unterminated tag
      }
      // WHATWG: only TAB, LF, FF, CR (normalised to LF), space, `/` and `>` end a tag name (`<script<U+00A0>>` is another element).
      const tagName = HTML_RAW_TEXT_ELEMENTS.find((name) => nameEnd - i - 1 === name.length && this.tagNameAt(i + 1, name));
      if (tagName === undefined) {
        i = openEnd + 1;
        continue;
      }
      const attrs = text.slice(i, openEnd);
      const contentStart = openEnd + 1;
      if (tagName !== 'script' && tagName !== 'style') {
        // Text-only elements: `<!-- -->` inside them is content, not a comment.
        if (tagName === 'plaintext') {
          break;
        }
        i = this.rawTextEnd(tagName, contentStart, to);
        continue;
      }
      const contentEnd = tagName === 'script' ? this.scriptDataEnd(contentStart, to) : this.rawTextEnd(tagName, contentStart, to);
      const embedded = tagName === 'style' ? this.styleLanguage(attrs) : this.scriptLanguage(attrs);
      if (embedded) {
        pushRegion(regionStart, contentStart, 'html');
        if (embedded === 'css' || embedded === 'scss' || embedded === 'less') {
          this.lexStyle(contentStart, contentEnd, embedded);
        } else {
          this.lexCLike(contentStart, contentEnd, embedded, embedded === 'javascript');
        }
        pushRegion(contentStart, contentEnd, embedded);
        regionStart = contentEnd;
      }
      i = Math.max(contentEnd, i + 1);
    }
    pushRegion(regionStart, to, 'html');
  }

  /**
   * True when an end tag of `name` starts at `at` (`</name`, ASCII case
   * insensitive) and a character follows that ends a tag name: TAB, LF, FF,
   * CR, space, `/` or `>` (WHATWG "appropriate end tag"; `</script/>` and
   * `</script foo>` end the element, `</script<U+2028>>` does not).
   */
  private endTagAt(at: number, name: string, to: number): boolean {
    const text = this.text;
    if (text.charCodeAt(at) !== 60 || text.charCodeAt(at + 1) !== CH_SLASH || at + 2 + name.length >= to) {
      return false;
    }
    return this.tagNameAt(at + 2, name) && isHtmlTagNameEnd(text.charCodeAt(at + 2 + name.length));
  }

  /** True when the ASCII letters of `name` (lower case) start at `at`, in any ASCII case. */
  private tagNameAt(at: number, name: string): boolean {
    for (let k = 0; k < name.length; k++) {
      const c = this.text.charCodeAt(at + k);
      if ((c >= 65 && c <= 90 ? c + 32 : c) !== name.charCodeAt(k)) {
        return false;
      }
    }
    return true;
  }

  /** Offset of the end tag that closes RAWTEXT / RCDATA content (`<style>`, `<textarea>`, `<title>` …) starting at `from`, or `to`. */
  private rawTextEnd(name: string, from: number, to: number): number {
    const text = this.text;
    for (let k = text.indexOf('</', from); k !== -1 && k < to; k = text.indexOf('</', k + 2)) {
      if (this.endTagAt(k, name, to)) {
        return k;
      }
    }
    return to;
  }

  /**
   * Offset of the `</script` that closes script content starting at `from`,
   * or `to`, following the WHATWG script data states: after `<!--`, a
   * `<script` start tag enters the "double escaped" state, where `</script>`
   * does not close the element (`<!-- document.write("<script></script>") -->`);
   * `-->` leaves the escaped states.
   */
  private scriptDataEnd(from: number, to: number): number {
    const text = this.text;
    const DATA = 0;
    const ESCAPED = 1;
    const DOUBLE_ESCAPED = 2;
    let state = DATA;
    let i = from;
    while (i < to) {
      const ch = text.charCodeAt(i);
      if (ch === 60 /* < */) {
        if (text.charCodeAt(i + 1) === CH_SLASH) {
          if (this.endTagAt(i, 'script', to)) {
            if (state !== DOUBLE_ESCAPED) {
              return i;
            }
            state = ESCAPED;
            i += 8;
            continue;
          }
          i += 2;
          continue;
        }
        if (state === DATA && text.startsWith('<!--', i)) {
          state = ESCAPED;
          i += 2; // the dashes may already close it: `<!-->`
          continue;
        }
        if (state === ESCAPED && i + 7 < to && this.tagNameAt(i + 1, 'script') && isHtmlTagNameEnd(text.charCodeAt(i + 7))) {
          state = DOUBLE_ESCAPED;
          i += 7;
          continue;
        }
      } else if (ch === 45 /* - */ && state !== DATA && text.startsWith('-->', i)) {
        state = DATA;
        i += 3;
        continue;
      }
      i++;
    }
    return to;
  }

  /**
   * Records the HTML comment starting at `<!--` at `start` and returns the
   * offset after it. Like the WHATWG tokenizer, `<!-->` and `<!--->` are
   * whole (empty) comments, `--!>` closes one too, and an unclosed comment
   * runs to the end of the document.
   */
  private htmlComment(start: number, to: number): number {
    const text = this.text;
    const contentStart = start + 4;
    let contentEnd = to;
    let end = to;
    if (text.charCodeAt(contentStart) === 62 /* > */) {
      contentEnd = contentStart;
      end = contentStart + 1;
    } else if (text.startsWith('->', contentStart)) {
      contentEnd = contentStart;
      end = contentStart + 2;
    } else {
      for (let k = text.indexOf('--', contentStart); k !== -1 && k < to; k = text.indexOf('--', k + 1)) {
        const close = text.startsWith('-->', k) ? 3 : text.startsWith('--!>', k) ? 4 : 0;
        if (close > 0 && k + close <= to) {
          contentEnd = k;
          end = k + close;
          break;
        }
      }
    }
    this.comments.push({ kind: 'block', start, end, contentStart, contentEnd, language: 'html', isDoc: false });
    return end;
  }

  /** Offset after the `>` that ends a bogus comment (`<!DOCTYPE …>`, `<?xml …>`, `</ x>`) whose text starts at `from`. */
  private bogusCommentEnd(from: number, to: number): number {
    const close = this.text.indexOf('>', from);
    return close === -1 || close >= to ? to : close + 1;
  }

  /** Offset of the character that ends the tag name starting at `from` (see {@link isHtmlTagNameEnd}), or `to`. */
  private htmlTagNameEnd(from: number, to: number): number {
    let k = from;
    while (k < to && !isHtmlTagNameEnd(this.text.charCodeAt(k))) {
      k++;
    }
    return k;
  }

  /**
   * Offset of the `>` that closes a tag whose name ends at `from`, or -1 when
   * the document ends inside the tag. Follows the WHATWG attribute states: a
   * quote opens a value only after `=` (`<p a'b>` has an attribute named
   * `a'b`), and `>` inside a quoted value does not close the tag.
   */
  private htmlTagEnd(from: number, to: number): number {
    const text = this.text;
    const isSpace = (c: number): boolean => c === CH_TAB || c === CH_LF || c === CH_FF || c === CH_CR || c === CH_SPACE;
    let k = from;
    while (k < to) {
      const c = text.charCodeAt(k);
      if (c === 62 /* > */) {
        return k;
      }
      if (isSpace(c) || c === CH_SLASH) {
        k++;
        continue;
      }
      // An attribute name (a leading `=` belongs to it), then perhaps `=` and a value.
      k++;
      while (k < to && !isSpace(text.charCodeAt(k)) && text.charCodeAt(k) !== CH_SLASH && text.charCodeAt(k) !== 62 && text.charCodeAt(k) !== 61 /* = */) {
        k++;
      }
      while (k < to && isSpace(text.charCodeAt(k))) {
        k++;
      }
      if (text.charCodeAt(k) !== 61 /* = */) {
        continue;
      }
      k++;
      while (k < to && isSpace(text.charCodeAt(k))) {
        k++;
      }
      const quote = text.charCodeAt(k);
      if (quote === CH_DQUOTE || quote === CH_SQUOTE) {
        const close = text.indexOf(text[k], k + 1);
        if (close === -1 || close >= to) {
          return -1;
        }
        k = close + 1;
        continue;
      }
      // Unquoted value: up to white space or `>`.
      while (k < to && !isSpace(text.charCodeAt(k)) && text.charCodeAt(k) !== 62) {
        k++;
      }
    }
    return -1;
  }

  private scriptLanguage(attrs: string): CanonicalLanguage | undefined {
    const lang = /\blang\s*=\s*["']?(ts|typescript|tsx)\b/i.exec(attrs);
    if (lang) {
      return 'typescript';
    }
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs);
    if (!type) {
      return 'javascript';
    }
    const value = type[1].toLowerCase().split(';')[0];
    if (value === 'module' || JS_MIME_TYPES.has(value)) {
      return 'javascript';
    }
    if (value === 'text/typescript' || value === 'application/typescript') {
      return 'typescript';
    }
    return undefined; // JSON, templates, importmaps … are not code we analyse
  }

  private styleLanguage(attrs: string): CanonicalLanguage {
    const lang = /\blang\s*=\s*["']?(scss|sass|less)\b/i.exec(attrs);
    if (!lang) {
      return 'css';
    }
    return lang[1].toLowerCase() === 'less' ? 'less' : 'scss';
  }
}

/**
 * Lexes `text` as `language`. Never throws. `jsx` enables JSX for TypeScript
 * (.tsx); JavaScript always accepts JSX because a `<` where an expression
 * starts cannot be anything else there.
 */
export function lex(text: string, language: CanonicalLanguage, jsx = false): LexResult {
  if (language === 'java') {
    const decoded = decodeJavaUnicodeEscapes(text);
    if (decoded) {
      return lexDecodedJava(text, decoded);
    }
  }
  const lexer = new Lexer(text);
  const regions: Region[] = [];
  switch (language) {
    case 'typescript':
    case 'javascript':
    case 'csharp':
    case 'java':
      lexer.lexCLike(0, text.length, language, language === 'javascript' || jsx);
      break;
    case 'python':
      lexer.lexPython(0, text.length);
      break;
    case 'lua':
      lexer.lexLua(0, text.length);
      break;
    case 'css':
    case 'scss':
    case 'less':
      lexer.lexStyle(0, text.length, language);
      break;
    case 'html':
      lexer.lexHtml(regions);
      break;
  }
  if (language !== 'html') {
    regions.push({ start: 0, end: text.length, language });
  } else if (regions.length === 0) {
    regions.push({ start: 0, end: text.length, language: 'html' });
  }
  const byStart = (a: { start: number }, b: { start: number }): number => a.start - b.start;
  return {
    comments: lexer.comments.sort(byStart),
    strings: lexer.strings.sort(byStart),
    regions,
    jsxChildContainers: lexer.jsxChildContainers.sort(byStart),
  };
}

/** Java source with its Unicode escapes translated, and where each of its characters came from. */
interface DecodedJava {
  text: string;
  /** For every offset of `text` (and its length), the offset in the source. */
  sourceOffsets: Int32Array;
}

/**
 * Translates Java Unicode escapes (`\u000a`, `\uuu002a`) the way javac does
 * before it lexes anything (JLS §3.3): a backslash preceded by an even number
 * of raw backslashes, one or more `u` and four hex digits. So `\u000a` ends a
 * `//` comment, `\u002a/` closes a block comment and `\u0022` delimits a
 * string. `undefined` when the source has no escape.
 */
function decodeJavaUnicodeEscapes(source: string): DecodedJava | undefined {
  let next = source.indexOf('\\u');
  if (next === -1) {
    return undefined;
  }
  const parts: string[] = [];
  const sourceOffsets = new Int32Array(source.length + 1);
  let length = 0;
  let copied = 0;
  let backslashes = 0; // raw backslashes right before `i`
  let decodedAny = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (ch === CH_BACKSLASH && backslashes % 2 === 0 && i >= next) {
      let k = i + 1;
      while (source.charCodeAt(k) === 117 /* u */) {
        k++;
      }
      if (k > i + 1 && /^[0-9A-Fa-f]{4}$/.test(source.slice(k, k + 4))) {
        for (let j = copied; j < i; j++) {
          sourceOffsets[length++] = j;
        }
        parts.push(source.slice(copied, i), String.fromCharCode(parseInt(source.slice(k, k + 4), 16)));
        sourceOffsets[length++] = i;
        copied = k + 4;
        i = k + 3;
        backslashes = 0; // the translated character takes part in no further escape
        decodedAny = true;
        next = source.indexOf('\\u', copied);
        if (next === -1) {
          break;
        }
        continue;
      }
    }
    backslashes = ch === CH_BACKSLASH ? backslashes + 1 : 0;
  }
  if (!decodedAny) {
    return undefined;
  }
  for (let j = copied; j < source.length; j++) {
    sourceOffsets[length++] = j;
  }
  sourceOffsets[length] = source.length;
  parts.push(source.slice(copied));
  return { text: parts.join(''), sourceOffsets: sourceOffsets.subarray(0, length + 1) };
}

/** Lexes Java with translated Unicode escapes and maps every token back to source offsets. */
function lexDecodedJava(source: string, decoded: DecodedJava): LexResult {
  const lexer = new Lexer(decoded.text);
  lexer.lexCLike(0, decoded.text.length, 'java', false);
  const at = (offset: number): number => decoded.sourceOffsets[offset];
  const byStart = (a: { start: number }, b: { start: number }): number => a.start - b.start;
  return {
    comments: lexer.comments
      .map((c) => ({ ...c, start: at(c.start), end: at(c.end), contentStart: at(c.contentStart), contentEnd: at(c.contentEnd) }))
      .sort(byStart),
    strings: lexer.strings.map((s) => ({ ...s, start: at(s.start), end: at(s.end) })).sort(byStart),
    regions: [{ start: 0, end: source.length, language: 'java' }],
    jsxChildContainers: [],
  };
}
