/**
 * `ai-artifact-comment` – comments that are leftovers of an LLM conversation
 * or code-generation session: chat phrases, elision placeholders, demo
 * disclaimers, step narration and edit markers. Doc comments are checked too.
 *
 * Removing chat phrases, narration, edit markers or custom phrases is a
 * `safe` fix. Placeholders, omissions and demo disclaimers mark code that is
 * missing or demo-only, so removing them is a `review` fix. Slop that shares
 * its comment with text worth keeping – another line, another sentence or a
 * describing clause on the same line – is reported without a fix.
 */
import { t } from '../core/i18n';
import { safeRegExp } from '../core/options';
import type { CommentGroup, CommentInfo, SourceFile } from '../core/source';
import type { Finding, Rule, ScanOptions } from '../core/types';
import {
  commentSegments,
  maskQuotedAndMarkup,
  normalizeTypography,
  proseWords,
  removeCommentSafely,
  removeQuotedAndMarkup,
  stripDecoration,
  type CommentSegment,
} from './commentText';

/** One comment line prepared for phrase matching. */
interface SlopLine {
  /** Lower-cased author prose: markup, quoted spans, decoration and a `Note:` prefix removed. */
  prose: string;
  /** Decoration-stripped text with original casing and quoted spans kept. */
  plain: string;
  /** The line is the only content of a comment that is not part of a larger comment block. */
  whole: boolean;
  trailing: boolean;
  /**
   * True when the code the comment sits next to (before it on its own line
   * when trailing, otherwise the line below) has `word` as a whole word, in
   * any case. Asked only for edit markers, and cached per line.
   */
  mentionedNearby: (word: string) => boolean;
}

interface PhraseCategory {
  message: () => string;
  matches: (line: SlopLine) => boolean;
  /** Addresses the reader of a template or example, where such instructions are intended. */
  instructional?: boolean;
  /**
   * Marks code that is missing, stubbed or not production-ready (placeholders,
   * omissions, demo disclaimers). Deleting the comment hides that gap, so its
   * fix is offered for review rather than as a safe fix.
   */
  marksGap?: boolean;
}

/** What one comment line was recognised as. */
interface Verdict {
  message: string;
  marksGap: boolean;
}

const LEFT_AS_IS = String.raw`(?:here|goes here|(?:remains?|stays?|is|are) (?:unchanged|the same|as[- ]is|intact)|unchanged)`;
const ELLIPSIS = String.raw`(?:\.{2,}|…)`;
const ELIDED_PART = String.raw`(?:code|file|implementation|function|functions|class|logic|component|method|methods|module|script|program|page|styles?|markup|template|body|content|imports|properties|fields|config(?:uration)?|setup|tests?|codebase|handlers?|routes?|cases)`;
const REAL_CONTEXT = String.raw`(?:application|app|project|scenario|implementation|system|environment|world|codebase|program|product|use[- ]case|setting|deployment|situation)s?`;
const MODAL = String.raw`(?:'d|'ll| would| should| might| may| could| need to| must| will| can| have to)`;
const NARRATION_VERB = String.raw`(?:create|define|declare|import|add|implement|initiali[sz]e|set up|setup|write|make|build|call|use|start|begin|move on|proceed|go ahead|return|loop|iterate|handle|update|render|display|print|instantiate|configure|validate|parse|calculate|compute|convert|extract|fetch|load|send|save|store|test|check|verify|run|get|break down|walk through|wrap|refactor|modify|install|register|connect|split|apply|finish|prepare)`;

const CONVERSATION: readonly RegExp[] = [
  /\bhere(?:'s| is| are) (?:the |your |an? )?(?:updated|modified|revised|fixed|complete|corrected|refactored|improved|full|final|optimi[sz]ed|rewritten|reworked|adjusted|cleaned[- ]up)(?: \w+)? (?:code|version|function|implementation|snippet|script|solution|method|class|component|controller|module|config(?:uration)?|stylesheet|styles|css|html|markup|template|query|schema|program)s?(?=\s*$|\s*[:.!,;(]|\s+(?:of|for|that|with|below|which|you|i)\b)/,
  /\b(?:i've|i have)(?: also| now| just)? (?:added|updated|modified|changed|fixed|removed|refactored|replaced|renamed|moved|implemented|introduced|rewritten|rewrote|adjusted|optimi[sz]ed|simplified|reorgani[sz]ed|extracted|included|made)\b/,
  /\bas an? (?:ai|ai language model|ai assistant|(?:large )?language model)(?:\s*,|\s+i\b)/,
  /\bas an ai language model\b/,
  /^(?:i )?hope (?:this|it) helps\b/,
  /^let me know if\b/,
  /\bthe changes you (?:requested|asked for|wanted|suggested|mentioned)\b/,
  /\bfeel free to (?:modify|adjust|change|customi[sz]e|tweak|extend|edit|replace|expand|update|rename)\b/,
  /^(?:certainly|sure|absolutely|of course|great question|sure thing)\s*!/,
  /^you can now (?:use|call|run|import|test|access)\b/,
  /^(?:make sure|be sure|don't forget|do not forget|remember) to (?:replace|install)\b/,
  /^(?:make sure|be sure|don't forget|do not forget|remember) to (?:update|add|set|change|insert|fill in|configure|adjust|modify)\b.*\byour\b/,
  /^this (?:should|will) (?:now )?(?:fix|solve|resolve|address) (?:the|your) (?:issue|problem|error|bug)\b/,
];

const PLACEHOLDER: readonly RegExp[] = [
  new RegExp(String.raw`${ELLIPSIS}\s*(?:the )?rest of (?:the |your |this |my )?${ELIDED_PART}\b`),
  new RegExp(String.raw`\brest of (?:the |your |this )?${ELIDED_PART} (?:remains?|stays?|is|are) (?:unchanged|the same|as[- ]is|as before|intact|identical)\b`),
  new RegExp(String.raw`^(?:the )?rest of (?:the |your |this )?${ELIDED_PART}\s*${ELLIPSIS}?$`),
  new RegExp(
    String.raw`^${ELLIPSIS}?\s*(?:the )?(?:existing|previous|other|remaining|original) ${ELIDED_PART} ${LEFT_AS_IS}\s*(?:${ELLIPSIS}|\.)?$`,
  ),
  /\b(?:add|insert|put|implement|write|place|enter) your (?:own |actual |custom |additional |real )?(?:code|logic|implementation|business logic|custom logic|functionality|handling|stuff|styles?|markup|content|tests?|config(?:uration)?)(?: \w+)? here\b/,
  /\byour (?:own )?(?:code|logic|implementation) (?:goes )?here\b/,
  /\b(?:code|implementation|logic|business logic) goes here\b/,
];

/** Leading-ellipsis elisions such as `... existing code ...`; limited to short lines. */
const ELIDED_LEAD = new RegExp(String.raw`^${ELLIPSIS}\s*(?:the )?(?:existing|other|more|previous|remaining|additional|original)\b[^.…]{0,50}${ELLIPSIS}?$`);
const MAX_ELIDED_LEAD_WORDS = 6;

/**
 * Only on a line of their own: beside code (`return  # unchanged`) they
 * describe what the code does, and longer dot runs are separators.
 */
const PLACEHOLDER_STANDALONE: readonly RegExp[] = [
  /^(?:unchanged|same as before|(?:remains?|stays?) unchanged)\s*[.!]?$/,
  /^(?:existing|previous|original|other) code$/,
  /^(?:\.{3}|…)$/,
];

const DISCLAIMER: readonly RegExp[] = [
  new RegExp(String.raw`^in a real(?:[- ]world| production| life)? ${REAL_CONTEXT}\b(?:\s*,|\s+(?:you|we|one|this|it|they|i)\b)`),
  new RegExp(String.raw`\bin a real(?:[- ]world| production)? ${REAL_CONTEXT},?\s+(?:you|we|one|this|it|i)${MODAL}\b`),
  new RegExp(
    String.raw`\bin (?:a )?production(?: environments?| code| systems?| apps?| applications?| settings?| scenarios?| deployments?| use)?,?\s+(?:you|we|one|this|it)${MODAL}\b`,
  ),
  new RegExp(String.raw`\bfor (?:a )?production(?: use| code| environments?| systems?| apps?| applications?| deployments?)?,\s*(?:you|we|one)${MODAL}\b`),
  /\bfor (?:demonstration|demo|illustration|illustrative|example|educational|teaching|tutorial) purposes?\b/,
  /\bthis is (?:just |only |merely |purely )?an? (?:very )?(?:simplified|basic|simple|placeholder|mock|dummy|naive|toy|minimal|rudimentary|sample|fake|demo) (?:example|version|demo|illustration)\b/,
  /\bthis is (?:just |only |merely |purely )?an? (?:very )?(?:simplified|placeholder|toy|rudimentary|dummy) (?:implementation|approach|solution|logic|stub)\b/,
  /^(?:a )?(?:simplified|placeholder|dummy) (?:implementation|logic|version)\b/,
  /\bjust a placeholder\b(?! for (?!now\b))/,
  /\breplace\b.{0,40}?\bwith your\b/,
  /^replace (?:this |these |it |them |me )?with (?:the |an? )?(?:actual|real)\b/,
  /\byour (?:actual|real|own) (?:api[ _-]?key|token|secret|password|credentials|endpoint|url|database url|connection string|key)\b/,
  /\bfor (?:the sake of )?simplicity(?:'s sake)?,?\s+(?:we'll|we will|we're going to|i'll|i will|i'm going to|let's|we use|i use|we hard-?code|i hard-?code|this example|in this example)\b/,
  /\bnot (?:meant|intended|suitable|ready|recommended) for production(?: use)?\b/,
  /\bnot production[- ]ready\b/,
];

/**
 * Only in a single-line comment: inside a longer explanation or API docs these
 * describe data, deliberate omissions or options for the reader.
 */
const DISCLAIMER_WHOLE: readonly RegExp[] = [
  /\b(?:omitted|skipped|left out|elided|excluded|removed|truncated|abbreviated|shortened) for (?:brevity|simplicity|clarity|space|readability)\b/,
  /^you(?:'d| would| might| may| will| could) (?:probably |likely |also |eventually )?want to (?:add|handle|use|replace|implement|validate|store|check|consider|log|persist|cache|sanitize|secure|move|extend|wrap)\b/,
];

/**
 * Tutorial voice ("Let's …", "Next, we'll …"). Numbered "Step 3:" headings are
 * not included: they structure real algorithms (RFC procedures, layout passes).
 */
const STEP_NARRATION: readonly RegExp[] = [
  new RegExp(String.raw`^(?:(?:now|first|next|finally|lastly),?\s+)?(?:let's|let us) ${NARRATION_VERB}\b`),
  new RegExp(
    String.raw`^(?:now|first|next|finally|lastly),?\s+(?:we|i)(?:'ll|'re going to|'m going to| will| need to| have to| are going to| am going to| can now| ${NARRATION_VERB})\b`,
  ),
];

const EDIT_ARROW =
  /(?:<-+|←|⬅)\s*(?:added|changed|fixed|new|updated|modified|add(?:ed)? this|change(?:d)? this|this (?:line|is new|changed)|new line|key (?:change|fix)|important(?: change)?|fix(?:ed)? here|changed here)\b/;

/** Only in a single-line comment: inside a longer explanation they recount the code's history. */
const EDIT_NARRATION: readonly RegExp[] = [
  /^(?:i've |i have |we've |we have )?(?:added|updated|changed|modified|fixed)\s+(?:this(?: line| code| block| check| part| section| function| method)?|the following(?: lines?| code)?)(?=\s*$|\s*[:,!.\-–—(]|\s+(?:to|so|for|because|since|as|in order)\b)/,
  /\b(?:this|the following) (?:line|lines|code|block|section|function|method|check) (?:was|has been|were|have been) (?:added|changed|modified|updated|fixed|introduced|inserted|rewritten)\b/,
];

const CAPITAL_EDIT_MARKER = /^(?:NEW|ADDED|CHANGED|UPDATED|MODIFIED|FIXED|REMOVED|DELETED)\s*[:!]/;
const LABELLED_EDIT_MARKER = /^(added|changed|removed|deleted)\s*:\s*\S/;
const BARE_EDIT_MARKER = /^(added|new|changed|updated|modified|fixed|removed)( (?:line|lines|code|this|here))?\s*(!*)$/;
/** "new line(s)" is far more often the line-feed character than an edit marker. */
const NEW_LINE = /^new lines?\b/;
/** Bare words that are edit markers even on their own line; the others double as section labels or CSS values. */
const STANDALONE_EDIT_WORDS: ReadonlySet<string> = new Set(['added', 'changed', 'modified']);

const NOTE_PREFIX = /^(?:note|nb|n\.b\.|important|hint|tip|ps|p\.s\.|fyi)\s*[:\-–—]\s*/;

/** Narration that gives a reason is an explanation, not a tutorial step. */
const RATIONALE =
  /\b(?:because|since|so that|so we|in case|otherwise|to avoid|to prevent|make sure|ensure|unless|instead|in order to|which|though|although|however|but|only|while|by default|etc|e\.g|i\.e)\b/;
/** Quotes, brackets or identifiers (`__new__`, `python.h`, `redirectUrl`): the narration explains specific code. */
const CODE_REFERENCE = /["`()[\]{}]|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])|\w[._]\w|\p{Ll}\p{Lu}/u;
const MAX_NARRATION_WORDS = 12;

/**
 * Where a comment line splits into sentences: `!`, `?`, `;` or a `.` that is
 * not part of an ellipsis or an abbreviation (`e.g.`, `etc.`), before a space
 * or the end; or a nested comment marker (`@typedef {X} Y // … rest of …`).
 */
const SENTENCE_BREAK = /[!?;](?=\s|$)|(?<![.\s])(?<!(?:^|[\s(.])\p{L})(?<!\b(?:etc|vs|cf|incl|approx|al))\.(?=\s|$)|\s(?:\/\/|#)(?=\s)/gu;
/** Where a sentence splits into clauses: `,` or `:` before a space, a dash, or the space before an ellipsis. */
const CLAUSE_BREAK = /[,:](?=\s)|\s[-–—]{1,2}(?=\s)|[–—]|\s(?=\.{2,}|…)/gu;
/** A clause starting like this explains the code (`I've added a guard, which clamps to zero`). */
const EXPLANATION_START = /^(?:which|that|so|because|since|while|whereas|where|when|but|otherwise|unless|except|though|although)\b/i;
/** Words that carry no meaning of their own next to a chat phrase ("Sure, …", "Note: …", "TODO: …"). */
const FILLER_WORDS: ReadonlySet<string> = new Set(
  (
    'sure ok okay certainly absolutely alright great yes yep well so and also now then first next finally lastly here there done ' +
    'perfect cool nice thanks thank you go of course oh hey hi hello right note nb important fyi tip hint ps todo fixme xxx hack'
  ).split(' '),
);

/** Only filler words, or no words at all. */
function isFiller(text: string): boolean {
  return proseWords(text).every((word) => FILLER_WORDS.has(word));
}

/**
 * The sentences of `text`, split where {@link SENTENCE_BREAK} matches in
 * `masked`, its same-length copy with quotes and markup blanked out. Sentence
 * ends stay with their sentence; a nested comment marker is dropped.
 */
function sentencesOf(text: string, masked: string): string[] {
  const sentences: string[] = [];
  let from = 0;
  for (const m of masked.matchAll(SENTENCE_BREAK)) {
    const marker = /^\s/.test(m[0]);
    sentences.push(text.slice(from, marker ? m.index : m.index + m[0].length));
    from = m.index + m[0].length;
  }
  sentences.push(text.slice(from));
  return sentences.map((s) => s.trim()).filter((s) => s !== '');
}

function anyMatch(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

function isEditMarker(line: SlopLine): boolean {
  if (EDIT_ARROW.test(line.prose) || CAPITAL_EDIT_MARKER.test(line.plain) || (line.whole && anyMatch(EDIT_NARRATION, line.prose))) {
    return true;
  }
  const labelled = LABELLED_EDIT_MARKER.exec(line.prose);
  if (labelled) {
    return !line.mentionedNearby(labelled[1]);
  }
  const bare = line.whole && !NEW_LINE.test(line.prose) ? BARE_EDIT_MARKER.exec(line.prose) : null;
  if (!bare || line.mentionedNearby(bare[1])) {
    return false;
  }
  const qualified = bare[2] !== undefined || bare[3].length > 0;
  return line.trailing || qualified || STANDALONE_EDIT_WORDS.has(bare[1]);
}

function isPlaceholder(line: SlopLine): boolean {
  if (anyMatch(PLACEHOLDER, line.prose)) {
    return true;
  }
  if (ELIDED_LEAD.test(line.prose) && line.prose.split(' ').length <= MAX_ELIDED_LEAD_WORDS) {
    return true;
  }
  return line.whole && !line.trailing && anyMatch(PLACEHOLDER_STANDALONE, line.prose);
}

function isDisclaimer(line: SlopLine): boolean {
  return anyMatch(DISCLAIMER, line.prose) || (line.whole && anyMatch(DISCLAIMER_WHOLE, line.prose));
}

/**
 * Tutorial-style narration is a short, single-line heading above code. Prose
 * that starts with "First we …" inside a longer comment, beside code, or
 * about specific identifiers is a genuine explanation, so it is left alone.
 */
function isStepNarration(line: SlopLine): boolean {
  return (
    line.whole &&
    !line.trailing &&
    line.prose.split(' ').length <= MAX_NARRATION_WORDS &&
    !RATIONALE.test(line.prose) &&
    !CODE_REFERENCE.test(line.plain) &&
    anyMatch(STEP_NARRATION, line.prose)
  );
}

const CATEGORIES: readonly PhraseCategory[] = [
  { message: () => t('AI conversation leftover in comment'), matches: (line) => anyMatch(CONVERSATION, line.prose) },
  { message: () => t('Placeholder comment left by code generation'), matches: isPlaceholder, instructional: true, marksGap: true },
  {
    message: () => t('Demo disclaimer – make the code production-ready or track the gap in an issue'),
    matches: isDisclaimer,
    instructional: true,
    marksGap: true,
  },
  { message: () => t('Step-by-step narration comment'), matches: isStepNarration },
  { message: () => t('Edit-marker comment – this belongs in the commit message'), matches: isEditMarker },
];

interface CustomPhrase {
  source: string;
  pattern: RegExp;
}

function compileCustomPhrases(sources: readonly string[]): CustomPhrase[] {
  const compiled: CustomPhrase[] = [];
  for (const source of sources) {
    const pattern = safeRegExp(source, 'i');
    if (pattern) {
      compiled.push({ source, pattern });
    }
  }
  return compiled;
}

/** The verdict for a slop line; built-in categories win over custom phrases. */
function classify(line: SlopLine, custom: readonly CustomPhrase[], example: boolean): Verdict | undefined {
  const category = CATEGORIES.find((c) => !(example && c.instructional) && c.matches(line));
  if (category) {
    return { message: category.message(), marksGap: category.marksGap === true };
  }
  const phrase = custom.find((c) => c.pattern.test(line.plain));
  return phrase ? { message: t('Matches a custom slop phrase: "{0}"', phrase.source), marksGap: false } : undefined;
}

/**
 * Example, sample, demo and template files (`config.example.js`,
 * `examples/basic/app.js`) legitimately tell their reader to "replace this
 * with your API key" or that "a real application would …".
 */
const EXAMPLE_FILE =
  /(?:^|[\\/])(?:examples?|samples?|demos?|tutorials?|starters?|scaffold(?:s|ing)?|boilerplates?|skeletons?)[\\/]|(?:^|[\\/._-])(?:example|sample|demo|template|tmpl|skeleton|starter|boilerplate|scaffold)s?[._-][^\\/]*$/i;

function plainText(raw: string): string {
  return stripDecoration(normalizeTypography(raw)).trim();
}

function toSlopLine(plain: string, context: Omit<SlopLine, 'prose' | 'plain'>): SlopLine {
  const prose = removeQuotedAndMarkup(plain).toLowerCase().replace(NOTE_PREFIX, '');
  return { ...context, plain, prose };
}

function continuesSentence(before: string, after: string): boolean {
  return before.length > 0 && !/[.!?:;]$/.test(before) && /^\p{Ll}/u.test(after);
}

function isMeaningful(segment: CommentSegment): boolean {
  return /[\p{L}\p{N}]|\.\.|…/u.test(segment.text);
}

/** Per-file state shared by all comments of one `check` call. */
class Analysis {
  private readonly groupOf = new Map<number, CommentGroup>();
  /** Position of each grouped comment within its group. */
  private readonly positionOf = new Map<number, number>();
  /** `isSlop` per comment index: every comment is asked about by both of its neighbours. */
  private readonly slopCache = new Map<number, boolean>();
  private readonly custom: readonly CustomPhrase[];
  private readonly example: boolean;
  /** Offset of the first whole-word occurrence of a word on a line of `noComments` (-1 for none), keyed `line:word`. */
  private readonly firstMentionCache = new Map<string, number>();

  constructor(
    private readonly file: SourceFile,
    options: ScanOptions,
  ) {
    for (const group of file.commentGroups) {
      group.comments.forEach((comment, position) => {
        this.groupOf.set(comment.index, group);
        this.positionOf.set(comment.index, position);
      });
    }
    this.custom = compileCustomPhrases(options.customPhrases);
    this.example = EXAMPLE_FILE.test(file.fileName ?? '');
  }

  check(comment: CommentInfo): Finding | undefined {
    const segments = commentSegments(this.file, comment).filter(isMeaningful);
    if (segments.length === 0) {
      return undefined;
    }
    const lines = this.slopLines(comment, segments);
    const verdicts = lines.map((line) => classify(line, this.custom, this.example));
    const first = verdicts.findIndex((v) => v !== undefined);
    const verdict = verdicts[first];
    if (verdict === undefined) {
      return undefined;
    }
    if (verdicts.includes(undefined)) {
      return { start: segments[first].start, end: segments[first].end, message: verdict.message };
    }
    const finding: Finding = { start: comment.start, end: comment.end, message: verdict.message };
    const keepsText = lines.some((line) => this.sharesLineWithText(line)) || this.isSentenceFragment(comment);
    const edit = keepsText ? undefined : removeCommentSafely(this.file, comment);
    if (edit) {
      const safety = verdicts.some((v) => v?.marksGap) ? 'review' : 'safe';
      finding.fix = { title: t('Remove AI artifact comment'), safety, edits: [edit] };
    }
    return finding;
  }

  private slopLines(comment: CommentInfo, segments: readonly CommentSegment[]): SlopLine[] {
    const context = {
      whole: segments.length === 1 && !this.siblingLineComments(comment),
      trailing: comment.trailing,
      mentionedNearby: (word: string) => this.mentionedNearby(comment, word),
    };
    return segments.map((segment) => toSlopLine(plainText(segment.text), context));
  }

  /**
   * True when the code next to `comment` has `word` as a whole word, in any
   * case: before the comment on its line when it is trailing, otherwise on the
   * line below. Each line is searched at most once per word, so many comments
   * on one long line stay linear.
   */
  private mentionedNearby(comment: CommentInfo, word: string): boolean {
    if (comment.trailing) {
      const first = this.firstMention(comment.startLine, word);
      return first !== -1 && first < comment.start; // comments are blank in `noComments`, so a match before one ends before it
    }
    const next = comment.endLine + 1;
    return next < this.file.lineCount && this.firstMention(next, word) !== -1;
  }

  private firstMention(line: number, word: string): number {
    const key = `${line}:${word}`;
    let first = this.firstMentionCache.get(key);
    if (first === undefined) {
      const match = new RegExp(`(?<![\\p{L}\\p{N}_$])${word}(?![\\p{L}\\p{N}_$])`, 'iu').exec(this.file.noCommentsLineText(line));
      first = match ? this.file.lineStart(line) + match.index : -1;
      this.firstMentionCache.set(key, first);
    }
    return first;
  }

  private isSlopText(text: string, context: SlopLine): boolean {
    return classify(toSlopLine(text, context), this.custom, this.example) !== undefined;
  }

  /**
   * True when a slop line also carries text worth keeping, so deleting the
   * comment would lose it: a sentence that is not slop (`Retries three times.
   * I've added back-off.`, `Rejects expired tokens; here's the updated
   * function`, `@typedef {X} Y // ... rest of the code ...`), a clause
   * before a slop clause (`clamp to zero first, I've added a guard`), or an
   * explaining clause after one (`I've added a guard, which clamps to zero`).
   * Otherwise a sentence that starts as slop is slop to its end (`As an AI
   * language model, I cannot run this code`); filler such as `Sure,` or
   * `TODO:` does not count as text.
   */
  private sharesLineWithText(line: SlopLine): boolean {
    const masked = maskQuotedAndMarkup(line.plain);
    const sentences = sentencesOf(line.plain, masked);
    return sentences.some((sentence) => {
      if (isFiller(sentence)) {
        return false;
      }
      if (sentences.length > 1 && !this.isSlopText(sentence, line)) {
        return true;
      }
      for (const m of maskQuotedAndMarkup(sentence).matchAll(CLAUSE_BREAK)) {
        const before = sentence.slice(0, m.index + m[0].length).trim();
        const after = sentence.slice(m.index + m[0].length).trim();
        if (after === '' || isFiller(after)) {
          continue;
        }
        const explains = EXPLANATION_START.test(after) && !this.isSlopText(after, line);
        if (explains || (!isFiller(before) && this.isSlopText(after, line) && !this.isSlopText(before, line))) {
          return true;
        }
      }
      return false;
    });
  }

  /** The comments of a multi-line run of line comments that `comment` belongs to. */
  private siblingLineComments(comment: CommentInfo): readonly CommentInfo[] | undefined {
    const group = this.groupOf.get(comment.index);
    return comment.kind === 'line' && group && group.comments.length > 1 ? group.comments : undefined;
  }

  /**
   * True when a line comment continues a sentence of a neighbouring, non-slop
   * line comment – removing it alone would leave a dangling half sentence.
   */
  private isSentenceFragment(comment: CommentInfo): boolean {
    const siblings = this.siblingLineComments(comment);
    if (!siblings) {
      return false;
    }
    const position = this.positionOf.get(comment.index) ?? siblings.indexOf(comment);
    const own = plainText(comment.content);
    const previous = siblings[position - 1];
    const next = siblings[position + 1];
    if (previous && !this.isSlop(previous) && continuesSentence(plainText(previous.content), own)) {
      return true;
    }
    return next !== undefined && !this.isSlop(next) && continuesSentence(own, plainText(next.content));
  }

  private isSlop(comment: CommentInfo): boolean {
    let slop = this.slopCache.get(comment.index);
    if (slop === undefined) {
      const segments = commentSegments(this.file, comment).filter(isMeaningful);
      slop = this.slopLines(comment, segments).some((line) => classify(line, this.custom, this.example) !== undefined);
      this.slopCache.set(comment.index, slop);
    }
    return slop;
  }
}

/** Flags comments left over from an LLM chat or generation session (see module docs). */
export const aiArtifactCommentRule: Rule = {
  id: 'ai-artifact-comment',
  languages: 'all',
  check(file, options) {
    const analysis = new Analysis(file, options);
    const findings: Finding[] = [];
    for (const comment of file.comments) {
      if (comment.directive || comment.license) {
        continue;
      }
      const finding = analysis.check(comment);
      if (finding) {
        findings.push(finding);
      }
    }
    return findings;
  },
};
