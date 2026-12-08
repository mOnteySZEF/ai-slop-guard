/**
 * Round 6 regressions for the lexer and comment bookkeeping:
 *  - L2: Unicode spaces (Zs, and U+0085 / U+200B for TypeScript) separate
 *    tokens, so `return<U+3000>/re/` returns a regex;
 *  - L4: Java translates Unicode escapes before it lexes (`\u000a` ends a
 *    line comment, `"` a string);
 *  - L5: `<script>` / `<style>` content and HTML comments end where the WHATWG
 *    tokenizer ends them (`</script/>`, `<!-->`, `--!>`, attribute values);
 *  - L6: a JSX comment container whose removal would drop rendered spaces or
 *    join text lines keeps its braces;
 *  - L7: a form feed ends a `//` comment in SCSS;
 *  - L8: Lua's `\z` and `\` LF CR continue a string;
 *  - L11: C# preprocessor lines hold no comments that span code
 *    (`#if X /* *\/`, `#region a /* b`, disabled `#if` regions);
 *  - R2: a slash after `}` is a regex after a block or declaration and a
 *    division after an expression; when it cannot be told the rest of the
 *    line is opaque rather than a comment;
 *  - D1: `@ts-ignore` / `@ts-expect-error` at the start of a block comment's
 *    last line is a TypeScript directive;
 *  - D12: CSpell reads its directives in any case and with any word;
 *  - L12 / PERF-3: many comments on one line stay linear, and so does a long
 *    blank line in a comment.
 */
import * as assert from 'node:assert/strict';
import * as vm from 'node:vm';
import * as esbuild from 'esbuild';
import * as ts from 'typescript';
import { applyEdits, planFixes } from '../../../src/core/fixEngine';
import { lex } from '../../../src/core/lexer';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { CanonicalLanguage, Issue } from '../../../src/core/types';
import { ALL_RULES } from '../../../src/rules';
import { aiArtifactCommentRule } from '../../../src/rules/aiArtifactComment';
import { code, run, sourceFile } from '../helpers';

// Built from code points: raw separators and escapes in this file would be read by its own tools.
const S = (...codes: number[]): string => String.fromCharCode(...codes);
const BS = S(92);
const CR = S(13);
const FF = S(12);
const NBSP = S(0xa0);
const IDEOGRAPHIC_SPACE = S(0x3000);
/** The Zs spaces beyond Latin-1. */
const ZS = [0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000];

function commentTexts(text: string, language: CanonicalLanguage, jsx = false): string[] {
  return lex(text, language, jsx).comments.map((c) => text.slice(c.start, c.end));
}

/** Text of the embedded `<script>` / `<style>` regions of an HTML document. */
function embedded(text: string): string[] {
  return lex(text, 'html')
    .regions.filter((r) => r.language !== 'html')
    .map((r) => text.slice(r.start, r.end));
}

function issuesOf(text: string, languageId: string): Issue[] {
  return scan(sourceFile(text, languageId, 'mod'), defaultOptions(), ALL_RULES).issues;
}

/** Applies the safe fixes of all rules, as Safe Auto-Fix does. */
function safeFixed(text: string, languageId: string): string {
  const issues = issuesOf(text, languageId);
  return applyEdits(text, planFixes(issues.filter((i) => i.fix?.safety === 'safe'), text.length).edits);
}

/** Applies every fix `ai-artifact-comment` offers. */
function artifactsFixed(text: string, languageId: string): { fixed: string; count: number } {
  const issues = issuesOf(text, languageId).filter((i) => i.ruleId === 'ai-artifact-comment' && i.fix);
  return { fixed: applyEdits(text, planFixes(issues, text.length).edits), count: issues.length };
}

function hasArtifactIssue(text: string, languageId: string): boolean {
  return issuesOf(text, languageId).some((i) => i.ruleId === 'ai-artifact-comment');
}

function assertFast(ms: number, fn: () => void): void {
  const started = Date.now();
  fn();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < ms, `took ${elapsed}ms`);
}

/** TypeScript's syntax errors for a module. */
function typeScriptSyntaxErrors(text: string): number[] {
  return (ts.transpileModule(text, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2020 } }).diagnostics ?? []).map((d) => d.code);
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

/** The text React renders for `A` in `src`, compiled by TypeScript and by esbuild (classic runtime). */
function renderedJsx(src: string): [string, string] {
  const render = (js: string): string => {
    const out: string[] = [];
    const react = {
      createElement: (_type: unknown, _props: unknown, ...children: unknown[]): null => {
        out.push(...children.filter((c): c is string => typeof c === 'string'));
        return null;
      },
    };
    new Function('React', `${js};\nA();`)(react);
    return out.join('|');
  };
  const viaTypeScript = ts.transpileModule(src, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 }, fileName: 'probe.tsx' }).outputText;
  const viaEsbuild = esbuild.transformSync(src, { loader: 'jsx', jsx: 'transform' }).code;
  return [render(viaTypeScript), render(viaEsbuild)];
}

describe('lexer round 6', () => {
  describe('L2: Unicode spaces separate tokens', () => {
    it('reads a slash after a keyword, operator or bracket and a Unicode space as a regex', () => {
      for (const space of [...ZS, 0x85, 0x200b].map((c) => S(c))) {
        for (const [language, text] of [
          ['typescript', `return${space}/'/; // d`],
          ['javascript', `x =${space}/[//] c/.test(s); // d`],
          ['typescript', `f(${space}/'/); // d`],
          ['javascript', `typeof${space}/'/; // d`],
        ] as const) {
          assert.deepEqual(commentTexts(text, language), ['// d'], `${JSON.stringify(text)} (U+${space.charCodeAt(0).toString(16)})`);
        }
      }
    });

    it('matches V8 and TypeScript', () => {
      for (const space of ZS.map((c) => S(c))) {
        const program = `(function (s) { return${space}/[//] c/.test(s); })('/ c')`;
        assert.equal(vm.runInNewContext(program), true, `U+${space.charCodeAt(0).toString(16)}`);
      }
      // TypeScript also skips U+0085 and U+200B between tokens.
      for (const space of [0x85, 0x200b, 0x3000].map((c) => S(c))) {
        assert.deepEqual(typeScriptSyntaxErrors(`export const r =${space}/[//] c/;`), []);
      }
    });

    it('does not remove a comment-like part of such a regex', () => {
      const text = `export const r =${IDEOGRAPHIC_SPACE}/[//] I've added this/;\n`;
      assert.equal(hasArtifactIssue(text, 'typescript'), false);
      assert.equal(safeFixed(text, 'typescript'), text);
    });
  });

  describe('L4: Java Unicode escapes', () => {
    it('ends a line comment at an escaped line break', () => {
      assert.deepEqual(commentTexts(`int x = 1; // note ${BS}u000a int y = 2; // two`, 'java'), ['// note ', '// two']);
      assert.deepEqual(commentTexts(`int x = 1; // a ${BS}uuuu000d int y = 2;`, 'java'), ['// a ']);
    });

    it('ends a block comment at an escaped star', () => {
      assert.deepEqual(commentTexts(`int x = 1; /* a ${BS}u002a/ int y = 2; // two`, 'java'), [`/* a ${BS}u002a/`, '// two']);
    });

    it('ends a string at an escaped quote, so a comment may follow', () => {
      assert.deepEqual(commentTexts(`String s = "${BS}u0022; // a real comment";`, 'java'), ['// a real comment";']);
    });

    it('keeps an escaped backslash out of escapes', () => {
      assert.deepEqual(commentTexts(`String s = "${BS}${BS}u000a"; // c`, 'java'), ['// c']);
      assert.deepEqual(commentTexts(`char c = '${BS}u005c${BS}u0027'; // c`, 'java'), ['// c']);
    });

    it('keeps the code after an escaped line break when the comment goes', () => {
      const text = code('class A {', `  int x = 1; // I've added this ${BS}u000a int y = 2;`, '}', '');
      assert.equal(safeFixed(text, 'java'), code('class A {', `  int x = 1; ${BS}u000a int y = 2;`, '}', ''));
    });
  });

  describe('L5: HTML raw text and comments as the WHATWG tokenizer reads them', () => {
    it('ends a script at an end tag with attributes, a slash or white space', () => {
      assert.deepEqual(embedded('<script>x()</script/>\n<p>http://example.com</p>'), ['x()']);
      assert.deepEqual(embedded('<script>x()</script foo>// not js'), ['x()']);
      assert.deepEqual(embedded('<script>x()</script\t>// not js'), ['x()']);
      assert.deepEqual(embedded('<script>x()</SCRIPT >// not js'), ['x()']);
    });

    it('does not end or start a script at a tag name followed by NBSP', () => {
      assert.deepEqual(embedded(`<script>x()</script${NBSP}>// js\n</script>`), [`x()</script${NBSP}>// js\n`]);
      assert.deepEqual(embedded(`<script${NBSP}>// not js</script>`), []);
      assert.deepEqual(commentTexts(`<script${NBSP}>// not js</script>`, 'html'), []);
    });

    it('does not start a script inside an attribute value', () => {
      assert.deepEqual(embedded('<p title="<script>">// text</p>'), []);
      assert.deepEqual(embedded('<p title=\'<script>\'>// text</p><script>x()</script>'), ['x()']);
    });

    it('ends a comment at <!-->, <!---> and --!>', () => {
      assert.deepEqual(commentTexts('<!-->// text<!-- c -->', 'html'), ['<!-->', '<!-- c -->']);
      assert.deepEqual(commentTexts('<!--->// text<!-- c -->', 'html'), ['<!--->', '<!-- c -->']);
      assert.deepEqual(commentTexts('<!-- a --!>// text', 'html'), ['<!-- a --!>']);
    });

    it('follows escaped and double-escaped script data', () => {
      assert.deepEqual(embedded('<script><!--<script>x</script>// js still--></script>'), ['<!--<script>x</script>// js still-->']);
    });

    it('leaves the page alone', () => {
      for (const text of [
        "<script>x()</script/>\n<p>http://example.com I've added this</p>\n",
        "<p title=\"<script>\">// I've added this</p>\n",
        "<!-->\n<p>I've added this</p>\n<!-- c -->\n",
      ]) {
        assert.equal(safeFixed(text, 'html'), text, JSON.stringify(text));
      }
    });
  });

  describe('L6: JSX comment containers and rendered white space', () => {
    const container = "{/* I've added this */}";
    const program = (body: string): string => `const A = () => <p>${body}</p>;\n`;

    it('keeps the braces where the removal would change what React renders', () => {
      for (const body of [
        `<b/> ${container}\n<b/>`,
        `Hello ${container}\n`,
        `Hello ${container} world`,
        `\n${container} Hello`,
        `Hello\n${container}\n${container}\nworld`,
        `Hello\n${container}${container}\nworld`,
      ]) {
        for (const languageId of ['javascriptreact', 'typescriptreact']) {
          const src = program(body);
          const { fixed, count } = artifactsFixed(src, languageId);
          assert.ok(count > 0, `${JSON.stringify(body)} should be fixed`);
          assert.ok(!fixed.includes("I've added this"), fixed);
          assert.deepEqual(renderedJsx(fixed), renderedJsx(src), `${languageId} ${JSON.stringify(body)} -> ${JSON.stringify(fixed)}`);
        }
      }
    });

    it('marks containers next to rendered spaces', () => {
      const containers = (body: string): boolean[] => lex(program(body), 'typescript', true).jsxChildContainers.map((c) => c.separatesTextLines);
      assert.deepEqual(containers(`<b/> ${container}\n<b/>`), [true]);
      assert.deepEqual(containers(`Hello ${container}\n`), [true]);
      assert.deepEqual(containers(`Hello\n${container}\n${container}\nworld`), [true, true]);
      assert.deepEqual(containers(`<b/>\n${container}\n<i/>`), [false]);
      assert.deepEqual(containers(`Hello\n  ${container}\n`), [false]);
    });

    it('still removes a container alone on its line', () => {
      assert.equal(artifactsFixed(program(`<b/>\n${container}\n<i/>`), 'typescriptreact').fixed, program('<b/>\n<i/>'));
      assert.equal(artifactsFixed(program(`Hello\n  ${container}\n`), 'javascriptreact').fixed, program('Hello\n'));
      assert.equal(artifactsFixed(program(`\n  ${container}\n  <b/>\n`), 'typescriptreact').fixed, program('\n  <b/>\n'));
    });
  });

  describe('L7: a form feed ends an SCSS line comment', () => {
    const text = `a {\n  // c${FF}color: red;\n}`;

    it('ends the comment in SCSS but not in Less', () => {
      assert.deepEqual(commentTexts(text, 'scss'), ['// c']);
      assert.deepEqual(commentTexts(text, 'less'), [`// c${FF}color: red;`]);
    });

    it('keeps the declaration after the form feed', () => {
      assert.equal(safeFixed(`a {\n  // I've added this${FF}color: red;\n}\n`, 'scss'), `a {\n  ${FF}color: red;\n}\n`);
    });
  });

  describe('L8: Lua string continuations', () => {
    it('continues a string after \\z and after a backslash before LF CR or CR LF', () => {
      assert.deepEqual(commentTexts(`local s = "a${BS}z\n  b" -- c`, 'lua'), ['-- c']);
      assert.deepEqual(commentTexts(`local s = "a${BS}\n${CR}-- not a comment" -- c`, 'lua'), ['-- c']);
      assert.deepEqual(commentTexts(`local s = "a${BS}${CR}\n-- not a comment" -- c`, 'lua'), ['-- c']);
    });

    it('does not cut such a string', () => {
      for (const text of [`local s = "a${BS}z\n  -- I've added this"\nreturn s\n`, `local s = "a${BS}\n${CR}-- I've added this"\nreturn s\n`]) {
        assert.equal(hasArtifactIssue(text, 'lua'), false);
        assert.equal(safeFixed(text, 'lua'), text);
      }
    });
  });

  describe('L11: C# preprocessor lines', () => {
    it('finds no comment spanning live code from a disabled region', () => {
      const text = code('#if NEVER', '/*', '#endif', ' int a; // live', '#if NEVER', '*/', '#endif');
      assert.deepEqual(commentTexts(text, 'csharp'), []);
    });

    it('reads the rest of a #region, #error or #warning line as its message', () => {
      assert.deepEqual(commentTexts(code('#region a /* b', ' int a; // live */', '#endregion'), 'csharp'), ['// live */']);
      assert.deepEqual(commentTexts('#error /* x */ // y', 'csharp'), []);
      assert.deepEqual(commentTexts('#warning a // y', 'csharp'), []);
    });

    it('finds no block comment on an #if line, but a line comment after other directives', () => {
      assert.deepEqual(commentTexts(code('#if A /* c */', 'int a;', '#endif'), 'csharp'), []);
      assert.deepEqual(commentTexts(code('#if A // c', 'int a;', '#endif'), 'csharp'), ['// c']);
      assert.deepEqual(commentTexts(code('#pragma warning disable // c', 'int a;'), 'csharp'), ['// c']);
    });

    it('keeps a verbatim string across a directive-like line', () => {
      assert.deepEqual(commentTexts(code('var s = @"', '#else', '// in string', '"; // c'), 'csharp'), ['// c']);
    });

    it('removes the right comment and leaves directive messages alone', () => {
      const region = code('#region a /* b', "int a = 1; // I've added this */", '#endregion', '');
      assert.equal(safeFixed(region, 'csharp'), code('#region a /* b', 'int a = 1;', '#endregion', ''));
      const error = "#error /* x */ // I've added this\n";
      assert.equal(safeFixed(error, 'csharp'), error);
    });
  });

  describe("R2: a slash after '}'", () => {
    const re = "/[//] I've added this/.test(s);";

    it('is a regex after a block or a declaration', () => {
      for (const before of ['if (a) {}\n', 'if (a) {} ', 'class A {}\n', 'function f() {}\n', 'export function f() {}\n', 'async function f() {}\n', 'try {} catch {}\n']) {
        assert.deepEqual(commentTexts(before + re, 'javascript'), [], before);
      }
    });

    it('is a division after an expression', () => {
      for (const text of ['x = {} / 2 // c', 'x = class {}\n/ 2 // c', 'x = function () {}\n/ 2 // c', 'x = `${{}}`\n/ 2 // c']) {
        assert.deepEqual(commentTexts(text, 'javascript'), ['// c'], text);
      }
    });

    it('hides the rest of the line where a label or case may precede a declaration', () => {
      for (const text of [`switch (a) { case 0: function f() {} ${re} }`, `l: function f() {} ${re}`]) {
        assert.deepEqual(commentTexts(text, 'javascript'), [], text);
        assert.equal(lex(text, 'javascript').strings.length, 1);
      }
    });

    it('does not remove a comment-like part of the regex', () => {
      const text = code('function w(a, s) {', '  switch (a) {', `    case 0: function f() {} ${re}`, '  }', '  if (a) {}', `  ${re}`, '}', '');
      new vm.Script(text); // valid JavaScript
      assert.equal(hasArtifactIssue(text, 'javascript'), false);
      assert.equal(safeFixed(text, 'javascript'), text);
    });
  });

  describe('D1: TypeScript directives on the last line of a block comment', () => {
    const jsdoc = code('/**', " * I've added this.", ' * @ts-ignore */', "const x: number = 'a';", '');

    it('suppresses the error in TypeScript', () => {
      assert.deepEqual(typeScriptErrors(jsdoc), []);
      assert.deepEqual(typeScriptErrors(code("const x: number = 'a';", '')), ['1:2322']);
      assert.deepEqual(typeScriptErrors(code('/*', " * I've added this.", ' ** @ts-ignore', ' */', "const x: number = 'a';", '')), ['5:2322']);
    });

    it('is a directive in JavaScript and TypeScript, which no comment rule removes', () => {
      for (const [languageId, text] of [
        ['typescript', jsdoc],
        ['typescript', code("/* I've added this.", '   @ts-expect-error */', "const x: number = 'a';", '')],
        ['javascript', code('/**', " * I've added this.", ' * @ts-ignore */', 'const x = 1;', '')],
      ]) {
        assert.equal(sourceFile(text, languageId).comments[0].directive, true, text);
        assert.equal(hasArtifactIssue(text, languageId), false, text);
        assert.equal(safeFixed(text, languageId), text);
      }
    });

    it('is no directive on another line or in another language', () => {
      assert.equal(sourceFile(code('/*', " * I've added this.", ' ** @ts-ignore', ' */', 'const x = 1;'), 'typescript').comments[0].directive, false);
      assert.equal(sourceFile(code('/**', " * I've added this.", ' * @ts-ignore */', 'int x = 1;'), 'csharp').comments[0].directive, false);
      assert.equal(sourceFile(code('/**', " * I've added this.", ' * @ts-ignore */', 'a {}'), 'css').comments[0].directive, false);
    });
  });

  describe('D12: CSpell directives', () => {
    it('reads them in any case and with any word after the colon', () => {
      for (const comment of ["// CSPELL:ignore I've added this", "// Cspell: words I've added this", "// cspell: 123 I've added this", "// spell-checker: disable I've added this"]) {
        const text = `${comment}\nconst x = 1;\n`;
        assert.equal(sourceFile(text, 'typescript').comments[0].directive, true, comment);
        assert.equal(hasArtifactIssue(text, 'typescript'), false, comment);
      }
    });

    it('needs the colon', () => {
      assert.equal(sourceFile("// cspell I've added this\nconst x = 1;\n", 'typescript').comments[0].directive, false);
    });
  });

  describe('L12 / PERF-3: linear time', () => {
    it('builds a file with 40,000 comments on one line quickly', () => {
      assertFast(1500, () => sourceFile(`x = 1; ${'/* a */ '.repeat(40000)}\n`, 'typescript'));
    });

    it('checks 50,000 comments on one line for edit markers quickly', () => {
      assertFast(1500, () => run(aiArtifactCommentRule, `let added = 1; ${'/* added */ '.repeat(50000)}\n`, 'typescript'));
    });

    it('reads a block comment with a long line quickly', () => {
      assertFast(1500, () => sourceFile(`/*${'a'.repeat(200000)}\n */\n`, 'typescript'));
      assertFast(1500, () => sourceFile(`/*\n${'a'.repeat(200000)} */\n`, 'typescript'));
      assertFast(1500, () => sourceFile(`/*\n${' '.repeat(100000)}x */\n`, 'typescript'));
    });
  });
});
