/**
 * `debug-statement` – debugging leftovers: `console.log`, `debugger`,
 * `print`, `breakpoint()`, `pdb.set_trace()`, `Debug.WriteLine`,
 * `System.out.println`, `printStackTrace()` …
 *
 * Code that is meant to be there is left alone:
 *  - calls guarded by a verbosity / debug switch (`if verbose:`, `if (options.debug)`, `debug && …`);
 *  - lines where another linter was told so (`eslint-disable… no-console`, `# noqa: T201`, `NOSONAR`);
 *  - plain program output (`print`, `console.log`, `System.out`, `Console.Write*`) in executable
 *    scripts, `__main__` modules and blocks, example / bin / benchmark / scripts folders, build scripts
 *    and tool configurations at a project root (`esbuild.mjs`, `webpack.config.js`), C# console
 *    programs, CLI commands and functions whose job is output (`main`, `usage`, `print_report`, `showHelp` …);
 *  - logging wrappers that forward their arguments (`console.log(...args)`, `print(*args)`) and
 *    Python prints with formatting arguments (`end=`, `sep=`, `flush=`, `file=`).
 *
 * The fix removes the call only where it is a statement of its own; it is
 * `safe` when the arguments are free of side effects and `review` otherwise.
 */
import { passEdit } from '../core/fixes';
import { t } from '../core/i18n';
import type { Region } from '../core/lexer';
import type { SourceFile } from '../core/source';
import type { Finding, Rule, ScanOptions } from '../core/types';
import {
  argumentsHaveSideEffects,
  guardingConditions,
  hasOnlyLiteralArguments,
  insideTryBody,
  isIdentifierChar,
  matchesIn,
  nestingDepth,
  nextNonSpace,
  previousNonSpace,
  pythonHeaders,
  RangeMatcher,
  receiverStart,
  removeCallStatementEdit,
  startsLogicalLine,
  wordBefore,
} from './callAnalysis';

interface DebugCall {
  /** Start of the reported range: the callee, or a one-liner `import pdb;` before it. */
  start: number;
  /** Offset of the `(` that opens the argument list. */
  open: number;
  /** Callee as written, without whitespace – `console.log`, `pdb.set_trace`. */
  callee: string;
  /** Writes regular program output (`print`, `console.log`) rather than entering a debugger. */
  output: boolean;
  /** Removal always deserves a look, e.g. `printStackTrace()` is often a catch block's only statement. */
  alwaysReview?: boolean;
}

/** Half-open offset range. */
type Span = readonly [start: number, end: number];

/** Searches of a file's script regions, shared by all of them so that an HTML file is searched once, not once per `<script>`. */
interface RegionSearches {
  console: RangeMatcher;
  debugger: RangeMatcher;
}

const CONSOLE_CALL_RE =
  /(?<![\p{L}\p{N}_$.#])(?:(?:window|globalThis)\s*\.\s*)?console\s*\??\.\s*([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:\?\.\s*)?\(/gu;
const DEBUGGER_RE = /(?<![\p{L}\p{N}_$.])debugger(?![\p{L}\p{N}_$])/gu;
/** Console methods that print program output – in scripts, timings and groups are part of it. */
const CONSOLE_OUTPUT_METHODS: ReadonlySet<string> = new Set(['log', 'info', 'table', 'dir', 'time', 'timeEnd', 'timeLog', 'group', 'groupCollapsed', 'groupEnd']);
/** Words after which an expression may follow on the same line; any other word before `console` means JSX text. */
const EXPRESSION_KEYWORDS: ReadonlySet<string> = new Set(['return', 'await', 'void', 'typeof', 'else', 'do', 'yield', 'case', 'in', 'of', 'throw']);

const PYTHON_CALL_RE =
  /(?<![\p{L}\p{N}_.])((?:i?pdb|pudb)\s*\.\s*set_trace|IPython\s*\.\s*embed|pprint\s*\.\s*pprint|breakpoint|pprint|print|ic|embed)\s*\(/gu;
const PYTHON_OUTPUT_CALLS: ReadonlySet<string> = new Set(['print', 'pprint', 'pprint.pprint']);
const PYTHON_DECLARATIONS: ReadonlySet<string> = new Set(['def', 'class']);
const ICECREAM_IMPORT_RE = /^[ \t]*from[ \t]+icecream[ \t]+import\b[^\r\n]*\bic\b/m;
const IPYTHON_EMBED_IMPORT_RE = /^[ \t]*from[ \t]+IPython[ \t]+import\b[^\r\n]*\bembed\b/m;
const ONE_LINER_IMPORT_RE = /^([ \t]*)(?:import[ \t]+(?:i?pdb|pudb|IPython)|from[ \t]+(?:IPython|icecream)[ \t]+import[ \t][^;\r\n]*);[ \t]*$/;
/** `print(…, end=…)` and friends: output formatted on purpose. */
const PRINT_FORMATTING_ARGUMENT_RE = /(?<![\p{L}\p{N}_.])(?:file|end|sep|flush)\s*=(?!=)/u;
/** Direct use of stdout after prints – `sys.stdout.flush()`, `sys.stdout.buffer.write(body)` – shows the output matters. */
const STDOUT_USE_RE = /^\s*;?\s*sys\s*\.\s*stdout\s*\.\s*(?:flush|write|buffer)\b/;
const PRINT_STATEMENT_RE = /^\s*print\s*\(/;
/** How far a run of prints is followed to the stdout use ending it. */
const MAX_PRINT_RUN_LINES = 20;
const MAX_FLUSH_DISTANCE = 40;
const OUTPUT_CAPTURE_RE = /^\s*(?:async\s+)?with\b.*\b(?:redirect_std(?:out|err)|captured?_(?:stdout|stderr|output))\b/;
/**
 * `fileinput.input(path, inplace=True)` redirects stdout into the file being
 * rewritten, so a `print` there writes the file's new content.
 */
const FILEINPUT_RE = /\bfileinput\b/;
const FILEINPUT_INPLACE_RE = /\binplace\b|\b(?:input|FileInput)\s*\([^()]*,/;
const inplaceCache = new WeakMap<SourceFile, boolean>();

/** True when the file may rewrite files in place with `fileinput`, where every `print` can be the output. */
function rewritesInPlace(file: SourceFile): boolean {
  let result = inplaceCache.get(file);
  if (result === undefined) {
    result = FILEINPUT_RE.test(file.codeOnly) && FILEINPUT_INPLACE_RE.test(file.codeOnly);
    inplaceCache.set(file, result);
  }
  return result;
}

/** `pprint(obj, stream=f)`, `pprint(obj, width=…)`: written to a stream or formatted on purpose. */
const PPRINT_ARGUMENT_RE =/(?<![\p{L}\p{N}_.])(?:stream|indent|width|depth|compact|sort_dicts|underscore_numbers)\s*=(?!=)/u;
const MAIN_GUARD_RE =
  /^[ \t]*if[ \t(]+(?:__name__[ \t]*==[ \t]*(['"])__main__\1|(['"])__main__\2[ \t]*==[ \t]*__name__)[ \t)]*:/gm;
const PYTHON_DEF_RE = /^[ \t]*(?:async[ \t]+)?def[ \t]+([\p{L}_][\p{L}\p{N}_]*)[ \t]*\(/gmu;
/** `main`, `usage`, `print_report`, `DumpRelations`, `cmd.Cmd` help topics `help_x`, module self-tests `_test` … */
const PYTHON_OUTPUT_FUNCTION_RE =
  /^_?(?:[Mm]ain|cli|run_cli|[Uu]sage|[Hh]elp|help_\w+|report|summary|summarize|show|display|dump|demo|_?test|selftest|(?:[Pp]rint|[Ss]how|[Dd]isplay|[Rr]eport|[Dd]ump)(?:_\w+|[A-Z]\w*))$/;
/** Logging helpers: `log`, `debug`, `warn` … whatever they call is their implementation. */
const PYTHON_LOGGING_FUNCTION_RE = /^_?(?:log|debug|trace|info|warn|warning|error|fatal|critical|success|verbose)$/;
const CLI_DECORATOR_RE = /^@[\w.]*\b(?:command|group)\b/;
/** Names called as plain functions (not methods) – in a `__main__` block, the script's entry points. */
const PLAIN_CALL_RE = /(?<![\p{L}\p{N}_$.])([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/gu;
/** Keywords and built-ins that `PLAIN_CALL_RE` also matches. */
const NOT_CALLED_WORDS: ReadonlySet<string> = new Set([
  'if',
  'elif',
  'for',
  'while',
  'switch',
  'catch',
  'with',
  'function',
  'return',
  'typeof',
  'await',
  'new',
  'not',
  'and',
  'or',
  'in',
  'print',
  'require',
  'import',
  'super',
]);

/** Modules that parse a command line: their output is the program's interface. */
const PYTHON_CLI_IMPORT_RE = /^[ \t]*(?:import|from)[ \t]+(?:argparse|optparse|getopt|click|typer|fire|docopt)\b/m;
const JS_CLI_IMPORT_RE =
  /(?:\bfrom\s*|\brequire\s*\(\s*)(['"])(?:commander|yargs(?:\/[\w/]+)?|meow|cac|minimist|mri|sade|clipanion|@oclif\/core)\1/;
/** `if (require.main === module)`, `if (!module.parent)`, `if (import.meta.main)`: the script's entry point. */
const JS_MAIN_GUARD_RE =
  /\bif\s*\(\s*(?:require\.main\s*===?\s*module|module\s*===?\s*require\.main|!\s*module\.parent|import\.meta\.main)\s*\)/g;
/** `public static void main(String[] args)`, `static public void main(final String... a)`, `main(String args[])`. */
const JAVA_MAIN_RE = /\bstatic\s+(?:(?:public|final|synchronized)\s+)*void\s+main\s*\(\s*(?:final\s+)?(?:java\.lang\.)?String\b/;

/** What follows the name of a function declaration up to its parameter list: `f(`, `f = (`, `f: async function (`. */
const DECLARATION_PARAMETERS = String.raw`\s*(?:[:=]\s*(?:async\s*)?(?:function\b\s*)?)?\(`;
/** Declarations of functions whose job is output: `main(`, `void printUsage(`, `showHelp() {`, `const printReport = (` … */
const OUTPUT_FUNCTION_DECLARATION_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}_$.])(?:main|Main|cli|usage|help|report|summary|dump|demo|(?:[Pp]rint|[Ss]how|[Dd]isplay|[Rr]eport|[Dd]ump)[A-Z_][\p{L}\p{N}_$]*)` +
    DECLARATION_PARAMETERS,
  'gu',
);
const LOGGING_NAMES = String.raw`(?:log|debug|trace|info|warn(?:ing)?|error|fatal|success|verbose)`;
/** Declarations of logging helpers: `debug(msg) {`, `info: (msg) => …`; C# capitalizes them: `void Warn(string m) {`. */
const LOGGING_FUNCTION_DECLARATION_RE = new RegExp(String.raw`(?<![\p{L}\p{N}_$.])` + LOGGING_NAMES + DECLARATION_PARAMETERS, 'gu');
const CSHARP_LOGGING_FUNCTION_DECLARATION_RE = new RegExp(String.raw`(?<![\p{L}\p{N}_$.])` + LOGGING_NAMES + DECLARATION_PARAMETERS, 'giu');
/** Classes whose job is printing: `ShowInfo`, `TreePrinter`, test reporters – but not `Showcase`. */
const OUTPUT_CLASS_NAME_RE = /^(?:Print|Show|Dump)(?![a-z])|(?:Printer|Reporter|Dumper)$/;
/** Logging classes: `Log`, `ConsoleLogger`, `DebugConsole` – but not `Login`, `Catalog` or `Dialog`. */
const LOGGING_CLASS_NAME_RE = /^Log(?![a-z])|(?:Log|Logger|Logging|Console)$/;
const BRACE_CLASS_RE = /(?<![\p{L}\p{N}_$.])(?:class|struct|object)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu;
const PYTHON_CLASS_RE = /^[ \t]*class[ \t]+([\p{L}_][\p{L}\p{N}_]*)/gmu;
const MAX_CLASS_HEADER = 300;
/** What stands between the parameter list and an expression body: `(msg: string): void => console.log(msg)`. */
const EXPRESSION_ARROW_RE = /^[\s\p{L}\p{N}_$.,<>?:|[\]]*=>\s*(?!\{)/u;
/** What may stand between a parameter list and the body: return types, `throws` clauses, `=>`. */
const DECLARATION_TAIL_RE = /^[\s\p{L}\p{N}_$.,<>?:=|[\]]*$/u;
const MAX_DECLARATION_TAIL = 200;
/** A project root, or the root of a monorepo package: `''`, `packages/core/`. */
const PROJECT_ROOT = String.raw`^(?:(?:packages|apps|libs)[\\/][^\\/]+[\\/])?`;
/**
 * Folders and files whose console output is the point: examples, demos,
 * sandboxes, benchmarks, executables, command-line front ends, and the build /
 * dev scripts and build tool configurations of a project (or of a monorepo
 * package) – `scripts/`, `esbuild.mjs`, `build.ts`, `gulpfile.js`,
 * `webpack.config.js`, `vite.config.ts` – but not `src/app.config.ts`.
 */
const OUTPUT_PATH_RE = new RegExp(
  [
    String.raw`(?:^|[\\/])(?:bin|examples?|demos?|samples?|bench|benchmarks?|cli)[\\/]`,
    PROJECT_ROOT + String.raw`(?:scripts|tools)[\\/]`,
    PROJECT_ROOT +
      String.raw`(?:(?:es)?build\.[cm]?[jt]s|[^\\/]+\.config\.[cm]?[jt]s|(?:webpack|rollup|vite|jest)\.config\.[^\\/]+|(?:gulpfile|gruntfile)\.[^\\/]+)$`,
    String.raw`(?:^|[\\/])(?:cli|cmdline|command_line|bench|benchmarks?|__main__)\.(?:[cm]?[jt]sx?|py)$`,
    String.raw`^(?!(?:.*[\\/])?(?:src|lib)[\\/]).*(?:^|[\\/._-])(?:examples?|demos?|sandbox|playground)(?:[._-][^\\/]*)?\.(?:[cm]?[jt]sx?|py)$`,
  ].join('|'),
  'i',
);

/** Conditions that make a call deliberate: verbosity and debug switches. */
const DEBUG_SWITCH_RE = /verbos|quiet|silent|debug|trac(?:e|ing)|dry_?run|interactive/i;
/** Switches for printing itself – `if self.verb:`, `if PRINT_TIMING:`, `if (shouldPrint)` – but not `fingerprint`. */
const OUTPUT_SWITCH_RE = /(?<![a-z])print|Print|PRINT|\bverb\b/;
const ESLINT_DISABLE_RE = /\beslint-disable(-next-line|-line)?\b(.*)/;
const NOQA_RE = /\bnoqa\b(?::\s*([\w ,]+))?/i;
const DEBUG_LINT_RULE_RE = /\b(?:no-console|no-debugger|T20[0-9]?|T10[0-9]?)\b/;

const CSHARP_CALL_RE =
  /(?<![\p{L}\p{N}_$.])(?:(?:global::)?(?:System\s*\.\s*Diagnostics|UnityEngine|System)\s*\.\s*)?(Debug|Trace|Debugger|Console)\s*\.\s*([\p{L}_][\p{L}\p{N}_]*)\s*\(/gu;
const CSHARP_DEBUG_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['Debug', new Set(['WriteLine', 'Write', 'Print', 'WriteIf', 'WriteLineIf', 'Log', 'LogFormat'])],
  ['Trace', new Set(['WriteLine'])],
  ['Debugger', new Set(['Break', 'Launch'])],
  ['Console', new Set(['WriteLine', 'Write'])],
]);
const CSHARP_MAIN_RE = /\bstatic\s+(?:async\s+)?(?:void|int|Task(?:\s*<\s*int\s*>)?)\s+Main\s*\(/;
const CSHARP_PROGRAM_FILE_RE = /(?:^|[\\/])Program\.cs$/i;

const JAVA_PRINT_RE = /(?<![\p{L}\p{N}_$.])System\s*\.\s*(?:out|err)\s*\.\s*(?:println|print|printf)\s*\(/gu;
const JAVA_STACK_TRACE_RE = /\.\s*printStackTrace\s*\(\s*\)/g;

const LUA_CALL_RE = /(?<![\p{L}\p{N}_.:])(print|debug\s*\.\s*debug)\s*\(/gu;
const LUA_DECLARATIONS: ReadonlySet<string> = new Set(['function']);

/** Arguments forwarded unchanged – the mark of a logging wrapper: `...args`, `*args, **kwargs`, Lua `...`. */
const FORWARDED_ARGUMENTS_RE = /(?:^|,)\s*(?:\.\.\.\s*[\p{L}_$][\p{L}\p{N}_$]*|\*{1,2}\s*[\p{L}_][\p{L}\p{N}_]*|\.\.\.)\s*(?=,|$)/u;

function compact(text: string): string {
  return text.replace(/\s+/g, '');
}

/** The callee as written, whitespace removed except between words: `console.log`, `new Error(msg).printStackTrace`. */
function calleeText(file: SourceFile, start: number, open: number): string {
  const text = file.text.slice(start, open).trim();
  const separator = (space: string, at: number): string =>
    isIdentifierChar(text[at - 1]) && isIdentifierChar(text[at + space.length]) ? ' ' : '';
  return text.replace(/\s+/g, separator).replace(/\?\.$/, '');
}

/** The union of `spans` as sorted, disjoint spans. */
function mergeSpans(spans: readonly Span[]): Span[] {
  const merged: Array<[number, number]> = [];
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/** True when `offset` lies in one of the sorted, disjoint `spans`. */
function inSpans(spans: readonly Span[], offset: number): boolean {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid][0] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo > 0 && offset < spans[lo - 1][1];
}

/** `obj.print(`, Lua `obj:print(` and `def print(` are not calls of the global function. */
function isMemberOrDeclaration(code: string, start: number, declarations: ReadonlySet<string>, accessors = '.'): boolean {
  const before = previousNonSpace(code, start);
  return (before >= 0 && accessors.includes(code[before])) || declarations.has(wordBefore(code, start));
}

// ------------------------------------------------------------------ deliberate debugging

function isBehindDebugSwitch(file: SourceFile, offset: number): boolean {
  return guardingConditions(file, offset).some((condition) => DEBUG_SWITCH_RE.test(condition) || OUTPUT_SWITCH_RE.test(condition));
}

/** Returns a predicate for lines on which another linter has been told that debug output is intended. */
function lintAllowedLines(file: SourceFile): (line: number) => boolean {
  const lines = new Set<number>();
  let fromLine = Number.POSITIVE_INFINITY;
  for (const comment of file.comments) {
    const eslint = ESLINT_DISABLE_RE.exec(comment.content);
    if (eslint) {
      const rules = eslint[2].split('--')[0];
      if (rules.trim() !== '' && !DEBUG_LINT_RULE_RE.test(rules)) {
        continue;
      }
      if (eslint[1] === '-line') {
        lines.add(comment.startLine);
      } else if (eslint[1] === '-next-line') {
        lines.add(comment.endLine + 1);
      } else {
        fromLine = Math.min(fromLine, comment.startLine);
      }
      continue;
    }
    const noqa = NOQA_RE.exec(comment.content);
    if ((noqa && (noqa[1] === undefined || DEBUG_LINT_RULE_RE.test(noqa[1]))) || /\bNOSONAR\b/.test(comment.content)) {
      lines.add(comment.startLine);
    }
  }
  return (line) => line >= fromLine || lines.has(line);
}

// ------------------------------------------------------------------ intended output

/** Body of a Python block whose header ends with the `:` at `colon` – one line, or the following more-indented lines. */
function pythonBlock(file: SourceFile, headerLine: number, colon: number): Span {
  const colonLine = file.lineAt(colon);
  const lineEnd = file.lineEnd(colonLine);
  if (file.codeOnly.slice(colon + 1, lineEnd).trim() !== '') {
    return [colon + 1, lineEnd];
  }
  const indent = file.indentWidth(headerLine);
  for (let line = colonLine + 1; line < file.lineCount; line++) {
    if (startsLogicalLine(file, line) && file.indentWidth(line) <= indent) {
      return [lineEnd, file.lineStart(line)];
    }
  }
  return [lineEnd, file.text.length];
}

/** Offset of the `:` that ends a header, searching from `from` on the same line and skipping brackets; -1 if none. */
function headerColon(file: SourceFile, from: number): number {
  const code = file.codeOnly;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (ch === ':') {
      return i;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      const close = file.findMatchingBracket(i);
      if (close < 0) {
        return -1;
      }
      i = close;
    } else if (ch === '\n' || ch === '\r') {
      return -1;
    }
  }
  return -1;
}

function hasCliDecorator(file: SourceFile, defLine: number): boolean {
  for (let line = defLine - 1; line >= 0; line--) {
    const text = file.noCommentsLineText(line).trim();
    if (text === '' || nestingDepth(file, file.lineStart(line)) > 0) {
      continue;
    }
    if (!text.startsWith('@')) {
      return false;
    }
    if (CLI_DECORATOR_RE.test(text)) {
      return true;
    }
  }
  return false;
}

/** Where program output is the purpose of the code, and where any debug call is the implementation of logging. */
interface OutputSpans {
  readonly output: readonly Span[];
  readonly logging: readonly Span[];
}

/** `__main__` blocks, CLI commands, output functions and classes, and logging helpers of a Python file. */
function pythonOutputSpans(file: SourceFile): OutputSpans {
  const output: Span[] = [];
  const logging: Span[] = [];
  for (const m of matchesIn(MAIN_GUARD_RE, file.noComments, 0, file.text.length)) {
    output.push(pythonBlock(file, file.lineAt(m.index), m.index + m[0].length - 1));
  }
  const entryPoints = plainCallees(file, output);
  for (const m of matchesIn(PYTHON_CLASS_RE, file.codeOnly, 0, file.text.length)) {
    const spans = LOGGING_CLASS_NAME_RE.test(m[1]) ? logging : OUTPUT_CLASS_NAME_RE.test(m[1]) ? output : undefined;
    const colon = spans ? headerColon(file, m.index + m[0].length) : -1;
    if (spans && colon >= 0) {
      spans.push(pythonBlock(file, file.lineAt(m.index), colon));
    }
  }
  for (const m of matchesIn(PYTHON_DEF_RE, file.codeOnly, 0, file.text.length)) {
    const line = file.lineAt(m.index);
    const isOutput = PYTHON_OUTPUT_FUNCTION_RE.test(m[1]) || entryPoints.has(m[1]) || hasCliDecorator(file, line);
    const spans = PYTHON_LOGGING_FUNCTION_RE.test(m[1]) ? logging : isOutput ? output : undefined;
    const close = spans ? file.findMatchingBracket(m.index + m[0].length - 1) : -1;
    const colon = close < 0 ? -1 : headerColon(file, close + 1);
    if (spans && colon >= 0) {
      spans.push(pythonBlock(file, line, colon));
    }
  }
  return { output, logging };
}

/** Names of the functions called as plain functions (`main()`, not `unittest.main()`) inside `spans`. */
function plainCallees(file: SourceFile, spans: readonly Span[]): Set<string> {
  const names = new Set<string>();
  for (const [start, end] of spans) {
    for (const m of matchesIn(PLAIN_CALL_RE, file.codeOnly, start, end)) {
      if (!NOT_CALLED_WORDS.has(m[1])) {
        names.add(m[1]);
      }
    }
  }
  return names;
}

/** Bodies of the functions whose declarations `re` matches up to the `(` of the parameter list. */
function braceFunctionBodies(file: SourceFile, re: RegExp): Span[] {
  const code = file.codeOnly;
  const spans: Span[] = [];
  for (const m of matchesIn(re, code, 0, code.length)) {
    const close = file.findMatchingBracket(m.index + m[0].length - 1);
    const arrow = close < 0 ? null : EXPRESSION_ARROW_RE.exec(code.slice(close + 1, close + 1 + MAX_DECLARATION_TAIL));
    if (arrow) {
      const body = close + 1 + arrow[0].length;
      spans.push([body, file.lineEnd(file.lineAt(body))]);
      continue;
    }
    const tail = close < 0 ? -1 : code.slice(close + 1, close + 1 + MAX_DECLARATION_TAIL).search(/[{;]/);
    const brace = close + 1 + tail;
    if (tail < 0 || code[brace] !== '{' || !DECLARATION_TAIL_RE.test(code.slice(close + 1, brace))) {
      continue;
    }
    const end = file.findMatchingBracket(brace);
    if (end > brace) {
      spans.push([brace, end]);
    }
  }
  return spans;
}

/** Bodies of the brace-language classes whose names `nameRe` matches. */
function classBodies(file: SourceFile, nameRe: RegExp): Span[] {
  const code = file.codeOnly;
  const spans: Span[] = [];
  for (const m of matchesIn(BRACE_CLASS_RE, code, 0, code.length)) {
    const from = m.index + m[0].length;
    const tail = nameRe.test(m[1]) ? code.slice(from, from + MAX_CLASS_HEADER).search(/[{;]/) : -1;
    const brace = from + tail;
    const end = tail < 0 || code[brace] !== '{' ? -1 : file.findMatchingBracket(brace);
    if (end > brace) {
      spans.push([brace, end]);
    }
  }
  return spans;
}

/** Statements guarded by `if (require.main === module)` and its variants. */
function jsMainGuardSpans(file: SourceFile): Span[] {
  const code = file.codeOnly;
  const spans: Span[] = [];
  for (const m of matchesIn(JS_MAIN_GUARD_RE, code, 0, code.length)) {
    const body = nextNonSpace(code, m.index + m[0].length);
    const end = code[body] === '{' ? file.findMatchingBracket(body) : file.lineEnd(file.lineAt(body));
    if (end > body) {
      spans.push([body, end]);
    }
  }
  return spans;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Output functions and classes in brace languages (`main`, `printUsage`, `TreePrinter` …), JS entry points, and logging helpers. */
function braceOutputSpans(file: SourceFile): OutputSpans {
  const output = [...braceFunctionBodies(file, OUTPUT_FUNCTION_DECLARATION_RE), ...classBodies(file, OUTPUT_CLASS_NAME_RE)];
  const guarded = jsMainGuardSpans(file);
  const entryPoints = [...plainCallees(file, guarded)].map(escapeRegExp);
  if (entryPoints.length > 0) {
    const declaration = String.raw`(?<![\p{L}\p{N}_$.])(?:${entryPoints.join('|')})` + DECLARATION_PARAMETERS;
    output.push(...braceFunctionBodies(file, new RegExp(declaration, 'gu')));
  }
  const loggingFunction = file.language === 'csharp' ? CSHARP_LOGGING_FUNCTION_DECLARATION_RE : LOGGING_FUNCTION_DECLARATION_RE;
  const logging = [...braceFunctionBodies(file, loggingFunction), ...classBodies(file, LOGGING_CLASS_NAME_RE)];
  return { output: [...output, ...guarded], logging };
}

/** Command-line programs: their output is their interface wherever it is written. */
function isCommandLineProgram(file: SourceFile): boolean {
  switch (file.language) {
    case 'python':
      return PYTHON_CLI_IMPORT_RE.test(file.codeOnly);
    case 'javascript':
    case 'typescript':
      return JS_CLI_IMPORT_RE.test(file.noComments);
    case 'java':
      return JAVA_MAIN_RE.test(file.codeOnly);
    default:
      return false;
  }
}

/** Returns a predicate telling whether a call is the purpose of the code: program output or a logging helper's implementation. */
function intendedOutput(file: SourceFile): (call: DebugCall) => boolean {
  const outputProgram = file.text.startsWith('#!') || OUTPUT_PATH_RE.test(file.fileName ?? '') || isCommandLineProgram(file);
  let spans: OutputSpans | undefined;
  return (call) => {
    if (call.output && outputProgram) {
      return true;
    }
    if (!spans) {
      const found = file.language === 'python' ? pythonOutputSpans(file) : braceOutputSpans(file);
      spans = { output: mergeSpans(found.output), logging: mergeSpans(found.logging) };
    }
    return (call.output && inSpans(spans.output, call.start)) || inSpans(spans.logging, call.start);
  };
}

// ------------------------------------------------------------------ JavaScript / TypeScript

/**
 * True when `start` lies in JSX text such as `<p>Call console.log(x)</p>`,
 * which the lexer cannot tell apart from code: the line before it ends with a
 * tag's `>` or with a plain word.
 */
function isJsxText(file: SourceFile, start: number): boolean {
  const code = file.codeOnly;
  const last = previousNonSpace(code, start);
  if (!file.jsx || last < file.lineStart(file.lineAt(start))) {
    return false;
  }
  if (code[last] === '>') {
    return code[last - 1] !== '=';
  }
  const word = wordBefore(code, start);
  return word !== '' && !EXPRESSION_KEYWORDS.has(word);
}

function consoleCalls(file: SourceFile, region: Region, options: ScanOptions, searches: RegionSearches): DebugCall[] {
  const calls: DebugCall[] = [];
  for (const m of searches.console.matchesIn(region.start, region.end)) {
    const method = m[1];
    if (!options.consoleMethods.includes(method) || isJsxText(file, m.index)) {
      continue;
    }
    const open = m.index + m[0].length - 1;
    calls.push({ start: m.index, open, callee: calleeText(file, m.index, open), output: CONSOLE_OUTPUT_METHODS.has(method) });
  }
  return calls;
}

/** `debugger` keywords that form a statement (not `obj.debugger` or `{ debugger: true }`), with their end offset. */
function debuggerStatements(file: SourceFile, region: Region, searches: RegionSearches): Span[] {
  const code = file.codeOnly;
  const statements: Span[] = [];
  for (const m of searches.debugger.matchesIn(region.start, region.end)) {
    const end = m.index + m[0].length;
    const next = nextNonSpace(code, end);
    const sameLine = next < code.length && file.lineAt(next) === file.lineAt(end);
    if (!sameLine || code[next] === ';' || code[next] === '}') {
      statements.push([m.index, end]);
    }
  }
  return statements;
}

function debuggerFinding(file: SourceFile, [start, end]: Span): Finding {
  const edit = removeCallStatementEdit(file, start, end);
  return {
    start,
    end,
    message: t('Debugger statement left in code'),
    key: 'debugger',
    fix: edit ? { title: t('Remove debugger statement'), safety: 'safe', edits: [edit] } : undefined,
  };
}

// ------------------------------------------------------------------ Python

/** True when `args` (an argument list) has a second argument: `pprint(obj, stream)`. */
function hasSecondArgument(args: string): boolean {
  let depth = 0;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
    } else if (ch === ',' && depth === 0 && args.slice(i + 1).trim() !== '') {
      return true;
    }
  }
  return false;
}

/**
 * True when the print ending at `close`, possibly followed by more prints,
 * is followed by `sys.stdout.flush()` – the long form of `print(…, flush=True)`
 * – or by writes to `sys.stdout`, as CGI scripts print headers before the body.
 */
function isFlushedAfter(file: SourceFile, close: number): boolean {
  let line = file.lineAt(close);
  const rest = file.noComments.slice(close + 1, Math.min(file.lineEnd(line), close + 1 + MAX_FLUSH_DISTANCE));
  if (rest.trim() !== '') {
    return STDOUT_USE_RE.test(rest);
  }
  for (let steps = 0; steps < MAX_PRINT_RUN_LINES; steps++) {
    line = file.nextCodeLine(line);
    const text = line < 0 ? '' : file.noCommentsLineText(line);
    if (!PRINT_STATEMENT_RE.test(text)) {
      return STDOUT_USE_RE.test(text);
    }
  }
  return false;
}

/**
 * `print()`, `print(…, end=…)`, a print flushed right after and
 * `pprint(obj, width=…)` format their output on purpose; `print(…, file=f)`
 * and `pprint(obj, f)` may write a file.
 */
function hasFormattingArguments(file: SourceFile, open: number, callee: string): boolean {
  const close = file.findMatchingBracket(open);
  if (close < open) {
    return false;
  }
  const args = file.codeOnly.slice(open + 1, close);
  if (callee === 'print') {
    return file.noComments.slice(open + 1, close).trim() === '' || PRINT_FORMATTING_ARGUMENT_RE.test(args) || isFlushedAfter(file, close);
  }
  return PPRINT_ARGUMENT_RE.test(args) || hasSecondArgument(args);
}

/** True inside `with redirect_stdout(buf):` or `with support.captured_stdout():`, where the output is data. */
function isCapturedOutput(file: SourceFile, offset: number): boolean {
  if (rewritesInPlace(file)) {
    return true;
  }
  for (const header of pythonHeaders(file, offset, true)) {
    if (OUTPUT_CAPTURE_RE.test(header)) {
      return true;
    }
  }
  return false;
}

/** `ic` and bare `embed` are debugging helpers only when imported from icecream / IPython. */
function isImportedHelper(code: string, callee: string): boolean {
  if (callee === 'ic') {
    return ICECREAM_IMPORT_RE.test(code);
  }
  return callee !== 'embed' || IPYTHON_EMBED_IMPORT_RE.test(code);
}

/** Extends the start over `import pdb; ` so that the whole one-liner is reported and removed. */
function oneLinerStart(file: SourceFile, start: number): number {
  const lineStart = file.lineStart(file.lineAt(start));
  const prefix = ONE_LINER_IMPORT_RE.exec(file.codeOnly.slice(lineStart, start));
  return prefix ? lineStart + prefix[1].length : start;
}

function pythonCalls(file: SourceFile, options: ScanOptions): DebugCall[] {
  const code = file.codeOnly;
  const calls: DebugCall[] = [];
  for (const m of matchesIn(PYTHON_CALL_RE, code, 0, code.length)) {
    const callee = compact(m[1]);
    const open = m.index + m[0].length - 1;
    const output = PYTHON_OUTPUT_CALLS.has(callee);
    if (isMemberOrDeclaration(code, m.index, PYTHON_DECLARATIONS)) {
      continue;
    }
    const intended = output && (!options.flagPrint || hasFormattingArguments(file, open, callee) || isCapturedOutput(file, m.index));
    if (intended || (!output && !isImportedHelper(code, callee))) {
      continue;
    }
    calls.push({ start: oneLinerStart(file, m.index), open, callee, output });
  }
  return calls;
}

// ------------------------------------------------------------------ C#

/** `Main` method, `Program.cs` or top-level statements: console output is the program's interface. */
function isConsoleProgram(file: SourceFile): boolean {
  return CSHARP_PROGRAM_FILE_RE.test(file.fileName ?? '') || CSHARP_MAIN_RE.test(file.codeOnly);
}

function csharpCalls(file: SourceFile): DebugCall[] {
  const calls: DebugCall[] = [];
  let consoleProgram: boolean | undefined;
  for (const m of matchesIn(CSHARP_CALL_RE, file.codeOnly, 0, file.text.length)) {
    const [, type, method] = m;
    if (!CSHARP_DEBUG_METHODS.get(type)?.has(method)) {
      continue;
    }
    const output = type === 'Console';
    if (output) {
      consoleProgram ??= isConsoleProgram(file);
      if (consoleProgram || nestingDepth(file, m.index) === 0) {
        continue;
      }
    }
    const open = m.index + m[0].length - 1;
    calls.push({ start: m.index, open, callee: calleeText(file, m.index, open), output });
  }
  return calls;
}

// ------------------------------------------------------------------ Java

function javaCalls(file: SourceFile): DebugCall[] {
  const code = file.codeOnly;
  const calls: DebugCall[] = [];
  for (const m of matchesIn(JAVA_PRINT_RE, code, 0, code.length)) {
    const open = m.index + m[0].length - 1;
    calls.push({ start: m.index, open, callee: calleeText(file, m.index, open), output: true });
  }
  for (const m of matchesIn(JAVA_STACK_TRACE_RE, code, 0, code.length)) {
    const start = receiverStart(file, m.index);
    if (start < 0) {
      continue;
    }
    const open = m.index + m[0].indexOf('(');
    calls.push({ start, open, callee: calleeText(file, start, open), output: false, alwaysReview: true });
  }
  return calls;
}

// ------------------------------------------------------------------ Lua

function luaCalls(file: SourceFile, options: ScanOptions): DebugCall[] {
  const code = file.codeOnly;
  const calls: DebugCall[] = [];
  for (const m of matchesIn(LUA_CALL_RE, code, 0, code.length)) {
    const callee = compact(m[1]);
    const output = callee === 'print';
    if ((output && !options.flagPrint) || isMemberOrDeclaration(code, m.index, LUA_DECLARATIONS, '.:')) {
      continue;
    }
    calls.push({ start: m.index, open: m.index + m[0].length - 1, callee, output });
  }
  return calls;
}

// ------------------------------------------------------------------ findings

function regionCalls(file: SourceFile, region: Region, options: ScanOptions, searches: RegionSearches): DebugCall[] {
  switch (region.language) {
    case 'typescript':
    case 'javascript':
      return consoleCalls(file, region, options, searches);
    case 'python':
      return pythonCalls(file, options);
    case 'csharp':
      return csharpCalls(file);
    case 'java':
      return javaCalls(file);
    case 'lua':
      return luaCalls(file, options);
    default:
      return [];
  }
}

/** In a `try` body, an argument that throws (`print(undefined_name)`) is observed by the handler, so removal is not neutral. */
function mayThrowIntoHandler(file: SourceFile, call: DebugCall, close: number): boolean {
  return insideTryBody(file, call.start) && !hasOnlyLiteralArguments(file, call.open, close);
}

function callFinding(file: SourceFile, call: DebugCall): Finding | undefined {
  const close = file.findMatchingBracket(call.open);
  const regionEnd = file.regionAt(call.open)?.end ?? file.text.length;
  if (close < 0 || close >= regionEnd || FORWARDED_ARGUMENTS_RE.test(file.codeOnly.slice(call.open + 1, close).trim())) {
    return undefined;
  }
  const end = close + 1;
  const edit = removeCallStatementEdit(file, call.start, end);
  const review = call.alwaysReview === true || argumentsHaveSideEffects(file, call.open, close) || mayThrowIntoHandler(file, call, close);
  return {
    start: call.start,
    end,
    message: t('Debug leftover: {0}', call.callee),
    key: call.callee,
    fix: edit ? { title: t('Remove {0} call', call.callee), safety: review ? 'review' : 'safe', edits: [edit] } : undefined,
  };
}

// ------------------------------------------------------------------ Python blocks

/** Start lines of the Python findings whose fix deletes their whole statement. */
function deletedPythonStatements(file: SourceFile, findings: readonly Finding[]): Map<number, Finding> {
  const deleted = new Map<number, Finding>();
  for (const finding of findings) {
    const edits = finding.fix?.edits;
    if (edits?.length === 1 && edits[0].newText === '' && file.languageAt(finding.start) === 'python') {
      deleted.set(file.lineAt(finding.start), finding);
    }
  }
  return deleted;
}

/** True when `line` holds the first statement of a block, i.e. the code line before it ends with the header's `:`. */
function opensPythonBlock(file: SourceFile, line: number): boolean {
  const prev = file.previousCodeLine(line);
  return prev >= 0 && file.noCommentsLineText(prev).trimEnd().endsWith(':');
}

/** True when every statement of the block whose first statement is on `first` is in `deleted`. */
function wholeBlockDeleted(file: SourceFile, first: number, deleted: ReadonlyMap<number, Finding>): boolean {
  const indent = file.indentWidth(first);
  for (let line = first + 1; line < file.lineCount; line++) {
    if (!startsLogicalLine(file, line)) {
      continue;
    }
    const width = file.indentWidth(line);
    if (width < indent) {
      return true;
    }
    if (width === indent && !deleted.has(line)) {
      return false;
    }
  }
  return true;
}

/** The finding with its fix turned into replacing the statement by `pass`. */
function withPassFix(file: SourceFile, finding: Finding): Finding {
  // The deletion may start above the statement, at a next-line directive
  // (`# pylint: disable-next=…`) that goes with it; `pass` replaces both.
  const statementLine = file.lineAt(finding.start);
  const firstLine = Math.min(statementLine, file.lineAt(finding.fix?.edits[0]?.start ?? finding.start));
  const edit = passEdit(file, firstLine, statementLine, file.lineEnd(file.lineAt(finding.end - 1)));
  return { ...finding, fix: finding.fix && { ...finding.fix, edits: [edit] } };
}

/**
 * Each fix deletes only its own statement, so applying the fixes of every
 * statement of a Python block together would leave the block empty. When all
 * of a block's statements are debug calls, the first one is replaced by
 * `pass` instead, which keeps any combination of the fixes valid.
 */
function keepPythonBlocksNonEmpty(file: SourceFile, findings: readonly Finding[]): Finding[] {
  const deleted = deletedPythonStatements(file, findings);
  return findings.map((finding) => {
    const line = file.lineAt(finding.start);
    if (deleted.get(line) !== finding || !opensPythonBlock(file, line) || !wholeBlockDeleted(file, line, deleted)) {
      return finding;
    }
    return withPassFix(file, finding);
  });
}

/** Debug output, breakpoints and stack-trace dumps left in the code. */
export const debugStatementRule: Rule = {
  id: 'debug-statement',
  languages: ['typescript', 'javascript', 'html', 'python', 'csharp', 'java', 'lua'],
  check(file, options) {
    const findings: Finding[] = [];
    const isIntendedOutput = intendedOutput(file);
    const isLintAllowed = lintAllowedLines(file);
    const isDeliberate = (offset: number): boolean => isLintAllowed(file.lineAt(offset)) || isBehindDebugSwitch(file, offset);
    const searches: RegionSearches = {
      console: new RangeMatcher(CONSOLE_CALL_RE, file.codeOnly),
      debugger: new RangeMatcher(DEBUGGER_RE, file.codeOnly),
    };
    for (const region of file.regions) {
      for (const call of regionCalls(file, region, options, searches)) {
        if (isIntendedOutput(call) || isDeliberate(call.start)) {
          continue;
        }
        const finding = callFinding(file, call);
        if (finding) {
          findings.push(finding);
        }
      }
      if (region.language === 'typescript' || region.language === 'javascript') {
        const statements = debuggerStatements(file, region, searches).filter(([start]) => !isDeliberate(start));
        findings.push(...statements.map((statement) => debuggerFinding(file, statement)));
      }
    }
    return file.language === 'python' ? keepPythonBlocksNonEmpty(file, findings) : findings;
  },
};
