/**
 * `vague-todo` – TODO-style markers (TODO, FIXME, XXX, HACK, TBD, BUG,
 * `todo:`, `@todo`) that do not say what is missing and link no ticket or
 * owner, e.g. `// TODO: implement this` or a bare `# FIXME`.
 *
 * A marker has context when its text matches `todoReferencePattern`
 * (`#123`, `ABC-123`, a URL, `TODO(owner)`), or – unless
 * `todoRequireReference` is set – when it explains itself in at least three
 * meaningful words, not all of them generic (`add proper error handling`),
 * that are not a stock phrase. Identifiers such as `parser.reset()` or
 * `svid_value` count double. Continuation lines of the same comment count as
 * part of the description.
 */
import { t } from '../core/i18n';
import { DEFAULT_TODO_REFERENCE_PATTERN, safeRegExp } from '../core/options';
import type { CommentGroup, SourceFile } from '../core/source';
import type { Finding, Rule, ScanOptions } from '../core/types';
import { isIdentifierChar } from './callAnalysis';

/** A physical line of comment text with the offset where it starts. */
interface CommentLine {
  start: number;
  text: string;
}

const MARKER_RE = /(?<![\p{L}\p{N}_$])(@?)(todo|fixme|xxx|hack|tbd|bug)(?![\p{L}\p{N}_$])/giu;
const CASE_INSENSITIVE_MARKERS_RE = /^(?:todo|fixme)$/i;
/** What may precede a marker that starts a comment line: whitespace and comment decoration. */
const LINE_DECORATION_RE = /^[\s*/#!;<>[(|=~+-]*/;
const CONTINUATION_STOP_RE = /^(?:@|(?:todo|fixme|xxx|hack|tbd|bug)\b)/i;
/** Punctuation before the description, and an owner `TODO(alice):` – but not a parenthesised remark `XXX (see testSend)`. */
const DESCRIPTION_LEAD_RE = /^\s*(?:\([^)\s]*\)\s*)?[:\-–—!.]*\s*/u;
const MAX_CONTINUATION_LINES = 4;
/** Description text read after a marker, and the longest finding: enough for any real TODO, bounded for minified files. */
const MAX_DESCRIPTION_LENGTH = 400;
const MIN_MEANINGFUL_WORDS = 3;

const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    'a an the this that these those it its to of in on at for from by with and or but nor so as if then than ' +
    'be is are was were been being am i we you he she they me us our your my their them here there now just ' +
    'also very really some any all etc eg ie later something stuff thing things properly maybe asap todo fixme hack xxx tbd'
  ).split(' '),
);

/** Words that name no particular problem: `implement actual logic`, `add proper error handling`, `not sure`. */
const GENERIC_WORDS: ReadonlySet<string> = new Set(
  (
    'implement implementation add fix handle handling update improve improvement change check test testing write ' +
    'remove replace review refine refactor refactoring clean cleanup up optimize optimise complete finish validate ' +
    'validation support use make do done work need should must will would could might may can cannot not sure ' +
    'probably possibly perhaps somehow actual actually real proper appropriate appropriately correct correctly ' +
    'necessary more better good nice additional further extra logic functionality feature code function method ' +
    'approach solution way error exception edge case input data api bug issue problem broken workaround'
  ).split(' '),
);
/** Inflections stripped before looking a word up in `GENERIC_WORDS`: `fixed`, `handles`, `improvement`. */
const INFLECTIONS = ['s', 'es', 'd', 'ed', 'ing', 'ment'];
/** Tokens that name code – `svid_value`, `parser.reset()`, `TypeGuard`, `sha256` – and so are specific by themselves. */
const IDENTIFIER_TOKEN_RE = /^[\p{L}_$][\p{L}\p{N}_$]*(?:[._][\p{L}\p{N}_$]+)+(?:\(\))?$|^[\p{L}_$][\p{L}\p{N}_$]*\(\)$|\p{Ll}\p{Lu}|\p{L}\p{N}|\p{N}\p{L}/u;
/** Acronyms such as `DES` or `CRLF`, specific unless the whole description is shouted. */
const ACRONYM_RE = /^\p{Lu}{3,}\p{N}*$/u;
const MIN_IDENTIFIER_LENGTH = 4;

const GENERIC_ACTIONS = [
  'implement(?: (?:this|me|it|later|the rest))?',
  'fix(?: (?:this|me|it|later))?',
  'add (?:error handling|validation|tests?|logic|implementation|more|types|docs|comments)',
  'handle (?:errors?|edge cases|this|exceptions)',
  'refactor(?: (?:this|later))?',
  'clean ?up(?: this)?',
  'optimi[sz]e(?: this)?',
  'improve(?: this)?',
  'complete(?: this)?',
  'finish(?: this)?',
  'update(?: this)?',
  'change(?: this)?',
  'check(?: this)?',
  'test(?: this)?',
  'write tests',
  'needs? work',
  'temporary',
  'temp',
  'later',
  'something',
  'do something',
  'remove(?: this)?(?: later)?',
  'review(?: this)?',
  'make (?:it|this) (?:better|work|faster)',
  'your code here',
];
const GENERIC_LEAD = '(?:(?:we |i )?(?:need to|needs to|should|must|have to|will|to) |please )?';
const GENERIC_FILLER =
  '(?: (?:here|later|properly|asap|eventually|soon|now|for now|if needed|as needed|this|it|me|code|function|method|logic|part|section|stuff|again|maybe|too|first|in the future|someday|before release|accordingly))*';
const GENERIC_PHRASE_RE = new RegExp(`^${GENERIC_LEAD}(?:${GENERIC_ACTIONS.join('|')})${GENERIC_FILLER}$`);

/** Splits `[start, end)` of the text into lines, keeping each line's offset. */
function linesOf(text: string, start: number, end: number): CommentLine[] {
  const lines: CommentLine[] = [];
  let lineStart = start;
  for (let i = start; i <= end; i++) {
    if (i === end || text[i] === '\n' || text[i] === '\r') {
      lines.push({ start: lineStart, text: text.slice(lineStart, i) });
      if (text[i] === '\r' && text[i + 1] === '\n') {
        i++;
      }
      lineStart = i + 1;
    }
  }
  return lines;
}

/** The comment text of a group, line by line: one line per line comment, every line of a block comment. */
function groupLines(file: SourceFile, group: CommentGroup): CommentLine[] {
  return group.comments.flatMap((comment) => linesOf(file.text, comment.contentStart, comment.contentEnd));
}

/** What is known about a comment line before its markers are examined; computed once, however many markers it holds. */
interface LineFacts {
  /** Length of the leading whitespace and comment decoration. */
  decoration: number;
  /** Per character, 1 inside a backtick-quoted span (`` `// TODO: x` `` quotes a marker rather than being one). */
  quoted: Uint8Array | undefined;
}

function lineFacts(text: string): LineFacts {
  const decoration = LINE_DECORATION_RE.exec(text)?.[0].length ?? 0;
  if (!text.includes('`')) {
    return { decoration, quoted: undefined };
  }
  const quoted = new Uint8Array(text.length);
  let inside = 0;
  for (let i = 0; i < text.length; i++) {
    inside ^= text[i] === '`' ? 1 : 0;
    quoted[i] = inside;
  }
  return { decoration, quoted };
}

function isMarker(line: string, facts: LineFacts, index: number, at: string, word: string): boolean {
  if (facts.quoted?.[index]) {
    return false;
  }
  const after = index + at.length + word.length;
  const next = line[after];
  if ((next === '-' || next === '/' || next === '.') && isIdentifierChar(line[after + 1])) {
    return false;
  }
  if (at) {
    return CASE_INSENSITIVE_MARKERS_RE.test(word);
  }
  if (word !== word.toUpperCase()) {
    return CASE_INSENSITIVE_MARKERS_RE.test(word) && (next === ':' || next === '(');
  }
  return next === ':' || next === '(' || next === '!' || index <= facts.decoration;
}

function stripDecoration(line: string): string {
  return line.replace(/^[\s*/#!;<>|-]*/, '').trim();
}

function continuationOf(lines: readonly CommentLine[], from: number): string[] {
  const continuation: string[] = [];
  for (let i = from; i < lines.length && continuation.length < MAX_CONTINUATION_LINES; i++) {
    const text = stripDecoration(lines[i].text.slice(0, MAX_DESCRIPTION_LENGTH));
    if (text === '' || CONTINUATION_STOP_RE.test(text)) {
      break;
    }
    continuation.push(text);
  }
  return continuation;
}

function normalize(description: string): string {
  return description
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGeneric(word: string): boolean {
  return GENERIC_WORDS.has(word) || INFLECTIONS.some((ending) => word.endsWith(ending) && GENERIC_WORDS.has(word.slice(0, -ending.length)));
}

/** A token without surrounding punctuation, keeping the `()` of `reset()`. */
function bareToken(token: string): string {
  return token.replace(/^[^\p{L}\p{N}_$]+/u, '').replace(/(\(\))?[^\p{L}\p{N}_$]*$/u, '$1');
}

/** True for a token naming code or an acronym, which is specific by itself and weighs as two words. */
function isNameToken(bare: string, shouted: boolean): boolean {
  if (bare.length >= MIN_IDENTIFIER_LENGTH && IDENTIFIER_TOKEN_RE.test(bare)) {
    return true;
  }
  const word = bare.toLowerCase();
  return !shouted && ACRONYM_RE.test(bare) && !STOP_WORDS.has(word) && !isGeneric(word);
}

/** True unless the description names the problem in enough meaningful, not merely generic words and is not a stock phrase. */
function isVague(description: string): boolean {
  const normalized = normalize(description);
  if (GENERIC_PHRASE_RE.test(normalized)) {
    return true;
  }
  const shouted = !/\p{Ll}/u.test(description);
  let weight = 0;
  let specific = 0;
  for (const token of description.split(/\s+/)) {
    const bare = bareToken(token);
    if (isNameToken(bare, shouted)) {
      weight += 2;
      specific++;
      continue;
    }
    for (const word of normalize(bare).split(' ')) {
      if (word.length > 1 && !STOP_WORDS.has(word)) {
        weight++;
        specific += isGeneric(word) ? 0 : 1;
      }
    }
  }
  return weight < MIN_MEANINGFUL_WORDS || specific === 0;
}

function referencePattern(options: ScanOptions): RegExp | undefined {
  const pattern = options.todoReferencePattern;
  return safeRegExp(pattern) ?? (pattern ? safeRegExp(DEFAULT_TODO_REFERENCE_PATTERN) : undefined);
}

/** The markers of a comment line – `TODO` in `TODO-list` or in `` `// TODO` `` is none. */
function lineMarkers(text: string): RegExpExecArray[] {
  const facts = lineFacts(text);
  const markers: RegExpExecArray[] = [];
  MARKER_RE.lastIndex = 0;
  for (let m = MARKER_RE.exec(text); m; m = MARKER_RE.exec(text)) {
    if (isMarker(text, facts, m.index, m[1], m[2])) {
      markers.push(m);
    }
  }
  return markers;
}

/**
 * The finding for the marker `match`, whose text runs to `textEnd` – the next
 * marker on the line or the line's end – and goes on in `continuation`.
 */
function markerFinding(
  line: CommentLine,
  match: RegExpExecArray,
  textEnd: number,
  continuation: readonly string[],
  reference: RegExp | undefined,
  requireReference: boolean,
): Finding | undefined {
  const marker = match[2].toUpperCase();
  const fromMarker = line.text.slice(match.index, Math.min(textEnd, match.index + MAX_DESCRIPTION_LENGTH));
  const afterMarker = fromMarker.slice(match[0].length);
  if (reference?.test([fromMarker, ...continuation].join(' '))) {
    return undefined;
  }
  const description = [afterMarker.replace(DESCRIPTION_LEAD_RE, ''), ...continuation].join(' ');
  let message: string;
  if (isVague(description)) {
    message = t('{0} without context – say what is missing and link a ticket or owner', marker);
  } else if (requireReference) {
    message = t('{0} has no ticket reference or owner', marker);
  } else {
    return undefined;
  }
  const start = line.start + match.index;
  return { start, end: start + fromMarker.trimEnd().length, message, key: marker };
}

function groupFindings(file: SourceFile, group: CommentGroup, reference: RegExp | undefined, requireReference: boolean): Finding[] {
  const lines = groupLines(file, group);
  const findings: Finding[] = [];
  lines.forEach((line, index) => {
    const markers = lineMarkers(line.text);
    markers.forEach((match, k) => {
      const next = markers[k + 1];
      const continuation = next ? [] : continuationOf(lines, index + 1);
      const finding = markerFinding(line, match, next?.index ?? line.text.length, continuation, reference, requireReference);
      if (finding) {
        findings.push(finding);
      }
    });
  });
  return findings;
}

/** TODO / FIXME / HACK … comments that neither explain the problem nor point to a ticket or owner. */
export const vagueTodoRule: Rule = {
  id: 'vague-todo',
  languages: 'all',
  check(file, options) {
    const reference = referencePattern(options);
    return file.commentGroups.flatMap((group) => groupFindings(file, group, reference, options.todoRequireReference));
  },
};
