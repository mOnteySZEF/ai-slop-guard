/**
 * Line classifier behind `commented-out-code`: decides whether one line of
 * comment text reads like source code of the comment's language, like prose,
 * or neither.
 *
 * Prose vetoes run before any code pattern, so a sentence that happens to end
 * with `;` or start with `return` is never mistaken for code. Code patterns
 * demand real syntax (operators, brackets, statement terminators) rather than
 * keywords alone.
 */
import type { CanonicalLanguage } from '../core/types';

/**
 * - `strong`    – unmistakably code (`const x = f();`, `def foo(a):`, `color: red;`)
 * - `weak`      – code-like but not conclusive (`a.b = c`, `foo.bar(baz)`, `x => y`)
 * - `closer`    – structural fragment that only counts next to other code (`}`, `end`, `</div>`)
 * - `nested`    – a comment inside the comment (`// // old note`), or an elision (`...`)
 * - `text`      – prose sitting between markup lines (assigned by the rule, never returned here)
 * - `ambiguous` – no clear signal either way
 * - `prose`     – reads like natural language, a label, a URL, a separator …
 */
export type LineKind = 'blank' | 'nested' | 'prose' | 'ambiguous' | 'text' | 'weak' | 'closer' | 'strong';

export interface LineClass {
  kind: LineKind;
  /** The line is HTML/JSX markup. */
  markup: boolean;
}

type CodeKind = 'strong' | 'weak' | 'closer';
type Family = 'js' | 'python' | 'csharp' | 'java' | 'lua' | 'style' | 'html';

/** Longer lines are minified code or prose paragraphs; neither is worth the regex work. */
const MAX_LINE_LENGTH = 400;

/** True for kinds that count as code in a run. */
export function isCodeKind(kind: LineKind): boolean {
  return kind === 'strong' || kind === 'weak' || kind === 'closer';
}

function wordSet(words: string): ReadonlySet<string> {
  return new Set(words.split(/\s+/));
}

/**
 * Just enough grammar to tell whether two words may stand side by side:
 * `return x`, `x in y` and (in Java/C#) `Type name` are fine, `the user` or
 * `false for` are not.
 */
interface Grammar {
  keywords: ReadonlySet<string>;
  /** Keywords that may be directly followed by another word (`return x`, `new Foo`). */
  leading: ReadonlySet<string>;
  /** Keywords that may directly follow another word (`x in y`, `Foo extends Bar`). */
  trailing: ReadonlySet<string>;
  /** Declarations put a type and a name side by side (`String name`). */
  typed: boolean;
}

function grammar(keywords: string, leading: string, trailing: string, typed = false): Grammar {
  const lead = wordSet(leading);
  const trail = wordSet(trailing);
  return { keywords: new Set([...wordSet(keywords), ...lead, ...trail]), leading: lead, trailing: trail, typed };
}

const JS_GRAMMAR = grammar(
  'any bigint boolean break catch constructor continue debugger false finally if never null number object string super switch symbol this true try undefined unknown while with',
  'abstract accessor as asserts async await case class const declare default delete do else enum export extends for from function get implements import in infer instanceof interface is keyof let module namespace new of override package private protected public readonly return satisfies set static throw type typeof unique var void yield',
  'as extends from implements in instanceof is of satisfies',
);

const PYTHON_GRAMMAR = grammar(
  'False None True break continue finally pass try',
  'and as assert async await case class def del elif else except for from global if import in is lambda match nonlocal not or raise return type while with yield',
  'and as else for from if import in is not or',
);

const LUA_GRAMMAR = grammar(
  'break false nil true',
  'and do else elseif for function goto if in local not or repeat return then until while',
  'and do else elseif end in or then until',
);

const CSHARP_GRAMMAR = grammar(
  'base break catch checked continue default false finally fixed foreach goto if lock nameof null sizeof stackalloc switch true try typeof unchecked while',
  'abstract add and as ascending async await bool by byte case char class const decimal delegate descending do double dynamic else enum equals event explicit extern file float from get global group implicit in init int interface internal into is join let long managed namespace new nint not notnull nuint object on operator or orderby out override params partial private protected public readonly record ref remove required return sbyte scoped sealed select set short static string struct this throw uint ulong unmanaged unsafe ushort using var virtual void volatile when where with yield',
  'and as ascending by descending equals in into is on or orderby select switch when where with',
  true,
);

const JAVA_GRAMMAR = grammar(
  'break catch continue false finally for if null super switch this true try while',
  'abstract assert boolean byte case char class const default do double else enum exports extends final float goto implements import instanceof int interface long module native new non package permits private protected public record requires return sealed short static strictfp synchronized throw throws transient var void volatile yield',
  'extends implements instanceof permits throws',
  true,
);

/** Function words that almost never appear between two identifiers in code. */
const PROSE_WORDS = wordSet(
  'a about after already also although always an are at be because been before being but by can cannot could did does every had has have he her here him his how it its just many may me might much must my need needs never on onto our please she should since so some than that the their them there these they this those though to too unless upon us very via want was we were what when whether which who whose why will with would yet you your',
);

const ANNOTATION_RE = /^(?:TODO|FIXME|HACK|XXX|NOTE|NB|BUG|OPTIMIZE|REVIEW|WARNING|WARN|IMPORTANT|DEPRECATED|SAFETY|PERF|SECURITY)\b/;
const TODO_RE = /^(?:todo|fixme|hack|xxx)\b/i;
const LABELLED_NOTE_RE = /^(?:note|nb|bug|warning|important|deprecated|see|cf|ps)\s*[:-]/i;
/** `Format: key=value;…`, `Default: 30s` – a capitalised documentation heading followed by its text. */
const DOC_LABEL_RE =
  /^(?:Format|Defaults?|Syntax|Signature|Returns?|Params?|Parameters|Args?|Arguments|Input|Output|Results?|Values?|Types?|Pattern|Regex|Throws|Raises|Yields|Expected|Actual|Response|Request|Then|Before|After|Was|Now|Previously|Originally|Alternatively|Otherwise|Equivalent|Template|Becomes)\s*:\s/;
const CONTRACTION_RE = /[A-Za-z]['\u2019](?:s|t|re|ve|ll|d|m)\b/;
const URL_RE = /\b[a-z][a-z\d+.-]*:\/\/|\bwww\./i;
const EMAIL_RE = /[\w.+-]@[\w-]+\.[a-z]{2,}/i;
const ISSUE_REF_RE = /(?:^|[\s(])#\d+\b/;
const MARKDOWN_RE = /^(?:[-*+\u2022]\s+\S|\d+[.)]\s+\S|#{1,6}\s+\S|>\s+\S|\*\*\S|```)/;
const STYLE_MARKDOWN_RE = /^(?:[-+\u2022]\s+\S|\d+[.)]\s+\S|#{1,6}\s+\S|>\s+\S|```)/;
const SEPARATOR_RE = /^([-=*#~_+./\\<>|^])\1{2,}(?![\w$[({])|([-=*#~_+./\\<>|^])\2{2,}$/;
const FOLD_MARKER_RE = /(?:\{\{\{|\}\}\})\d*$/;
/** `export ... from '...'`, `foo(...)` – an elided placeholder marks pseudo-code, not real code. */
const PLACEHOLDER_RE = /(?:^|[\s([{,'"`])(?:\.\.\.|\u2026)(?=$|[\s)\]},;'"`])|(?:^|[\s(,=])<[a-z][\w -]*>(?=$|[\s),;])/;
const DECORATION_ONLY_RE = /^[-=*#~_+./\\<>|^:\s]+$/;
const TABLE_RE = /^\|.*\|$|^\+[-=+]+\+?$/;
const BOX_DRAWING_RE = /[\u2500-\u259F]/;
/** A sentence ends in `.`, `!` or a `?` attached to its last word; a spaced `?` continues a ternary. */
const SENTENCE_END_RE = /(?:[.!]|(?<!\s)\?)$/;
const PYTHON_STUB_RE = /:\s*\.\.\.$/;
/** `f(x) = x + 1` – no supported language allows assigning to a call, so this is a formula. */
const CALL_ASSIGNMENT_RE =
  /^(?!(?:if|elif|for|foreach|while|switch|catch|with|using|lock|return|await|yield|assert)\b)[\p{L}_$][\w$.]*\s*\(\)\s*(?:[-+*/%^]|\*\*)?=(?![=>])/u;
/** `expr = term { "+" term }` – a name followed by a brace on the right of `=` is EBNF, not code. */
const BRACED_TERM_RE =
  /=\s*(?!(?:new|class|function|delegate|async|unsafe|checked|unchecked|struct|record|enum|interface)\b)[\p{L}_$][\w$.]*\s*\{/u;
/** `8.0.1 (trial)` – no language calls a number. */
const NUMBER_CALL_RE = /^\d[\w.]*\s*\(/;
/** Output shown after a trailing comment of an example: `// => [2, 4]`, `# -> 3`, `// { id: 1 }`. */
const OUTPUT_ARROW_RE = /^(?:=>|->|→|⇒)/;
const OUTPUT_VALUE_RE = /^(?:-?\d[\w.+-]*|true|false|null|undefined|NaN|None|True|False|nil|""|\{.*\}|\[.*\]|\(.*\))$/;
const ELLIPSIS_RE = /^(?:\.{3}|\u2026)$/;

const STRING_RE = /(?<![\p{L}\p{N}_])[rRbBfFuU]{0,2}(["'`])(?:\\.|(?!\1)[^\\])*\1/gu;
const CSS_URL_RE = /\burl\([^)]*\)/gi;
const IDENTIFIER_TOKEN_RE = /[\p{L}_$][\p{L}\p{N}_$]*|\d[\w.]*|\S/gu;
const PROSE_WORD_RE = /(?<![\w$.'])[A-Za-z]+(?![\w$'])/g;

/** `key: {` – a member opening a nested literal; as common in data samples as in code. */
const PROPERTY_OPENER_RE = /^(?:""|[\w$]+)\??\s*:\s*[{[(]$/;
const CLOSER_RE = /^(?:[}\])][}\]);,\s]*|[{[(])$/;
/** `else {`, `} else {`, `try {` – an opener without condition or body does nothing on its own. */
const BARE_OPENER_RE = /^(?:\}\s*)?(?:else|try|finally|do)\s*\{?$/;

/** Classifies one line of comment content (delimiters already removed) in `language`. */
export function classifyLine(line: string, language: CanonicalLanguage, jsx = false): LineClass {
  const trimmed = line.trim();
  if (trimmed === '') {
    return plain('blank');
  }
  const family = familyOf(language);
  if (isNestedComment(trimmed, family, language) || ELLIPSIS_RE.test(trimmed)) {
    return plain('nested');
  }
  if (trimmed.length > MAX_LINE_LENGTH) {
    return plain('ambiguous');
  }
  const code = stripTrailingComment(neutralize(trimmed, family), family);
  if (family === 'html' || (family === 'js' && jsx)) {
    const markup = classifyMarkup(code, family === 'html');
    if (markup) {
      return { kind: markup, markup: true };
    }
  }
  const effective = family === 'html' ? 'js' : family;
  if (isProse(trimmed, code, effective)) {
    return plain('prose');
  }
  if (PLACEHOLDER_RE.test(trimmed) || isPseudoCode(code, effective)) {
    return plain('ambiguous');
  }
  const kind = classifyCode(code, effective);
  if (family === 'html' && kind) {
    return plain(kind === 'strong' ? 'weak' : kind);
  }
  return plain(kind ?? 'ambiguous');
}

function plain(kind: LineKind): LineClass {
  return { kind, markup: false };
}

/**
 * Formulas and grammar rules dressed up as assignments (`f(x) = x * x;`,
 * `expr = term { "+" term } ;`) and numbers "called" like functions (`8.0.1 (trial)`).
 */
function isPseudoCode(code: string, family: Exclude<Family, 'html'>): boolean {
  if (family === 'style') {
    return false;
  }
  return CALL_ASSIGNMENT_RE.test(topLevel(code)) || NUMBER_CALL_RE.test(code) || (family !== 'lua' && BRACED_TERM_RE.test(code));
}

function familyOf(language: CanonicalLanguage): Family {
  switch (language) {
    case 'typescript':
    case 'javascript':
      return 'js';
    case 'css':
    case 'scss':
    case 'less':
      return 'style';
    default:
      return language;
  }
}

function isNestedComment(trimmed: string, family: Family, language: CanonicalLanguage): boolean {
  switch (family) {
    case 'python':
      return trimmed.startsWith('#');
    case 'lua':
      return trimmed.startsWith('--');
    case 'html':
      return trimmed.startsWith('<!--') || trimmed.startsWith('-->');
    case 'style':
      return /^(?:\/\*|\*\/)/.test(trimmed) || (language !== 'css' && trimmed.startsWith('//'));
    default:
      return /^(?:\/\/|\/\*|\*\/)/.test(trimmed);
  }
}

/** Blanks out string literals (and CSS `url()` bodies) so their content cannot look like prose or code. */
function neutralize(trimmed: string, family: Family): string {
  const withoutStrings = trimmed.replace(STRING_RE, '""');
  return family === 'style' ? withoutStrings.replace(CSS_URL_RE, 'url()') : withoutStrings;
}

/** Drops a trailing comment of commented-out code (`foo(); // note`) so the note cannot veto the code. */
function stripTrailingComment(code: string, family: Family): string {
  const marker = family === 'python' ? /\s#/ : family === 'lua' ? /\s--/ : family === 'html' ? undefined : /\s\/[/*]/;
  if (!marker) {
    return code;
  }
  const index = code.search(marker);
  if (index <= 0) {
    return code;
  }
  const before = code.slice(0, index).trimEnd();
  return /[;)\]}{,:]$/.test(before) ? before : code;
}

// ------------------------------------------------------------------ prose

function isProse(trimmed: string, code: string, family: Exclude<Family, 'html'>): boolean {
  return (
    ANNOTATION_RE.test(trimmed) ||
    TODO_RE.test(trimmed) ||
    LABELLED_NOTE_RE.test(trimmed) ||
    DOC_LABEL_RE.test(trimmed) ||
    CONTRACTION_RE.test(trimmed) ||
    BOX_DRAWING_RE.test(trimmed) ||
    FOLD_MARKER_RE.test(trimmed) ||
    isDecoration(trimmed) ||
    (family === 'style' ? STYLE_MARKDOWN_RE : MARKDOWN_RE).test(trimmed) ||
    URL_RE.test(code) ||
    EMAIL_RE.test(code) ||
    (family !== 'style' && (ISSUE_REF_RE.test(code) || code.startsWith(':'))) ||
    (family === 'java' && /^@\s/.test(trimmed)) ||
    (family === 'python' && hasDanglingPythonClause(code)) ||
    (SENTENCE_END_RE.test(code) && !PYTHON_STUB_RE.test(code)) ||
    isLabel(code, family) ||
    hasInvalidWordSequence(code, family) ||
    countProseWords(code) >= 2
  );
}

/**
 * `print(x) for debugging`, `return None if empty` – outside brackets Python
 * only allows `for` at the start of a statement and `if` with an `else`.
 */
function hasDanglingPythonClause(code: string): boolean {
  if (closesUnopenedBracket(code)) {
    return false;
  }
  const outer = topLevel(code);
  return /^(?!(?:async\s+)?for\b).*\bfor\b/.test(outer) || (/^(?!(?:el)?if\b).*\bif\b/.test(outer) && !/\belse\b/.test(outer));
}

function isDecoration(trimmed: string): boolean {
  return SEPARATOR_RE.test(trimmed) || DECORATION_ONLY_RE.test(trimmed) || TABLE_RE.test(trimmed);
}

function grammarOf(family: Exclude<Family, 'style' | 'html'>): Grammar {
  switch (family) {
    case 'js':
      return JS_GRAMMAR;
    case 'python':
      return PYTHON_GRAMMAR;
    case 'lua':
      return LUA_GRAMMAR;
    case 'csharp':
      return CSHARP_GRAMMAR;
    case 'java':
      return JAVA_GRAMMAR;
  }
}

/** `Old implementation:` – a phrase ending with a colon that is not a block opener like `else:` or `case 1:`. */
function isLabel(code: string, family: Exclude<Family, 'html'>): boolean {
  if (!code.endsWith(':') || family === 'style') {
    return false;
  }
  const first = /^[A-Za-z]\w*/.exec(code)?.[0];
  return first !== undefined && !grammarOf(family).keywords.has(first);
}

/**
 * True when two words stand side by side in a way the language does not
 * allow (`the user`, `false for`). In Java/C# a capitalised `Type name` pair
 * is fine, but only when a declarator (`=`, `;`, `,`, `)` …) follows it.
 */
function hasInvalidWordSequence(code: string, family: Exclude<Family, 'html'>): boolean {
  if (family === 'style') {
    return false;
  }
  const g = grammarOf(family);
  let previous: string | undefined;
  let identifiers = 0;
  for (const match of code.matchAll(IDENTIFIER_TOKEN_RE)) {
    const token = match[0];
    if (!/^[\p{L}\p{N}_$]/u.test(token)) {
      if (g.typed && identifiers === 2 && !/^[=;,)(:{[<>?]$/.test(token)) {
        return true;
      }
      previous = undefined;
      identifiers = 0;
      continue;
    }
    if (previous !== undefined && !mayFollow(previous, token, g)) {
      return true;
    }
    identifiers = /^[\p{L}_$]/u.test(token) && !g.keywords.has(token) ? identifiers + 1 : 0;
    if (identifiers >= 3) {
      return true;
    }
    previous = token;
  }
  return false;
}

function mayFollow(first: string, second: string, g: Grammar): boolean {
  if (first === 'is' && g === JS_GRAMMAR) {
    return /^[A-Z_$]/.test(second) || g.keywords.has(second);
  }
  if (g.leading.has(first) || g.trailing.has(second)) {
    return true;
  }
  return g.typed && /^[A-Z_$]/.test(first) && !g.keywords.has(first) && /^[A-Za-z_$]/.test(second) && !g.keywords.has(second);
}

/** Counts function words like "the", "should", "we" that are followed by another word. */
function countProseWords(code: string): number {
  let count = 0;
  for (const match of code.matchAll(PROSE_WORD_RE)) {
    const word = match[0].toLowerCase();
    if (!PROSE_WORDS.has(word)) {
      continue;
    }
    const rest = code.slice((match.index ?? 0) + match[0].length).trimStart();
    if (/^[A-Za-z]/.test(rest)) {
      count++;
    } else if (rest === '' && word !== 'this' && /[A-Za-z]\s+$/.test(code.slice(0, match.index))) {
      count++;
    }
  }
  return count;
}

// ------------------------------------------------------------------ code

/** True when an expression (condition, return value) has real code syntax rather than plain words. */
function isCodeExpression(expression: string): boolean {
  const e = expression.trim();
  return (
    /[()[\]{}.=<>!+\-*/%&|^~,;]|""|\d|\w_\w|[a-z][A-Z]/.test(e) ||
    /\b(?:None|True|False|nil|null|true|false|undefined)\b/.test(e) ||
    /^not\s+[\w.]+$/.test(e)
  );
}

function classifyCode(code: string, family: Exclude<Family, 'html'>): CodeKind | undefined {
  switch (family) {
    case 'js':
      return classifyJs(code);
    case 'python':
      return classifyPython(code);
    case 'lua':
      return classifyLua(code);
    case 'csharp':
    case 'java':
      return classifyTyped(code);
    case 'style':
      return classifyStyle(code);
  }
}

function returnKind(code: string): CodeKind | undefined {
  const match = /^return\b\s*(.*)$/.exec(code);
  if (!match) {
    return undefined;
  }
  return isCodeExpression(match[1]) ? 'strong' : 'weak';
}

const JS_STRONG: readonly RegExp[] = [
  /;$/,
  /\{$/,
  /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\b\s*\*?\s*[\w$]+\s*(?:<[^>]*>)?\s*\(/,
  /^(?:if|for|while)\s*\(.*\)\s*[^\s)]/,
  /^(?:export\s+)?(?:declare\s+)?type\s+[\w$]+(?:<[^>]*>)?\s*=\s*\S/,
  /^(?:\}\s*)?else\s+if\s*\(/,
  /^\}\s*(?:else|catch|finally)\b/,
  /^import\s*\(?\s*""/,
  /^import\s+(?:type\s+)?[\w$*{].*\bfrom\s*""/,
  /^export\s+(?:default\s+|declare\s+)?(?:async\s+)?(?:const|let|var|function|class|interface|type|enum|abstract|namespace)\b/,
  /^export\s*[{*]/,
  /^class\s+[\w$]+(?:\s*<[^>]*>)?\s+(?:extends|implements)\s+[\w$.]/,
  /^(?:await|yield\*?)\s+[\w$.]+\s*\(/,
  /^throw\s+(?:new\s+)?[\w$.]+\s*\(/,
  /^console\.\w+\s*\(/,
  /^debugger\b/,
  /^(?:this|super)\.[\w$.]+\s*(?:[-+*/%&|^]?=(?!=)|\()/,
  /\)\s*,$/,
  /^@[\w$.]+\s*\(/,
  /^(?:module\.)?exports(?:\.[\w$]+)?\s*=/,
];

const JS_WEAK: readonly RegExp[] = [
  /^[\w$.[\]]+\s*(?:[-+*/%&|^]|\*\*|<<|>>>?|\?\?|&&|\|\|)?=(?![=>])\s*\S/,
  /^[\w$]+(?:\??\.[\w$]+|\[[^\]]*\])*\s*\(.*\)$/,
  /=>|===|!==|&&|\|\||\+\+|\?\?|\?\./,
  /^[\w$]+\s*:\s*\S.*,$/,
  /^(?:case\s.+|default\s*):$/,
  /^(?:const|let|var|new|await|yield|throw|typeof|delete|import|export|break|continue)\b/,
  /^[|&]\s*\S/,
  /^(?:if|for|while|switch|catch)\s*\(/,
  /^\.\.\.[\w$[({]/,
  /^\[[^\]]+\]\??\s*:/,
];

function classifyJs(code: string): CodeKind | undefined {
  if (CLOSER_RE.test(code) || BARE_OPENER_RE.test(code)) {
    return 'closer';
  }
  if (PROPERTY_OPENER_RE.test(code)) {
    return 'weak';
  }
  if (JS_STRONG.some((re) => re.test(code)) || (/^(?:const|let|var)\s+[\w$[{]/.test(code) && code.includes('='))) {
    return 'strong';
  }
  return returnKind(code) ?? (JS_WEAK.some((re) => re.test(code)) ? 'weak' : undefined);
}

const PYTHON_STRONG: readonly RegExp[] = [
  /^(?:async\s+)?def\s+\w+\s*\(/,
  /^class\s+\w+\s*(?:\(.*\))?\s*:$/,
  /^from\s+\.*[\w.]*\s+import\s+(?:\*|\(|\w)/,
  /^for\s+[\w, ()]+\s+in\s+\S.*:$/,
  /^except\*?\s+\(?[A-Z][\w.]*(?:\s*,\s*[A-Z][\w.]*)*\)?(?:\s+as\s+\w+)?\s*:$/,
  /^(?:async\s+)?with\s+.+(?:\)|\s+as\s+\w+)\s*:$/,
  /^print\s*\(/,
  /^self\.\w+(?:\.\w+)*\s*(?:[-+*/%|&^]?=(?!=)|\()/,
  /^raise\s+(?:[A-Z]\w*|[\w.]+\()/,
  /^@[\w.]+\s*\(/,
  /^\w+(?:\.\w+)+\s*\(.*\)$/,
  /^[\w.]+(?:\[[^\]]*\])?\s*(?:[-+*/%|&^@]|\/\/|\*\*|>>|<<)?=\s*(?:[A-Za-z_][\w.]*\(|\[|\{)/,
  /^(?:yield\s+from|yield|await)\s+[\w.]+\s*\(/,
  /^import\s+[\w.]*[._\d][\w.]*(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*$/,
  /^import\s+\w+(?:\s+as\s+\w+|(?:\s*,\s*\w+)+)$/,
];

const PYTHON_WEAK: readonly RegExp[] = [
  /^[\w.]+(?:\[[^\]]*\])?\s*(?:[-+*/%|&^@]|\/\/|\*\*|>>|<<)?=(?!=)\s*\S/,
  /^[\w.]+\s*\(.*\)$/,
  /^(?:pass|break|continue|raise)$/,
  /^(?:del|global|nonlocal|import)\s+\w/,
  /^@[\w.]+$/,
  /^\w+\s*:\s*[\w[\], .]+=\s*\S/,
  /^(?:""|\w+)\s*:\s*\S.*,$/,
  /\blambda\b.*:/,
];

function classifyPython(code: string): CodeKind | undefined {
  if (CLOSER_RE.test(code) || /^(?:else|try|finally|except)\s*:$/.test(code)) {
    return 'closer';
  }
  if (PYTHON_STRONG.some((re) => re.test(code))) {
    return 'strong';
  }
  const condition = /^(?:(?:el)?if|while|assert)\s+(.+?):?$/.exec(code);
  if (condition && (code.endsWith(':') || code.startsWith('assert'))) {
    return isCodeExpression(condition[1]) ? 'strong' : 'weak';
  }
  return returnKind(code) ?? (PYTHON_WEAK.some((re) => re.test(code)) ? 'weak' : undefined);
}

const LUA_STRONG: readonly RegExp[] = [
  /^local\s+function\s+[\w.]+\s*\(/,
  /^local\s+\w+(?:\s*<\w+>)?(?:\s*,\s*\w+(?:\s*<\w+>)?)*\s*=\s*\S/,
  /^function\s+[\w.:]+\s*\(/,
  /^for\s+\w+\s*=\s*.+\s+do$/,
  /^for\s+[\w, ]+\s+in\s+.+\s+do$/,
  /^(?:local\s+\w+\s*=\s*)?require\s*\(?\s*""/,
  /^print\s*\(/,
  /^[\w.]+:\w+\s*\(.*\)$/,
  /^self\.\w+(?:\.\w+)*\s*(?:=(?!=)|\()/,
  /^\w+(?:\.\w+)+\s*\(.*\)$/,
  /^[\w.]+(?:\[[^\]]*\])?\s*=\s*(?:[A-Za-z_][\w.:]*\(|\{)/,
];

const LUA_WEAK: readonly RegExp[] = [
  /^[\w.]+(?:\[[^\]]*\])?\s*=(?!=)\s*\S/,
  /^[\w.:]+\s*\(.*\)$/,
  /\.\.|~=|==/,
  /^(?:local\s+\w+|break|goto\s+\w+)$/,
];

function classifyLua(code: string): CodeKind | undefined {
  if (CLOSER_RE.test(code) || /^(?:end|else|do|repeat)\b[\s),;]*$/.test(code)) {
    return 'closer';
  }
  if (LUA_STRONG.some((re) => re.test(code))) {
    return 'strong';
  }
  const condition = /^(?:(?:else)?if\s+(.+)\s+then\b|while\s+(.+)\s+do$|until\s+(.+)$)/.exec(code);
  if (condition) {
    return isCodeExpression(condition[1] ?? condition[2] ?? condition[3]) ? 'strong' : 'weak';
  }
  return returnKind(code) ?? (LUA_WEAK.some((re) => re.test(code)) ? 'weak' : undefined);
}

const MODIFIERS =
  '(?:public|private|protected|internal|static|final|override|async|abstract|virtual|sealed|readonly|const|synchronized|extern|partial|unsafe|default|native|transient|volatile|strictfp)';

const TYPED_STRONG: readonly RegExp[] = [
  /;$/,
  /\{$/,
  /^(?:if|for|foreach|while|using|lock|fixed)\s*\(.*\)\s*[^\s)]/,
  /^(?:\}\s*)?else\s+if\s*\(/,
  /^\}\s*(?:else|catch|finally)\b/,
  new RegExp(`^(?:${MODIFIERS}\\s+)+[\\w<>\\[\\],.? ]*\\(.*\\)\\s*(?:=>.*|throws\\s+[\\w., ]+)?$`),
  new RegExp(`^(?:${MODIFIERS}\\s+)*(?:class|interface|enum|record|struct)\\s+[A-Z]\\w*(?:<[^>]*>)?\\s*(?:[:({]|extends\\b|implements\\b|$)`),
  /^(?:namespace|package)\s+\w+(?:\.\w+)+$/,
  /^@[A-Z]\w*(?:\.\w+)*\s*\(.*\)$/,
  /^\[[A-Z][\w.]*\s*\(.*\)\]$/,
  /^throw\s+new\s+[\w.]+/,
  /^(?:this|base|super)\.[\w.]+\s*(?:[-+*/%&|^]?=(?!=)|\()/,
  /\)\s*,$/,
];

const TYPED_WEAK: readonly RegExp[] = [
  /^[\w.[\]]+\s*(?:[-+*/%&|^]|<<|>>>?|\?\?)?=(?![=>])\s*\S/,
  /^[\w.]+(?:<[^>]*>)?\s*\(.*\)$/,
  /=>|->|::|&&|\|\||===?|!=|\+\+/,
  /^(?:case\s.+|default\s*):$/,
  /^(?:if|for|foreach|while|switch|catch|using|lock|fixed|synchronized)\s*\(/,
  /^@[A-Z]\w*$/,
  /^\[[A-Z][\w.]*\]$/,
  /^(?:break|continue|new|var|throw)\b/,
];

function classifyTyped(code: string): CodeKind | undefined {
  if (CLOSER_RE.test(code) || BARE_OPENER_RE.test(code)) {
    return 'closer';
  }
  if (PROPERTY_OPENER_RE.test(code)) {
    return 'weak';
  }
  if (TYPED_STRONG.some((re) => re.test(code))) {
    return 'strong';
  }
  return returnKind(code) ?? (TYPED_WEAK.some((re) => re.test(code)) ? 'weak' : undefined);
}

const CSS_DECLARATION_RE = /^(?:--?[\w-]+|[a-z][a-z\d-]*)\s*:\s*([^;{}]+);$/;
const CSS_OPEN_DECLARATION_RE = /^(--?[\w-]+|[a-z][a-z\d-]*)\s*:\s*([^;{}]+)$/;
const CSS_SELECTOR_RE = /^(?:[.#&:*[>+~]|[a-z][\w-]*(?=[\s.#:[>+~,{]|$))[^;{}]*\{$/;
const CSS_INLINE_RULE_RE = /^((?:[.#&:*[>+~]|[a-z][\w-]*(?=[\s.#:[>+~,{]))[^;{}]*)\{([^{}]*)\}$/;

const STYLE_STRONG: readonly RegExp[] = [
  /^[$@][\w-]+\s*:\s*[^;]+;$/,
  /^@(?:media|supports|include|extend|import|use|forward|mixin|function|if|else|each|for|while|return|keyframes|font-face|page|layer|container|charset|namespace)\b.*[;{]$/,
  /^[.#][\w-]+\s*\(.*\)\s*;$/,
];

/** Properties that make an unterminated `name: value` line read as a declaration. */
const CSS_PROPERTIES = wordSet(
  'align-items animation background background-color border border-radius bottom box-shadow box-sizing color content cursor display flex flex-direction font font-family font-size font-weight gap grid grid-template-columns height justify-content left letter-spacing line-height margin margin-bottom margin-left margin-right margin-top max-height max-width min-height min-width opacity outline overflow padding padding-bottom padding-left padding-right padding-top pointer-events position right text-align text-decoration top transform transition visibility white-space width z-index',
);

/** `width: 100%; height: auto;` or `.old { color: red; }` on one line. */
function isInlineRuleOrDeclarations(code: string): boolean {
  const rule = CSS_INLINE_RULE_RE.exec(code);
  if (rule) {
    return countProseWords(rule[1]) === 0 && isDeclarationList(rule[2]);
  }
  return code.endsWith(';') && isDeclarationList(code);
}

function isDeclarationList(text: string): boolean {
  const parts = text
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  return (
    parts.length > 0 &&
    parts.every((part) => {
      const declaration = CSS_OPEN_DECLARATION_RE.exec(part);
      return declaration !== null && countProseWords(declaration[2]) === 0;
    })
  );
}

function classifyStyle(code: string): CodeKind | undefined {
  if (CLOSER_RE.test(code)) {
    return 'closer';
  }
  const declaration = CSS_DECLARATION_RE.exec(code);
  if (declaration) {
    return countProseWords(declaration[1]) === 0 ? 'strong' : undefined;
  }
  if (STYLE_STRONG.some((re) => re.test(code)) || isInlineRuleOrDeclarations(code)) {
    return 'strong';
  }
  if (CSS_SELECTOR_RE.test(code)) {
    return countProseWords(code) === 0 ? 'strong' : undefined;
  }
  const open = CSS_OPEN_DECLARATION_RE.exec(code);
  if (open && CSS_PROPERTIES.has(open[1]) && countProseWords(open[2]) === 0) {
    return 'weak';
  }
  return /^(?:[.#&][\w-][^;{}]*|[a-z][\w-]*(?:[.:#[][^;{}]*)?),$/.test(code) ? 'weak' : undefined;
}

// ------------------------------------------------------------------ markup

const CLOSING_TAGS_RE = /^(?:<\/[A-Za-z][\w.:-]*\s*>\s*)+$/;
const TAG_START_RE = /^<[A-Za-z][\w.:-]*(?=[\s/>]|$)/;
const OPEN_TAG_ONLY_RE = /^<[A-Za-z][\w.:-]*(?:\s+[\w:@.-]+(?:=(?:""|\{[^{}]*\}|[\w.-]+))?)*$/;
const ATTRIBUTES_RE = /^[\w:@.-]+=(?:""|\{[^{}]*\})(?:\s+[\w:@.-]+(?:=(?:""|\{[^{}]*\}|[\w.-]+))?)*\s*\/?>?$/;

/**
 * HTML/JSX markup. In HTML every tag line is code; in JS comments a tag line
 * whose text reads like a sentence is documentation and is left to the prose checks.
 */
function classifyMarkup(code: string, html: boolean): CodeKind | undefined {
  if (code === '/>' || code === '>' || CLOSING_TAGS_RE.test(code)) {
    return 'closer';
  }
  if (TAG_START_RE.test(code)) {
    if (code.endsWith('>')) {
      return html || countProseWords(code.replace(/<[^<>]*>/g, ' ')) < 2 ? 'strong' : undefined;
    }
    return OPEN_TAG_ONLY_RE.test(code) ? 'strong' : undefined;
  }
  return ATTRIBUTES_RE.test(code) ? 'weak' : undefined;
}

// ------------------------------------------------------------------ statements

/** Statements that may compare or compute (`if (a === b) {`, `return x - 1;`). */
const CONTROL_START_RE = /^(?:if|elif|elseif|while|for|foreach|until|switch|case|else|do|return|assert)\b/;
const DECLARATION_START_RE =
  /^(?:const|let|var|local|def|class|interface|enum|struct|record|function|import|from|export|require|using|namespace|package|declare|public|private|protected|internal|static|final|abstract|override|async|await|new|delete|del|throw|raise|yield|break|continue|goto|pass|try|catch|repeat|with|lock|print)\b/;
const ASSIGNMENT_RE = /(?<![=!<>~])=(?![=>])/;
const INCREMENT_RE = /[\w$\])](?:\+\+|--)|(?:\+\+|--)[\w$]/;
const CALL_STATEMENT_RE = /^[\w$.:?[\]"]+\s*\(.*(?:\)\s*;?|\{)$/;
const DECORATOR_RE = /^@[\w.]+\s*\(|^\[[A-Z][\w.]*(?:\(.*\))?\]$/;
const COMPARISON_RE = /[=!]==?|[<>]=/;
const ARITHMETIC_ON_RESULT_RE = /[)\]]\s*[-+*/%]\s*[\w$(]/;

/**
 * True when one line of code would do something on its own: a declaration,
 * assignment, call, control statement or markup. Bare expressions such as
 * `a.b?.c;`, `Math.pow(2, 53) - 1` or `x !== y` are quoted values, not dead code.
 */
export function isStatementLike(line: string, language: CanonicalLanguage): boolean {
  const family = familyOf(language);
  const code = codeText(line, language);
  if (family === 'style' || /^<[A-Za-z/!]/.test(code) || CONTROL_START_RE.test(code)) {
    return true;
  }
  const outer = topLevel(code);
  if (!ASSIGNMENT_RE.test(outer) && (COMPARISON_RE.test(outer) || ARITHMETIC_ON_RESULT_RE.test(outer))) {
    return false;
  }
  return (
    DECLARATION_START_RE.test(code) ||
    ASSIGNMENT_RE.test(outer) ||
    INCREMENT_RE.test(outer) ||
    CALL_STATEMENT_RE.test(code) ||
    DECORATOR_RE.test(code)
  );
}

/** The line trimmed, with string literals blanked and a trailing comment of the code dropped. */
export function codeText(line: string, language: CanonicalLanguage): string {
  const family = familyOf(language);
  return stripTrailingComment(neutralize(line.trim(), family), family);
}

/** True when the line assigns at its top level: `x = 1`, `const total = f();`, `a.b += c`. */
export function isAssignment(line: string, language: CanonicalLanguage): boolean {
  return ASSIGNMENT_RE.test(topLevel(codeText(line, language)));
}

/** True when the statement produces a value a trailing comment may describe: `x = 1;`, `return y`. */
export function isValueStatement(line: string, language: CanonicalLanguage): boolean {
  return isAssignment(line, language) || /^(?:return|yield)\b/.test(codeText(line, language));
}

/** True when every bracket the line closes was opened on it, and the other way round. */
export function hasBalancedBrackets(line: string, language: CanonicalLanguage): boolean {
  const code = codeText(line, language);
  const count = (re: RegExp): number => code.match(re)?.length ?? 0;
  return !closesUnopenedBracket(code) && count(/[([{]/g) === count(/[)\]}]/g);
}

const C_STATEMENT_START_RE = /^(?:const|let|var|import|export|if|for|foreach|while|do|switch|return|throw|try|using|namespace|package)\b/;
const PYTHON_STATEMENT_START_RE =
  /^(?:def|class|import|from|return|raise|del|pass|assert|global|nonlocal|try|except|finally|elif|while|with|break|continue)\b/;
const PYTHON_BLOCK_OPENER_RE = /^(?:if|for|else|async\s+(?:def|for|with))\b.*:$/;

/**
 * True when the line is a statement that cannot stand inside an expression,
 * an argument list or an object literal: `var x = y;`, `return 1`, `def f():`.
 * Members of a TypeScript type literal (`name: string;`) do not count.
 */
export function isStandaloneStatement(line: string, language: CanonicalLanguage): boolean {
  const code = codeText(line, language);
  if (familyOf(language) === 'python') {
    return PYTHON_STATEMENT_START_RE.test(code) || PYTHON_BLOCK_OPENER_RE.test(code);
  }
  if (C_STATEMENT_START_RE.test(code)) {
    return true;
  }
  return /;$/.test(code) && (ASSIGNMENT_RE.test(topLevel(code)) || /\)\s*;$/.test(code) || /;\s*\S/.test(code));
}

/** True for a JS/TS `import … from` or `export …` declaration (not a dynamic `import()`). */
export function isModuleDeclaration(line: string, language: CanonicalLanguage): boolean {
  return familyOf(language) === 'js' && /^(?:import\s+(?:type\s+)?[\w$*{]|import\s*""|export\s)/.test(codeText(line, language));
}

/**
 * `add(1, 2); // 3`, `xs.map(f) // => [2, 4]` – an expression followed by a
 * comment showing its result is a REPL-style example, not disabled code.
 */
export function showsOutput(line: string, language: CanonicalLanguage): boolean {
  const family = familyOf(language);
  const marker = family === 'python' ? /\s#\s*/ : family === 'lua' ? /\s--\s*/ : family === 'js' || family === 'java' || family === 'csharp' ? /\s\/\/\s*/ : undefined;
  const code = neutralize(line.trim(), family);
  const match = marker?.exec(code);
  if (!match || match.index === 0) {
    return false;
  }
  const note = code.slice(match.index + match[0].length).trim();
  const expression = code.slice(0, match.index).trim();
  return OUTPUT_ARROW_RE.test(note) || (OUTPUT_VALUE_RE.test(note) && !ASSIGNMENT_RE.test(topLevel(expression)));
}

/** `for (i, nb) in invalid if i < n]` – the line continues a bracket opened on an earlier line. */
function closesUnopenedBracket(code: string): boolean {
  let depth = 0;
  for (const ch of code) {
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth < 0) {
        return true;
      }
    }
  }
  return false;
}

/** `code` with everything inside brackets removed: `f(a == b) + 1` → `f() + 1`. */
function topLevel(code: string): string {
  let depth = 0;
  let out = '';
  for (const ch of code) {
    const opens = ch === '(' || ch === '[' || ch === '{';
    const closes = ch === ')' || ch === ']' || ch === '}';
    if (closes) {
      depth = Math.max(0, depth - 1);
    }
    if (depth === 0) {
      out += ch;
    }
    if (opens) {
      depth++;
    }
  }
  return out;
}
