/**
 * Text utilities shared by the comment rules: per-line comment segments with
 * file offsets, normalisation of typography and banner decoration, prose and
 * identifier tokenisation, a light English stemmer, and a comment-removal
 * edit that cannot change how the surrounding code is tokenised.
 */
import { removeCommentEdit } from '../core/fixes';
import { isStyleSheet } from '../core/languages';
import type { CommentGroup, CommentInfo, SourceFile } from '../core/source';
import type { CanonicalLanguage, OffsetEdit } from '../core/types';

/** One physical line of a comment's content, trimmed, with offsets into the file text. */
export interface CommentSegment {
  start: number;
  end: number;
  text: string;
}

const LEADING_DECORATION = /^(?:[\s*#=~|>•·/\\!+\-–—]|\p{Extended_Pictographic}|\u{FE0F}|\u{200D})+/u;
const TRAILING_DECORATION = /(?:[\s*#=~|/\\\-–—]|\p{Extended_Pictographic}|\u{FE0F}|\u{200D})+$/u;
const MARKUP_TAG = /<\/?[A-Za-z][\w:.-]*(?:\s[^<>]*)?\/?>/g;
const QUOTED_SPAN = /"[^"\n]*"|`[^`\n]*`|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu;
const PROSE_WORD = /[\p{L}\p{N}]+(?:'\p{L}+)?/gu;
const CODE_TOKEN = /[\p{L}\p{N}_$]+/gu;

function trimmedSegment(text: string, from: number, to: number): CommentSegment {
  let start = from;
  let end = to;
  while (start < end && /\s/.test(text[start])) {
    start++;
  }
  while (end > start && /\s/.test(text[end - 1])) {
    end--;
  }
  return { start, end, text: text.slice(start, end) };
}

function hasStarDecoration(language: CanonicalLanguage): boolean {
  return language !== 'html' && language !== 'lua';
}

/**
 * Splits a comment into its content lines. Delimiters and the decorative `*`
 * column of block comments are excluded; empty lines are dropped.
 */
export function commentSegments(file: SourceFile, comment: CommentInfo): CommentSegment[] {
  const text = file.text;
  if (comment.kind === 'line') {
    const segment = trimmedSegment(text, comment.contentStart, comment.contentEnd);
    return segment.text ? [segment] : [];
  }
  const stars = hasStarDecoration(comment.language);
  const segments: CommentSegment[] = [];
  for (let line = comment.startLine; line <= comment.endLine; line++) {
    let from = Math.max(file.lineStart(line), comment.contentStart);
    const to = Math.min(file.lineEnd(line), comment.contentEnd);
    if (stars) {
      while (from < to && (text[from] === ' ' || text[from] === '\t')) {
        from++;
      }
      while (from < to && text[from] === '*') {
        from++;
      }
    }
    if (to > from) {
      const segment = trimmedSegment(text, from, to);
      if (segment.text) {
        segments.push(segment);
      }
    }
  }
  return segments;
}

/** Unifies typographic apostrophes and quotes and turns non-breaking spaces into spaces. */
export function normalizeTypography(text: string): string {
  return text.replace(/[\u{2018}\u{2019}\u{2BC}]/gu, "'").replace(/[\u{201C}\u{201D}]/gu, '"').replace(/[\u{A0}\u{2007}\u{202F}]/gu, ' ');
}

/** Removes banner characters, bullets and emoji around a comment line and collapses whitespace. */
export function stripDecoration(text: string): string {
  return text.replace(LEADING_DECORATION, '').replace(TRAILING_DECORATION, '').replace(/\s+/g, ' ');
}

/** Removes markup tags and quoted spans (strings, code in backticks) so only the author's own prose remains. */
export function removeQuotedAndMarkup(text: string): string {
  return text.replace(MARKUP_TAG, ' ').replace(QUOTED_SPAN, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * `text` with markup tags and quoted spans replaced by `_` of the same length,
 * so offsets stay valid and punctuation inside them is not read as the
 * author's own (`"a. b"` does not end a sentence).
 */
export function maskQuotedAndMarkup(text: string): string {
  const blank = (span: string): string => '_'.repeat(span.length);
  return text.replace(MARKUP_TAG, blank).replace(QUOTED_SPAN, blank);
}

/** Lower-cased words of prose text; apostrophe contractions stay attached (`don't`). */
export function proseWords(text: string): string[] {
  return text.toLowerCase().match(PROSE_WORD) ?? [];
}

/** Identifier-like tokens of a code fragment (`$` and `_` included). */
export function codeTokens(code: string): string[] {
  return code.match(CODE_TOKEN) ?? [];
}

/** Splits an identifier at camelCase, PascalCase, snake_case, `$` and digit boundaries into lower-case fragments. */
export function identifierFragments(identifier: string): string[] {
  return identifier
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/(\p{L})(\p{N})/gu, '$1 $2')
    .replace(/(\p{N})(\p{L})/gu, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((fragment) => fragment.length > 0)
    .map((fragment) => fragment.toLowerCase());
}

function stripInflection(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith('sses') || /(?:x|z|ch|sh)es$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.length > 3 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) {
    return word.slice(0, -1);
  }
  return word;
}

function stripVerbSuffix(word: string): string {
  const suffix = word.length > 5 && word.endsWith('ing') ? 3 : word.length > 4 && word.endsWith('ed') ? 2 : 0;
  if (suffix === 0) {
    return word;
  }
  const base = word.slice(0, -suffix);
  const last = base[base.length - 1];
  return last === base[base.length - 2] && !/[lsz]/.test(last) ? base.slice(0, -1) : base;
}

/**
 * Light, symmetric English stemmer: `users → user`, `properties → property`,
 * `creating`, `created`, `creates` and `create` all become `creat`. Applied to
 * comment words and code fragments alike, so only equality matters.
 */
export function stem(word: string): string {
  const base = stripVerbSuffix(stripInflection(word.toLowerCase()));
  return base.length > 3 && base.endsWith('e') ? base.slice(0, -1) : base;
}

const WORD_CHAR = /[\p{L}\p{N}_$]/u;
const STYLE_WORD_CHAR = /[\p{L}\p{N}_-]/u;
const OPERATOR_CHAR = /[+\-*/%<>=!&|^?:.~@#]/;

/** Offset of the `{` that wraps `target` on its line (`{/* … *\/}`), or -1. */
function wrappingBrace(file: SourceFile, target: CommentInfo | CommentGroup): number {
  const lineStart = file.lineStart(target.startLine);
  const open = /\{\s*$/.exec(file.text.slice(lineStart, target.start));
  const closed = /^\s*\}/.test(file.text.slice(target.end, file.lineEnd(target.endLine)));
  return open && closed ? lineStart + open.index : -1;
}

/**
 * True when the `{` at `open` starts a JSX child expression container: it
 * follows a tag (`>` but not `=>`), JSX text or another container. Elsewhere
 * the braces are a block, an object literal or an attribute value.
 */
function opensJsxChild(file: SourceFile, open: number): boolean {
  const code = file.noComments;
  let i = open - 1;
  while (i >= 0 && /\s/.test(code[i])) {
    i--;
  }
  if (i < 0) {
    return false;
  }
  if (code[i] === '>') {
    return code[i - 1] !== '=';
  }
  if (code[i] === '}') {
    return true;
  }
  const token = file.stringAt(i);
  return token !== undefined && !/['"`/}]/.test(file.text[token.start]);
}

/** True when deleting `[edit.start, edit.end)` would join the characters around it into one token. */
function gluesTokens(file: SourceFile, language: CanonicalLanguage, edit: OffsetEdit): boolean {
  const before = file.text[edit.start - 1] ?? '';
  const after = file.text[edit.end] ?? '';
  if (language === 'html' || before.trim() === '' || after.trim() === '') {
    return false;
  }
  if (isStyleSheet(language)) {
    return STYLE_WORD_CHAR.test(before) && STYLE_WORD_CHAR.test(after);
  }
  return (WORD_CHAR.test(before) && WORD_CHAR.test(after)) || (OPERATOR_CHAR.test(before) && OPERATOR_CHAR.test(after));
}

/**
 * Removes a comment like {@link removeCommentEdit}, but never changes how the
 * remaining code is read:
 *  - `{…}` around the comment is only dropped for a JSX child container;
 *    elsewhere it is a block, object literal or attribute value and stays;
 *  - a comment that separates two tokens (`a/* x *\/b`) becomes a space;
 *  - a multi-line comment with code on both sides acts as a line break
 *    (automatic semicolon insertion), so no edit is offered for it.
 */
export function removeCommentSafely(file: SourceFile, target: CommentInfo | CommentGroup): OffsetEdit | undefined {
  const brace = file.jsx ? wrappingBrace(file, target) : -1;
  if (brace >= 0 && opensJsxChild(file, brace)) {
    return removeCommentEdit(file, target);
  }
  const edit = brace >= 0 ? { start: target.start, end: target.end, newText: '' } : removeCommentEdit(file, target);
  if (!edit) {
    return undefined;
  }
  const codeBefore = file.noComments.slice(file.lineStart(target.startLine), edit.start).trim() !== '';
  const codeAfter = file.noComments.slice(edit.end, file.lineEnd(target.endLine)).trim() !== '';
  if (!codeBefore || !codeAfter) {
    return edit;
  }
  if (target.startLine !== target.endLine) {
    return undefined;
  }
  return gluesTokens(file, target.language, edit) ? { ...edit, newText: ' ' } : edit;
}
