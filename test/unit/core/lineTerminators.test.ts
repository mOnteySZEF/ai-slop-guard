/**
 * U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR end a `//` comment in
 * JavaScript and TypeScript; C# also ends one at U+0085 NEXT LINE. Code after
 * such a character is live, although VS Code (and SourceFile line numbers)
 * still show it on the comment's line. Java, Python, Lua and the stylesheet
 * languages end lines only at LF and CR.
 */
import * as assert from 'node:assert/strict';
import * as vm from 'node:vm';
import { applyEdits, planFixes } from '../../../src/core/fixEngine';
import { removeCommentEdit } from '../../../src/core/fixes';
import { lex } from '../../../src/core/lexer';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { CanonicalLanguage } from '../../../src/core/types';
import { ALL_RULES } from '../../../src/rules';
import { code, sourceFile } from '../helpers';

// Built from code points: a raw separator in this file would end its own comments.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const NEL = String.fromCharCode(0x85);

function commentTexts(text: string, language: CanonicalLanguage, jsx = false): string[] {
  return lex(text, language, jsx).comments.map((c) => text.slice(c.start, c.end));
}

function stringTexts(text: string, language: CanonicalLanguage, jsx = false): string[] {
  return lex(text, language, jsx).strings.map((s) => text.slice(s.start, s.end));
}

/** Applies the safe fixes of all rules, as Safe Auto-Fix does. */
function safeFixed(text: string, languageId: string): string {
  const issues = scan(sourceFile(text, languageId, 'mod'), defaultOptions(), ALL_RULES).issues;
  return applyEdits(text, planFixes(issues.filter((i) => i.fix?.safety === 'safe'), text.length).edits);
}

/** Text after removing the first comment with removeCommentEdit. */
function withoutFirstComment(text: string, languageId: string): string {
  const file = sourceFile(text, languageId);
  const edit = removeCommentEdit(file, file.comments[0]);
  assert.ok(edit, 'removal refused');
  return applyEdits(text, [edit]);
}

/** The F8 repro: `counter++` after the separator is live code. `tick();` is the script's completion value. */
function counterScript(separator: string, type = ''): string {
  return code(`let counter${type} = 0;`, `function tick()${type} {`, `  // counter = 10;${separator}counter++;`, '  return counter;', '}', 'tick();', '');
}

/** Runs a script and returns its completion value. */
function evaluate(script: string): unknown {
  return vm.runInNewContext(script, {});
}

describe('line terminators beyond LF and CR', () => {
  describe('lexer', () => {
    it('ends a // comment at U+2028 and U+2029 in JavaScript, TypeScript and TSX', () => {
      for (const separator of [LS, PS]) {
        const text = `a(); // x = 1;${separator}b(); // y`;
        assert.deepEqual(commentTexts(text, 'javascript'), ['// x = 1;', '// y']);
        assert.deepEqual(commentTexts(text, 'typescript'), ['// x = 1;', '// y']);
        assert.deepEqual(commentTexts(text, 'typescript', true), ['// x = 1;', '// y']);
      }
    });

    it('ends a JavaScript shebang and a // comment between JSX attributes at U+2028', () => {
      assert.deepEqual(commentTexts(`#!/usr/bin/env node${LS}run();`, 'javascript'), ['#!/usr/bin/env node']);
      const jsx = `const el = <a // note${LS}href="x">text</a>;`;
      assert.deepEqual(commentTexts(jsx, 'typescript', true), ['// note']);
      assert.deepEqual(stringTexts(jsx, 'typescript', true), ['"x"', 'text']);
    });

    it('ends a // comment at the separators inside HTML <script> regions', () => {
      const text = code('<script>', `let c = 0; // c = 10;${LS}c++;`, '</script>', '<script lang="ts">', `// a${PS}b();`, '</script>');
      assert.deepEqual(commentTexts(text, 'html'), ['// c = 10;', '// a']);
    });

    it('leaves HTML text alone', () => {
      assert.deepEqual(commentTexts(`<p>// not a comment${LS}x</p>`, 'html'), []);
    });

    it('ends a C# // and /// comment at U+2028, U+2029 and U+0085', () => {
      for (const separator of [LS, PS, NEL]) {
        const text = `a(); // x = 1;${separator}b(); /// <summary>s</summary>${separator}c();`;
        const comments = lex(text, 'csharp').comments;
        assert.deepEqual(
          comments.map((c) => text.slice(c.start, c.end)),
          ['// x = 1;', '/// <summary>s</summary>'],
        );
        assert.deepEqual(
          comments.map((c) => c.isDoc),
          [false, true],
        );
      }
    });

    it('keeps the separators inside the comment in Java, Python, Lua, SCSS and Less', () => {
      for (const separator of [LS, PS, NEL]) {
        assert.deepEqual(commentTexts(`a(); // x = 1;${separator}b();`, 'java'), [`// x = 1;${separator}b();`]);
        assert.deepEqual(commentTexts(`a() # x = 1${separator}b()`, 'python'), [`# x = 1${separator}b()`]);
        assert.deepEqual(commentTexts(`a() -- x = 1${separator}b()`, 'lua'), [`-- x = 1${separator}b()`]);
        assert.deepEqual(commentTexts(`a { b: c; } // x${separator}d { }`, 'scss'), [`// x${separator}d { }`]);
        assert.deepEqual(commentTexts(`a { b: c; } // x${separator}d { }`, 'less'), [`// x${separator}d { }`]);
      }
    });

    it('keeps U+0085 inside a JavaScript comment (not an ECMAScript line terminator)', () => {
      assert.deepEqual(commentTexts(`a(); // x = 1;${NEL}b();`, 'javascript'), [`// x = 1;${NEL}b();`]);
      assert.equal(evaluate(`let c = 0; // x${NEL}c++;\nc;`), 0);
    });

    it('keeps a JavaScript string or template literal with U+2028 / U+2029 as one token', () => {
      const text = `const s = "a${LS}b // c"; const t = 'x${PS}y'; const u = ` + '`p' + LS + '// q`; // z';
      for (const language of ['javascript', 'typescript'] as const) {
        assert.deepEqual(stringTexts(text, language), [`"a${LS}b // c"`, `'x${PS}y'`, '`p' + LS + '// q`']);
        assert.deepEqual(commentTexts(text, language), ['// z']);
      }
    });

    it('ends a C# regular string or char literal at a new-line character, like the compiler', () => {
      // csc: CS1010 (newline in constant) at the separator; the rest of the line is code and a comment.
      const text = `var s = "a${NEL}// b"; var c = 'x${LS}// d';`;
      assert.deepEqual(commentTexts(text, 'csharp'), ['// b"; var c = \'x', "// d';"]);
      assert.deepEqual(stringTexts(text, 'csharp'), ['"a']);
      const interpolated = `var s = $"a${PS}{b} // c"; // z`;
      assert.deepEqual(commentTexts(interpolated, 'csharp'), ['// c"; // z']);
      const verbatim = `var v = @"a${LS}// b"; // z`;
      assert.deepEqual(stringTexts(verbatim, 'csharp'), [`@"a${LS}// b"`]);
      assert.deepEqual(commentTexts(verbatim, 'csharp'), ['// z']);
    });

    it('does not read a regex literal across U+2028 / U+2029, like the TypeScript scanner', () => {
      for (const separator of [LS, PS]) {
        assert.deepEqual(commentTexts(`x = /a${separator}// b/; // c`, 'javascript'), ['// b/; // c']);
        assert.deepEqual(stringTexts(`x = /a${separator}// b/; // c`, 'javascript'), []);
      }
    });

    it('reads a keyword after U+2028 as a keyword, so the regex after it stays a regex', () => {
      // `foo<U+2028>return /[//]/` is `foo; return /[//]/`: the `//` inside the class is no comment.
      const text = `foo${LS}return /[//]/.test(s); // z`;
      assert.deepEqual(stringTexts(text, 'javascript'), ['/[//]/']);
      assert.deepEqual(commentTexts(text, 'javascript'), ['// z']);
    });

    it('skips U+2028 between JSX attributes like any white space', () => {
      const text = `const el = <a${LS}href="http://x">http://y</a>; // z`;
      assert.deepEqual(commentTexts(text, 'typescript', true), ['// z']);
      assert.deepEqual(stringTexts(text, 'typescript', true), ['"http://x"', 'http://y']);
    });

    it('treats U+2028 next to a JSX comment container like a line break', () => {
      // TypeScript trims JSX text at U+2028: `Hello<LS>{…}<LS>world` renders "Helloworld",
      // `Hello<LS><LS>world` renders "Hello world".
      const text = `const a = <p>Hello${LS}{/* old(); */}${LS}world</p>;`;
      const containers = lex(text, 'typescript', true).jsxChildContainers;
      assert.equal(containers.length, 1);
      assert.equal(containers[0].separatesTextLines, true);
    });

    it('keeps SourceFile line numbers LF/CR-based, like VS Code', () => {
      const text = `a(); // x = 1;${LS}b();\nc();`;
      const file = sourceFile(text, 'javascript');
      assert.equal(file.lineCount, 2);
      assert.equal(file.lineAt(text.indexOf('b()')), 0);
      assert.equal(file.lineAt(text.indexOf('c()')), 1);
      assert.equal(file.comments.length, 1);
      assert.equal(file.text.slice(file.comments[0].start, file.comments[0].end), '// x = 1;');
      assert.equal(file.comments[0].endLine, 0);
    });
  });

  describe('fixes', () => {
    it('removing a comment that ends at a separator keeps the separator and the code after it', () => {
      const cases: Array<[string, string, string]> = [
        [counterScript(LS), 'javascript', LS],
        [counterScript(PS), 'javascript', PS],
        [counterScript(LS, ': number'), 'typescript', LS],
        [counterScript(PS, ': number'), 'typescriptreact', PS],
        [code('<script>', 'let counter = 0;', `// counter = 10;${LS}counter++;`, '</script>'), 'html', LS],
        [code('class A {', '  int F() {', '    int counter = 0;', `    // counter = 10;${NEL}counter++;`, '    return counter;', '  }', '}'), 'csharp', NEL],
      ];
      for (const [text, languageId, separator] of cases) {
        const fixed = withoutFirstComment(text, languageId);
        assert.ok(!fixed.includes('counter = 10'), `${languageId}: ${JSON.stringify(fixed)}`);
        assert.ok(fixed.includes(`${separator}counter++;`), `${languageId}: ${JSON.stringify(fixed)}`);
      }
    });

    it('Safe Auto-Fix keeps the statement after U+2028 / U+2029 (F8 repro)', () => {
      for (const separator of [LS, PS]) {
        const before = counterScript(separator);
        const after = safeFixed(before, 'javascript');
        assert.ok(!after.includes('counter = 10'), JSON.stringify(after));
        assert.ok(after.includes(`${separator}counter++;`), JSON.stringify(after));
        assert.equal(evaluate(before), 1);
        assert.equal(evaluate(after), 1);
      }
    });

    it('Safe Auto-Fix keeps the statement after U+2028 in TypeScript, TSX, HTML and C#', () => {
      const ts = counterScript(LS, ': number');
      const stripTypes = (text: string): string => text.split(': number').join('');
      for (const languageId of ['typescript', 'typescriptreact']) {
        const after = safeFixed(ts, languageId);
        assert.ok(after.includes(`${LS}counter++;`), `${languageId}: ${JSON.stringify(after)}`);
        assert.equal(evaluate(stripTypes(after)), 1);
      }

      const html = code('<!DOCTYPE html>', '<script>', counterScript(LS), '</script>', '');
      const htmlAfter = safeFixed(html, 'html');
      const script = htmlAfter.slice(htmlAfter.indexOf('<script>') + '<script>'.length, htmlAfter.indexOf('</script>'));
      assert.ok(script.includes(`${LS}counter++;`), JSON.stringify(htmlAfter));
      assert.equal(evaluate(script), 1);

      for (const separator of [LS, PS, NEL]) {
        const csharp = code('class A {', '  int F() {', '    int counter = 0;', `    // counter = 10;${separator}counter++;`, '    return counter;', '  }', '}', '');
        assert.ok(safeFixed(csharp, 'csharp').includes(`${separator}counter++;`));
      }
    });

    it('keeps code after U+2028 inside a Java comment, because javac reads it all as comment', () => {
      const java = code('class A {', '  int f() {', '    int counter = 0;', `    // counter = 10;${LS}counter++;`, '    return counter;', '  }', '}', '');
      const file = sourceFile(java, 'java');
      assert.equal(file.comments.length, 1);
      assert.ok(file.text.slice(file.comments[0].start, file.comments[0].end).endsWith(`${LS}counter++;`));
    });

    // TypeScript and ESLint count U+2028 / U+2029 as a line break, so the
    // directive after the separator is on a line of its own for them.
    it('keeps a directive after the separator when removing commented-out code before it', () => {
      for (const separator of [LS, PS]) {
        const ts = code('export function f(): number {', `  // x = compute(1);${separator}// @ts-expect-error`, "  const y: number = 'a';", '  return y;', '}', '');
        const fixedTs = safeFixed(ts, 'typescript');
        assert.ok(fixedTs.includes(`${separator}// @ts-expect-error`), 'TypeScript directive kept');
        assert.ok(!fixedTs.includes('compute(1)'));
        const js = code('export function f() {', `  // x = compute(1);${separator}// eslint-disable-next-line no-undef`, '  return missing;', '}', '');
        const fixedJs = safeFixed(js, 'javascript');
        assert.ok(fixedJs.includes(`${separator}// eslint-disable-next-line no-undef`), 'ESLint directive kept');
        assert.ok(!fixedJs.includes('compute(1)'));
      }
      const run = code('export function f() {', '  // a = compute(1);', `  // b = compute(2);${LS}// eslint-disable-next-line no-undef`, '  return missing;', '}', '');
      const fixedRun = safeFixed(run, 'javascript');
      assert.ok(fixedRun.includes(`${LS}// eslint-disable-next-line no-undef`), 'directive kept after a run of lines');
      assert.ok(!fixedRun.includes('compute('));
    });
  });
});
