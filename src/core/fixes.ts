/**
 * Builders for the edits rules attach to their findings. They encapsulate the
 * fiddly, language-aware parts of "remove this safely":
 *  - deleting whole lines without leaving doubled blank lines,
 *  - removing trailing / inline comments without touching code,
 *  - removing a statement only where that cannot change control flow
 *    (brace-less `if` bodies, Python blocks that would become empty → `pass`).
 */
import { isCLike, isJsLike, isStyleSheet } from './languages';
import { editMovesPragma } from './promotion';
import type { CommentGroup, CommentInfo, SourceFile } from './source';
import type { BlockGuard, CanonicalLanguage, MergeGuard, OffsetEdit } from './types';

/**
 * Deletes lines `startLine..endLine` (inclusive) including their line breaks.
 * With `tidy`, also removes one following blank line when the deletion would
 * otherwise leave two blank lines (or a blank line at the top of the file).
 * Only a line of spaces and tabs goes that way: NBSP and other Unicode spaces
 * are text in HTML and JSX, and part of a name in CSS.
 */
export function deleteLinesEdit(file: SourceFile, startLine: number, endLine: number, tidy = true): OffsetEdit {
  const start = file.lineStart(startLine);
  let end = file.lineEndWithBreak(endLine);
  if (tidy) {
    const prevBlank = startLine === 0 || file.isBlankLine(startLine - 1);
    const next = endLine + 1;
    if (prevBlank && next < file.lineCount && SPACES_RE.test(file.lineText(next)) && file.lineEndWithBreak(next) > file.lineStart(next)) {
      end = file.lineEndWithBreak(next);
    }
  }
  return { start, end, newText: '' };
}

/** Neighbours that can never merge into one token with whatever is on the other side. */
const SEPARATOR_BEFORE_RE = /[([{,;]/;
const SEPARATOR_AFTER_RE = /[)\]},;]/;

const SPACES_RE = /^[ \t]*$/;
/** Whitespace that `String.prototype.trim` skips besides ASCII space, tab, CR and LF (NBSP, U+3000, U+2028, FF …). */
const UNICODE_SPACE_RE = /[^\S \t\r\n]/;
const HTML_BLANK_RE = /^[ \t\r\n]*$/;
const ASCII_BLANK_RE = /^[ \t\r\n\f]*$/;
/** Characters that end a line in JavaScript and TypeScript (and for ESLint) but not in SourceFile line numbers. */
const JS_ONLY_LINE_BREAK_RE = /[\u2028\u2029]/;
/** Line breaks as some tool counts them: LF, CR and CRLF, U+2028 / U+2029 (JavaScript, ESLint, TypeScript) and U+0085 (C#). */
const ANY_LINE_BREAK_RE = /\r\n|[\r\n\u2028\u2029\u0085]/g;
/** Line breaks that some tool counts but SourceFile does not: U+2028, U+2029 and U+0085. */
const NON_LF_LINE_BREAK_RE = /[\u2028\u2029\u0085]/;

/**
 * True when `s` holds nothing but whitespace in `language`. JavaScript,
 * TypeScript and C# skip NBSP, U+3000 and the other Unicode spaces like a
 * space; CSS reads them as part of a name, Python, Java and Lua reject them,
 * and HTML text renders them (only ASCII whitespace collapses there).
 */
function isBlankIn(language: CanonicalLanguage, s: string): boolean {
  if (isJsLike(language) || language === 'csharp') {
    return s.trim() === '';
  }
  return (language === 'html' ? HTML_BLANK_RE : ASCII_BLANK_RE).test(s);
}

function lineBreakCount(s: string): number {
  return s.match(ANY_LINE_BREAK_RE)?.length ?? 0;
}

/** `offset` moved back over the spaces and tabs before it, but not before `limit`. */
function skipSpacesBack(text: string, offset: number, limit: number): number {
  let s = offset;
  while (s > limit && (text[s - 1] === ' ' || text[s - 1] === '\t')) {
    s--;
  }
  return s;
}

/** `offset` moved forward over the spaces and tabs after it, but not past `limit`. */
function skipSpaces(text: string, offset: number, limit: number): number {
  let e = offset;
  while (e < limit && (text[e] === ' ' || text[e] === '\t')) {
    e++;
  }
  return e;
}

/**
 * Removes a comment (or comment group) without changing how the remaining
 * code is read:
 *  - standalone → its whole line(s);
 *  - trailing (`code(); // note`) → the comment and the whitespace before it;
 *  - inline (`f(/* x *\/ 1)`) → just the comment; where it is all that keeps
 *    two tokens apart (`a/* x *\/b`, `1px/* x *\/2px`) it becomes a space;
 *  - a multi-line comment with code on both sides counts as a line break
 *    (automatic semicolon insertion in JavaScript), so a line break replaces it;
 *  - JSX child containers `{/* … *\/}` are removed together with their braces
 *    (braces of blocks, object literals or attribute values always stay).
 *
 * `undefined` when whole lines would go right below a next-line directive,
 * which would then apply to the code after them (see {@link deleteCommentLinesEdit});
 * when a removal that leaves the line joins lines, or turns a line TypeScript
 * stops at into one it looks past, under the reach of such a directive (see
 * {@link partialRemovalMovesDirective}); when the comment is the node a
 * `prettier-ignore` applies to; when only a U+2028 / U+2029 inside the
 * comment separates code in JavaScript; or when the removal would switch on
 * a pragma after it (see {@link editMovesPragma}).
 */
export function removeCommentEdit(file: SourceFile, target: CommentInfo | CommentGroup): OffsetEdit | undefined {
  const edit = commentRemoval(file, target);
  return edit && !editMovesPragma(file, edit) ? edit : undefined;
}

function commentRemoval(file: SourceFile, target: CommentInfo | CommentGroup): OffsetEdit | undefined {
  const text = file.text;
  const language = target.language;
  const startLine = target.startLine;
  const endLine = target.endLine;
  let start = target.start;
  let end = target.end;
  const lineStart = file.lineStart(startLine);
  const lineEnd = file.lineEnd(endLine);
  const blank = (s: string): boolean => isBlankIn(language, s);
  const partial = (edit: OffsetEdit): OffsetEdit | undefined => (partialRemovalMovesDirective(file, target, edit) ? undefined : edit);

  // Not when the container keeps two lines of JSX text apart: without it they
  // would be joined with a space that is not rendered now. Nor next to NBSP
  // or another Unicode space, which compilers trim differently at the edges
  // of JSX text lines; the empty braces keep the text split as it is.
  const container = isJsLike(language) ? file.jsxChildContainerAround(start, end) : undefined;
  const jsxChild =
    container !== undefined &&
    !container.separatesTextLines &&
    !UNICODE_SPACE_RE.test(text.slice(lineStart, container.start) + text.slice(container.end, lineEnd));
  if (container && jsxChild) {
    start = container.start;
    end = container.end;
  }

  const before = file.noComments.slice(lineStart, start);
  const after = file.noComments.slice(end, lineEnd);
  if (blank(before) && blank(after)) {
    // Other comments may share the line(s) (`/* keep … */ // remove`); only
    // this one goes, never the whole lines with them.
    const othersBefore = !blank(text.slice(lineStart, start));
    const othersAfter = !blank(text.slice(end, lineEnd));
    if (!othersBefore && !othersAfter) {
      return deleteCommentLinesEdit(file, startLine, endLine);
    }
    if (!othersAfter) {
      return partial({ start: skipSpacesBack(text, start, lineStart), end, newText: '' });
    }
    return partial({ start, end: skipSpaces(text, end, lineEnd), newText: '' });
  }
  if (blank(after)) {
    return partial({ start: skipSpacesBack(text, start, lineStart), end, newText: '' });
  }
  const multiLine = file.lineAt(start) !== file.lineAt(Math.max(start, end - 1));
  if (!jsxChild && !blank(before) && (multiLine || (isJsLike(language) && JS_ONLY_LINE_BREAK_RE.test(text.slice(start, end))))) {
    if (!multiLine) {
      // Only U+2028 / U+2029 make it a line break (`return /* …<LS> *\/ 42`):
      // an LF instead would add a line for coverage tools, which do not count them.
      return undefined;
    }
    const eol = text.slice(file.lineEnd(startLine), file.lineEndWithBreak(startLine)) || '\n';
    return partial({ start: skipSpacesBack(text, start, lineStart), end: skipSpaces(text, end, lineEnd), newText: eol + file.indentOf(startLine) });
  }
  // Inline comment between code: avoid leaving a double space.
  let e = end;
  const prevChar = start > lineStart ? text[start - 1] : '';
  if (/[ \t([{]/.test(prevChar) || prevChar === '') {
    e = skipSpaces(text, end, lineEnd);
  }
  const nextChar = text[e] ?? '';
  return partial({ start, end: e, newText: !jsxChild && gluesTokens(language, prevChar, nextChar) ? ' ' : '' });
}

/** White space that `String.prototype.trim` removes, other than line breaks (TAB, VT, FF, BOM and the Unicode spaces). */
function isLineSpace(ch: number): boolean {
  return (
    ch === 9 ||
    ch === 11 ||
    ch === 12 ||
    ch === 32 ||
    ch === 0xa0 ||
    ch === 0x1680 ||
    (ch >= 0x2000 && ch <= 0x200a) ||
    ch === 0x202f ||
    ch === 0x205f ||
    ch === 0x3000 ||
    ch === 0xfeff
  );
}

/** U+2028 / U+2029, which end a line for TypeScript inside a SourceFile line. */
function isJsOnlyLineBreak(ch: number): boolean {
  return ch === 0x2028 || ch === 0x2029;
}

/** True when the line of TypeScript from `from` holds nothing it stops at: blank or a `//` comment up to its end (or `end`). */
function typeScriptSkipsFrom(text: string, from: number, end: number): boolean {
  let i = from;
  while (i < end && isLineSpace(text.charCodeAt(i))) {
    i++;
  }
  return i >= end || isJsOnlyLineBreak(text.charCodeAt(i)) || (text.charCodeAt(i) === 47 && text.charCodeAt(i + 1) === 47);
}

/**
 * Starts of the first two lines of TypeScript within SourceFile line `line`
 * (U+2028 / U+2029 split it) that TypeScript stops at when it matches
 * `@ts-ignore` to an error below, -1 for none: it looks past blank lines and
 * `//` comment lines. Cached, so asking for every comment of a line costs one scan.
 */
function typeScriptStops(file: SourceFile, line: number): readonly [number, number] {
  const index = directiveIndex(file);
  const cache = (index.typeScriptStops ??= new Map());
  let stops = cache.get(line);
  if (!stops) {
    const text = file.text;
    const end = file.lineEnd(line);
    const found: number[] = [];
    for (let part = file.lineStart(line); found.length < 2; ) {
      if (!typeScriptSkipsFrom(text, part, end)) {
        found.push(part);
      }
      let i = part;
      while (i < end && !isJsOnlyLineBreak(text.charCodeAt(i))) {
        i++;
      }
      if (i >= end) {
        break;
      }
      part = i + 1;
    }
    stops = [found[0] ?? -1, found[1] ?? -1];
    cache.set(line, stops);
  }
  return stops;
}

/**
 * True when `edit`, which adds and removes no line break, turns `line` from
 * one TypeScript stops at into one it looks past (`/* x *\/ // note` →
 * `// note`), or back. Only the line of TypeScript holding the edit can
 * change, and only when the edit is at its start; the whole line then changes
 * when TypeScript looks past all its other parts. O(1) after one scan per line.
 */
function typeScriptLineChanges(file: SourceFile, line: number, edit: OffsetEdit): boolean {
  if (edit.newText.trim() !== '') {
    return true;
  }
  const text = file.text;
  const lineStart = file.lineStart(line);
  const lineEnd = file.lineEnd(line);
  let part = edit.start;
  while (part > lineStart && isLineSpace(text.charCodeAt(part - 1))) {
    part--;
  }
  if (part > lineStart && !isJsOnlyLineBreak(text.charCodeAt(part - 1))) {
    return false; // what precedes the edit on its line of TypeScript decides, and stays
  }
  const skippedBefore = typeScriptSkipsFrom(text, part, lineEnd);
  if (skippedBefore === typeScriptSkipsFrom(text, edit.end, lineEnd)) {
    return false;
  }
  const [first, second] = typeScriptStops(file, line);
  return (skippedBefore || first !== part ? first : second) === -1;
}

/**
 * True when `edit`, which removes the comment `target` but leaves other text on
 * its line(s), would change what a tool directive applies to:
 *  - `target` is the node a `prettier-ignore` before it applies to (CSS, HTML,
 *    JSX children), which would move on to the next node;
 *  - the edit joins lines (a multi-line comment with code or another comment
 *    on its first or last line) while a next-line or counting directive reaches
 *    them, or a directive shares the joined lines;
 *  - the line turns from one TypeScript stops at into one it looks past
 *    (`/* x *\/ // note` → `// note`) below `@ts-ignore` / `@ts-expect-error`;
 *  - a `c8` / `v8` / `node:coverage` `ignore next` follows on the same line:
 *    v8-to-istanbul counts its lines only where nothing but punctuation precedes it.
 * O(log n) and the length of the removed text, amortised over a line's comments.
 */
function partialRemovalMovesDirective(file: SourceFile, target: CommentInfo | CommentGroup, edit: OffsetEdit): boolean {
  const comments = 'comments' in target ? target.comments : [target];
  const first = comments[0];
  const last = comments[comments.length - 1];
  if (siblingDirectiveTargets(file, first, last)) {
    return true;
  }
  if (coverageDirectiveFollows(file, edit.start, edit.end)) {
    return true;
  }
  const text = file.text;
  const startLine = file.lineAt(edit.start);
  const newTextBreaks = lineBreakCount(edit.newText);
  const removed = lineBreakCount(text.slice(edit.start, edit.end)) - newTextBreaks;
  if (removed > 0) {
    const endLine = file.lineAt(edit.end);
    if (directiveOnLines(file, startLine, endLine, first.index, last.index)) {
      return true;
    }
    // The first line whose content changes: the one after the first when
    // only the rest of the comment goes from the lines below (`code(); /* a`
    // and `b *\/`), else the first, which code or a comment from the last line
    // joins. What stays on the first line is a line TypeScript stops at, as
    // before, unless a U+2028 / U+2029 ends a line of TypeScript in it.
    const sameFirstLine =
      newTextBreaks === 0 &&
      startLine < endLine &&
      text.slice(edit.end, file.lineEnd(endLine)).trim() === '' &&
      !NON_LF_LINE_BREAK_RE.test(text.slice(file.lineStart(startLine), edit.end));
    return commentLineMovesDirective(file, sameFirstLine ? startLine + 1 : startLine, false);
  }
  // A line break in place of a comment that code surrounds leaves code on both lines.
  return newTextBreaks === 0 && isJsLike(first.language) && typeScriptDirectiveReaches(file, startLine) && typeScriptLineChanges(file, startLine, edit);
}

/**
 * True when a comment on lines `startLine..endLine` other than comments
 * `firstIndex..lastIndex` is a tool directive, or CSpell finds a
 * `disable-next-line` outside comments there (see {@link cspellTextLines}).
 */
function directiveOnLines(file: SourceFile, startLine: number, endLine: number, firstIndex: number, lastIndex: number): boolean {
  if (cspellTextOnLines(directiveIndex(file), startLine, endLine)) {
    return true;
  }
  const from = file.lineStart(startLine);
  const crossing = file.commentAt(from);
  const comments = file.commentsStartingIn(from, file.lineEnd(endLine));
  return [...(crossing && crossing.start < from ? [crossing] : []), ...comments].some(
    (c) => (c.index < firstIndex || c.index > lastIndex) && (c.directive || directiveScope(file, c) !== undefined),
  );
}

/**
 * True when the comment(s) `first..last` are the node a `prettier-ignore` (or
 * `prettier-ignore-attribute`) right before them applies to: among CSS, HTML
 * and JSX siblings a comment counts as a node, so removing it would move the
 * directive on to the next one.
 */
function siblingDirectiveTargets(file: SourceFile, first: CommentInfo, last: CommentInfo): boolean {
  const previous = file.comments[first.index - 1];
  if (!previous || directiveScope(file, previous)?.kind !== 'sibling') {
    return false;
  }
  const previousEnd = file.jsxChildContainerAround(previous.start, previous.end)?.end ?? previous.end;
  const ownStart = file.jsxChildContainerAround(first.start, last.end)?.start ?? first.start;
  return previousEnd <= ownStart && file.text.slice(previousEnd, ownStart).trim() === '';
}

/**
 * True when removing what separates `before` and `after` would join two
 * tokens. In stylesheets a space is itself meaningful (`.a.b` vs `.a .b`), so
 * there it is only needed between two name characters (`1px` `2px`), which
 * include NBSP and every other non-ASCII character; HTML text renders a
 * removed comment as nothing, so never there.
 */
export function gluesTokens(language: string, before: string, after: string): boolean {
  if (language === 'html') {
    return false;
  }
  if (language === 'css' || language === 'scss' || language === 'less') {
    return CSS_NAME_CHAR_RE.test(before) && CSS_NAME_CHAR_RE.test(after);
  }
  if (before.trim() === '' || after.trim() === '') {
    return false;
  }
  return !SEPARATOR_BEFORE_RE.test(before) && !SEPARATOR_AFTER_RE.test(after);
}

/** A character that continues a name or number in CSS: ASCII word characters, `-` and anything non-ASCII. */
const CSS_NAME_CHAR_RE = /[\w\-\u0080-\uffff]/;

const C_CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'foreach', 'using', 'lock', 'fixed', 'with', 'switch', 'catch']);
const C_DANGLING_WORDS = new Set([
  'else',
  'do',
  'return',
  'throw',
  'yield',
  'await',
  'typeof',
  'new',
  'in',
  'of',
  'instanceof',
  'case',
  'void',
  'delete',
  'extends',
  'implements',
  'is',
  'as',
]);

/**
 * In C-like languages a statement can be removed only if the previous line
 * ends a statement/block – otherwise it could be the body of a brace-less
 * `if`/`for`/`else` or part of a larger expression. Only code inside the
 * statement's own region counts (an HTML `<script>` tag is not a statement).
 */
function cLikePredecessorAllowsRemoval(file: SourceFile, startLine: number, regionStart: number): boolean {
  const prev = file.previousCodeLine(startLine);
  if (prev < 0 || file.lineEnd(prev) <= regionStart) {
    return true;
  }
  const raw = file.noComments.slice(Math.max(file.lineStart(prev), regionStart), file.lineEnd(prev)).trimEnd();
  if (raw.trim() === '') {
    return true;
  }
  const last = raw[raw.length - 1];
  if (last === ';' || last === '{' || last === '}') {
    return true;
  }
  if (raw.endsWith('++') || raw.endsWith('--')) {
    return true;
  }
  if (last === ':') {
    return /^\s*(?:case\b[^?]*|default\s*):$/.test(raw);
  }
  if (last === ')') {
    const closeOffset = file.lineEnd(prev) - (file.noCommentsLineText(prev).length - file.noCommentsLineText(prev).trimEnd().length) - 1;
    const open = file.findMatchingBracket(closeOffset);
    if (open < 0) {
      return false;
    }
    const before = file.codeOnly.slice(Math.max(0, open - 64), open);
    const word = /([A-Za-z_$][\w$]*)\s*$/.exec(before)?.[1];
    return !(word && C_CONTROL_KEYWORDS.has(word));
  }
  if (/[\w$"'`\]]$/.test(raw)) {
    const word = /([A-Za-z_$][\w$]*)$/.exec(raw)?.[1];
    return !(word && C_DANGLING_WORDS.has(word));
  }
  return false;
}

/**
 * Tool directives that apply only to the line they are on, so they may be
 * deleted with it. Any other directive on a deleted line (`// @ts-expect-error`,
 * `// eslint-disable-next-line`, `/* eslint-disable *\/`, `# pylint: disable-next=…`)
 * reaches beyond it, and deleting it would change what the tool checks.
 */
const SAME_LINE_DIRECTIVE_RE =
  /^\s*(?:(?:eslint|oxlint)-disable-line\b|tslint:disable-line\b|jshint\s+ignore:line\b|noqa\b|nosec\b|NOSONAR\b|nosonar\b|type:\s*ignore\b|pyright:\s*ignore\b|pylint:\s*disable=|@diagnostic\s+disable-line\b|slop-guard-(?:ignore|disable)-line\b|pragma:\s*no\s*(?:cover|branch)\b|(?:c8|v8)\s+ignore\s+line\b|biome-ignore-line\b)/;

/**
 * True when lines `startLine..endLine` carry a directive that applies beyond
 * them, including one the tool finds in any case (`// CSPELL:disable-next-line`)
 * or outside comments (`log('cspell:disable-next-line')`).
 */
function carriesReachingDirective(file: SourceFile, startLine: number, endLine: number): boolean {
  return (
    cspellTextOnLines(directiveIndex(file), startLine, endLine) ||
    file
      .commentsStartingIn(file.lineStart(startLine), file.lineEnd(endLine))
      .some((c) => (c.directive && !SAME_LINE_DIRECTIVE_RE.test(c.content)) || directiveScope(file, c) !== undefined)
  );
}

/** A line starting like this continues the previous expression in semicolon-less JS. */
const JS_CONTINUATION_RE = /^(?:\?\?|\?\.|[.([`+\-*/%,?:=<>&|^])/;

/**
 * The code lines around a statement on lines `startLine..endLine` and whether
 * they could merge once it is gone: `a = b` / `log(1);` / `(c)()` becomes
 * `a = b` / `(c)()`, which calls `b` (JavaScript ASI; Lua reads `b(c)()` too).
 * Only a previous line that certainly ends its statement (`;`, or `{` opening
 * a block; in Lua also `then`/`do`/`else`/`repeat`/`end`) rules this out.
 */
function statementNeighbours(file: SourceFile, language: string, startLine: number, endLine: number, regionStart: number): MergeGuard {
  let prevLine = file.previousCodeLine(startLine);
  if (prevLine >= 0 && file.lineEnd(prevLine) <= regionStart) {
    prevLine = -1;
  }
  let nextLine = file.nextCodeLine(endLine);
  if (nextLine >= 0) {
    const region = file.regionAt(file.lineStart(nextLine) + file.indentOf(nextLine).length);
    if (region && region.start !== regionStart) {
      nextLine = -1;
    }
  }
  const prevText = prevLine < 0 ? '' : file.noComments.slice(Math.max(file.lineStart(prevLine), regionStart), file.lineEnd(prevLine)).trim();
  const nextText = nextLine < 0 ? '' : file.noCommentsLineText(nextLine).trimStart();
  let prevOpen = false;
  let nextContinues = false;
  if (language === 'typescript' || language === 'javascript') {
    prevOpen = prevText !== '' && !/[;{]$/.test(prevText);
    nextContinues = JS_CONTINUATION_RE.test(nextText) && !/^(?:\+\+|--)/.test(nextText);
  } else if (language === 'lua') {
    prevOpen = prevText !== '' && !/(?:;|\b(?:then|do|else|repeat|end))$/.test(prevText);
    nextContinues = nextText.startsWith('(');
  }
  return { startLine, endLine, prevLine, nextLine, prevOpen, nextContinues };
}

/**
 * Tool directives that apply to the next line or statement. One that stands
 * alone on the line right above deleted lines goes with them; one anywhere
 * else that reaches them (`foo(); // @ts-ignore`, above other comment or blank
 * lines) means they are not deleted, since it would move on to other code.
 * `(?![-\w])` keeps file and range forms (`biome-ignore-all`,
 * `deno-lint-ignore-file`, `prettier-ignore-start`, `dprint-ignore-file`) out.
 */
const NEXT_LINE_DIRECTIVE_RE =
  /^\s*(?:@ts-(?:ignore|expect-error)\b|(?:eslint|oxlint)-disable-next-line\b|tslint:disable-next-line\b|stylelint-disable-next-line\b|biome-ignore(?![-\w])|deno-lint-ignore(?![-\w])|deno-fmt-ignore(?![-\w])|dprint-ignore(?![-\w])|noinspection\b|ReSharper\s+disable\s+once\b|pylint:\s*disable-next\b|@diagnostic\s+disable-next-line\b|prettier-ignore(?![-\w])|(?:istanbul|c8|v8|node:coverage)\s+ignore\s+next\b|\$Flow(?:FixMe|Ignore|ExpectedError|Issue)\b|selene:\s*allow\b|stylua:\s*ignore(?!\s*(?:start|end)\b)|slop-guard-(?:ignore|disable)-next-line\b)/;

/** Next-line directives that their tools find anywhere in a comment (`# legacy API, pylint: disable-next=no-member`). */
const EMBEDDED_NEXT_LINE_DIRECTIVE_RE = /\bpylint:\s*disable-next\b/i;
/**
 * CSpell's `disable-next-line`, in any case: CSpell matches
 * `/\bc?spell(?:-?checker)?::?\s*disable-next\b.*\s\s?.*\/gi` against the
 * whole text, comments, strings and HTML text alike.
 */
const CSPELL_NEXT_LINE_RE = /\bc?spell(?:-?checker)?::?\s*disable-next\b/i;
const CSPELL_NEXT_LINE_GLOBAL_RE = new RegExp(CSPELL_NEXT_LINE_RE.source, 'gi');

/**
 * Next-line directives that count physical lines: they apply to exactly the
 * next line, whatever is on it (c8, v8 and node:coverage `ignore next N` to
 * the next N lines).
 */
const LINE_COUNTING_DIRECTIVE_RE =
  /^\s*(?:(?:eslint|oxlint)-disable-next-line\b|tslint:disable-next-line\b|stylelint-disable-next-line\b|pylint:\s*disable-next\b|@diagnostic\s+disable-next-line\b|slop-guard-(?:ignore|disable)-next-line\b|(?:c8|v8|node:coverage)\s+ignore\s+next\b(?:\s+(\d+))?)/;

/** Counting directives whose tools split lines at LF only (v8-to-istanbul, Node's coverage, PostCSS for stylelint), not at a lone CR. */
const LF_COUNTED_DIRECTIVE_RE = /^\s*(?:(?:c8|v8|node:coverage)\s+ignore\s+next\b|stylelint-disable-next-line\b)/;
/** Coverage directives that v8-to-istanbul counts lines for only where nothing but punctuation precedes them on their line. */
const COVERAGE_NEXT_RE = /^\s*(?:c8|v8|node:coverage)\s+ignore\s+next\b/;

/**
 * Directives that apply to the syntax node after them, which may follow on
 * their own line (`/* istanbul ignore next *\/ return x;`, `/* istanbul ignore if *\/`).
 */
const NODE_DIRECTIVE_RE = /^\s*(?:istanbul\s+ignore\s+(?:next|if|else)\b|prettier-ignore(?![-\w]))/;

/** Prettier's attribute directive in HTML; it applies to the element whose previous sibling it is. */
const PRETTIER_IGNORE_ATTRIBUTE_RE = /^\s*prettier-ignore-attribute(?:\s|$)/;

/** How TypeScript recognises `@ts-ignore` / `@ts-expect-error`: at the start of a line comment, or of the last line of a block comment. */
const TS_LINE_DIRECTIVE_RE = /^\/\/\/?\s*@(?:ts-expect-error|ts-ignore)/;
const TS_BLOCK_DIRECTIVE_RE = /^(?:\/|\*)*\s*@(?:ts-expect-error|ts-ignore)/;
const LAST_LINE_RE = /[^\r\n\u2028\u2029]*$/;

/**
 * What a next-line directive applies to, which decides when deleting or
 * inserting lines below it moves it onto other code:
 *  - `lines`: the next `count` physical lines (`// eslint-disable-next-line`,
 *    `# pylint: disable-next=…`, `/* c8 ignore next 3 *\/`);
 *  - `typescript`: the next line of code; TypeScript looks past blank and `//` lines;
 *  - `node`: the next syntax node, past any comments, or the code after the
 *    directive on its own line (`istanbul ignore next`, `prettier-ignore` in code);
 *  - `sibling`: the next sibling node, where comments count as nodes
 *    (`prettier-ignore` in CSS, SCSS, Less, HTML and JSX children, and
 *    `prettier-ignore-attribute` in HTML);
 *  - `next`: the next statement or line of code, by rules that are not modelled
 *    more closely (Biome, Deno, dprint, Flow, JetBrains, ReSharper, selene, StyLua);
 *    treated as reaching across every comment and blank line.
 */
type DirectiveScope = { kind: 'lines'; count: number } | { kind: 'typescript' | 'node' | 'sibling' | 'next' };

interface Directive {
  comment: CommentInfo;
  scope: DirectiveScope;
}

/** True when TypeScript reads `comment` as `@ts-ignore` / `@ts-expect-error`. */
function isTypeScriptDirective(comment: CommentInfo): boolean {
  if (!isJsLike(comment.language)) {
    return false;
  }
  if (comment.kind === 'line') {
    return TS_LINE_DIRECTIVE_RE.test(comment.raw.trimStart());
  }
  return TS_BLOCK_DIRECTIVE_RE.test((LAST_LINE_RE.exec(comment.raw)?.[0] ?? '').trimStart()) || /^\s*@ts-(?:ignore|expect-error)\b/.test(comment.content);
}

/**
 * The scopes of `comment` if it is a next-line directive: two where CSpell
 * reads a `disable-next-line` in a directive of another tool that does not
 * count lines (`// @ts-ignore -- cspell:disable-next-line`), with the other
 * tool's scope last.
 */
function directiveScopes(file: SourceFile, comment: CommentInfo): DirectiveScope[] {
  const scope = directiveScope(file, comment);
  if (!scope || scope.kind === 'lines' || scope.kind === 'next' || !CSPELL_NEXT_LINE_RE.test(comment.content)) {
    // `next` already reaches every line CSpell does.
    return scope ? [scope] : [];
  }
  return [{ kind: 'lines', count: cspellReach(file, comment.endLine) }, scope];
}

/** The scope of `comment` if it is a next-line directive (for a CSpell `disable-next-line` too, see {@link directiveScopes}). */
function directiveScope(file: SourceFile, comment: CommentInfo): DirectiveScope | undefined {
  const scope = primaryDirectiveScope(file, comment);
  if (scope?.kind === 'lines' && CSPELL_NEXT_LINE_RE.test(comment.content)) {
    const count = cspellReach(file, comment.endLine);
    return count > scope.count ? { kind: 'lines', count } : scope;
  }
  return scope;
}

function primaryDirectiveScope(file: SourceFile, comment: CommentInfo): DirectiveScope | undefined {
  const counted = LINE_COUNTING_DIRECTIVE_RE.exec(comment.content);
  if (counted) {
    // A count past the end of the file reaches the end of the file.
    const count = Math.min(counted[1] ? Number(counted[1]) : 1, file.lineCount + 1);
    return { kind: 'lines', count: LF_COUNTED_DIRECTIVE_RE.test(comment.content) ? lfCountedReach(file, comment, count) : count };
  }
  if (isTypeScriptDirective(comment)) {
    return { kind: 'typescript' };
  }
  if (comment.language === 'html' && PRETTIER_IGNORE_ATTRIBUTE_RE.test(comment.content)) {
    return { kind: 'sibling' };
  }
  if (NODE_DIRECTIVE_RE.test(comment.content)) {
    const sibling =
      /^\s*prettier-ignore/.test(comment.content) &&
      (comment.language === 'html' || isStyleSheet(comment.language) || file.jsxChildContainerAround(comment.start, comment.end) !== undefined);
    return { kind: sibling ? 'sibling' : 'node' };
  }
  if (NEXT_LINE_DIRECTIVE_RE.test(comment.content)) {
    return { kind: 'next' };
  }
  if (CSPELL_NEXT_LINE_RE.test(comment.content)) {
    return { kind: 'lines', count: cspellReach(file, comment.endLine) };
  }
  return EMBEDDED_NEXT_LINE_DIRECTIVE_RE.test(comment.content) ? { kind: 'lines', count: 1 } : undefined;
}

/** Length of the line break that ends `line` (0 on the last line). */
function lineBreakLength(file: SourceFile, line: number): number {
  return file.lineEndWithBreak(line) - file.lineEnd(line);
}

/**
 * How many lines below `line` a CSpell `disable-next-line` on it covers. Its
 * pattern `.*\s\s?.*` takes the rest of the line, its line break and one more
 * whitespace character, then the rest of that line: past an empty line that
 * ends in a lone LF or CR (not CRLF, whose two characters it uses up), it
 * reaches the line after it.
 */
function cspellReach(file: SourceFile, line: number): number {
  const next = line + 1;
  const reachesPast =
    next + 1 < file.lineCount && lineBreakLength(file, line) === 1 && file.lineStart(next) === file.lineEnd(next) && lineBreakLength(file, next) === 1;
  return reachesPast ? 2 : 1;
}

const lfOffsetsCache = new WeakMap<SourceFile, readonly number[] | null>();

/**
 * The offsets of the LF characters of a file that holds a lone CR, which
 * SourceFile (like ESLint) counts as a line break but v8-to-istanbul, Node's
 * coverage and PostCSS do not; `undefined` for other files, whose lines are
 * the same for all of them.
 */
function lfOffsetsIfLoneCr(file: SourceFile): readonly number[] | undefined {
  let offsets = lfOffsetsCache.get(file);
  if (offsets === undefined) {
    offsets = null;
    if (/\r(?!\n)/.test(file.text)) {
      const found: number[] = [];
      for (let i = file.text.indexOf('\n'); i >= 0; i = file.text.indexOf('\n', i + 1)) {
        found.push(i);
      }
      offsets = found;
    }
    lfOffsetsCache.set(file, offsets);
  }
  return offsets ?? undefined;
}

/** Index of the first number in sorted `values` that is `value` or more. */
function lowerBound(values: ArrayLike<number>, value: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid] < value) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * The lines below `comment` (in SourceFile lines) that a directive counting
 * `count` LF-terminated lines covers: more than `count` where a lone CR splits
 * one of them, or the directive's own line, in two.
 */
function lfCountedReach(file: SourceFile, comment: CommentInfo, count: number): number {
  const lfs = lfOffsetsIfLoneCr(file);
  if (!lfs) {
    return count;
  }
  const last = lowerBound(lfs, comment.end) + count;
  const lastLine = last < lfs.length ? file.lineAt(lfs[last]) : file.lineCount - 1;
  return Math.max(count, lastLine - comment.endLine);
}

/**
 * True when removing `[from, to)` changes the line, split at LF as
 * v8-to-istanbul does, of a `c8` / `v8` / `node:coverage` `ignore next` after
 * it: v8-to-istanbul counts the next lines only for a directive that nothing
 * but punctuation precedes on its line, and ignores the whole of that line.
 * Deleting whole LF-terminated lines changes no such line; deleting lines that
 * a lone CR joins to the directive's line does.
 */
function coverageDirectiveFollows(file: SourceFile, from: number, to: number): boolean {
  const starts = directiveIndex(file).coverageStarts;
  if (starts.length === 0 || to <= from) {
    return false;
  }
  const text = file.text;
  if ((from === 0 || text[from - 1] === '\n') && text[to - 1] === '\n') {
    return false;
  }
  const lfs = lfOffsetsIfLoneCr(file);
  let lineEnd: number;
  if (lfs) {
    const k = lowerBound(lfs, to);
    lineEnd = k < lfs.length ? lfs[k] + 1 : text.length;
  } else {
    lineEnd = file.lineEndWithBreak(file.lineAt(to));
  }
  const i = lowerBound(starts, to);
  return i < starts.length && starts[i] < lineEnd;
}

interface DirectiveIndex {
  /** The file's next-line directives, in order (so their starts and end lines never decrease). */
  directives: Directive[];
  /** `nextBefore[i]`: how many of `directives[0..i)` have the `next` scope. */
  nextBefore: Int32Array;
  /** `typeScriptBefore[i]`: how many of `directives[0..i)` have the `typescript` scope. */
  typeScriptBefore: Int32Array;
  /** The directives that count more than one line, in order. */
  counted: Directive[];
  /** Sparse table of the last line each run of `counted` reaches: `countedReach[k][i]` covers `counted[i..i + 2^k)`. */
  countedReach?: Int32Array[];
  /** Start offsets of the `c8` / `v8` / `node:coverage` `ignore next` comments. */
  coverageStarts: number[];
  /** `codeLinesBefore[l]`: how many lines before line `l` hold code; built on first use. */
  codeLinesBefore?: Int32Array;
  /** Lines where CSpell finds a `disable-next-line` outside comments (see {@link cspellTextLines}), in order. */
  cspellTextLines: number[];
  /** {@link typeScriptStops} per line, filled on use. */
  typeScriptStops?: Map<number, readonly [number, number]>;
}

const directiveIndexCache = new WeakMap<SourceFile, DirectiveIndex>();

function directiveIndex(file: SourceFile): DirectiveIndex {
  let index = directiveIndexCache.get(file);
  if (!index) {
    const directives: Directive[] = [];
    const counted: Directive[] = [];
    const coverageStarts: number[] = [];
    for (const comment of file.comments) {
      for (const scope of directiveScopes(file, comment)) {
        directives.push({ comment, scope });
        if (scope.kind === 'lines' && scope.count > 1) {
          counted.push({ comment, scope });
        }
      }
      if (COVERAGE_NEXT_RE.test(comment.content)) {
        coverageStarts.push(comment.start);
      }
    }
    const nextBefore = new Int32Array(directives.length + 1);
    const typeScriptBefore = new Int32Array(directives.length + 1);
    directives.forEach(({ scope }, i) => {
      nextBefore[i + 1] = nextBefore[i] + (scope.kind === 'next' ? 1 : 0);
      typeScriptBefore[i + 1] = typeScriptBefore[i] + (scope.kind === 'typescript' ? 1 : 0);
    });
    index = { directives, nextBefore, typeScriptBefore, counted, coverageStarts, cspellTextLines: cspellTextLines(file) };
    directiveIndexCache.set(file, index);
  }
  return index;
}

/**
 * The lines where CSpell finds a `disable-next-line` outside comments: it
 * reads its directives anywhere in the text, so `log('cspell:disable-next-line')`
 * or HTML text holds one too. One pass over the text.
 */
function cspellTextLines(file: SourceFile): number[] {
  const lines: number[] = [];
  const re = CSPELL_NEXT_LINE_GLOBAL_RE;
  re.lastIndex = 0;
  for (let match = re.exec(file.text); match; match = re.exec(file.text)) {
    const line = file.lineAt(match.index);
    if (!file.commentAt(match.index) && lines[lines.length - 1] !== line) {
      lines.push(line);
    }
  }
  return lines;
}

/** True when CSpell finds a `disable-next-line` outside comments on lines `startLine..endLine`. */
function cspellTextOnLines(index: DirectiveIndex, startLine: number, endLine: number): boolean {
  const lines = index.cspellTextLines;
  const i = lowerBound(lines, startLine);
  return i < lines.length && lines[i] <= endLine;
}

/** True when a CSpell `disable-next-line` outside comments, on one of the two lines above `line`, reaches it. */
function cspellTextReaches(file: SourceFile, index: DirectiveIndex, line: number): boolean {
  const lines = index.cspellTextLines;
  for (let i = lowerBound(lines, line) - 1; i >= 0 && lines[i] >= line - 2; i--) {
    if (lines[i] + cspellReach(file, lines[i]) >= line) {
      return true;
    }
  }
  return false;
}

/** Nearest line before `line` that holds code, or -1, in O(log n) after an O(n) first use. */
function previousCodeLine(file: SourceFile, index: DirectiveIndex, line: number): number {
  let counts = index.codeLinesBefore;
  if (!counts) {
    counts = new Int32Array(file.lineCount + 1);
    for (let l = 0; l < file.lineCount; l++) {
      counts[l + 1] = counts[l] + (file.isCodeLine(l) ? 1 : 0);
    }
    index.codeLinesBefore = counts;
  }
  const target = counts[line];
  if (target === 0) {
    return -1;
  }
  let lo = 0;
  let hi = line;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (counts[mid] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo - 1;
}

/** Index of the first directive that ends on `line` or later. */
function firstEndingFrom(directives: readonly Directive[], line: number): number {
  let lo = 0;
  let hi = directives.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (directives[mid].comment.endLine < line) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** Index of the first directive that starts at `offset` or later. */
function firstStartingFrom(directives: readonly Directive[], offset: number): number {
  let lo = 0;
  let hi = directives.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (directives[mid].comment.start < offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * The directives between the code line above `line` (included, for directives
 * after or before code on it) and `line`, within the region starting at
 * `regionStart`: `directives[lo..hi)`, those whose tools may look past the
 * comment and blank lines in between. `previous` is that code line or -1.
 */
function directivesInReach(file: SourceFile, index: DirectiveIndex, line: number, regionStart: number): { previous: number; lo: number; hi: number } {
  const previous = previousCodeLine(file, index, line);
  const { directives } = index;
  const hi = firstEndingFrom(directives, line);
  // Directives are sorted by start, so those in the region form a suffix.
  const lo = Math.max(firstEndingFrom(directives, Math.max(previous, 0)), firstStartingFrom(directives, regionStart));
  return { previous, lo, hi };
}

/** True when an `ignore next N` directive above `line` counts lines from `line` on, wherever it is: one range-maximum query. */
function countedIgnoreReaches(file: SourceFile, index: DirectiveIndex, line: number, regionStart: number): boolean {
  const { counted } = index;
  const hi = firstEndingFrom(counted, line);
  const lo = firstStartingFrom(counted, regionStart);
  if (lo >= hi) {
    return false;
  }
  let table = index.countedReach;
  if (!table) {
    const base = Int32Array.from(counted, ({ comment, scope }) => Math.min(comment.endLine + (scope.kind === 'lines' ? scope.count : 0), file.lineCount));
    table = [base];
    for (let width = 2; width <= counted.length; width *= 2) {
      const previousRow = table[table.length - 1];
      const row = new Int32Array(counted.length - width + 1);
      for (let i = 0; i < row.length; i++) {
        row[i] = Math.max(previousRow[i], previousRow[i + width / 2]);
      }
      table.push(row);
    }
    index.countedReach = table;
  }
  const level = 31 - Math.clz32(hi - lo);
  return Math.max(table[level][lo], table[level][hi - (1 << level)]) >= line;
}

/** True when a `@ts-ignore` / `@ts-expect-error` above `line`, past nothing but comment and blank lines, may apply to it or below. */
function typeScriptDirectiveReaches(file: SourceFile, line: number): boolean {
  const index = directiveIndex(file);
  if (index.directives.length === 0) {
    return false;
  }
  const regionStart = file.regionAt(file.lineStart(line) + file.indentOf(line).length)?.start ?? 0;
  const { lo, hi } = directivesInReach(file, index, line, regionStart);
  return lo < hi && index.typeScriptBefore[hi] > index.typeScriptBefore[lo];
}

/** Comments on `line` within the region starting at `regionStart`, including one that began on an earlier line. */
function commentsOnLine(file: SourceFile, line: number, regionStart: number): CommentInfo[] {
  const start = file.lineStart(line);
  const crossing = file.commentAt(start);
  const comments = file.commentsStartingIn(start, file.lineEnd(line));
  const all = crossing && crossing.start < start ? [crossing, ...comments] : comments;
  return all.filter((c) => c.start >= regionStart);
}

/** True when `comment` is the only thing on its line. */
function standsAlone(file: SourceFile, comment: CommentInfo, others: readonly CommentInfo[]): boolean {
  return (
    others.length === 1 &&
    comment.startLine === comment.endLine &&
    file.text.slice(comment.start, comment.end).trim() === file.lineText(comment.startLine).trim()
  );
}

/** True when another comment lies between `comment` and line `line`: the next sibling node of a `sibling` directive. */
function commentBetween(file: SourceFile, comment: CommentInfo, line: number): boolean {
  const next = file.comments[comment.index + 1];
  return next !== undefined && next.start < file.lineStart(line);
}

/** True when `comment` is followed by code on its last line, which a `node` directive then applies to. */
function codeAfter(file: SourceFile, comment: CommentInfo): boolean {
  return file.noComments.slice(comment.end, file.lineEnd(comment.endLine)).trim() !== '';
}

/**
 * Where lines from `line` on can be deleted without moving a next-line
 * directive above them onto other code: -1 when no directive reaches `line`;
 * the first line of the directives that stand alone right above it (they go
 * together with it, and with nothing else they would apply to); `undefined`
 * when a directive reaches it from elsewhere: above other comment or blank
 * lines (where `@ts-ignore` and `istanbul ignore next` still find it), after
 * code on the line above, or counting lines (`/* c8 ignore next 3 *\/`).
 * O(log n) and the directives between `line` and the code line above it.
 */
function nextLineDirectiveAbove(file: SourceFile, line: number, regionStart: number): number | undefined {
  const index = directiveIndex(file);
  if (index.directives.length === 0 && index.cspellTextLines.length === 0) {
    return -1;
  }
  let first = line;
  const { previous, lo, hi } = directivesInReach(file, index, line, regionStart);
  // Nearest first; this stops at the first directive that does not go with the lines.
  for (let i = hi - 1; i >= lo; i--) {
    const { comment, scope } = index.directives[i];
    const l = comment.endLine;
    if (l === first && first < line) {
      continue; // another scope of a directive that goes with the lines (see directiveScopes)
    }
    const onCode = l === previous;
    if (scope.kind === 'lines' && l + scope.count < first) {
      continue; // applies to lines that stay
    }
    if (scope.kind === 'node' && onCode && codeAfter(file, comment)) {
      continue; // applies to the code after it on its own line
    }
    if (scope.kind === 'sibling' && commentBetween(file, comment, first)) {
      continue; // applies to the comment after it
    }
    const single = scope.kind !== 'lines' || scope.count === 1;
    if (onCode || !single || l !== first - 1 || !standsAlone(file, comment, commentsOnLine(file, l, regionStart))) {
      return undefined;
    }
    first = l;
  }
  if (countedIgnoreReaches(file, index, first, regionStart) || cspellTextReaches(file, index, first)) {
    return undefined;
  }
  return first === line ? -1 : first;
}

/**
 * True when deleting comment lines from `line` on, or inserting a comment line
 * above it, would move a next-line directive above it onto other lines: one
 * that counts lines and reaches `line` (`// eslint-disable-next-line` right
 * above it, `/* c8 ignore next 3 *\/`), a `prettier-ignore` among CSS, HTML or
 * JSX siblings (or an HTML `prettier-ignore-attribute`) with nothing but blank
 * lines before `line`, or one whose tool may stop looking at a comment line.
 * TypeScript's `@ts-ignore` / `@ts-expect-error`, which look past `//` comment
 * lines (`lineComments`), and the syntax-node directives `istanbul ignore next`
 * and `prettier-ignore` in code are not moved. A CSpell `disable-next-line`
 * reaches the next line, or the one after an empty line, also from a string
 * or HTML text. O(log n) per call.
 */
export function commentLineMovesDirective(file: SourceFile, line: number, lineComments: boolean): boolean {
  const index = directiveIndex(file);
  if (cspellTextReaches(file, index, line)) {
    return true;
  }
  if (index.directives.length === 0) {
    return false;
  }
  const regionStart = file.regionAt(file.lineStart(line) + file.indentOf(line).length)?.start ?? 0;
  const { directives } = index;
  const { lo, hi } = directivesInReach(file, index, line, regionStart);
  if (lo < hi) {
    if (index.nextBefore[hi] > index.nextBefore[lo] || (!lineComments && index.typeScriptBefore[hi] > index.typeScriptBefore[lo])) {
      return true;
    }
    // A directive counting one line reaches `line` only from the line right
    // above it; longer counts are left to countedIgnoreReaches.
    for (let i = hi - 1; i >= lo && directives[i].comment.endLine >= line - 1; i--) {
      const { comment, scope } = directives[i];
      if (scope.kind === 'lines' && comment.endLine + scope.count >= line) {
        return true;
      }
    }
    // Only the last directive can have no comment between it and `line`.
    const last = directives[hi - 1];
    if (last.scope.kind === 'sibling' && !commentBetween(file, last.comment, line)) {
      return true;
    }
  }
  return countedIgnoreReaches(file, index, line, regionStart);
}

/**
 * Deletes whole comment lines `startLine..endLine` like {@link deleteLinesEdit},
 * or returns `undefined` when a next-line directive above them would then apply
 * to other lines (see {@link commentLineMovesDirective}) or a Python coding
 * cookie below them would take effect.
 */
export function deleteCommentLinesEdit(file: SourceFile, startLine: number, endLine: number): OffsetEdit | undefined {
  let lineComments = true;
  for (let l = startLine; l <= endLine && lineComments; l++) {
    lineComments = file.lineText(l).trimStart().startsWith('//');
  }
  if (commentLineMovesDirective(file, startLine, lineComments)) {
    return undefined;
  }
  const edit = deleteLinesEdit(file, startLine, endLine);
  return editMovesPragma(file, edit) || coverageDirectiveFollows(file, edit.start, edit.end) ? undefined : edit;
}

/** True when a comment crosses the edges of lines `startLine..endLine`, so deleting them would cut it in two. */
function commentCrossesLines(file: SourceFile, startLine: number, endLine: number): boolean {
  const from = file.lineStart(startLine);
  const to = file.lineEnd(endLine);
  const open = file.commentAt(from);
  if (open && open.start < from) {
    return true;
  }
  return file.commentsStartingIn(from, to).some((c) => c.end > to);
}

/**
 * Removes the statement spanning `[start, end)` (e.g. a `console.log(...)`
 * call) together with an optional trailing `;` and the rest of its line.
 *
 * Returns `undefined` when the statement does not occupy its own line(s) or
 * when removing it could change behaviour: it is nested in an expression
 * (inside `(`/`[`, or any bracket in Python), it is the body of a brace-less
 * control statement, the next line continues it (semicolon-less JS), the
 * statements before and after it would merge (JS ASI, Lua call syntax), a
 * C#/Java statement lacks its `;`, a block comment crosses its lines, or a tool
 * directive on or above it would end up applying to other code. A next-line
 * directive standing alone right above it (`// @ts-expect-error`) is deleted
 * with it. Nor is a statement deleted when that could promote what follows:
 * a string literal that would open its block (`'use strict'`, a docstring),
 * a file pragma that code precedes (`// @ts-nocheck`), or a Python coding
 * cookie. In Python, a statement that is the only one in its block is
 * replaced by `pass`.
 */
export function removeStatementEdit(file: SourceFile, start: number, end: number): OffsetEdit | undefined {
  const edit = statementRemoval(file, start, end);
  return edit && !editMovesPragma(file, edit) && !coverageDirectiveFollows(file, edit.start, edit.end) ? edit : undefined;
}

function statementRemoval(file: SourceFile, start: number, end: number): OffsetEdit | undefined {
  const language = file.languageAt(start);
  const startLine = file.lineAt(start);
  if (file.noComments.slice(file.lineStart(startLine), start).trim() !== '') {
    return undefined;
  }
  const code = file.codeOnly;
  let e = end;
  while (e < code.length && (code[e] === ' ' || code[e] === '\t')) {
    e++;
  }
  const terminated = code[e] === ';' || (end > start && code[end - 1] === ';');
  if (code[e] === ';') {
    e++;
  }
  const endLine = file.lineAt(Math.max(start, e - 1));
  if (file.noComments.slice(e, file.lineEnd(endLine)).trim() !== '') {
    return undefined;
  }
  if (carriesReachingDirective(file, startLine, endLine) || commentCrossesLines(file, startLine, endLine)) {
    return undefined;
  }
  const regionStart = file.regionAt(start)?.start ?? 0;
  const directiveLine = nextLineDirectiveAbove(file, startLine, regionStart);
  if (directiveLine === undefined) {
    return undefined;
  }
  const firstLine = directiveLine >= 0 ? directiveLine : startLine;

  const open = file.openBracketsAt(start);
  if (language === 'python' && open.length > 0) {
    return undefined;
  }

  if (isCLike(language)) {
    if (open.length > 0 && !open.endsWith('{')) {
      return undefined;
    }
    if ((language === 'csharp' || language === 'java') && !terminated) {
      return undefined;
    }
    if (isJsLike(language) && !terminated) {
      const next = file.nextCodeLine(endLine);
      if (next >= 0 && JS_CONTINUATION_RE.test(file.noCommentsLineText(next).trimStart()) && !/^\s*(?:\+\+|--)/.test(file.noCommentsLineText(next))) {
        return undefined;
      }
    }
    if (!cLikePredecessorAllowsRemoval(file, startLine, regionStart)) {
      return undefined;
    }
  }

  let mergeGuard: MergeGuard | undefined;
  if (isJsLike(language) || language === 'lua') {
    mergeGuard = statementNeighbours(file, language, startLine, endLine, regionStart);
    if (mergeGuard.prevOpen && mergeGuard.nextContinues) {
      return undefined;
    }
  }

  if (language === 'python') {
    const prev = file.previousCodeLine(startLine);
    if (prev >= 0) {
      const prevText = file.noCommentsLineText(prev).trimEnd();
      if (prevText.endsWith('\\')) {
        return undefined;
      }
      if (prevText.endsWith(':')) {
        const indent = file.indentWidth(startLine);
        const next = file.nextCodeLine(endLine);
        if (next === -1 || file.indentWidth(next) < indent) {
          return passEdit(file, firstLine, startLine, file.lineEnd(endLine));
        }
      }
    }
    const blockGuard = pythonBlockGuard(file, startLine);
    const edit = deleteLinesEdit(file, firstLine, endLine);
    return blockGuard ? { ...edit, blockGuard } : edit;
  }

  const edit = deleteLinesEdit(file, firstLine, endLine);
  return mergeGuard ? { ...edit, mergeGuard } : edit;
}

/**
 * Replaces lines `firstLine..` up to `end` by `pass` at the indentation of the
 * statement on `statementLine`; `firstLine` is above it when a next-line
 * directive goes too, whose own indentation may differ (any is valid for a
 * comment, not for `pass`).
 */
export function passEdit(file: SourceFile, firstLine: number, statementLine: number, end: number): OffsetEdit {
  if (firstLine === statementLine) {
    return { start: file.lineStart(statementLine) + file.indentOf(statementLine).length, end, newText: 'pass' };
  }
  return { start: file.lineStart(firstLine), end, newText: `${file.indentOf(statementLine)}pass` };
}

/** Lines that continue a compound statement or prefix one; they do not start a statement of their own. */
const PYTHON_CLAUSE_RE = /^(?:else|elif|except|finally)\b|^@/;

/** True when `line` begins a Python logical line: code that is not inside brackets, a string or a `\` continuation. */
function startsPythonLogicalLine(file: SourceFile, line: number): boolean {
  if (!file.isCodeLine(line)) {
    return false;
  }
  const first = file.lineStart(line) + file.indentOf(line).length;
  const token = file.stringAt(first);
  if (token && token.start < first) {
    return false;
  }
  if (line > 0 && file.codeLineText(line - 1).trimEnd().endsWith('\\')) {
    return false;
  }
  return file.openBracketsAt(file.lineStart(line)) === '';
}

/** Python block structure: the header line of every logical line, and statements per header. */
interface PythonBlocks {
  /** Header line (nearest earlier logical line indented less) per line; -1 at module level or for non-logical lines. */
  headerOf: Int32Array;
  /** Statements directly in the block of each header line. */
  statements: Map<number, number>;
}

const pythonBlocksCache = new WeakMap<SourceFile, PythonBlocks>();

/** Computes {@link PythonBlocks} in one pass with an indentation stack. */
function pythonBlocks(file: SourceFile): PythonBlocks {
  const cached = pythonBlocksCache.get(file);
  if (cached) {
    return cached;
  }
  const headerOf = new Int32Array(file.lineCount).fill(-1);
  const statements = new Map<number, number>();
  const stack: Array<{ line: number; indent: number }> = [];
  for (let line = 0; line < file.lineCount; line++) {
    if (!startsPythonLogicalLine(file, line)) {
      continue;
    }
    const indent = file.indentWidth(line);
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const header = stack.length > 0 ? stack[stack.length - 1].line : -1;
    headerOf[line] = header;
    if (header >= 0 && !PYTHON_CLAUSE_RE.test(file.lineText(line).trimStart())) {
      statements.set(header, (statements.get(header) ?? 0) + 1);
    }
    stack.push({ line, indent });
  }
  const blocks = { headerOf, statements };
  pythonBlocksCache.set(file, blocks);
  return blocks;
}

/**
 * Describes the indented Python block holding the statement on `line`, so the
 * fix engine can keep combined fixes from emptying it. `undefined` at module
 * level, where an empty body is fine.
 */
function pythonBlockGuard(file: SourceFile, line: number): BlockGuard | undefined {
  const blocks = pythonBlocks(file);
  const header = blocks.headerOf[line];
  if (header < 0) {
    return undefined;
  }
  return { block: file.lineStart(header), statements: blocks.statements.get(header) ?? 0 };
}

/**
 * Removes whole lines `startLine..endLine` that hold exactly one complete
 * statement (e.g. an import). Like {@link removeStatementEdit}, inserts `pass`
 * in Python when the enclosing block would otherwise become empty.
 *
 * The caller asserts that the lines contain nothing but that statement; as a
 * safety net, `undefined` is returned when a `;` separates further code on
 * those lines (`import a from 'a'; foo();`).
 */
export function removeStatementLinesEdit(file: SourceFile, startLine: number, endLine: number): OffsetEdit | undefined {
  const start = file.lineStart(startLine) + file.indentOf(startLine).length;
  const lastCode = file.noCommentsLineText(endLine).trimEnd();
  const end = Math.max(start, file.lineStart(endLine) + lastCode.length);
  const body = file.codeOnly.slice(start, end).replace(/;\s*$/, '');
  if (body.includes(';')) {
    return undefined;
  }
  return removeStatementEdit(file, start, end);
}
