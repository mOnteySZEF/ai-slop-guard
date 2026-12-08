import * as assert from 'node:assert/strict';
import { applyEdits } from '../../../src/core/fixEngine';
import { removeCommentEdit, removeStatementEdit, removeStatementLinesEdit } from '../../../src/core/fixes';
import { resolveLanguage, vscodeLanguageIdFromFileName } from '../../../src/core/languages';
import { lex } from '../../../src/core/lexer';
import { code, sourceFile } from '../helpers';

function commentTexts(text: string, language: Parameters<typeof lex>[1], jsx = false): string[] {
  return lex(text, language, jsx).comments.map((c) => text.slice(c.start, c.end));
}

/** Removes the first occurrence of `needle` as a statement. */
function removeFirst(src: string, languageId: string, needle: string): string | undefined {
  const file = sourceFile(src, languageId);
  const start = src.indexOf(needle);
  const edit = removeStatementEdit(file, start, start + needle.length);
  return edit ? applyEdits(src, [edit]) : undefined;
}

describe('core hardening', () => {
  describe('JSX lexing', () => {
    it('treats JSX text as text, not comments or strings', () => {
      const src = code(
        'const A = () => (',
        '  <p title="a // b">',
        "    Visit // our site, don't panic",
        '    {/* real comment */}',
        '  </p>',
        ');',
        '// after',
      );
      assert.deepEqual(commentTexts(src, 'typescript', true), ['/* real comment */', '// after']);
    });

    it('lexes code inside expression containers and attributes', () => {
      const src = code('const el = <A onClick={() => { /* c1 */ go("x"); }} label={`t ${v}`}>{list.map((i) => <B key={i} />)}</A>; // tail');
      assert.deepEqual(commentTexts(src, 'javascript'), ['/* c1 */', '// tail']);
    });

    it('supports fragments and nested elements', () => {
      const src = code('return (', '  <>', '    <Row>a // x</Row>', '    <Row>b</Row>', '  </>', '); // end');
      assert.deepEqual(commentTexts(src, 'javascript'), ['// end']);
    });

    it('does not treat TSX generics as JSX', () => {
      const src = code('const id = <T,>(x: T) => x; // one', 'const f = <T extends object>(x: T) => x; // two');
      assert.deepEqual(commentTexts(src, 'typescript', true), ['// one', '// two']);
    });

    it('keeps type assertions in .ts files working', () => {
      const src = code('const x = <Foo>bar; // c', 'const y = a < b; // d');
      assert.deepEqual(commentTexts(src, 'typescript'), ['// c', '// d']);
    });

    it('rolls back an incomplete element and keeps lexing', () => {
      const src = code('if (a <b) { run(); } // c', 'const z = (<div>unclosed; // d');
      const comments = commentTexts(src, 'javascript');
      assert.ok(comments.includes('// c'));
    });

    it('masks JSX text in codeOnly but keeps it in noComments', () => {
      const src = 'const A = () => <pre>console.log(x)</pre>;';
      const file = sourceFile(src, 'javascriptreact');
      assert.ok(!file.codeOnly.includes('console.log'));
      assert.ok(file.noComments.includes('console.log'));
    });
  });

  describe('SourceFile', () => {
    it('treats a JSX comment container alone on its line as standalone', () => {
      const src = code('<div>', '  {/* <Old /> */}', '</div>');
      const file = sourceFile(src, 'typescriptreact');
      assert.equal(file.comments[0].trailing, false);
      assert.equal(file.comments[0].codeAfter, false);
      assert.equal(applyEdits(src, [removeCommentEdit(file, file.comments[0])!]), code('<div>', '</div>'));
    });

    it('only strips star gutters from star-decorated block comments', () => {
      const plain = sourceFile(code('/*', '* { margin: 0; }', 'a { color: red; }', '*/'), 'css');
      assert.deepEqual(plain.comments[0].contentLines, ['* { margin: 0; }', 'a { color: red; }']);
      const starred = sourceFile(code('/**', ' * Doc line.', ' * More.', ' */'), 'typescript');
      assert.deepEqual(starred.comments[0].contentLines, ['Doc line.', 'More.']);
    });

    it('reports the open bracket stack at an offset', () => {
      const src = code('foo(() => {', '  bar([1, "(", 2]);', '});');
      const file = sourceFile(src, 'javascript');
      assert.equal(file.openBracketsAt(src.indexOf('bar')), '({');
      assert.equal(file.openBracketsAt(src.indexOf('1,')), '({([');
      assert.equal(file.openBracketsAt(src.length), '');
    });

    it('counts words with an index consistent with wordOccurrences', () => {
      const src = code('import foo from "foo";', '// foo', 'foobar(foo); naïve; नमस्ते');
      const file = sourceFile(src, 'javascript');
      assert.equal(file.wordCount('foo'), file.wordOccurrences('foo').length);
      assert.equal(file.wordCount('naïve'), 1);
      assert.equal(file.wordCount('नमस'), 0);
      assert.equal(file.wordOccurrences('नमस').length, 0);
    });

    it('marks Python #: attribute comments as doc comments', () => {
      const file = sourceFile(code('class A:', '    #: The size.', '    size = 1'), 'python');
      assert.equal(file.comments[0].isDoc, true);
    });
  });

  describe('languages', () => {
    it('does not leak Object.prototype members', () => {
      assert.equal(resolveLanguage('constructor'), undefined);
      assert.equal(resolveLanguage('toString'), undefined);
      assert.equal(vscodeLanguageIdFromFileName('a.constructor'), undefined);
      assert.equal(vscodeLanguageIdFromFileName('a.__proto__'), undefined);
      assert.equal(vscodeLanguageIdFromFileName('x.TSX'), 'typescriptreact');
    });
  });

  describe('statement removal', () => {
    it('refuses a Python call nested inside brackets', () => {
      const src = code('items = [', '    print("x"),', ']');
      assert.equal(removeFirst(src, 'python', 'print("x")'), undefined);
    });

    it('removes a statement inside a callback body', () => {
      const src = code('items.forEach((x) => {', '  console.log(x);', '  use(x);', '});');
      assert.equal(removeFirst(src, 'javascript', 'console.log(x)'), code('items.forEach((x) => {', '  use(x);', '});'));
    });

    it('refuses a call that is an argument on its own line', () => {
      const src = code('run(', '  console.log(x),', ');');
      assert.equal(removeFirst(src, 'javascript', 'console.log(x)'), undefined);
    });

    it('refuses when the next line continues the expression (no semicolons)', () => {
      const src = code('console.log(x)', '  .then(next)', 'other()');
      assert.equal(removeFirst(src, 'javascript', 'console.log(x)'), undefined);
      const ok = code('console.log(x)', '++count', 'other()');
      assert.equal(removeFirst(ok, 'javascript', 'console.log(x)'), code('++count', 'other()'));
    });

    it('requires a semicolon in C# and Java', () => {
      assert.equal(removeFirst(code('void F() {', '  Debug.WriteLine(x)', '    .ToString();', '}'), 'csharp', 'Debug.WriteLine(x)'), undefined);
      assert.equal(
        removeFirst(code('void f() {', '  System.out.println(x);', '}'), 'java', 'System.out.println(x)'),
        code('void f() {', '}'),
      );
    });

    it('removes the first statement of an HTML script block', () => {
      const src = code('<script>', '  console.log(1);', '  run();', '</script>');
      assert.equal(removeFirst(src, 'html', 'console.log(1)'), code('<script>', '  run();', '</script>'));
    });

    it('refuses to remove lines that hold more than one statement', () => {
      const src = code("import a from 'a'; foo();", 'bar();');
      const file = sourceFile(src, 'typescript');
      assert.equal(removeStatementLinesEdit(file, 0, 0), undefined);
      const single = code("import a from 'a';", 'bar();');
      const singleFile = sourceFile(single, 'typescript');
      assert.equal(applyEdits(single, [removeStatementLinesEdit(singleFile, 0, 0)!]), 'bar();');
    });
  });
});
