import * as assert from 'node:assert/strict';
import { lex } from '../../../src/core/lexer';
import { sourceFile, code } from '../helpers';

function commentTexts(text: string, language: Parameters<typeof lex>[1]): string[] {
  return lex(text, language).comments.map((c) => text.slice(c.start, c.end));
}

describe('lexer', () => {
  describe('JavaScript / TypeScript', () => {
    it('finds line and block comments', () => {
      const src = code('const a = 1; // one', '/* two */', '/** three */');
      assert.deepEqual(commentTexts(src, 'typescript'), ['// one', '/* two */', '/** three */']);
      const docs = lex(src, 'typescript').comments.map((c) => c.isDoc);
      assert.deepEqual(docs, [false, false, true]);
    });

    it('ignores comment markers inside strings, templates and regexes', () => {
      const src = code(
        "const url = 'http://example.com'; // real",
        'const t = `a // b ${x /* c */} d`;',
        'const r = /\\/\\/ not a comment/g;',
        'const d = a / b; // div',
      );
      assert.deepEqual(commentTexts(src, 'javascript'), ['// real', '/* c */', '// div']);
    });

    it('handles nested template literals', () => {
      const src = 'const s = `outer ${`inner ${y} // no`} // still no`; // yes';
      assert.deepEqual(commentTexts(src, 'typescript'), ['// yes']);
    });

    it('treats regex after keywords as regex and after identifiers as division', () => {
      const src = code('return /a\\/b/.test(s); // r', 'x = total / count / 2; // d');
      assert.deepEqual(commentTexts(src, 'javascript'), ['// r', '// d']);
    });

    it('treats a shebang as a comment', () => {
      const src = code('#!/usr/bin/env node', 'run();');
      assert.deepEqual(commentTexts(src, 'javascript'), ['#!/usr/bin/env node']);
    });

    it('recovers from an apostrophe in JSX text at the end of the line', () => {
      const src = code('const A = () => <p>Don\'t panic</p>;', '// after');
      assert.deepEqual(commentTexts(src, 'typescript'), ['// after']);
    });
  });

  describe('C#', () => {
    it('handles verbatim, interpolated and raw strings', () => {
      const src = code(
        'var a = @"C:\\temp\\ // not";',
        'var b = $"{x["k"]} // not {y}";',
        'var c = """',
        '  // not a comment',
        '  """;',
        '/// <summary>doc</summary>',
        '// real',
      );
      const comments = lex(src, 'csharp').comments;
      assert.deepEqual(
        comments.map((c) => src.slice(c.start, c.end)),
        ['/// <summary>doc</summary>', '// real'],
      );
      assert.equal(comments[0].isDoc, true);
      assert.equal(comments[1].isDoc, false);
    });
  });

  describe('Java', () => {
    it('handles text blocks', () => {
      const src = code('String s = """', '  // nope', '  """; // yes');
      assert.deepEqual(commentTexts(src, 'java'), ['// yes']);
    });
  });

  describe('Python', () => {
    it('finds # comments but not inside strings', () => {
      const src = code('x = "a # b"  # real', "y = '''", '# not', "'''", 'z = f"{a}#x"');
      assert.deepEqual(commentTexts(src, 'python'), ['# real']);
    });

    it('marks statement strings as docstrings', () => {
      const src = code('def f():', '    """Doc."""', '    return "x"');
      const strings = lex(src, 'python').strings;
      assert.equal(strings.length, 2);
      assert.equal(strings[0].docstring, true);
      assert.equal(strings[1].docstring, false);
    });

    it('includes string prefixes in the token', () => {
      const src = 'x = rb"\\d+" # c';
      const s = lex(src, 'python').strings[0];
      assert.equal(src.slice(s.start, s.end), 'rb"\\d+"');
    });
  });

  describe('Lua', () => {
    it('handles long comments, long strings and doc comments', () => {
      const src = code('--[==[ block', ']] still ]==]', 'local s = [[ -- not ]]', '--- doc', '-- line');
      const comments = lex(src, 'lua').comments;
      assert.deepEqual(
        comments.map((c) => src.slice(c.start, c.end)),
        ['--[==[ block\n]] still ]==]', '--- doc', '-- line'],
      );
      assert.deepEqual(
        comments.map((c) => c.isDoc),
        [false, true, false],
      );
    });
  });

  describe('CSS family', () => {
    it('has no line comments in plain CSS', () => {
      assert.deepEqual(commentTexts('a { b: url(//x.y/z.png); } /* c */', 'css'), ['/* c */']);
    });

    it('supports // in SCSS but not inside url()', () => {
      const src = code('.a { background: url(http://x.y/z.png); } // c', '/* d */');
      assert.deepEqual(commentTexts(src, 'scss'), ['// c', '/* d */']);
    });
  });

  describe('HTML', () => {
    it('finds HTML comments and lexes embedded script/style', () => {
      const src = code(
        '<!-- page -->',
        '<script>',
        '  // js comment',
        "  const s = '<!-- not -->';",
        '</script>',
        '<style>/* css */</style>',
        '<script type="application/json">{"a": "// nope"}</script>',
      );
      const result = lex(src, 'html');
      assert.deepEqual(
        result.comments.map((c) => [src.slice(c.start, c.end), c.language]),
        [
          ['<!-- page -->', 'html'],
          ['// js comment', 'javascript'],
          ['/* css */', 'css'],
        ],
      );
      assert.deepEqual(
        result.regions.map((r) => r.language),
        ['html', 'javascript', 'html', 'css', 'html'],
      );
    });
  });
});

describe('SourceFile', () => {
  it('builds masked copies with identical length and line structure', () => {
    const src = code('const a = "x"; // c', 'b();\r\nreturn `t`;');
    const file = sourceFile(src, 'typescript');
    assert.equal(file.codeOnly.length, src.length);
    assert.equal(file.noComments.length, src.length);
    assert.equal(file.codeOnly.split('\n').length, src.split('\n').length);
    assert.ok(!file.codeOnly.includes('"x"'));
    assert.ok(file.noComments.includes('"x"'));
    assert.ok(!file.noComments.includes('// c'));
  });

  it('maps offsets and positions, including CRLF', () => {
    const src = 'ab\r\ncd\nef';
    const file = sourceFile(src, 'javascript');
    assert.equal(file.lineCount, 3);
    assert.deepEqual(file.positionAt(src.indexOf('d')), { line: 1, character: 1 });
    assert.equal(file.offsetAt({ line: 2, character: 1 }), src.indexOf('f'));
    assert.equal(file.lineText(0), 'ab');
    assert.equal(file.lineEnd(0), 2);
    assert.equal(file.lineEndWithBreak(0), 4);
  });

  it('extracts comment content and flags', () => {
    const src = code('/**', ' * Adds numbers.', ' * @param a first', ' */', 'x(); // trailing', '// eslint-disable-next-line no-console');
    const file = sourceFile(src, 'typescript');
    const [doc, trailing, directive] = file.comments;
    assert.deepEqual(doc.contentLines, ['Adds numbers.', '@param a first']);
    assert.equal(doc.isDoc, true);
    assert.equal(trailing.trailing, true);
    assert.equal(trailing.content, ' trailing');
    assert.equal(directive.directive, true);
  });

  it('marks the comments of more tools as directives, and only those', () => {
    const directives = ['// cspell:disable-next-line', '// cSpell:words foo bar', '/* spell-checker: ignore qux */', '// spellchecker:disable', '// $FlowIssue[prop-missing]', '/* node:coverage ignore next */', '// note, cspell:ignore zork'];
    for (const line of directives) {
      assert.equal(sourceFile(code('x();', line), 'typescript').comments[0].directive, true, line);
    }
    for (const line of ['// spell checking is slow here', '// run cspell before committing', '// Flow types are stale']) {
      assert.equal(sourceFile(code('x();', line), 'typescript').comments[0].directive, false, line);
    }
  });

  it('groups consecutive standalone line comments and skips directives and licenses', () => {
    const src = code(
      '// Copyright (c) 2024 Someone',
      '// Licensed under MIT',
      'import x from "y";',
      '// first',
      '// second',
      '',
      '// third',
      'foo(); // trailing',
      '/* block */',
      '// @ts-ignore',
    );
    const file = sourceFile(src, 'typescript');
    assert.equal(file.comments[0].license, true);
    assert.equal(file.comments[1].license, true);
    const groups = file.commentGroups.map((g) => g.lines.map((l) => l.trim()));
    assert.deepEqual(groups, [['first', 'second'], ['third'], ['trailing'], ['block']]);
  });

  it('finds matching brackets ignoring strings', () => {
    const src = 'f(a, ")", [1, 2]) + 1';
    const file = sourceFile(src, 'javascript');
    assert.equal(file.findMatchingBracket(1), src.indexOf(') +'));
    assert.equal(file.findMatchingBracket(src.indexOf(') +')), 1);
  });

  it('counts whole-word occurrences outside comments', () => {
    const src = code('import foo from "foo";', '// foo', 'foobar(foo);');
    const file = sourceFile(src, 'javascript');
    assert.equal(file.wordOccurrences('foo').length, 3); // import, "foo" string, call arg
    assert.equal(file.wordOccurrences('foo', { in: 'code' }).length, 2);
  });
});
