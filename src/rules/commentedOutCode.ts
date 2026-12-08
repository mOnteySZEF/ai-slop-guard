/**
 * `commented-out-code` – code that was commented out instead of deleted.
 *
 * Every comment group is split into lines, each line is classified by
 * {@link classifyLine}, and maximal runs of code-like lines are reported.
 * Doc comments, code samples introduced by prose ("for example", "usage:",
 * "call … before …") and lone structural lines (`}`, `end`) are left alone.
 */
import { deleteCommentLinesEdit, removeCommentEdit } from '../core/fixes';
import { t } from '../core/i18n';
import { isJsLike } from '../core/languages';
import type { CommentGroup, CommentInfo, SourceFile } from '../core/source';
import type { CanonicalLanguage, Finding, Fix, OffsetEdit, Rule } from '../core/types';
import {
  classifyLine,
  codeText,
  hasBalancedBrackets,
  isAssignment,
  isCodeKind,
  isModuleDeclaration,
  isStandaloneStatement,
  isStatementLike,
  isValueStatement,
  showsOutput,
  type LineClass,
  type LineKind,
} from './codeLikeness';

/** Share of code lines (vs. ambiguous ones) a run needs. */
const MIN_CODE_RATIO = 0.6;
/** A single commented-out line must be at most this long. */
const MAX_SINGLE_LINE_LENGTH = 160;
/** Longest phrase accepted as a label such as "Old implementation:". */
const MAX_LABEL_WORDS = 6;
const MAX_LABEL_LENGTH = 60;

/** Prose that introduces a code sample; any group containing it is documentation. */
const EXAMPLE_RE = new RegExp(
  [
    String.raw`@example\b|@code\b|\{@code|<\/?(?:code|pre|example)>|` + '```',
    String.raw`^\s*>>>`,
    String.raw`\be\.\s?g\.|\beg(?:[.:,]|$)|\bi\.\s?e\.`,
    String.raw`\bexamples?\b|\bfor\s+instance\b|\busage\s*:|(?<![.\w])sample(?:\s*:|\s+[a-z]+)|\bsyntax\s*:|\bsnippets?\b|\bbelow\b|\bthe\s+following\b|\bex\.?:`,
    String.raw`\bsuch\s+as\b|\blike\s+(?:this|so)\b|\bas\s+follows\b|\blooks?\s+like\b|\bidiom\b`,
    String.raw`\buncomment\b`,
  ].join('|'),
  'i',
);

/** pylint reads `pylint: disable=…` anywhere in a comment and applies it to the rest of the block; deleting the line changes its findings. */
const PYLINT_PRAGMA_RE = /\bpylint:\s*(?:disable|enable|skip-file)/i;

/** `psutil.Process().memory_maps(grouped=True)` – a dotted call with no or only `name=value` arguments, standing alone. */
const DOTTED_CALL_RE = /^([\p{L}_][\p{L}\p{N}_]*)(?:\.[\p{L}_][\p{L}\p{N}_]*(?:\(\))?)*\.[\p{L}_][\p{L}\p{N}_]*\((?:\w+=\w+(?:,\s*\w+=\w+)*)?\)$/u;

/** Google's "if this changes, change that too" markers, read by a presubmit check. */
const LINT_MARKER_RE = /^\s*LINT\.(?:IfChange|ThenChange)\b/;

/** HTML comments that are functional: IE conditionals, SSI, Knockout, build-tool markers. */
const SPECIAL_HTML_RE =/^\s*(?:\[if\b|<!\[endif\]|#\w|\/?ko\b|(?:build|endbuild|inject|endinject|htmlmin|partial|esi)\b)|\[endif\]\s*$/i;

/** A label containing one of these introduces an example rather than old code. */
const INTRO_WORD_RE =
  /\b(?:should|must|need|needs|you|we|can|could|call|calling|use|using|try|run|do|does|like|example|examples|usage|expects?|returns?|formats?|input|output|syntax|following|follows|instead|equivalent|same|means|before|after|becomes|produces|yields|gives|results?|expected|actual|translates|compiles|generates|emits|enable|disable|toggle)\b/i;

/** The previous line ends mid-sentence, so the code is part of that sentence. */
const DANGLING_END_RE =
  /(?:[,;(]|\b(?:to|the|a|an|and|or|with|like|as|via|call|calling|use|using|then|of|for|in|on|by|from|into|is|are|be|should|must|can|will|would|do|does|run|write|either|both|than|that|which|where|when|if|unless|but|so|has|have|had|contains|returns|gives|yields|becomes|produces|expects|accepts|takes|means|holds|sends|receives|emits))$/i;

/** Prose of this many words without closing punctuation is a sentence the code may belong to. */
const MIN_SENTENCE_WORDS = 4;

/** Notes that stand on their own rather than continuing the sentence before them. */
const ANNOTATION_START_RE = /^(?:todo|fixme|hack|xxx|note|nb|bug)\b/i;

/** Code kept under a TODO is parked on purpose ("TODO: enable once the API ships"). */
const PENDING_RE = /^(?:todo|fixme|hack|xxx)\b/i;

/** Phrases in a neighbouring comment that announce the next comment as an example. */
const INTRO_PHRASE_RE = /\bfor\s+(?:example|instance)\b|\be\.\s?g\.|\beg(?:[.:,]|$)|\bexamples?\s*:|\blike\s+(?:this|so)\b|\bas\s+follows\b|\busage\s*:/i;

/** `^^^^ insert` under a line of code points at part of it, so the code is an example. */
const POINTER_RE = /^\s*\^+(?:\s|$)/;

/** Names used only in examples; real code that uses them also uses them outside comments. */
const PLACEHOLDER_NAME_RE = /(?<![\w$])(?:foo|bar|baz|qux|quux|foobar|xyzzy)(?![\w$])/gi;

/** `var foo = …`, `def bar(`, `baz = …` – names the commented-out code declares for itself. */
const DECLARED_NAME_RE =
  /\b(?:var|let|const|function|def|class|local|struct|interface|type)\s+([\p{L}_$][\p{L}\p{N}_$]*)|^([\p{L}_$][\p{L}\p{N}_$]*)\s*=(?![=>])/gu;

/** Code before a trailing comment that leaves its statement open: `a,` `x =` `if x:` `f(`. */
const OPEN_END_RE = /(?:[,([{:=?\\.~!^&|*/%<>+-]|\b(?:return|else|do|then|in|of|and|or|not|new|typeof|await|yield|case))$/;

/** `} // if (x)`, `end -- loop`, `</div> <!-- … -->` – a closer is labelled, not followed by dead code. */
const CLOSER_BEFORE_RE = /^(?:[}\])][}\]);,\s]*|end\b.*|<\/[\w.:-]+>)$/;

/** Opening and closing tags of HTML elements whose content is shown as written. */
const VERBATIM_TAG_RE = /<(\/?)(?:pre|textarea|title|listing|xmp|plaintext)(?![\w-])/gi;

/** Code before a trailing comment longer than this is generated or minified, not edited by hand. */
const MAX_INLINE_PREFIX = 500;

interface CommentLine {
  comment: CommentInfo;
  line: number;
  /** Content with delimiters and decoration removed; leading indentation kept. */
  text: string;
  /** Offsets of the visible content on this line (line comments: the whole comment). */
  start: number;
  end: number;
  cls: LineClass;
}

interface Run {
  first: number;
  last: number;
}

interface AcceptedRun extends Run {
  /** The run starts with a label line such as "Old implementation:". */
  labelled: boolean;
}

/**
 * `documentation` – the code is a sample embedded in prose, so the whole
 * group is documentation; `undefined` – too little evidence for this run.
 */
type RunVerdict = AcceptedRun | 'documentation' | undefined;

/** One comment group under analysis. */
interface GroupContext {
  file: SourceFile;
  group: CommentGroup;
  lines: CommentLine[];
  /** Offset of the innermost bracket open at the start of each comment group (computed on first use). */
  openers: () => ReadonlyMap<number, number>;
  /** Identifiers used in code, not counting strings and comments (computed on first use). */
  codeWords: () => ReadonlySet<string>;
  /** Names the group's commented-out code declares for itself (computed on first use). */
  declared: () => ReadonlySet<string>;
  /** Indices of the first and last non-blank line of each comment in `lines` (computed on first use). */
  extents: () => ReadonlyMap<CommentInfo, Run>;
}

/** What the nearest bracket around a comment says about the code that may stand there. */
interface Enclosure {
  /** Inside `(…)`, `[…]` or an object literal: only expressions fit. */
  expression: boolean;
  /** Inside a `namespace`/`declare module` body, where `import`/`export` are allowed. */
  module: boolean;
}

export const commentedOutCodeRule: Rule = {
  id: 'commented-out-code',
  languages: 'all',
  check(file) {
    const verbatim = verbatimElements(file);
    const facts = fileFacts(file);
    return file.commentGroups.flatMap((group, index) =>
      group.isDoc || isInsideAny(verbatim, group.start) ? [] : analyseGroup(file, group, file.commentGroups[index - 1], facts),
    );
  },
};

/**
 * Offsets of HTML elements that show their content as written. A comment in
 * `<textarea>` is its text, and deleting one in `<pre>` changes the layout.
 */
function verbatimElements(file: SourceFile): Array<[number, number]> {
  if (file.language !== 'html') {
    return [];
  }
  const ranges: Array<[number, number]> = [];
  let openedAt = -1;
  for (const m of file.codeOnly.matchAll(VERBATIM_TAG_RE)) {
    if (m[1] === '' && openedAt === -1) {
      openedAt = m.index;
    } else if (m[1] === '/' && openedAt !== -1) {
      ranges.push([openedAt, m.index]);
      openedAt = -1;
    }
  }
  if (openedAt !== -1) {
    ranges.push([openedAt, file.text.length]);
  }
  return ranges;
}

/** Whole-file facts some groups need, each computed on first use. */
type FileFacts = Pick<GroupContext, 'openers' | 'codeWords'>;

function fileFacts(file: SourceFile): FileFacts {
  let openers: Map<number, number> | undefined;
  let words: Set<string> | undefined;
  return {
    openers: () => (openers ??= innermostOpeners(file)),
    codeWords: () => (words ??= new Set(file.codeOnly.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu))),
  };
}

/** Binary search in sorted, disjoint ranges. */
function isInsideAny(ranges: ReadonlyArray<[number, number]>, offset: number): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const [from, to] = ranges[mid];
    if (offset <= from) {
      high = mid - 1;
    } else if (offset >= to) {
      low = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * One forward pass over the code: for each comment group, the offset of the
 * innermost bracket still open at its start, counting only brackets in the
 * same embedded region.
 */
function innermostOpeners(file: SourceFile): Map<number, number> {
  const code = file.codeOnly;
  const regionStarts = new Set(file.regions.map((r) => r.start));
  const result = new Map<number, number>();
  const stack: number[] = [];
  let i = 0;
  for (const group of file.commentGroups) {
    for (; i < group.start; i++) {
      if (regionStarts.has(i)) {
        stack.length = 0;
      }
      const ch = code[i];
      if (ch === '(' || ch === '[' || ch === '{') {
        stack.push(i);
      } else if (ch === ')' || ch === ']' || ch === '}') {
        stack.pop();
      }
    }
    if (stack.length > 0) {
      result.set(group.start, stack[stack.length - 1]);
    }
  }
  return result;
}

function analyseGroup(
  file: SourceFile,
  group: CommentGroup,
  previous: CommentGroup | undefined,
  facts: FileFacts,
): Finding[] {
  if (isFunctionalComment(group) || introducesExample(group, previous)) {
    return [];
  }
  const lines = commentLines(file, group);
  if (lines.some((l) => EXAMPLE_RE.test(l.text) || (isCodeKind(l.cls.kind) && showsOutput(l.text, group.language)))) {
    return [];
  }
  const ctx = groupContext(file, group, lines, facts);
  if (isInline(file, group)) {
    return analyseInline(ctx);
  }
  markTextBetweenMarkup(lines);
  const verdicts = findRuns(lines).map((run) => judgeRun(ctx, run));
  if (verdicts.includes('documentation')) {
    return [];
  }
  const accepted = verdicts.filter((v): v is AcceptedRun => typeof v === 'object');
  if (accepted.filter((run) => run.labelled).length > 1) {
    return [];
  }
  return accepted.map((run) => findingFor(ctx, run));
}

/**
 * Group-wide facts are computed once and shared by all runs of the group, so
 * a group with thousands of runs is analysed in linear time.
 */
function groupContext(file: SourceFile, group: CommentGroup, lines: CommentLine[], facts: FileFacts): GroupContext {
  let declared: Set<string> | undefined;
  let extents: Map<CommentInfo, Run> | undefined;
  return {
    file,
    group,
    lines,
    ...facts,
    declared: () => (declared ??= declaredNames(lines)),
    extents: () => (extents ??= commentExtents(lines)),
  };
}

function isFunctionalComment(group: CommentGroup): boolean {
  const first = group.comments[0];
  const content = first.content.trimStart();
  if (group.lines.some((l) => LINT_MARKER_RE.test(l))) {
    return true;
  }
  switch (group.language) {
    case 'html':
      return SPECIAL_HTML_RE.test(content);
    case 'java':
      return /^@\s/.test(content) || /^(?:\/\/|\/\*)@/.test(first.raw);
    case 'javascript':
    case 'typescript':
      return content.startsWith(':');
    default:
      return false;
  }
}

/**
 * A comment on the line just above that introduces what follows ("for
 * example:", "cases like this", a TODO) makes this group its example.
 */
function introducesExample(group: CommentGroup, previous: CommentGroup | undefined): boolean {
  if (!previous || previous.isDoc || previous.trailing || previous.endLine + 1 !== group.startLine) {
    return false;
  }
  const text = previous.lines.map((l) => l.trim()).filter((l) => l !== '');
  const last = text[text.length - 1] ?? '';
  return text.some((l) => INTRO_PHRASE_RE.test(l)) || (last.endsWith(':') && INTRO_WORD_RE.test(last)) || PENDING_RE.test(text[0] ?? '');
}

// ------------------------------------------------------------------ lines

function commentLines(file: SourceFile, group: CommentGroup): CommentLine[] {
  const jsx = file.jsx && isJsLike(group.language);
  const raw = group.comments.flatMap((comment) => (comment.kind === 'line' ? [lineCommentLine(comment)] : blockCommentLines(file, comment)));
  return raw.map((l) => ({ ...l, cls: classifyLine(l.text, group.language, jsx) }));
}

function lineCommentLine(comment: CommentInfo): Omit<CommentLine, 'cls'> {
  return { comment, line: comment.startLine, text: comment.contentLines[0] ?? '', start: comment.start, end: comment.end };
}

/**
 * One entry per physical line of a block comment. Decorative leading `*` are
 * stripped only when every continuation line has one, so commented-out CSS
 * such as `* { margin: 0 }` survives.
 */
function blockCommentLines(file: SourceFile, comment: CommentInfo): Array<Omit<CommentLine, 'cls'>> {
  const segments: Array<{ line: number; from: number; raw: string }> = [];
  for (let line = comment.startLine; line <= comment.endLine; line++) {
    const from = Math.max(file.lineStart(line), comment.contentStart);
    const to = Math.max(from, Math.min(file.lineEnd(line), comment.contentEnd));
    segments.push({ line, from, raw: file.text.slice(from, to) });
  }
  const starred = comment.language !== 'html' && comment.language !== 'lua';
  const continuation = segments.slice(1).filter((s) => s.raw.trim() !== '');
  const decorated = starred && continuation.length > 0 && continuation.every((s) => /^\s*\*/.test(s.raw));
  return segments.map((segment, index) => {
    const decoration = index === 0 ? (starred ? /^\**/ : /^/) : decorated ? /^\s*\*\s?/ : /^/;
    const skip = decoration.exec(segment.raw)?.[0].length ?? 0;
    const body = segment.raw.slice(skip).trimEnd();
    const offset = segment.from + skip;
    return {
      comment,
      line: segment.line,
      text: body,
      start: offset + (body.length - body.trimStart().length),
      end: offset + body.length,
    };
  });
}

/**
 * Prose lines between two markup lines are element text (`<p>`, text, `</p>`)
 * and belong to the commented-out markup. A line counts when the nearest
 * line above and below that is neither blank nor prose is markup; a line
 * already turned into text is not markup, so it ends the stretch above.
 * Two passes keep this linear in the size of the group.
 */
function markTextBetweenMarkup(lines: CommentLine[]): void {
  if (!lines.some((l) => l.cls.markup)) {
    return;
  }
  const isFiller = (kind: LineKind): boolean => kind === 'blank' || kind === 'prose' || kind === 'ambiguous';
  const markupBelow: boolean[] = new Array<boolean>(lines.length);
  let below = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    markupBelow[i] = below;
    if (!isFiller(lines[i].cls.kind)) {
      below = lines[i].cls.markup;
    }
  }
  let above = false;
  lines.forEach((l, index) => {
    if ((l.cls.kind === 'prose' || l.cls.kind === 'ambiguous') && above && markupBelow[index]) {
      l.cls = { kind: 'text', markup: false };
    }
    if (!isFiller(l.cls.kind)) {
      above = l.cls.markup;
    }
  });
}

// ------------------------------------------------------------------ runs

/**
 * Maximal stretches of code lines. Blank lines, nested comments and markup
 * text may sit inside a run; a single ambiguous line may bridge two code lines.
 * Nested comments directly before or after the run are attached to it.
 */
function findRuns(lines: readonly CommentLine[]): Run[] {
  const runs: Run[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!isCodeKind(lines[i].cls.kind)) {
      i++;
      continue;
    }
    let last = i;
    let bridged = false;
    for (let j = i + 1; j < lines.length; j++) {
      const kind = lines[j].cls.kind;
      if (isCodeKind(kind)) {
        last = j;
        bridged = false;
      } else if (kind === 'ambiguous' && !bridged) {
        bridged = true;
      } else if (kind !== 'blank' && kind !== 'nested' && kind !== 'text') {
        break;
      }
    }
    let first = i;
    while (first > 0 && lines[first - 1].cls.kind === 'nested') {
      first--;
    }
    while (last + 1 < lines.length && lines[last + 1].cls.kind === 'nested') {
      last++;
    }
    runs.push({ first, last });
    i = last + 1;
  }
  return runs;
}

function judgeRun(ctx: GroupContext, run: Run): RunVerdict {
  const { lines } = ctx;
  const inRun = lines.slice(run.first, run.last + 1);
  const code = inRun.filter((l) => isCodeKind(l.cls.kind));
  const strong = code.filter((l) => l.cls.kind === 'strong');
  const ambiguous = inRun.filter((l) => l.cls.kind === 'ambiguous').length;
  if (strong.length === 0 || code.length / (code.length + ambiguous) < MIN_CODE_RATIO) {
    return undefined;
  }
  if (code.length === 1 && (!isLoneStatement(strong[0]) || isUnboundReference(ctx, strong[0]))) {
    return undefined;
  }
  if (inRun.some((l) => PYLINT_PRAGMA_RE.test(l.text))) {
    return undefined;
  }
  if (isQuotedSample(ctx, code)) {
    return 'documentation';
  }
  const next = nearestNonBlank(lines, run.last, 1);
  if (next !== -1 && (continuesProse(lines[next]) || pointsInto(lines[next].text, code[code.length - 1].text))) {
    return 'documentation';
  }
  const prev = nearestNonBlank(lines, run.first, -1);
  if (prev === -1) {
    return { ...run, labelled: false };
  }
  const prevText = lines[prev].text.trim();
  if (PENDING_RE.test(prevText)) {
    return undefined;
  }
  if (prevText.endsWith(':')) {
    const labelFits = prev === run.first - 1 && isPlainLabel(prevText) && indentation(code[0].text) <= indentation(lines[prev].text);
    return labelFits ? { first: prev, last: run.last, labelled: true } : 'documentation';
  }
  return DANGLING_END_RE.test(prevText) || isOpenSentence(lines[prev]) ? 'documentation' : { ...run, labelled: false };
}

/** A caret line that points at a column of the code above (`^^^` or an indented `^`), not `^ Fails`. */
function pointsInto(text: string, codeLine: string): boolean {
  return POINTER_RE.test(text) && (text.includes('^^') || indentation(text) > indentation(codeLine));
}

/**
 * Code that could not run where it stands, or that is written with
 * placeholder names the file never uses, is quoted rather than disabled.
 */
function isQuotedSample(ctx: GroupContext, code: readonly CommentLine[]): boolean {
  return usesUnknownPlaceholder(ctx, code) || isOutOfPlace(ctx, code);
}

/** A placeholder name counts unless the live code or the commented code itself declares it (`var foo = …`). */
function usesUnknownPlaceholder({ file, declared }: GroupContext, code: readonly CommentLine[]): boolean {
  return code.some((l) =>
    [...codeText(l.text, l.comment.language).matchAll(PLACEHOLDER_NAME_RE)].some((m) => file.wordCount(m[0]) === 0 && !declared().has(m[0])),
  );
}

/** `var foo = …`, `def bar(` – names declared anywhere in the group's lines. */
function declaredNames(lines: readonly CommentLine[]): Set<string> {
  const names = new Set<string>();
  for (const l of lines) {
    for (const m of codeText(l.text, l.comment.language).matchAll(DECLARED_NAME_RE)) {
      names.add(m[1] ?? m[2]);
    }
  }
  return names;
}

/** `var {x} = y;` between object properties, `import …` inside a function – statements that cannot stand there. */
function isOutOfPlace({ file, group, openers }: GroupContext, code: readonly CommentLine[]): boolean {
  const language = group.language;
  if (language !== 'python' && !isJsLike(language) && language !== 'java' && language !== 'csharp') {
    return false;
  }
  const opener = openers().get(group.start);
  if (opener === undefined) {
    return false;
  }
  const enclosure = describeOpener(file, opener, language);
  if (!enclosure.module && code.some((l) => isModuleDeclaration(l.text, language))) {
    return true;
  }
  return enclosure.expression && code.some((l) => isStandaloneStatement(l.text, language));
}

/**
 * Brackets and parentheses hold expressions; so does a brace that follows
 * `=`, `(`, `,`, `:`, `return` … (an object literal). In Python every bracket
 * holds an expression.
 */
function describeOpener(file: SourceFile, offset: number, language: CanonicalLanguage): Enclosure {
  if (file.codeOnly[offset] !== '{' || language === 'python') {
    return { expression: true, module: false };
  }
  const from = Math.max(file.lineStart(file.lineAt(offset)), offset - 200);
  const before = file.codeOnly.slice(Math.max(0, offset - 200), offset).trimEnd();
  const sameLine = file.codeOnly.slice(from, offset).trim();
  const afterLabel = before.endsWith(':') && /^(?:case\b.*|default\s*):$/.test(sameLine);
  return {
    expression: !afterLabel && /(?:[=(,:[?&|!]|\b(?:return|yield|default|in|of))$/.test(before),
    module: /\b(?:namespace|module)\b[^;{}()=]*$/.test(before),
  };
}

/** "// export default A;" followed by "// this could be a type" – the code is an example being explained. */
function continuesProse(line: CommentLine): boolean {
  const text = line.text.trim();
  return (line.cls.kind === 'prose' || line.cls.kind === 'ambiguous') && /^[a-z]/.test(text) && !ANNOTATION_START_RE.test(text);
}

/** "…params that can be used to identify the account" – an unfinished sentence the code continues. */
function isOpenSentence(line: CommentLine): boolean {
  const text = line.text.trim();
  const words = text.split(/\s+/).filter((w) => /^[A-Za-z]/.test(w));
  return (
    line.cls.kind === 'prose' && words.length >= MIN_SENTENCE_WORDS && /(?:^|\s)[A-Za-z]+$/.test(text) && !ANNOTATION_START_RE.test(text)
  );
}

/**
 * `# psutil.Process.memory_info()` above the definition it describes: in
 * Python a dotted call could only have run if its first name is bound in the
 * file, so a name the code never mentions makes the line a label.
 */
function isUnboundReference({ codeWords }: GroupContext, line: CommentLine): boolean {
  const root = line.comment.language === 'python' ? DOTTED_CALL_RE.exec(codeText(line.text, 'python'))?.[1] : undefined;
  return root !== undefined && !codeWords().has(root);
}

/** A code line that stands alone must be short and a statement in its own right. */
function isLoneStatement(line: CommentLine): boolean {
  const trimmed = line.text.trim();
  return trimmed.length <= MAX_SINGLE_LINE_LENGTH && /[A-Za-z_$]/.test(trimmed) && isStatementLike(trimmed, line.comment.language);
}

function isPlainLabel(text: string): boolean {
  const words = text.split(/\s+/).filter((w) => /[A-Za-z]/.test(w));
  return text.length <= MAX_LABEL_LENGTH && words.length <= MAX_LABEL_WORDS && !INTRO_WORD_RE.test(text);
}

function indentation(text: string): number {
  return text.length - text.trimStart().length;
}

function nearestNonBlank(lines: readonly CommentLine[], from: number, step: number): number {
  for (let i = from + step; i >= 0 && i < lines.length; i += step) {
    if (lines[i].cls.kind !== 'blank') {
      return i;
    }
  }
  return -1;
}

// ------------------------------------------------------------------ inline comments

/** A comment sharing its line with code; JSX `{/* … *\/}` containers count as standalone. */
function isInline(file: SourceFile, group: CommentGroup): boolean {
  if (!group.trailing && !group.codeAfter) {
    return false;
  }
  return !(group.comments.length === 1 && isJsxContainer(file, group.comments[0]));
}

function isJsxContainer(file: SourceFile, comment: CommentInfo): boolean {
  if (!file.jsx || !isJsLike(comment.language)) {
    return false;
  }
  const lineStart = file.lineStart(comment.startLine);
  const lineEnd = file.lineEnd(comment.endLine);
  if (comment.start - lineStart > MAX_INLINE_PREFIX || lineEnd - comment.end > MAX_INLINE_PREFIX) {
    return false;
  }
  const before = file.noComments.slice(lineStart, comment.start);
  const after = file.noComments.slice(comment.end, lineEnd);
  return /^\s*\{\s*$/.test(before) && /^\s*\}\s*$/.test(after);
}

/**
 * `foo(); // bar();` – reported only when the comment is a complete, balanced
 * statement on one line after a complete statement. A comment after a closer
 * (`} // if (x)`) labels a block; one after an open line (`a,`, `x =`,
 * `if x:`) annotates it; a bare expression after an assignment or `return`
 * (`n = 0; // crc32(0)`) describes the value.
 */
function analyseInline(ctx: GroupContext): Finding[] {
  const { file, group, lines } = ctx;
  const comment = group.comments[0];
  if (group.comments.length !== 1 || comment.startLine !== comment.endLine || lines.length !== 1) {
    return [];
  }
  const text = lines[0].text.trim();
  const language = comment.language;
  if (lines[0].cls.kind !== 'strong' || !/[;)>]$/.test(text) || !isLoneStatement(lines[0]) || !hasBalancedBrackets(text, language)) {
    return [];
  }
  const lineStart = file.lineStart(comment.startLine);
  if (comment.start - lineStart > MAX_INLINE_PREFIX) {
    return [];
  }
  const before = file.noComments.slice(lineStart, comment.start).trim();
  const openEnd = OPEN_END_RE.test(before) && !/(?:\+\+|--)$/.test(before);
  if (CLOSER_BEFORE_RE.test(before) || openEnd || (isValueStatement(before, language) && !isAssignment(text, language))) {
    return [];
  }
  if (usesUnknownPlaceholder(ctx, lines)) {
    return [];
  }
  // removeCommentEdit leaves a space only where the comment is all that keeps two tokens apart
  // (`1px/* … */2px`, `a/* … */b`), never between selectors (`.a/* … */.b` stays a compound
  // selector, not `.a .b`) and never in HTML text.
  const edit = removeCommentEdit(file, comment);
  return [
    {
      start: comment.start,
      end: comment.end,
      message: t('Commented-out code – delete it; version control remembers'),
      ...(edit && { fix: deleteFix([edit]) }),
    },
  ];
}

// ------------------------------------------------------------------ findings

function findingFor(ctx: GroupContext, run: Run): Finding {
  const { file, group, lines } = ctx;
  const first = lines[run.first];
  const last = lines[run.last];
  const lineCount = last.line - first.line + 1;
  const message =
    lineCount > 1
      ? t('Commented-out code ({0} lines) – delete it; version control remembers', lineCount)
      : t('Commented-out code – delete it; version control remembers');
  if (!coversWholeComments(ctx, run)) {
    return { start: first.start, end: last.end, message };
  }
  // A block comment that shares a line with another one (`<!-- keep … --> <!-- <div>old</div> -->`)
  // loses only itself: removeCommentEdit deletes whole lines only when nothing else is on them.
  // Neither deletes lines right below a next-line directive (`// eslint-disable-next-line`).
  const blockEdit = group.kind === 'line' ? undefined : removeCommentEdit(file, first.comment);
  const edits = group.kind === 'line' ? lineRunEdits(file, lines.slice(run.first, run.last + 1)) : blockEdit && [blockEdit];
  return { start: first.comment.start, end: last.comment.end, message, ...(edits && { fix: deleteFix(edits) }) };
}

/**
 * Deletes the lines of a run of line comments. A line that also holds another
 * comment before the run's own (the end of a Javadoc, `/* eslint-disable *\/`,
 * the `]]` of a Lua long comment) keeps it: only the line comment goes.
 * `undefined` when lines right below a next-line directive would go.
 */
function lineRunEdits(file: SourceFile, run: readonly CommentLine[]): OffsetEdit[] | undefined {
  const edits: (OffsetEdit | undefined)[] = [];
  let stretch: number | undefined;
  run.forEach((l, index) => {
    const lineStart = file.lineStart(l.line);
    // A line comment that ends at U+2028 / U+2029 / NEL can have more after it
    // on the same LF line (`// x = 1;<LS>// @ts-expect-error`): remove just it.
    const shared =
      file.text.slice(lineStart, l.comment.start).trim() !== '' ||
      (l.comment.kind === 'line' && file.text.slice(l.comment.end, file.lineEnd(l.line)).trim() !== '');
    if (!shared) {
      stretch ??= l.line;
    } else {
      if (stretch !== undefined) {
        edits.push(deleteCommentLinesEdit(file, stretch, l.line - 1));
        stretch = undefined;
      }
      edits.push({ start: blanksBefore(file, l.comment.start, lineStart), end: l.comment.end, newText: '' });
    }
    if (index === run.length - 1 && stretch !== undefined) {
      edits.push(deleteCommentLinesEdit(file, stretch, l.line));
    }
  });
  return edits.every((edit) => edit !== undefined) ? edits : undefined;
}

/** `offset` moved back over the spaces and tabs before it, but not before `lineStart`. */
function blanksBefore(file: SourceFile, offset: number, lineStart: number): number {
  let start = offset;
  while (start > lineStart && (file.text[start - 1] === ' ' || file.text[start - 1] === '\t')) {
    start--;
  }
  return start;
}

/** False when the run is only part of a block comment that also holds prose. */
function coversWholeComments({ lines, extents }: GroupContext, run: Run): boolean {
  return [lines[run.first].comment, lines[run.last].comment].every((comment) => {
    const extent = extents().get(comment);
    return extent === undefined || (extent.first >= run.first && extent.last <= run.last);
  });
}

/** For each comment, the first and last of its lines in `lines` that are not blank. */
function commentExtents(lines: readonly CommentLine[]): Map<CommentInfo, Run> {
  const extents = new Map<CommentInfo, Run>();
  lines.forEach((l, index) => {
    if (l.cls.kind === 'blank') {
      return;
    }
    const extent = extents.get(l.comment);
    if (extent) {
      extent.last = index;
    } else {
      extents.set(l.comment, { first: index, last: index });
    }
  });
  return extents;
}

function deleteFix(edits: Fix['edits']): Fix {
  return { title: t('Delete commented-out code'), safety: 'safe', edits };
}
