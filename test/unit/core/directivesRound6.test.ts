/**
 * Round 6 regressions for comment removal and tool-directive reach:
 *  - L1: a block comment whose only line break is U+2028 / U+2029 is a line
 *    break in JavaScript (ASI), so it is not removed between code;
 *  - L6: NBSP, U+3000 and U+2028 are text in HTML and JSX, not blanks that let
 *    a comment's whole line go;
 *  - L9: v8-to-istanbul, Node's coverage and PostCSS split lines at LF only,
 *    so a lone CR stretches a `c8 ignore next N`;
 *  - L10 / D2: a removal that leaves its line(s) but joins lines, or turns a
 *    line TypeScript stops at into one it looks past, is refused under the
 *    reach of a next-line or counting directive;
 *  - D3 / D4: a comment that `prettier-ignore` (or HTML
 *    `prettier-ignore-attribute`) applies to is not removed;
 *  - D12: CSpell's `disable-next-line` reaches past one empty LF line;
 *  - D13 / PERF-1 / PERF-2: directive lookups stay O(log n).
 */
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as vm from 'node:vm';
import { Linter } from 'eslint';
import * as ts from 'typescript';
import { applyEdits, planFixes } from '../../../src/core/fixEngine';
import { commentLineMovesDirective, deleteLinesEdit, removeCommentEdit, removeStatementEdit } from '../../../src/core/fixes';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { Issue } from '../../../src/core/types';
import { ALL_RULES } from '../../../src/rules';
import { code, sourceFile } from '../helpers';

// Built from code points: a raw separator in this file would end its own comments.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const NBSP = String.fromCharCode(0xa0);
const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000);
const CR = String.fromCharCode(13);

function issuesOf(text: string, languageId: string): Issue[] {
  return scan(sourceFile(text, languageId, 'mod'), defaultOptions(), ALL_RULES).issues;
}

/** Applies the safe fixes of all rules, as Safe Auto-Fix does. */
function safeFixed(text: string, languageId: string): string {
  const issues = issuesOf(text, languageId);
  return applyEdits(text, planFixes(issues.filter((i) => i.fix?.safety === 'safe'), text.length).edits);
}

/** The removal of the comment containing `marker`, or undefined when refused. */
function removal(text: string, languageId: string, marker: string): string | undefined {
  const file = sourceFile(text, languageId);
  const comment = file.comments.find((c) => file.text.slice(c.start, c.end).includes(marker));
  assert.ok(comment, `no comment containing ${marker}`);
  const edit = removeCommentEdit(file, comment);
  return edit && applyEdits(text, [edit]);
}

/** Asserts that `rule` reports a finding and Safe Auto-Fix leaves the text as it is. */
function assertKept(text: string, languageId: string, rule: string): void {
  assert.ok(
    issuesOf(text, languageId).some((i) => i.ruleId === rule),
    `${rule} should still report`,
  );
  assert.equal(safeFixed(text, languageId), text);
}

function assertFast(ms: number, fn: () => void): void {
  const started = Date.now();
  fn();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < ms, `took ${elapsed}ms`);
}

/** TypeScript's semantic diagnostics as `line:code`, for a file that needs no lib. */
function typeScriptErrors(text: string): string[] {
  const fileName = 'probe.ts';
  const options: ts.CompilerOptions = { noLib: true, strict: true, types: [], noEmit: true, target: ts.ScriptTarget.ES2020 };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name, version) => (name === fileName ? ts.createSourceFile(name, text, version) : undefined);
  host.fileExists = (name) => name === fileName;
  host.readFile = (name) => (name === fileName ? text : undefined);
  const program = ts.createProgram([fileName], options, host);
  const file = program.getSourceFile(fileName)!;
  return program.getSemanticDiagnostics(file).map((d) => `${file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1}:${d.code}`);
}

/** ESLint's problems (rule and message, without positions) with `no-undef` on. */
function eslintProblems(text: string): string[] {
  const linter = new Linter({ configType: 'flat' });
  return linter
    .verify(text, [{ languageOptions: { ecmaVersion: 2022, sourceType: 'script', globals: {} }, linterOptions: { reportUnusedDisableDirectives: 'off' }, rules: { 'no-undef': 'error' } }])
    .map((m) => `${m.ruleId}: ${m.message}`)
    .sort();
}

/**
 * The words a CSpell `disable-next-line` hides in `text`: cspell-lib 9 (in Code
 * Spell Checker 4.10) matches this pattern against the whole text, comments,
 * strings and HTML text alike, and does not check what it matches.
 */
function cspellHidden(text: string): string[] {
  return [...text.matchAll(/\bc?spell(?:-?checker)?::?\s*disable-next\b.*\s\s?.*/gi)].flatMap((m) => m[0].match(/\w+/g) ?? []);
}

/** The JavaScript TypeScript emits for TSX with the classic runtime, comments left out: what React renders. */
function emittedJsx(text: string): string {
  return ts.transpileModule(text, { compilerOptions: { jsx: ts.JsxEmit.React, removeComments: true, target: ts.ScriptTarget.ES2020 }, fileName: 'probe.tsx' }).outputText;
}

/** The lines v8-to-istanbul (c8) ignores, or undefined when it is not installed. */
function v8IgnoredLines(text: string): string[] | undefined {
  let CovSource: new (source: string, offset: number) => { lines: Array<{ ignore: boolean; startCol: number; endCol: number }> };
  try {
    CovSource = createRequire(__filename)('v8-to-istanbul/lib/source.js');
  } catch {
    return undefined;
  }
  return new CovSource(text, 0).lines.filter((l) => l.ignore).map((l) => text.slice(l.startCol, l.endCol).trim());
}

describe('directives round 6', () => {
  describe('L1: U+2028 / U+2029 in a block comment end the line in JavaScript', () => {
    const cases: Array<[string, string, string]> = [
      ['javascript', LS, code('function f() {', `  return /* Here's the updated code.${LS}*/ 42;`, '}', 'f();', '')],
      ['typescript', PS, code('export function f(): number | undefined {', `  return /* Here's the updated code.${PS}*/ 42;`, '}', 'f();', '')],
      ['javascript', LS, code('let c = 1, d = 2;', `c /* Here's the updated code.${LS}*/ ++d;`, '[c, d];', '')],
      ['javascript', LS, code('let r = 0;', 'outer: for (let i = 0; i < 3; i++) {', '  for (let j = 0; j < 3; j++) {', '    r++;', `    break /* Here's the updated code.${LS}*/ outer;`, '  }', '}', 'r;', '')],
    ];

    it('does not remove such a comment between code, where ASI reads it as a line break', () => {
      for (const [languageId, , text] of cases) {
        assertKept(text, languageId, 'ai-artifact-comment');
        assert.equal(removal(text, languageId, "Here's"), undefined);
      }
      // What the fix used to do: `return 42` returns 42, `return<LS>42` returns undefined.
      assert.equal(vm.runInNewContext(cases[0][2], {}), undefined);
      assert.equal(vm.runInNewContext(cases[0][2].replace(`/* Here's the updated code.${LS}*/ `, ''), {}), 42);
    });

    it('still removes it after the code on its line and keeps a line feed comment between code as before', () => {
      assert.equal(safeFixed(code('function f() {', `  g(); /* Here's the updated code.${LS}*/`, '}', ''), 'javascript'), code('function f() {', '  g();', '}', ''));
      assert.equal(removal(code('function f() {', '  return /* a', '  b */ x;', '}', ''), 'javascript', '/* a'), code('function f() {', '  return', '  x;', '}', ''));
    });
  });

  describe('L6: Unicode spaces are text in HTML and JSX', () => {
    const jsx = (space: string): string =>
      code('export const App = () => (', '  <p>', '    Hello', `    ${space}{/* <OldBanner title={title} /> */}${space}`, '    world', '  </p>', ');', '');

    it('keeps the braces of a JSX comment container next to NBSP or U+3000, so the text stays split', () => {
      for (const space of [NBSP, IDEOGRAPHIC_SPACE]) {
        const before = jsx(space);
        const after = safeFixed(before, 'typescriptreact');
        assert.equal(after, code('export const App = () => (', '  <p>', '    Hello', `    ${space}{}${space}`, '    world', '  </p>', ');', ''));
        assert.equal(emittedJsx(after), emittedJsx(before));
      }
    });

    it('keeps NBSP around a container between elements, which Babel renders and TypeScript trims', () => {
      // Babel trims only spaces and tabs at the edges of JSX text lines: deleting the line would drop the NBSP there.
      const before = code('export const App = () => (', '  <div>', '    <A />', `    ${NBSP}{/* <OldBanner title={title} /> */}`, '    <B />', '  </div>', ');', '');
      const after = safeFixed(before, 'typescriptreact');
      assert.equal(after, code('export const App = () => (', '  <div>', '    <A />', `    ${NBSP}{}`, '    <B />', '  </div>', ');', ''));
      assert.equal(emittedJsx(after), emittedJsx(before));
    });

    it('still removes the whole line of a container among ASCII spaces when it separates no text', () => {
      const before = code('export const App = () => (', '  <div>', '    <A />', '    {/* <OldBanner title={title} /> */}', '    <B />', '  </div>', ');', '');
      const after = safeFixed(before, 'typescriptreact');
      assert.equal(after, code('export const App = () => (', '  <div>', '    <A />', '    <B />', '  </div>', ');', ''));
      assert.equal(emittedJsx(after), emittedJsx(before));
    });

    it('keeps NBSP, U+3000 and U+2028 on the line of an HTML comment', () => {
      for (const space of [NBSP, IDEOGRAPHIC_SPACE, LS]) {
        const before = code('<!DOCTYPE html>', '<p>', 'Price:', `${space}<!-- <span class="old">9.99</span> -->`, '42', '</p>', '');
        assert.equal(safeFixed(before, 'html'), code('<!DOCTYPE html>', '<p>', 'Price:', space, '42', '</p>', ''));
      }
      const ascii = code('<!DOCTYPE html>', '<p>', 'Price:', '  <!-- <span class="old">9.99</span> -->', '42', '</p>', '');
      assert.equal(safeFixed(ascii, 'html'), code('<!DOCTYPE html>', '<p>', 'Price:', '42', '</p>', ''));
    });

    it('keeps NBSP in CSS, where it is part of a name', () => {
      assert.equal(removal(code('.a', `${NBSP}/* .old { margin: 0; } */`, '{ color: red; }', ''), 'css', '.old'), code('.a', NBSP, '{ color: red; }', ''));
      // Between a number and NBSP the comment becomes a space, as between two word characters.
      assert.equal(removal(code(`.a { margin: 1px/* old */${NBSP}2px; }`, ''), 'css', 'old'), code(`.a { margin: 1px ${NBSP}2px; }`, ''));
      assert.equal(removal(code('.a { margin: 1px/* old */2px; }', ''), 'css', 'old'), code('.a { margin: 1px 2px; }', ''));
      assert.equal(removal(code('.a { margin: 1px/* old */ 2px; }', ''), 'css', 'old'), code('.a { margin: 1px 2px; }', ''));
    });

    it('tidies away only a line of spaces and tabs below deleted lines', () => {
      const file = sourceFile(code('<p>', '', '<!-- old -->', NBSP, 'x</p>', ''), 'html');
      assert.deepEqual(deleteLinesEdit(file, 2, 2), { start: file.lineStart(2), end: file.lineStart(3), newText: '' });
      const blank = sourceFile(code('<p>', '', '<!-- old -->', '  ', 'x</p>', ''), 'html');
      assert.deepEqual(deleteLinesEdit(blank, 2, 2), { start: blank.lineStart(2), end: blank.lineStart(4), newText: '' });
    });
  });

  describe('L9: a lone CR is no line break for c8, v8 and node:coverage', () => {
    const counted = code('let a = 0;', 'function never() {', '  /* c8 ignore next 2 */', `  if (a) a = 1;${CR}  if (a) a = 2;`, '  console.log(a);', '  a = 4;', '}', 'if (a) never();', '');
    const standing = code('let a = 0;', 'function never() {', `  /* c8 ignore next */${CR}  console.log(a);`, '  a = 4;', '}', 'if (a) never();', '');

    it('does not delete a statement that the directive covers in LF-terminated lines', () => {
      assertKept(counted, 'javascript', 'debug-statement');
      assertKept(standing, 'javascript', 'debug-statement');
    });

    it('still deletes it where the lines end in LF and the count does not reach it', () => {
      const lf = counted.replace(CR, '\n');
      const fixed = safeFixed(lf, 'javascript');
      assert.equal(fixed, lf.replace('  console.log(a);\n', ''));
      const before = v8IgnoredLines(lf);
      if (before) {
        assert.deepEqual(v8IgnoredLines(fixed), before);
      }
    });

    it('does not delete the line in front of a c8 directive that a lone CR joins to it', () => {
      const joined = code('function f(a) {', `  console.log(a);${CR}  /* c8 ignore next */`, '  return a;', '}', 'f(1);', '');
      const file = sourceFile(joined, 'javascript');
      const start = joined.indexOf('console');
      assert.equal(removeStatementEdit(file, start, joined.indexOf(';', start) + 1), undefined);
    });

    it('does not remove a comment in front of a c8 directive on its line', () => {
      const text = code('function f(a) {', "  /* Here's the updated code. */ /* c8 ignore next */", '  return a;', '}', 'f(1);', '');
      assertKept(text, 'javascript', 'ai-artifact-comment');
      const removed = text.replace("/* Here's the updated code. */ ", '');
      const [before, after] = [v8IgnoredLines(text), v8IgnoredLines(removed)];
      if (before && after) {
        assert.notDeepEqual(after, before); // what the fix used to change
      }
    });
  });

  describe('L10: removing a comment must not let @ts-ignore look past its line', () => {
    it('keeps a /* */ comment in front of a // comment below a TypeScript directive', () => {
      const ignore = code('export function f(): number {', '  // @ts-ignore', "  /* Here's the updated code. */ // note", "  const y: number = 'str';", '  return y;', '}', '');
      assertKept(ignore, 'typescript', 'ai-artifact-comment');
      // What the fix used to produce hides the error.
      assert.deepEqual(typeScriptErrors(ignore), ['4:2322']);
      assert.deepEqual(typeScriptErrors(ignore.replace("/* Here's the updated code. */ ", '')), []);
      const commented = code('export function f(): number {', '  // @ts-ignore', '  /* const z = compute(2); */ // note: kept', "  const y: number = 'str';", '  return y;', '}', 'declare function compute(n: number): number;', '');
      assert.equal(safeFixed(commented, 'typescript'), commented);
    });

    it('keeps only the comment TypeScript stops at in the @ts-expect-error repro', () => {
      const text = code('declare function compute(n: number): number;', 'export function f(): number {', '  // @ts-expect-error', "  /* Here's the updated code. */ // x = compute(1);", "  const y: number = 'str';", '  return y;', '}', '');
      const fixed = safeFixed(text, 'typescript');
      assert.ok(fixed.includes("  // @ts-expect-error\n  /* Here's the updated code. */\n"), fixed);
      assert.deepEqual(typeScriptErrors(fixed), typeScriptErrors(text));
    });

    it('keeps a multi-line comment whose last line goes on with a // comment under a directive', () => {
      const multi = code('export function f(): number {', '  // @ts-ignore', "  /* Here's the updated code.", '     Hope this helps! */ // note', "  const y: number = 'str';", '  return y;', '}', '');
      assertKept(multi, 'typescript', 'ai-artifact-comment');
      const c8 = code('export function f(a: number): number {', '  /* c8 ignore next 3 */', "  /* Here's the updated code.", '     Hope this helps! */ // note', '  if (a > 0) return 1;', '  if (a < 0) return 2;', '  return 0;', '}', '');
      assertKept(c8, 'typescript', 'ai-artifact-comment');
    });

    it('still removes such a comment where no directive reaches the line', () => {
      const text = code('export function f(): number {', "  /* Here's the updated code. */ // note", '  return 1;', '}', '');
      assert.equal(safeFixed(text, 'typescript'), code('export function f(): number {', '  // note', '  return 1;', '}', ''));
    });

    it('reads the lines of TypeScript that U+2028 splits a line into', () => {
      // Only a // comment would be left on the line of TypeScript after the separator.
      const alone = code('export function f(): number {', '  // @ts-ignore', `  /* Here's the updated code. */${LS}  // note`, "  const y: number = 'str';", '  return y;', '}', '');
      assertKept(alone, 'typescript', 'ai-artifact-comment');
      assert.deepEqual(typeScriptErrors(alone), ['5:2322']);
      assert.deepEqual(typeScriptErrors(alone.replace("/* Here's the updated code. */", '')), []);
      // Code before the separator keeps TypeScript stopping at the line either way.
      const after = code('export function f(): number {', '  // @ts-ignore', `  f;${LS}/* Here's the updated code. */ // note`, "  const y: number = 'str';", '  return y;', '}', '');
      const fixed = removal(after, 'typescript', "Here's");
      assert.equal(fixed, after.replace("/* Here's the updated code. */", ''));
      assert.deepEqual(typeScriptErrors(fixed!), typeScriptErrors(after));
    });
  });

  describe('D2: removing a multi-line comment that shares a line with code joins lines', () => {
    it('keeps it below eslint-disable-next-line, @ts-expect-error and c8 ignore next N', () => {
      const eslint = code('// eslint-disable-next-line no-undef', "/* Here's the updated code:", '   Hope this helps! */ undefinedFn();', '');
      assertKept(eslint, 'javascript', 'ai-artifact-comment');
      // What the fix used to produce hides the no-undef error.
      assert.deepEqual(eslintProblems(eslint), ["no-undef: 'undefinedFn' is not defined."]);
      assert.deepEqual(eslintProblems(code('// eslint-disable-next-line no-undef', 'undefinedFn();', '')), []);
      const typescript = code('declare const a: number;', 'declare function sink(x: unknown): void;', '// @ts-expect-error', "/* Here's the updated code:", '   Hope this helps! */ sink(a.foo);', '');
      assertKept(typescript, 'typescript', 'ai-artifact-comment');
      const trailing = code('export function f() {', '  /* c8 ignore next 3 */', "  keep(1); /* Here's the updated code:", '     Hope this helps! */', '  keep(2);', '  keep(3);', '}', 'function keep() {}', '');
      assertKept(trailing, 'javascript', 'ai-artifact-comment');
      const joined = trailing.replace(" /* Here's the updated code:\n     Hope this helps! */", '');
      const [ignoredBefore, ignoredJoined] = [v8IgnoredLines(trailing), v8IgnoredLines(joined)];
      if (ignoredBefore && ignoredJoined) {
        // What the fix used to produce: c8 stops counting keep(3).
        assert.ok(!ignoredBefore.includes('keep(3);') && ignoredJoined.includes('keep(3);'));
      }
      const leading = code('export function f() {', '  /* c8 ignore next 2 */', "  /* Here's the updated code:", '     Hope this helps! */ keep(1);', '  keep(2);', '}', 'function keep() {}', '');
      assertKept(leading, 'javascript', 'ai-artifact-comment');
    });

    it('still removes it where no directive reaches the lines that move', () => {
      const plain = code('function f() {', "  keep(1); /* Here's the updated code:", '     Hope this helps! */', '  keep(2);', '}', '');
      assert.equal(safeFixed(plain, 'javascript'), code('function f() {', '  keep(1);', '  keep(2);', '}', ''));
      // The ESLint directive above covers the code line either way.
      const above = code('// eslint-disable-next-line no-undef', "keep(1); /* Here's the updated code:", '   Hope this helps! */', 'undefinedFn();', '');
      const fixed = safeFixed(above, 'javascript');
      assert.equal(fixed, code('// eslint-disable-next-line no-undef', 'keep(1);', 'undefinedFn();', ''));
      assert.deepEqual(eslintProblems(fixed), eslintProblems(above));
    });
  });

  describe('D3: prettier-ignore applies to the comment right after it', () => {
    it('does not remove that comment on the directive line or before code', () => {
      assertKept(code('.outer {', "  /* prettier-ignore */ /* Here's the updated code: */", '  .inner { padding:0    1px    2px; }', '}', ''), 'css', 'ai-artifact-comment');
      assertKept(code('<div>', "  <!-- prettier-ignore --> <!-- Here's the updated code: -->", '  <table><tr><td>a</td>   <td>b</td></tr></table>', '</div>', ''), 'html', 'ai-artifact-comment');
      assertKept(
        code('export const L = () => (', '  <div>', "    {/* prettier-ignore */} {/* Here's the updated code: */}", '    <ul><li>a</li>    <li>b</li></ul>', '  </div>', ');', ''),
        'javascriptreact',
        'ai-artifact-comment',
      );
      assertKept(code('.outer {', '  /* prettier-ignore */', "  /* Here's the updated code: */ .inner { padding:0    1px    2px; }", '}', ''), 'css', 'ai-artifact-comment');
      assertKept(code("<!-- prettier-ignore --><!-- Here's the updated code: --><table><tr><td>a</td>   <td>b</td></tr></table>", ''), 'html', 'ai-artifact-comment');
    });

    it('deletes a comment line below while the directive still applies to the kept comment', () => {
      const text = code('.outer {', "  /* prettier-ignore */ /* Here's the updated code: */", '  /* .old { margin: 0; } */', '  .inner { padding:0    1px    2px; }', '}', '');
      assert.equal(safeFixed(text, 'scss'), code('.outer {', "  /* prettier-ignore */ /* Here's the updated code: */", '  .inner { padding:0    1px    2px; }', '}', ''));
    });

    it('still removes a comment before the directive', () => {
      const text = code('.outer {', "  /* Here's the updated code: */ /* prettier-ignore */", '  .inner { padding:0    1px    2px; }', '}', '');
      assert.equal(safeFixed(text, 'css'), code('.outer {', '  /* prettier-ignore */', '  .inner { padding:0    1px    2px; }', '}', ''));
    });
  });

  describe('D4: other directives that apply to what follows them', () => {
    it('treats HTML prettier-ignore-attribute like prettier-ignore among siblings', () => {
      const deletion = code('<div>', '  <!-- prettier-ignore-attribute -->', '  <!-- <p class="old">old</p> -->', '  <div class="a    b" title="x"></div>', '</div>', '');
      assertKept(deletion, 'html', 'commented-out-code');
      const insertion = sourceFile(code('<div>', '  <!-- prettier-ignore-attribute -->', '  <img class="a    b" alt="x" /><!-- TODO: fix -->', '</div>', ''), 'html');
      assert.equal(commentLineMovesDirective(insertion, 2, false), true);
      const named = sourceFile(code('<div>', '  <!-- prettier-ignore-attribute class -->', '  <img class="a    b" alt="x" />', '</div>', ''), 'html');
      assert.equal(commentLineMovesDirective(named, 2, false), true);
      // Not a directive in JavaScript, and not right above the element any more.
      assert.equal(commentLineMovesDirective(sourceFile(code('// prettier-ignore-attribute', 'f();', ''), 'javascript'), 1, true), false);
      assert.equal(commentLineMovesDirective(insertion, 3, false), false);
    });

    it('deletes istanbul ignore if and dprint-ignore together with the statement below them', () => {
      const istanbul = code('function f(a) {', '  /* istanbul ignore if */', '  console.log("x");', '  if (a) {', '    return 1;', '  }', '  return 2;', '}', 'module.exports = f;', '');
      assert.equal(safeFixed(istanbul, 'javascript'), code('function f(a) {', '  if (a) {', '    return 1;', '  }', '  return 2;', '}', 'module.exports = f;', ''));
      const dprint = code('// dprint-ignore', 'console.log("x");', 'const m = [1,0,', '           0,1];', 'module.exports = m;', '');
      assert.equal(safeFixed(dprint, 'javascript'), code('const m = [1,0,', '           0,1];', 'module.exports = m;', ''));
      assert.equal(commentLineMovesDirective(sourceFile(code('// dprint-ignore', '// note', 'f();', ''), 'javascript'), 1, true), true);
    });
  });

  describe('D12: CSpell disable-next-line reaches past one empty LF line', () => {
    it('keeps the line after the empty line, which CSpell does not check', () => {
      assertKept(code('// cspell:disable-next-line', '', '// Here is the updated code:', 'const wrdmisspelt = 1;', 'export { wrdmisspelt };', ''), 'javascript', 'ai-artifact-comment');
      assertKept(code('export function f() {', '  // cspell:disable-next-line', '', '  console.log("debug");', '  const wrdmisspelt = 1;', '  return wrdmisspelt;', '}', ''), 'javascript', 'debug-statement');
      const file = sourceFile(code('// cspell:disable-next-line', '', 'const wrdmisspelt = 1;', ''), 'javascript');
      assert.equal(commentLineMovesDirective(file, 2, true), true);
    });

    it('does not delete a statement that a directive CSpell reads in any case trails', () => {
      assertKept(code('export function f() {', '  console.log("x"); // CSPELL:disable-next-line', '  const wrdmisspelt = 1;', '  return wrdmisspelt;', '}', ''), 'javascript', 'debug-statement');
      assertKept(code('export function f() {', '  console.log("x"); // spell:disable-next-line', '  const wrdmisspelt = 1;', '  return wrdmisspelt;', '}', ''), 'javascript', 'debug-statement');
      // Its reach past an empty line, in any case too.
      const upper = code('// CSPELL:Disable-Next-Line', '', '// const old = compute(1);', 'export const wrdmisspelt = 1;', '');
      assertKept(upper, 'javascript', 'commented-out-code');
      assert.ok(cspellHidden(upper.replace('// const old = compute(1);\n', '')).includes('wrdmisspelt'));
    });

    it('finds the directive outside comments, as CSpell does: in a string or HTML text', () => {
      const statement = code('export function f() {', '  console.log("cspell:disable-next-line");', '  const wrdmisspelt = 1;', '  return wrdmisspelt;', '}', '');
      assertKept(statement, 'javascript', 'debug-statement');
      const below = code('export const help = "cspell:disable-next-line";', '// const old = compute(1);', 'export const wrdmisspelt = 1;', '');
      assertKept(below, 'javascript', 'commented-out-code');
      const pastEmpty = code('export const help = "cspell:disable-next-line";', '', '// const old = compute(1);', 'export const wrdmisspelt = 1;', '');
      assertKept(pastEmpty, 'javascript', 'commented-out-code');
      assertKept(code('<p>cspell:disable-next-line</p>', '<!-- <p>old</p> -->', '<p>wrdmisspelt</p>', ''), 'html', 'commented-out-code');
      // What the fixes used to produce: CSpell no longer checks the misspelt word.
      assert.ok(cspellHidden(statement).includes('wrdmisspelt') && !cspellHidden(statement.replace('  console.log("cspell:disable-next-line");\n', '')).includes('wrdmisspelt'));
      assert.ok(!cspellHidden(below).includes('wrdmisspelt') && cspellHidden(below.replace('// const old = compute(1);\n', '')).includes('wrdmisspelt'));
      assert.ok(!cspellHidden(pastEmpty).includes('wrdmisspelt') && cspellHidden(pastEmpty.replace('// const old = compute(1);\n', '')).includes('wrdmisspelt'));
      // An inserted comment line would take the place of the line it reaches.
      const insertion = sourceFile(code('export const help = "cspell:disable-next-line";', 'export const wrdmisspelt = 1;', ''), 'javascript');
      assert.equal(commentLineMovesDirective(insertion, 1, true), true);
      assert.equal(commentLineMovesDirective(insertion, 0, true), false);
    });

    it('still fixes the same code when the string holds other text', () => {
      const statement = code('export function f() {', '  console.log("debug");', '  const wrdmisspelt = 1;', '  return wrdmisspelt;', '}', '');
      assert.equal(safeFixed(statement, 'javascript'), statement.replace('  console.log("debug");\n', ''));
      const below = code('export const help = "spell: disable this line";', '// const old = compute(1);', 'export const wrdmisspelt = 1;', '');
      assert.equal(safeFixed(below, 'javascript'), below.replace('// const old = compute(1);\n', ''));
      const html = code('<p>cspell:disable-line</p>', '<!-- <p>old</p> -->', '<p>wrdmisspelt</p>', '');
      assert.equal(safeFixed(html, 'html'), html.replace('<!-- <p>old</p> -->\n', ''));
    });

    it('keeps the CSpell reach of a comment that is also another directive', () => {
      // TypeScript looks past the // line, CSpell does not.
      const typescript = code('// @ts-ignore -- cspell:disable-next-line', '// const old = compute(1);', 'export const wrdmisspelt: number = 1;', '');
      assertKept(typescript, 'typescript', 'commented-out-code');
      assert.ok(cspellHidden(typescript.replace('// const old = compute(1);\n', '')).includes('wrdmisspelt'));
      // ESLint counts one line, CSpell reaches past the empty one.
      const eslint = code('// eslint-disable-next-line no-console -- cspell:disable-next-line', '', '// const old = compute(1);', 'export const wrdmisspelt = 1;', '');
      assertKept(eslint, 'javascript', 'commented-out-code');
      assert.ok(cspellHidden(eslint.replace('// const old = compute(1);\n', '')).includes('wrdmisspelt'));
      // Without the CSpell part the comment line goes.
      const plain = code('// @ts-ignore -- untyped', '// const old = compute(1);', 'export const wrdmisspelt: number = 1;', '');
      assert.equal(safeFixed(plain, 'typescript'), plain.replace('// const old = compute(1);\n', ''));
    });

    it('stops at a CRLF, a second empty line or a line of spaces, as CSpell does', () => {
      const tail = ['  console.log("debug");', '  const wrdmisspelt = 1;', '  return wrdmisspelt;', '}', ''];
      const crlf = code('export function f() {', '  // cspell:disable-next-line', '', ...tail).replace(/\n/g, '\r\n');
      assert.equal(safeFixed(crlf, 'javascript'), crlf.replace('  console.log("debug");\r\n', ''));
      for (const between of [['', ''], ['  ']]) {
        const text = code('export function f() {', '  // cspell:disable-next-line', ...between, ...tail);
        assert.equal(safeFixed(text, 'javascript'), text.replace('  console.log("debug");\n', ''));
      }
    });
  });

  describe('D13 / PERF-1 / PERF-2: directive lookups stay fast', () => {
    it('answers commentLineMovesDirective in a 500 KB comment run of next-line directives quickly', () => {
      for (const [languageId, text] of [
        ['javascript', 'let a = 1;\n' + '//@ts-ignore\n// f(a);\n'.repeat(23830)],
        ['python', 'start()\n' + '#pylint:disable-next=x\n#a=b(1)\n'.repeat(22000)],
      ]) {
        const file = sourceFile(text, languageId);
        assertFast(1500, () => {
          for (let line = 0; line < file.lineCount; line++) {
            commentLineMovesDirective(file, line, line % 2 === 0);
          }
        });
      }
    });

    it('scans such a file within the time limit, with every fix still offered', () => {
      const text = 'let a = 1;\n' + '//@ts-ignore\n// f(a);\n'.repeat(23830);
      let issues: Issue[] = [];
      assertFast(1500, () => {
        issues = issuesOf(text, 'javascript');
      });
      assert.equal(issues.length, 23830);
      assert.ok(issues.every((i) => i.fix?.safety === 'safe'));
    });

    it('checks the comments of one long line below @ts-ignore without rescanning the line for each', () => {
      // Each comment would leave only a // comment on its line of TypeScript; code on the first one keeps the line.
      const text = '// @ts-ignore\n' + `x;${LS}/* Here's the updated code. */ // b${LS}`.repeat(15000) + '\nexport {};\n';
      const file = sourceFile(text, 'typescript');
      const blocks = file.comments.filter((c) => c.kind === 'block');
      assert.equal(blocks.length, 15000);
      assertFast(1500, () => {
        for (const comment of blocks) {
          assert.ok(removeCommentEdit(file, comment));
        }
      });
    });

    it('checks statements below many directives fast when one counting directive has a huge count', () => {
      const text = 'run();\n' + '//@ts-ignore\n'.repeat(20000) + 'run();\n' + 'debugger;\n'.repeat(25000) + '/*c8 ignore next 1000000*/\nrun();\n';
      const file = sourceFile(text, 'javascript');
      const first = text.indexOf('debugger;');
      assertFast(1500, () => {
        for (let start = first; start >= 0; start = text.indexOf('debugger;', start + 1)) {
          assert.ok(removeStatementEdit(file, start, start + 'debugger;'.length));
        }
      });
      assertFast(1500, () => issuesOf(text, 'javascript'));
    });
  });
});
