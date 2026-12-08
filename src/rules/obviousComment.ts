/**
 * `obvious-comment` – comments that merely restate the code:
 *
 *  - dictionary phrases such as `// Increment counter` or `// Constructor`,
 *    reported only when the adjacent code really is what the phrase names;
 *  - short comments whose words are (almost) all found in the code line they
 *    annotate, e.g. `// Check if user is admin` above `if (user.isAdmin)`.
 *
 * Anything that looks like an explanation (a reason, a warning, a question, a
 * reference, a qualifier) is left alone: missing an obvious comment is cheap,
 * deleting a useful one is not.
 */
import { t } from '../core/i18n';
import { isJsLike, isStyleSheet } from '../core/languages';
import type { CommentGroup, SourceFile } from '../core/source';
import type { CanonicalLanguage, Finding, Fix, Rule, ScanOptions } from '../core/types';
import { codeTokens, identifierFragments, normalizeTypography, proseWords, removeCommentSafely, stem, stripDecoration } from './commentText';

const LANGUAGES: readonly CanonicalLanguage[] = ['typescript', 'javascript', 'python', 'csharp', 'java', 'lua', 'css', 'scss', 'less'];

const MAX_LINES = 2;
const MAX_WORDS = 8;
const MAX_RESTATING_WORDS = 6;
/** Trailing comments that start further right are not checked: real code rarely has them, and the check reads the whole line. */
const MAX_TRAILING_COLUMN = 400;
const MIN_COVERAGE = 0.75;
const MAX_EXCERPT = 40;

const EXPLANATION_MARKER = new RegExp(
  [
    String.raw`\b(?:because|since|so that|so we|so it|so the|otherwise|workaround|work around|hacks?|hacky|note|nb|important|warning|warn|careful|caution|why|ensures?|avoids?|prevents?|see|todo|fixme|xxx|bug|unless|except|instead|intentional(?:ly)?|deliberate(?:ly)?|assumes?|assuming|requires?|required|must|never|only|not|cannot|legacy|deprecated|compat|compatibility|temporary|temporarily|for now|fallback|in case|due to|rfc|e\.g|i\.e|etc)\b`,
    String.raw`\b(?:explicitly|implicitly|manually|lazily|eagerly|recursively|safely|directly|already|still|again|anyway|actually|completely|as needed|if needed|if necessary|when needed)\b`,
    String.raw`n't\b`,
    String.raw`https?:`,
    String.raw`#\d`,
    String.raw`@\w`,
    String.raw`[?!(]`,
    // a label with a value or definition: "Block size: 4", "dow: day of week", "SE_OBJECT_TYPE - securable objects"
    String.raw`\w:\s+\S|\S\s+(?:[-–—]|--)\s+\S`,
    // a sentence continued in the next comment
    String.raw`\.\.\.|…`,
    // a numbered step or table row: "9. Set signal …" (spec algorithms), "12 - File time" (format offsets)
    String.raw`^\(?(?:\d+(?:\.\d+)*|[a-z])[.)]\s|^\d+\s*[-–—]\s`,
    // specification prose ("Let referrerSource be request's referrer.")
    String.raw`^let \S+ be\b`,
  ].join('|'),
);

/**
 * Comments containing code syntax or quoted values either reference code to
 * explain it (`// loc.column is zero-indexed`) or are commented-out code,
 * which `commented-out-code` handles.
 */
const CODE_LIKE =
  /[;{}`]|=>|->|::|\w\.\w|\w[([]|\w=\S|\*\*\w|\w\s*[<>]=?\s*\w|(?:^|\s)--\w|(?:^|\s)(?:[=!]?==?|\+=|-=)(?:\s|$)|"[^"]+"|(?<![\p{L}\p{N}])'[^']+'(?![\p{L}\p{N}])/u;

/** Identifier-shaped words (`EMPTY_CONFIGURATION`, `redirectUrl`): a comment naming one the code lacks explains something else. */
const IDENTIFIER_WORD = /[\p{L}_$][\p{L}\p{N}_$]*/gu;
const IDENTIFIER_SHAPE = /\p{L}_|_\p{L}|\p{Ll}\p{Lu}/u;

/**
 * Banner decoration (`# ---- ok button ----`, `### groups ###`), markers
 * (`#--! DEBUG`), list bullets and table rows laid out with runs of spaces
 * (`// crc-32        4 bytes`).
 */
const BANNER = /^[-=#*~_+!|/\\<>]{2,}|[-=#*~_+!|/\\<>]{2,}$|^[-*+•·]\s|\S[ \t]{3,}\S/;

/** Conventional test-phase markers (Arrange / Act / Assert, Given / When / Then). */
const TEST_PHASE = /^(?:arrange|act|assert|given|when|then|setup|set up|teardown|exercise|verify|expect)$/i;

/** Columns of trailing comments padded this much (or with a tab) were aligned on purpose. */
const MIN_ALIGNMENT_PADDING = 3;

/** Trailing comments on this many consecutive lines annotate a series. */
const MIN_COLUMN_LINES = 3;

/** A statement of fact ("i is zero-indexed") explains; only conditions ("check if x is set") may restate. */
const COPULA = /\b(?:is|are|was|were|has been|have been|(?:it|that|this|there|here|what)'s)\b/;
const CONDITIONAL_COPULA = /\b(?:if|whether|when|while)\b[^.,;]*?\b(?:is|are|was|were)\b/;

const ASSIGNMENT = String.raw`(?<![=!<>+\-*/%&|^?:])=(?![=>])`;
const VARIABLE_DECLARATION = String.raw`^\s*(?:(?:export|public|private|protected|internal|static|readonly|final|const|let|var|local|val|dim)\b|[A-Za-z_$][\w$.]*\s*(?::[^=]+)?${ASSIGNMENT}|(?:[\w<>[\],.?]+\s+)+[A-Za-z_$][\w$]*\s*[;=])`;

/** What the code next to a dictionary phrase must look like for the phrase to be obvious. */
const CODE_SHAPE = {
  increment: /\+\+|\+=|\+\s*1\b/,
  decrement: /--|-=|-\s*1\b/,
  return: /\b(?:return|yield)\b/,
  function: new RegExp(
    String.raw`\b(?:function|def|func|fn)\b|=>|^\s*(?:(?:public|private|protected|internal|static|async|override|virtual|abstract|final|export|default)\s+)+[\w<>[\],.?\s]*\(|^\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*\([^()]*\)\s*(?::[^{]*)?\{`,
  ),
  classConstructor:
    /\bconstructor\s*\(|\b__init__\b|\bfunction\s+[A-Z]|\b(?:public|private|protected|internal)\s+[A-Z][\w$]*\s*\(|^\s*[A-Z][\w$]*\s*\([^()]*\)\s*(?:\{|:|$)|\bfunction\s+[\w.]*[.:]new\s*\(/,
  accessor:
    /\b(?:get|set)\s+[\w$#]+\s*\(|\b(?:get|set)[A-Z_][\w$]*\s*\(|\{\s*(?:get|set)\b|^\s*(?:get|set)\s*[{;=]|@property\b|\.setter\b|\bdef\s+(?:get|set)_/,
  import: /^\s*(?:import\b|from\s+[\w.]+\s+import\b|using\s+(?:static\s+)?[\w.]+\s*;|#include\b|(?:(?:const|let|var|local)\s+[^=]+=\s*)?require\s*\()/,
  export: /^\s*export\b|\bmodule\.exports\b|^\s*exports\.[\w$]+\s*=/,
  variable: new RegExp(VARIABLE_DECLARATION),
  constant: new RegExp(String.raw`\b(?:const|final|readonly)\b|^\s*(?:export\s+)?(?:local\s+)?[A-Z][A-Z0-9_]*\s*(?::[^=]+)?${ASSIGNMENT}`),
  property: new RegExp(String.raw`${VARIABLE_DECLARATION}|^\s*[\w$#]+\??\s*:|\{\s*get\b`),
  type: /\b(?:class|interface|type|enum|struct|record)\b/,
  class: /\bclass\b/,
  main: /\bmain\b|__main__/,
  loop: /\b(?:for|foreach|while|do|repeat)\b|\.\s*(?:forEach|map|each|every|some|filter|reduce)\s*\(|\bi?pairs\s*\(/,
  call: /[\w$)\]]\s*\(/,
  instance: /\bnew\b|\.new\b|\b[A-Z][\w$]*\s*\(|\bcreate\w*\s*\(|\{/,
  assignment: new RegExp(String.raw`${ASSIGNMENT}|\bset\w*\s*\(|\.\s*put\s*\(`, 'i'),
  initialization: new RegExp(String.raw`${ASSIGNMENT}|\binit\w*\s*\(|\buse(?:State|Ref|Reducer)\b`),
  output: /\b(?:console\s*\.\s*\w+|print(?:ln|f)?|puts|echo|alert|System\s*\.\s*(?:out|err)|Console\s*\.\s*Write\w*|Debug\s*\.\s*Log\w*|log(?:ger|ging)?\s*\.\s*\w+|io\s*\.\s*write)\b/,
  addition: /\+/,
  stateUpdate: new RegExp(String.raw`${ASSIGNMENT}|\bset[A-Z]\w*\s*\(|\bupdate\w*\s*\(|\bdispatch\s*\(`),
  save: /\b(?:save|commit|write|flush|persist|store|submit)\w*\s*\(/i,
  openClose: /\b(?:open|close|dispose|disconnect|release|shutdown|destroy)\w*\s*\(|\bwith\s+open\b|\busing\s*\(/i,
  declaration: /[\w-]+\s*:/,
} as const;

/** The head of a class, function or method declaration. */
const BLOCK_DECLARATION = new RegExp(
  [
    String.raw`^\s*(?:(?:export|default|public|private|protected|internal|static|async|abstract|final|override|virtual|sealed|partial|local)\s+)*(?:class|interface|struct|enum|record|trait|function|def|func|fn)\b`,
    String.raw`^\s*(?:(?:public|private|protected|internal|static|async|abstract|final|override|virtual|sealed|synchronized)\s+)*(?:[\w<>[\],.?]+\s+)?(?!(?:if|for|foreach|while|switch|catch|with|using|lock|return|await)\b)[A-Za-z_$][\w$]*\s*\([^()]*\)[^;=]*\{\s*$`,
  ].join('|'),
);

/**
 * A declaration whose leading comment acts as its documentation: block
 * declarations, method signatures that continue on the next line, and
 * functions assigned to a variable.
 */
const DOCUMENTED_DECLARATION = new RegExp(
  [
    BLOCK_DECLARATION.source,
    String.raw`^\s*(?:(?:public|private|protected|internal|static|abstract|final|override|virtual|sealed|synchronized|async|extern|unsafe|native)\s+)+(?:[\w<>[\],.?]+\s+)?[A-Za-z_$][\w$]*\s*\(`,
    String.raw`^\s*(?:export\s+)?(?:const|let|var|local)\s+[\w$.]+\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)`,
  ].join('|'),
);

/** A line that only closes blocks: `}`, `});`, `end`, `fi` … */
const CLOSING_LINE = /^\s*(?:[}\])]+[;,)]*|end\b[),;]*|endif|endfor|endwhile|wend|fi|done|esac)\s*$/i;

interface TrivialPhrase {
  /** Whole-comment pattern, matched against the normalised lower-case text. */
  pattern: RegExp;
  /** Shape of the adjacent code; `'closing'` means the comment marks the end of a block. */
  code: RegExp | 'closing';
}

function phrase(source: string, code: RegExp | 'closing'): TrivialPhrase {
  return { pattern: new RegExp(`^(?:${source})$`), code };
}

const COUNTER = '(?:the )?(?:counter|count|index|idx|i|j|k|loop counter|iterator|loop variable)(?: by (?:one|1))?';

const CODE_PHRASES: readonly TrivialPhrase[] = [
  phrase(`(?:increment|increase) ${COUNTER}`, CODE_SHAPE.increment),
  phrase(`(?:decrement|decrease) ${COUNTER}`, CODE_SHAPE.decrement),
  phrase('return (?:the )?(?:result|results|value|response|data|output|true|false|null|none|nil|it)', CODE_SHAPE.return),
  phrase('(?:a )?helper (?:function|method)s?', CODE_SHAPE.function),
  phrase('(?:the )?(?:default |empty |parameterless |class |no-arg )?constructor', CODE_SHAPE.classConstructor),
  phrase('(?:the )?(?:getters?(?: (?:and )?setters?)?|setters?)', CODE_SHAPE.accessor),
  phrase('imports?(?: (?:the )?(?:necessary|required|needed|all))?(?: (?:modules|libraries|packages|dependencies|libs))?', CODE_SHAPE.import),
  phrase('initiali[sz]e (?:the )?(?:variables?|state|array|list|counter|values?|map|dictionary|object|properties|fields)', CODE_SHAPE.initialization),
  phrase('define (?:the )?(?:function|methods?)', CODE_SHAPE.function),
  phrase('define (?:the )?(?:class|interface|types?|enum|struct)', CODE_SHAPE.type),
  phrase('define (?:the )?(?:variables?|constants?|properties)', CODE_SHAPE.variable),
  phrase('(?:the )?main (?:function|method|entry point|entrypoint|program)', CODE_SHAPE.main),
  phrase(
    '(?:loop|iterate) (?:through|over) (?:the |all |each )?(?:array|list|items|elements|results|values|keys|data|entries|rows|objects|collection)',
    CODE_SHAPE.loop,
  ),
  phrase('call (?:the )?(?:function|method)', CODE_SHAPE.call),
  phrase('create (?:a )?new (?:instance|object)', CODE_SHAPE.instance),
  phrase('set (?:the )?value', CODE_SHAPE.assignment),
  phrase('(?:print|log|output|display) (?:the )?(?:result|results|output|value|values|message)', CODE_SHAPE.output),
  phrase('end (?:of )?(?:the )?(?:function|loop|if|class|for|while|method|block|switch|try|module|namespace|struct|constructor|component)', 'closing'),
  phrase('add (?:two|the|2) numbers', CODE_SHAPE.addition),
  phrase('update (?:the )?state', CODE_SHAPE.stateUpdate),
  phrase('save (?:the )?changes', CODE_SHAPE.save),
  phrase('(?:open|close) (?:the )?(?:file|connection|stream|socket)', CODE_SHAPE.openClose),
];

/** Bare section headings; conventional navigation aids in stylesheets, so only used for code. */
const SECTION_HEADINGS: readonly TrivialPhrase[] = [
  phrase('exports', CODE_SHAPE.export),
  phrase('(?:global |member |instance |class |private |public |local )?(?:variables|fields)', CODE_SHAPE.variable),
  phrase('constants', CODE_SHAPE.constant),
  phrase('(?:public |private |helper |utility |static )?(?:functions|methods)|function definitions?', CODE_SHAPE.function),
  phrase('properties', CODE_SHAPE.property),
  phrase('class definition', CODE_SHAPE.class),
];

const STYLE_PHRASES: readonly TrivialPhrase[] = [
  phrase(
    '(?:set|change|add|remove) (?:the )?(?:text |font |background |border )?(?:color|colour|background|background color|font size|font weight|font family|margin|padding|border|width|height)',
    CODE_SHAPE.declaration,
  ),
  phrase('end (?:of )?(?:the )?(?:media query|block|rule|section)', 'closing'),
];

const CODE_DICTIONARY: readonly TrivialPhrase[] = [...CODE_PHRASES, ...SECTION_HEADINGS];
const STYLE_DICTIONARY: readonly TrivialPhrase[] = [...CODE_PHRASES, ...STYLE_PHRASES];

const STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'a', 'an', 'to', 'of', 'for', 'and', 'or', 'this', 'that', 'these', 'those', 'it', 'its', 'is', 'are', 'was',
  'be', 'we', 'our', 'with', 'in', 'on', 'from', 'into', 'by', 'as', 'at', 'then', 'now', 'here', 'all', 'each',
  'some', 'value', 'values', 'variable', 'variables', 'given', 'current',
]);

const NUMBER_WORDS: ReadonlyMap<string, string> = new Map([
  ['zero', '0'], ['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'], ['five', '5'], ['ten', '10'],
]);

/** Words a reader uses to describe an operator or keyword found in the code line. */
const SYNTAX_SYNONYMS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\+\+|\+=/, ['increment', 'increase', 'add', 'bump']],
  [/--|-=/, ['decrement', 'decrease', 'subtract', 'reduce']],
  [new RegExp(ASSIGNMENT), ['set', 'assign', 'store', 'initialize', 'init', 'save', 'update']],
  [/(?<![+])\+(?![+=])/, ['add', 'plus', 'sum']],
  [/(?<!-)-(?![-=>])/, ['subtract', 'minus']],
  [/\*(?![*=/])/, ['multiply', 'times']],
  [/\breturn\b/, ['return', 'get']],
  [/\bnew\b/, ['create', 'instantiate', 'make', 'new', 'construct', 'build']],
  [/\b(?:for|foreach|while|do|until|repeat)\b|\.\s*(?:forEach|map|each)\b|\bi?pairs\b/, ['loop', 'iterate', 'each', 'through', 'over', 'go', 'traverse', 'every']],
  [/\b(?:if|elif|else|elseif|when|switch|case|match)\b|\?/, ['check', 'if', 'whether', 'verify', 'test', 'see', 'else', 'case', 'condition']],
  [/\b(?:import|require|using|from|include)\b/, ['import', 'load', 'include', 'require', 'use']],
  [/\b(?:function|def|func|fn|lambda)\b|=>/, ['define', 'declare', 'function', 'method', 'create']],
  [/\b(?:class|interface|struct|enum|record|trait)\b|\btype\s+[A-Za-z_$][\w$]*\s*(?:<[^<>]*>)?\s*=/, ['class', 'define', 'declare', 'interface', 'type', 'struct', 'enum']],
  [/\b(?:const|let|var|local|val|final)\b/, ['declare', 'define', 'initialize', 'init']],
  [CODE_SHAPE.output, ['print', 'log', 'output', 'display', 'show', 'write']],
  [/\b(?:throw|raise)\b/, ['throw', 'raise', 'error', 'exception', 'fail']],
  [/\btry\b/, ['try', 'attempt']],
  [/\b(?:catch|except)\b/, ['catch', 'error', 'exception']],
  [/\bawait\b|\.\s*then\s*\(/, ['wait', 'await']],
  [/\bbreak\b/, ['break', 'stop', 'exit']],
  [/\bcontinue\b/, ['continue', 'skip', 'next']],
  [/\b(?:delete|del)\b/, ['delete', 'remove']],
  [/\b(?:null|None|nil|undefined)\b/, ['null', 'none', 'nil', 'nothing', 'empty', 'undefined', 'clear', 'reset']],
  [/[=!]==?|\bequals\b/, ['compare', 'equal', 'match', 'same']],
  [/\bexport\b/, ['export', 'expose']],
];

/** Words a reader uses for an identifier fragment; they count as identifier matches. */
const FRAGMENT_SYNONYMS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['push', ['add', 'append', 'insert']],
  ['append', ['add', 'push', 'insert']],
  ['insert', ['add', 'push', 'append']],
  ['add', ['append', 'push', 'insert']],
  ['unshift', ['add', 'prepend', 'insert']],
  ['len', ['length', 'size', 'count', 'number']],
  ['length', ['size', 'count', 'number', 'len']],
  ['size', ['length', 'count', 'number']],
  ['count', ['length', 'size', 'number']],
  ['remove', ['delete']],
  ['delete', ['remove']],
  ['splice', ['remove', 'delete']],
  ['pop', ['remove', 'delete']],
  ['erase', ['remove', 'delete']],
  ['get', ['fetch', 'retrieve', 'obtain', 'read']],
  ['fetch', ['get', 'retrieve', 'load', 'request']],
  ['retrieve', ['get', 'fetch']],
  ['load', ['read', 'fetch', 'get']],
  ['set', ['assign', 'update', 'store']],
  ['put', ['set', 'store', 'add']],
  ['save', ['store', 'persist', 'write']],
  ['store', ['save', 'persist']],
  ['init', ['initialize', 'initialise', 'setup']],
  ['initialize', ['init', 'setup']],
  ['i', ['index']],
  ['idx', ['index']],
  ['str', ['string']],
  ['num', ['number']],
  ['msg', ['message']],
  ['err', ['error']],
  ['btn', ['button']],
  ['el', ['element']],
  ['elem', ['element']],
  ['arr', ['array']],
  ['obj', ['object']],
  ['req', ['request']],
  ['res', ['response', 'result']],
  ['cfg', ['config', 'configuration']],
  ['db', ['database']],
  ['ctx', ['context']],
  ['cb', ['callback']],
  ['includes', ['contain', 'include']],
  ['contains', ['contain', 'include']],
  ['has', ['contain', 'have', 'exist']],
  ['sort', ['order']],
  ['find', ['search', 'look', 'locate']],
  ['run', ['execute', 'start']],
  ['exec', ['execute', 'run']],
  ['execute', ['run']],
  ['start', ['begin', 'launch']],
  ['stop', ['end', 'halt']],
  ['render', ['display', 'show', 'draw']],
  ['show', ['display']],
  ['validate', ['check', 'verify']],
  ['check', ['verify', 'validate']],
  ['verify', ['check', 'validate']],
  ['emit', ['send', 'fire', 'trigger', 'dispatch']],
  ['dispatch', ['send', 'emit']],
  ['send', ['emit', 'dispatch']],
  ['clear', ['reset', 'empty']],
  ['reset', ['clear']],
]);

const CODE_KEYWORDS: ReadonlySet<string> = new Set([
  'abstract', 'and', 'as', 'async', 'await', 'bool', 'boolean', 'break', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'def', 'default', 'del', 'delete', 'do', 'double', 'elif', 'else', 'elseif', 'end', 'enum', 'except',
  'export', 'extends', 'false', 'final', 'finally', 'float', 'fn', 'for', 'foreach', 'from', 'func', 'function', 'if',
  'implements', 'import', 'in', 'instanceof', 'int', 'interface', 'is', 'lambda', 'let', 'local', 'long', 'new', 'nil',
  'none', 'not', 'null', 'of', 'or', 'override', 'pass', 'private', 'protected', 'public', 'raise', 'readonly',
  'repeat', 'require', 'return', 'self', 'static', 'string', 'struct', 'super', 'switch', 'then', 'this', 'throw',
  'true', 'try', 'typeof', 'undefined', 'until', 'using', 'val', 'var', 'virtual', 'void', 'while', 'with', 'yield',
]);

type Placement = 'standalone' | 'trailing' | 'inline';

/** A piece of code next to a comment: `code` has strings blanked, `withStrings` keeps them. */
interface AdjacentCode {
  code: string;
  withStrings: string;
}

interface Vocabulary {
  /** Stems of identifier fragments and their synonyms. */
  identifiers: Set<string>;
  /** Stems of words inside string literals. */
  literals: Set<string>;
  /** Stems of words describing the line's keywords and operators. */
  syntax: Set<string>;
}

function isDocGroup(group: CommentGroup): boolean {
  return group.isDoc || (group.language === 'python' && group.comments.every((c) => c.raw.startsWith('#:')));
}

function isJsxContainer(file: SourceFile, group: CommentGroup): boolean {
  if (!file.jsx || !isJsLike(group.language) || group.kind !== 'block') {
    return false;
  }
  const before = file.noComments.slice(file.lineStart(group.startLine), group.start);
  const after = file.noComments.slice(group.end, file.lineEnd(group.endLine));
  return /^\s*\{\s*$/.test(before) && /^\s*\}\s*$/.test(after);
}

function placementOf(file: SourceFile, group: CommentGroup): Placement {
  if (isJsxContainer(file, group)) {
    return 'standalone';
  }
  if (group.codeAfter) {
    return 'inline';
  }
  return group.trailing ? 'trailing' : 'standalone';
}

/**
 * Cleaned, non-empty content lines. `undefined` when the comment is a banner
 * (has decoration-only lines) or carries structured doc tags.
 */
function proseLines(group: CommentGroup): string[] | undefined {
  const lines: string[] = [];
  for (const raw of group.lines) {
    const unwrapped = normalizeTypography(raw).replace(/<\/?(?:summary|remarks|returns|value|para)>/gi, ' ');
    if (/<\/?[A-Za-z]/.test(unwrapped)) {
      return undefined;
    }
    if (BANNER.test(unwrapped.trim())) {
      return undefined;
    }
    const line = stripDecoration(unwrapped).trim();
    if (/[\p{L}\p{N}]/u.test(line)) {
      lines.push(line);
    } else if (raw.trim() !== '') {
      return undefined;
    }
  }
  return lines.every((line, i) => i === 0 || continuesSentence(lines[i - 1], line)) ? lines : undefined;
}

/**
 * A second comment line only belongs to the first when it wraps the same
 * sentence ("Check if user" / "is admin"); a new sentence ("Comment ends in
 * this block" / "Delete comment") says something of its own.
 */
function continuesSentence(previous: string, next: string): boolean {
  return !/[.!?:;]$/.test(previous) && !/^\p{Lu}/u.test(next);
}

function normalizePhrase(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function lineCode(file: SourceFile, line: number): AdjacentCode | undefined {
  if (line < 0 || line >= file.lineCount || !file.isCodeLine(line)) {
    return undefined;
  }
  return { code: file.codeLineText(line), withStrings: file.noCommentsLineText(line) };
}

function trailingCode(file: SourceFile, group: CommentGroup): AdjacentCode {
  const start = file.lineStart(group.startLine);
  return { code: file.codeOnly.slice(start, group.start), withStrings: file.noComments.slice(start, group.start) };
}

/** Code directly beside (trailing) or below (standalone) the comment, without a blank line in between. */
function annotatedCode(file: SourceFile, group: CommentGroup, placement: Placement): AdjacentCode | undefined {
  return placement === 'trailing' ? trailingCode(file, group) : lineCode(file, group.endLine + 1);
}

function closesBlock(file: SourceFile, group: CommentGroup, placement: Placement): boolean {
  const code = placement === 'trailing' ? trailingCode(file, group) : lineCode(file, group.startLine - 1);
  return code !== undefined && CLOSING_LINE.test(code.code);
}

function isTrivialPhrase(file: SourceFile, group: CommentGroup, placement: Placement, text: string): boolean {
  const normalized = normalizePhrase(text);
  const entry = (isStyleSheet(group.language) ? STYLE_DICTIONARY : CODE_DICTIONARY).find((p) => p.pattern.test(normalized));
  if (!entry) {
    return false;
  }
  if (entry.code === 'closing') {
    return closesBlock(file, group, placement);
  }
  const adjacent = annotatedCode(file, group, placement);
  return adjacent !== undefined && entry.code.test(adjacent.code);
}

/** Unique stems of the words that carry meaning. */
function meaningfulWords(text: string): string[] {
  const stems = new Set<string>();
  for (const word of proseWords(text)) {
    const normalized = NUMBER_WORDS.get(word) ?? word.replace(/'s$/, '');
    if (!STOPWORDS.has(normalized)) {
      stems.add(stem(normalized));
    }
  }
  return [...stems];
}

function addStems(target: Set<string>, words: readonly string[]): void {
  for (const word of words) {
    target.add(stem(word));
  }
}

/** The string-literal characters of `adjacent` (code characters blanked). */
function literalText(adjacent: AdjacentCode): string {
  let text = '';
  for (let i = 0; i < adjacent.withStrings.length; i++) {
    text += adjacent.code[i] === adjacent.withStrings[i] ? ' ' : adjacent.withStrings[i];
  }
  return text;
}

function vocabularyOf(adjacent: AdjacentCode, jsx: boolean): Vocabulary {
  const identifiers = new Set<string>();
  const syntax = new Set<string>();
  for (const token of codeTokens(adjacent.code)) {
    const lower = token.toLowerCase();
    if (CODE_KEYWORDS.has(lower)) {
      syntax.add(stem(lower));
      continue;
    }
    if (/^\p{N}/u.test(token)) {
      identifiers.add(stem(lower));
      continue;
    }
    const fragments = identifierFragments(token).filter((fragment) => !/^\p{N}+$/u.test(fragment));
    addStems(identifiers, fragments);
    identifiers.add(stem(lower.replace(/[_$]/g, '')));
    for (const fragment of fragments) {
      addStems(identifiers, FRAGMENT_SYNONYMS.get(fragment) ?? []);
    }
  }
  for (const [pattern, synonyms] of SYNTAX_SYNONYMS) {
    if (pattern.test(adjacent.code)) {
      addStems(syntax, synonyms);
    }
  }
  if (jsx && /^\s*<[A-Za-z]/.test(adjacent.code)) {
    addStems(syntax, ['render', 'display', 'show']);
  }
  const literals = new Set(proseWords(literalText(adjacent)).map(stem));
  return { identifiers, literals, syntax };
}

/**
 * True when the comment words are covered by the code: all of them for one or
 * two words, otherwise at least {@link MIN_COVERAGE}. At least one word must
 * name an identifier – keyword synonyms alone ("check if") never suffice. A
 * single-letter name only counts when every word is covered: beside math
 * (`j = i * m // n  # rescale i to m/n`) or a char code (`CHAR_Z = 90; // Z`)
 * a letter is no evidence of restating.
 */
function restates(words: readonly string[], vocabulary: Vocabulary): boolean {
  let matched = 0;
  let nameHit = false;
  let letterHit = false;
  for (const word of words) {
    if (vocabulary.identifiers.has(word)) {
      matched++;
      nameHit ||= /\p{L}/u.test(word) && word.length > 1;
      letterHit ||= /^\p{L}$/u.test(word);
    } else if (vocabulary.syntax.has(word) || vocabulary.literals.has(word)) {
      matched++;
    }
  }
  const required = words.length <= 2 ? words.length : Math.ceil(words.length * MIN_COVERAGE);
  const fullyCovered = matched === words.length && words.length > 1;
  return (nameHit && matched >= required) || (letterHit && fullyCovered);
}

/**
 * A one-word comment restates the line below only when that line declares a
 * class/function or stands alone; above a run of statements it is a section
 * heading.
 */
function labelsSingleStatement(file: SourceFile, line: number): boolean {
  if (BLOCK_DECLARATION.test(file.codeLineText(line))) {
    return true;
  }
  const next = line + 1;
  if (next >= file.lineCount || !file.isCodeLine(next)) {
    return true;
  }
  return /^\s*(?:[}\])]|end\b|<\/)/.test(file.codeLineText(next)) || file.indentWidth(next) < file.indentWidth(line);
}

/** Assignment, declaration, enum member or object entry – the lines a section heading groups. */
const MEMBER_LINE = new RegExp(String.raw`${VARIABLE_DECLARATION}|^\s*['"]?[\w$.]+['"]?\s*[:=]`);

/**
 * A comment ending in a plural ("server errors", "Sign up state types") above
 * a run of sibling declarations or entries is a section heading, not a
 * description of the first of them.
 */
function headsRun(file: SourceFile, line: number, text: string): boolean {
  const last = proseWords(text).pop() ?? '';
  const next = line + 1;
  if (!/\p{L}s$/u.test(last) || stem(last) === last || next >= file.lineCount || !file.isCodeLine(next)) {
    return false;
  }
  const first = file.codeLineText(line);
  const second = file.codeLineText(next);
  return file.indentWidth(next) === file.indentWidth(line) && MEMBER_LINE.test(first) && MEMBER_LINE.test(second);
}

/**
 * The code a restating comment would describe, or `undefined` when there is
 * none to compare with. A comment on a function, method or class declaration
 * documents it like a doc comment, so it is only compared with
 * `checkDocComments`.
 */
function describedCode(file: SourceFile, group: CommentGroup, placement: Placement, text: string, options: ScanOptions): AdjacentCode | undefined {
  const adjacent = annotatedCode(file, group, placement);
  if (!adjacent || (!options.checkDocComments && DOCUMENTED_DECLARATION.test(adjacent.code))) {
    return undefined;
  }
  if (placement === 'trailing') {
    return adjacent;
  }
  if (/^\s*(?:case\b|default\s*:)/.test(adjacent.code)) {
    return undefined;
  }
  const line = group.endLine + 1;
  if (TEST_PHASE.test(text) || headsRun(file, line, text) || (meaningfulWords(text).length === 1 && !labelsSingleStatement(file, line))) {
    return undefined;
  }
  return adjacent;
}

function excerpt(code: string): string {
  const text = code.trim().replace(/\s+/g, ' ');
  return text.length > MAX_EXCERPT ? `${text.slice(0, MAX_EXCERPT - 1)}…` : text;
}

function removalFix(file: SourceFile, group: CommentGroup): Fix | undefined {
  const edit = removeCommentSafely(file, group);
  return edit && { title: t('Remove obvious comment'), safety: 'safe', edits: [edit] };
}

function normalizedIdentifier(word: string): string {
  return word.toLowerCase().replace(/[_$]/g, '');
}

/** True when the comment names an identifier (`EMPTY_CONFIGURATION`) that the code does not contain. */
function namesOtherIdentifier(text: string, code: AdjacentCode): boolean {
  const named = (text.match(IDENTIFIER_WORD) ?? []).filter((word) => IDENTIFIER_SHAPE.test(word));
  if (named.length === 0) {
    return false;
  }
  const present = new Set(codeTokens(code.withStrings).map(normalizedIdentifier));
  return named.some((word) => !present.has(normalizedIdentifier(word)));
}

/** Width of `text` on screen, with tab stops every four columns. */
function visualWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += ch === '\t' ? 4 - (width % 4) : 1;
  }
  return width;
}

/** Position of a trailing comment on its line. */
interface TrailingComment {
  column: number;
  /** Whitespace before the comment; a tab counts as {@link MIN_ALIGNMENT_PADDING}. */
  padding: number;
}

/** A finding with the line its comment starts on. */
interface Found {
  line: number;
  finding: Finding;
}

function trailingComments(file: SourceFile): Map<number, TrailingComment> {
  const byLine = new Map<number, TrailingComment>();
  const text = file.text;
  // The last trailing comment of a line is the one that counts: walk backwards, once per line.
  for (let i = file.comments.length - 1; i >= 0; i--) {
    const comment = file.comments[i];
    if (comment.trailing && !comment.codeAfter && !byLine.has(comment.startLine)) {
      const lineStart = file.lineStart(comment.startLine);
      let gapStart = comment.start;
      while (gapStart > lineStart && (text[gapStart - 1] === ' ' || text[gapStart - 1] === '\t')) {
        gapStart--;
      }
      const gap = text.slice(gapStart, comment.start);
      const padding = gap.includes('\t') ? MIN_ALIGNMENT_PADDING : gap.length;
      byLine.set(comment.startLine, { column: visualWidth(text.slice(lineStart, comment.start)), padding });
    }
  }
  return byLine;
}

/**
 * True when a trailing comment is a cell of a column of comments aligned on
 * purpose (field, constant or argument tables): removing the redundant cells
 * would leave the table ragged.
 */
function isTableCell(group: CommentGroup, trailing: ReadonlyMap<number, TrailingComment>): boolean {
  const own = trailing.get(group.startLine);
  if (!own) {
    return false;
  }
  return [group.startLine - 1, group.startLine + 1].some((line) => {
    const other = trailing.get(line);
    return other !== undefined && other.column === own.column && Math.max(own.padding, other.padding) >= MIN_ALIGNMENT_PADDING;
  });
}

/** First line and length of each run of consecutive lines carrying a trailing comment. */
function columnsOf(trailing: ReadonlyMap<number, TrailingComment>): Map<number, { first: number; length: number }> {
  const columns = new Map<number, { first: number; length: number }>();
  for (const line of [...trailing.keys()].sort((a, b) => a - b)) {
    const column = columns.get(line - 1) ?? { first: line, length: 0 };
    column.length++;
    columns.set(line, column);
  }
  return columns;
}

/**
 * Drops trailing findings inside a column of annotations (`ECHO = 1  # echo`
 * between `SGA = 3  # suppress go ahead` and `NAOP = 8  # negotiate about
 * output`) when other cells of the column add information: the redundant
 * cells keep the series uniform. A column that only restates stays reported.
 */
function withoutColumnCells(found: readonly Found[], trailing: ReadonlyMap<number, TrailingComment>): Finding[] {
  const columns = columnsOf(trailing);
  const flagged = new Map<{ first: number; length: number }, number>();
  for (const { line } of found) {
    const column = columns.get(line);
    if (column) {
      flagged.set(column, (flagged.get(column) ?? 0) + 1);
    }
  }
  return found
    .filter(({ line }) => {
      const column = columns.get(line);
      return !column || column.length < MIN_COLUMN_LINES || flagged.get(column) === column.length;
    })
    .map(({ finding }) => finding);
}

function explains(text: string): boolean {
  const lower = text.toLowerCase();
  return EXPLANATION_MARKER.test(lower) || CODE_LIKE.test(text) || (COPULA.test(lower) && !CONDITIONAL_COPULA.test(lower));
}

/** The comment's prose when it is a candidate at all: short, plain, and free of explanation. */
function candidateText(group: CommentGroup, placement: Placement, options: ScanOptions): string | undefined {
  if (!LANGUAGES.includes(group.language) || placement === 'inline' || (isDocGroup(group) && !options.checkDocComments)) {
    return undefined;
  }
  const lines = proseLines(group);
  if (!lines || lines.length === 0 || lines.length > MAX_LINES) {
    return undefined;
  }
  const text = lines.join(' ');
  return explains(text) ? undefined : text;
}

function checkGroup(file: SourceFile, group: CommentGroup, options: ScanOptions, trailing: ReadonlyMap<number, TrailingComment>): Finding | undefined {
  const placement = placementOf(file, group);
  if (placement === 'trailing' && group.start - file.lineStart(group.startLine) > MAX_TRAILING_COLUMN) {
    return undefined;
  }
  const text = candidateText(group, placement, options);
  if (text === undefined || (placement === 'trailing' && isTableCell(group, trailing))) {
    return undefined;
  }
  const words = meaningfulWords(text);
  if (words.length === 0 || words.length > MAX_WORDS) {
    return undefined;
  }
  const range = { start: group.start, end: group.end };
  if (isTrivialPhrase(file, group, placement, text)) {
    return { ...range, message: t('Obvious comment – it restates what the code already says'), fix: removalFix(file, group) };
  }
  if (isStyleSheet(group.language) || words.length > MAX_RESTATING_WORDS) {
    return undefined;
  }
  const code = describedCode(file, group, placement, text, options);
  if (!code || namesOtherIdentifier(text, code) || !restates(words, vocabularyOf(code, file.jsx && isJsLike(group.language)))) {
    return undefined;
  }
  const message =
    placement === 'trailing'
      ? t('Comment restates the code on its line: "{0}"', excerpt(code.withStrings))
      : t('Comment restates the code below: "{0}"', excerpt(code.withStrings));
  return { ...range, message, fix: removalFix(file, group) };
}

/** Flags comments that only restate what the adjacent code already says (see module docs). */
export const obviousCommentRule: Rule = {
  id: 'obvious-comment',
  languages: LANGUAGES,
  check(file, options) {
    const found: Found[] = [];
    const trailing = trailingComments(file);
    for (const group of file.commentGroups) {
      const finding = checkGroup(file, group, options, trailing);
      if (finding) {
        found.push({ line: group.startLine, finding });
      }
    }
    return withoutColumnCells(found, trailing);
  },
};
