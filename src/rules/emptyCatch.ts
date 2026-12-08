/**
 * `empty-catch` – error handlers that silently swallow errors: empty `catch`
 * blocks, `except: pass`, and empty promise `.catch()` handlers.
 *
 * Silence is treated as deliberate, and not reported, when a comment explains
 * it – inside the handler, after it on the same line, or on its own line right
 * above it – when the caught variable is named like `ignored`, `expected` or
 * `_e`, or when only cancellation is caught (`OperationCanceledException`). Python
 * clauses are reported only when they catch broadly (bare `except:`,
 * `Exception`, `BaseException`): `except KeyError: pass` is idiomatic EAFP,
 * and pylint and ruff draw the same line. A `.catch(() => null)` whose result
 * is used – assigned, returned, passed on, or continued with `.then(…)`, `??`
 * or `||` – is a fallback value, not swallowing. No fix is offered: what to do
 * with the error is a human decision.
 */
import { t } from '../core/i18n';
import type { Region } from '../core/lexer';
import type { SourceFile } from '../core/source';
import type { Finding, Rule } from '../core/types';
import { isIdentifierChar, matchesIn, nextNonSpace, previousNonSpace, RangeMatcher, receiverStart, wordBefore } from './callAnalysis';

interface CatchClause {
  /** Text between the parentheses of `catch (…)` (comments and strings blanked), or `''`. */
  parameters: string;
  /** Offsets of the body's `{` and `}`. */
  open: number;
  close: number;
}

interface CaughtExceptions {
  types: string[];
  variable: string | undefined;
}

type HandlerKind = 'empty' | 'fallback';

const CATCH_KEYWORD_RE = /(?<![\p{L}\p{N}_$.])catch(?![\p{L}\p{N}_$])/gu;
const PROMISE_CATCH_RE = /(?:\?\.|\.)\s*catch\s*\(/g;
const EXCEPT_RE = /^[ \t]*except(?![\p{L}\p{N}_])/gmu;

const IDENTIFIER = String.raw`[\p{L}_$][\p{L}\p{N}_$]*`;
const TYPE_ANNOTATION = String.raw`(?::\s*[\p{L}_$][\p{L}\p{N}_$.<>\[\]]*\s*)?`;
const PARAMETERS = String.raw`(?:\(\s*(?:${IDENTIFIER}\s*${TYPE_ANNOTATION})?\)|${IDENTIFIER})`;
const EMPTY_ARROW_RE = new RegExp(String.raw`^(?:async\s*)?${PARAMETERS}\s*=>\s*\{\s*\}$`, 'u');
const FALLBACK_ARROW_RE = new RegExp(String.raw`^(?:async\s*)?${PARAMETERS}\s*=>\s*(?:undefined|null|void\s+0)$`, 'u');
const EMPTY_FUNCTION_RE = new RegExp(
  String.raw`^(?:async\s+)?function\s*(?:${IDENTIFIER})?\s*\(\s*(?:${IDENTIFIER}\s*${TYPE_ANNOTATION})?\)\s*\{\s*\}$`,
  'u',
);
/** Longest handler text worth matching against the patterns above. */
const MAX_HANDLER_LENGTH = 160;
/** What may follow a `.catch(…)` to use the value it settles to: `.then(…)`, `?.`, `??`, `[…]`, `(…)`, `||`, `&&`. */
const RESULT_USING_CONTINUATIONS = '.?[(|&';

/** Catch variables whose name says the exception is ignored on purpose: IntelliJ's `ignored`, ESLint's `_` prefix, JDK's `cannotHappen`. */
const IGNORED_NAME_RE = /^(?:_|ignor(?:e|ed|able)|expected|unused|cannot_?happen)/i;
const CANCELLATION_EXCEPTIONS: ReadonlySet<string> = new Set(['OperationCanceledException', 'TaskCanceledException']);
const BROAD_PYTHON_EXCEPTIONS: ReadonlySet<string> = new Set(['Exception', 'BaseException']);
const PASS_STATEMENTS: ReadonlySet<string> = new Set(['pass', '...']);

/** `asyncio.CancelledError` → `CancelledError`. */
function simpleName(type: string): string {
  return type.slice(type.lastIndexOf('.') + 1);
}

function hasIgnoredName({ variable }: CaughtExceptions): boolean {
  return variable !== undefined && IGNORED_NAME_RE.test(variable);
}

/**
 * True when a comment outside the handler `[start, end)` explains the silence:
 * after it on the line where it ends (`catch (e) {} // best effort`), or alone
 * on the line right above the one where it starts.
 */
function isExplainedNearby(file: SourceFile, start: number, end: number): boolean {
  const above = file.lineAt(start) - 1;
  return hasCommentIn(file, end, file.lineEnd(file.lineAt(end - 1))) || (above >= 0 && isCommentOnlyLine(file, above));
}

const commentOnlyLineCache = new WeakMap<SourceFile, Map<number, boolean>>();

/** `file.isCommentOnlyLine`, remembered: every handler of a minified line asks about the same line above it, which may be long. */
function isCommentOnlyLine(file: SourceFile, line: number): boolean {
  let lines = commentOnlyLineCache.get(file);
  if (!lines) {
    lines = new Map();
    commentOnlyLineCache.set(file, lines);
  }
  let commentOnly = lines.get(line);
  if (commentOnly === undefined) {
    commentOnly = file.isCommentOnlyLine(line);
    lines.set(line, commentOnly);
  }
  return commentOnly;
}

/** True when a comment starts in `[from, to)`. */
function hasCommentIn(file: SourceFile, from: number, to: number): boolean {
  const { comments } = file;
  let lo = 0;
  let hi = comments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (comments[mid].start < from) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < comments.length && comments[lo].start < to;
}

function catchesOnlyCancellation({ types }: CaughtExceptions): boolean {
  return types.length > 0 && types.every((type) => CANCELLATION_EXCEPTIONS.has(simpleName(type)));
}

/** Bare `except:` or a clause naming `Exception` / `BaseException`. */
function catchesBroadly({ types }: CaughtExceptions): boolean {
  return types.length === 0 || types.some((type) => BROAD_PYTHON_EXCEPTIONS.has(simpleName(type)));
}

// ------------------------------------------------------------------ C-like catch blocks

/**
 * Splits catch parameters into caught types and variable: `IOException | SQLException e`,
 * `final Exception ignored`, C# `OperationCanceledException`, JS `e`, TS `e: unknown`.
 * A lone name may be either, so it is returned as both.
 */
function parseCatchParameters(parameters: string): CaughtExceptions {
  const annotated = /^\s*([\p{L}_$][\p{L}\p{N}_$]*)\s*:/u.exec(parameters);
  if (annotated) {
    return { types: [], variable: annotated[1] };
  }
  const alternatives = parameters.split('|').map((part) =>
    part
      .trim()
      .replace(/^final\s+/, '')
      .split(/\s+/)
      .filter((token) => token !== ''),
  );
  const last = alternatives[alternatives.length - 1];
  const types = alternatives.map((tokens) => tokens[0]).filter((type): type is string => type !== undefined);
  return { types, variable: last[last.length - 1] };
}

function parseCatchClause(file: SourceFile, from: number, limit: number): CatchClause | undefined {
  const code = file.codeOnly;
  let i = nextNonSpace(code, from);
  let parameters = '';
  if (code[i] === '(') {
    const close = file.findMatchingBracket(i);
    if (close < 0) {
      return undefined;
    }
    parameters = code.slice(i + 1, close);
    i = nextNonSpace(code, close + 1);
  }
  if (code.startsWith('when', i) && !isIdentifierChar(code[i + 4])) {
    i = nextNonSpace(code, i + 4);
    const close = code[i] === '(' ? file.findMatchingBracket(i) : -1;
    if (close < 0) {
      return undefined;
    }
    i = nextNonSpace(code, close + 1);
  }
  if (code[i] !== '{') {
    return undefined;
  }
  const close = file.findMatchingBracket(i);
  return close > i && close < limit ? { parameters, open: i, close } : undefined;
}

function emptyCatchBlocks(file: SourceFile, region: Region, keywords: RangeMatcher): Finding[] {
  const code = file.codeOnly;
  const findings: Finding[] = [];
  for (const m of keywords.matchesIn(region.start, region.end)) {
    const before = previousNonSpace(code, m.index);
    if (before < region.start || code[before] !== '}') {
      continue;
    }
    const clause = parseCatchClause(file, m.index + m[0].length, region.end);
    if (!clause || file.text.slice(clause.open + 1, clause.close).trim() !== '') {
      continue;
    }
    const caught = parseCatchParameters(clause.parameters);
    if (hasIgnoredName(caught) || catchesOnlyCancellation(caught) || isExplainedNearby(file, m.index, clause.close + 1)) {
      continue;
    }
    findings.push({
      start: m.index,
      end: clause.close + 1,
      message: t('Empty catch block silently swallows errors – handle, log or rethrow'),
    });
  }
  return findings;
}

// ------------------------------------------------------------------ promise .catch()

function handlerKind(handler: string): HandlerKind | undefined {
  if (handler.length > MAX_HANDLER_LENGTH) {
    return undefined;
  }
  if (EMPTY_ARROW_RE.test(handler) || EMPTY_FUNCTION_RE.test(handler)) {
    return 'empty';
  }
  return FALLBACK_ARROW_RE.test(handler) ? 'fallback' : undefined;
}

/**
 * True unless the promise chain whose `.catch(…)` runs from `dot` to `close`
 * is an expression statement (optionally awaited) whose value is discarded.
 * Unknown shapes count as used.
 */
function isResultUsed(file: SourceFile, dot: number, close: number, region: Region): boolean {
  const code = file.codeOnly;
  const after = nextNonSpace(code, close + 1);
  if (after < region.end && RESULT_USING_CONTINUATIONS.includes(code[after])) {
    return true;
  }
  const start = receiverStart(file, dot);
  if (start < 0) {
    return true;
  }
  let before = previousNonSpace(code, start);
  if (wordBefore(code, start) === 'await') {
    before = previousNonSpace(code, before - 4);
  }
  return before >= region.start && !'{};'.includes(code[before]);
}

function emptyPromiseHandlers(file: SourceFile, region: Region, calls: RangeMatcher): Finding[] {
  const findings: Finding[] = [];
  for (const m of calls.matchesIn(region.start, region.end)) {
    const open = m.index + m[0].length - 1;
    const close = file.findMatchingBracket(open);
    if (close < 0 || close >= region.end) {
      continue;
    }
    const kind = handlerKind(file.text.slice(open + 1, close).trim());
    if (!kind || (kind === 'fallback' && isResultUsed(file, m.index, close, region)) || isExplainedNearby(file, m.index, close + 1)) {
      continue;
    }
    findings.push({
      start: m.index + m[0].indexOf('catch'),
      end: close + 1,
      message: t('Empty .catch() handler silently swallows promise rejections'),
    });
  }
  return findings;
}

// ------------------------------------------------------------------ Python except

/** Offset of the `:` ending an `except` header that starts at `from`, or -1. */
function exceptHeaderColon(file: SourceFile, from: number): number {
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

/** Types and `as` name of `except* (A, b.B) as e`. */
function parseExceptClause(clause: string): CaughtExceptions {
  const alias = /\bas\s+([\p{L}_][\p{L}\p{N}_]*)\s*$/u.exec(clause);
  const typeList = (alias ? clause.slice(0, alias.index) : clause).replace(/[*()]/g, ' ');
  const types = typeList
    .split(',')
    .map((type) => type.trim())
    .filter((type) => type !== '');
  return { types, variable: alias?.[1] };
}

/**
 * End offset of the `pass` / `...` that forms the whole body of the clause
 * ending at `colon`, or -1 when the body does anything else or holds a comment.
 */
function passOnlyBodyEnd(file: SourceFile, exceptLine: number, colon: number): number {
  const colonLine = file.lineAt(colon);
  const inline = file.text.slice(colon + 1, file.lineEnd(colonLine));
  if (inline.trim() !== '') {
    const statement = inline.trim();
    return PASS_STATEMENTS.has(statement) ? colon + 1 + inline.indexOf(statement) + statement.length : -1;
  }
  const indent = file.indentWidth(exceptLine);
  let passLine = -1;
  for (let line = colonLine + 1; line < file.lineCount; line++) {
    if (file.isBlankLine(line)) {
      continue;
    }
    const width = file.indentWidth(line);
    if (!file.isCodeLine(line)) {
      if (width > indent) {
        return -1;
      }
      continue;
    }
    if (width <= indent) {
      break;
    }
    if (passLine !== -1 || !PASS_STATEMENTS.has(file.lineText(line).trim())) {
      return -1;
    }
    passLine = line;
  }
  return passLine === -1 ? -1 : file.lineStart(passLine) + file.indentOf(passLine).length + file.lineText(passLine).trim().length;
}

function passOnlyExceptClauses(file: SourceFile): Finding[] {
  const code = file.codeOnly;
  const findings: Finding[] = [];
  for (const m of matchesIn(EXCEPT_RE, code)) {
    const keyword = m.index + m[0].length - 'except'.length;
    const colon = exceptHeaderColon(file, m.index + m[0].length);
    const end = colon < 0 ? -1 : passOnlyBodyEnd(file, file.lineAt(keyword), colon);
    if (end < 0) {
      continue;
    }
    const caught = parseExceptClause(code.slice(m.index + m[0].length, colon));
    if (!catchesBroadly(caught) || hasIgnoredName(caught) || isExplainedNearby(file, keyword, end)) {
      continue;
    }
    findings.push({
      start: keyword,
      end,
      message: t('"except" with only "pass" silently swallows errors – handle, log or re-raise'),
    });
  }
  return findings;
}

/** Error handlers that do nothing – the error disappears without a trace. */
export const emptyCatchRule: Rule = {
  id: 'empty-catch',
  languages: ['typescript', 'javascript', 'html', 'python', 'csharp', 'java'],
  check(file) {
    const findings: Finding[] = [];
    // One matcher per pattern for all regions: an HTML file is searched once, not once per <script>.
    const keywords = new RangeMatcher(CATCH_KEYWORD_RE, file.codeOnly);
    const promiseCalls = new RangeMatcher(PROMISE_CATCH_RE, file.codeOnly);
    for (const region of file.regions) {
      switch (region.language) {
        case 'typescript':
        case 'javascript':
          findings.push(...emptyCatchBlocks(file, region, keywords), ...emptyPromiseHandlers(file, region, promiseCalls));
          break;
        case 'csharp':
        case 'java':
          findings.push(...emptyCatchBlocks(file, region, keywords));
          break;
        case 'python':
          findings.push(...passOnlyExceptClauses(file));
          break;
        default:
          break;
      }
    }
    return findings;
  },
};
