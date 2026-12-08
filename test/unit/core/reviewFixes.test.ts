/**
 * Regression tests for engine defects found by the adversarial review of the
 * rules (fix safety across rules, HTML/JSX lexing, tool directives, scaling).
 */
import * as assert from 'node:assert/strict';
import { applyEdits, fixText, planFixes } from '../../../src/core/fixEngine';
import { commentLineMovesDirective, removeCommentEdit, removeStatementEdit } from '../../../src/core/fixes';
import { DEFAULT_TODO_REFERENCE_PATTERN, defaultOptions } from '../../../src/core/options';
import { scan, scanText } from '../../../src/core/scanner';
import { SourceFile } from '../../../src/core/source';
import type { Issue, OffsetEdit } from '../../../src/core/types';
import { ALL_RULES } from '../../../src/rules';
import { code, sourceFile } from '../helpers';

/** Text after removing the comment that contains `marker`. */
function withoutComment(text: string, languageId: string, marker: string): string {
  const file = sourceFile(text, languageId);
  const comment = file.comments.find((c) => file.text.slice(c.start, c.end).includes(marker));
  assert.ok(comment, `no comment containing ${marker}`);
  return applyEdits(text, [removeCommentEdit(file, comment)!]);
}

/** The removal edit for the statement starting with `needle`, or undefined when refused. */
function statementRemoval(text: string, languageId: string, needle: string): string | undefined {
  const file = sourceFile(text, languageId);
  const start = text.indexOf(needle);
  assert.ok(start >= 0);
  let end = text.indexOf('\n', start);
  end = end < 0 ? text.length : end;
  while (text[end - 1] === ';' || text[end - 1] === ' ') {
    end--;
  }
  const edit = removeStatementEdit(file, start, end);
  return edit ? applyEdits(text, [edit]) : undefined;
}

function assertFast(ms: number, fn: () => void): void {
  const started = Date.now();
  fn();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < ms, `took ${elapsed}ms`);
}

describe('engine fixes from the rule review', () => {
  describe('removeCommentEdit never changes how the code is read', () => {
    it('keeps tokens on both sides of an inline comment apart', () => {
      assert.equal(withoutComment('const x = a/* c */b;\n', 'javascript', '/* c'), 'const x = a b;\n');
      assert.equal(withoutComment('let y = a +/* c */+b;\n', 'typescript', '/* c'), 'let y = a + +b;\n');
      assert.equal(withoutComment('x=1--[[c]]y=2\n', 'lua', '--[[c'), 'x=1 y=2\n');
      assert.equal(withoutComment('int z = a/* c */b;\n', 'java', '/* c'), 'int z = a b;\n');
    });

    it('adds no space where none is needed', () => {
      assert.equal(withoutComment('f(/* c */ 1);\n', 'javascript', '/* c'), 'f(1);\n');
      assert.equal(withoutComment('f(1/* c */);\n', 'javascript', '/* c'), 'f(1);\n');
      assert.equal(withoutComment('f(a, /* c */ b);\n', 'javascript', '/* c'), 'f(a, b);\n');
    });

    it('treats spaces in stylesheets as meaningful', () => {
      assert.equal(withoutComment('.a/* c */.b { margin: 1px/* d */2px; }\n', 'css', '/* c'), '.a.b { margin: 1px/* d */2px; }\n');
      assert.equal(withoutComment('.a/* c */.b { margin: 1px/* d */2px; }\n', 'css', '/* d'), '.a/* c */.b { margin: 1px 2px; }\n');
      assert.equal(withoutComment('.a { margin: 1px/* d */-2px; }\n', 'scss', '/* d'), '.a { margin: 1px -2px; }\n');
    });

    it('never adds a space to HTML text', () => {
      assert.equal(withoutComment('<p>a<!-- c -->b</p>\n', 'html', '<!-- c'), '<p>ab</p>\n');
    });

    it('keeps the line break of a multi-line comment between code (ASI)', () => {
      const fixed = withoutComment(code('function f() {', '  return /* a', '  b */ x;', '}', ''), 'javascript', '/* a');
      assert.equal(fixed, code('function f() {', '  return', '  x;', '}', ''));
    });

    it('keeps CRLF line breaks when it replaces a multi-line comment', () => {
      const fixed = withoutComment('a = 1 /* x\r\ny */ + 2;\r\n', 'javascript', '/* x');
      assert.equal(fixed, 'a = 1\r\n+ 2;\r\n');
    });
  });

  describe('removeStatementEdit refuses removals that merge the statements around them', () => {
    it('JavaScript: a terminated statement between an unterminated line and a ( line', () => {
      assert.equal(statementRemoval(code('const a = foo()', 'log(1);', '(bar)()', ''), 'javascript', 'log(1)'), undefined);
      assert.equal(statementRemoval(code('const a = foo()', 'log(1);', '[1, 2].forEach(f)', ''), 'typescript', 'log(1)'), undefined);
      assert.equal(statementRemoval(code('const a = foo()', 'log(1);', '`x`.trim()', ''), 'javascript', 'log(1)'), undefined);
    });

    it('JavaScript: still removes it when the previous line ends its statement', () => {
      assert.equal(statementRemoval(code('const a = foo();', 'log(1);', '(bar)()', ''), 'javascript', 'log(1)'), code('const a = foo();', '(bar)()', ''));
      assert.equal(statementRemoval(code('function f() {', 'log(1);', '(bar)()', '}', ''), 'javascript', 'log(1)'), code('function f() {', '(bar)()', '}', ''));
      assert.equal(statementRemoval(code('const a = foo()', 'log(1)', 'next()', ''), 'javascript', 'log(1)'), code('const a = foo()', 'next()', ''));
      assert.equal(statementRemoval(code('let i = 0', 'log(1)', '++i', ''), 'javascript', 'log(1)'), code('let i = 0', '++i', ''));
    });

    it('Lua: a statement between a name and a ( line', () => {
      assert.equal(statementRemoval(code('local a = g', 'print(1)', '(h)()', ''), 'lua', 'print(1)'), undefined);
      assert.equal(statementRemoval(code('if x then', 'print(1)', '(h)()', 'end', ''), 'lua', 'print(1)'), code('if x then', '(h)()', 'end', ''));
      assert.equal(statementRemoval(code('local a = g', 'print(1)', 'h()', ''), 'lua', 'print(1)'), code('local a = g', 'h()', ''));
    });

    it('HTML: looks only at code inside the same script', () => {
      const html = code('<script>', 'console.log(1);', '(function () {})();', '</script>', '');
      assert.equal(statementRemoval(html, 'html', 'console.log(1)'), code('<script>', '(function () {})();', '</script>', ''));
    });

    it('fixes of two rules never empty a Python block together', () => {
      const text = code('def g(a):', '    if a:', '        print("debug")', '        tmp = 2', '    return a', '');
      const result = scanText(text, 'python', defaultOptions(), 'mod.py');
      assert.ok(result);
      const ids = new Set(result.issues.map((i) => i.ruleId));
      assert.ok(ids.has('debug-statement') && ids.has('unused-variable'), [...ids].join());
      const fixed = fixText(text, result.issues).text;
      assert.match(fixed, /if a:\n {8}\S/);
    });
  });

  describe('HTML text-only elements', () => {
    it('records no comments inside textarea, title, xmp, iframe and plaintext', () => {
      const text = code(
        '<title><!-- TODO title --></title>',
        '<textarea>',
        '<!-- TODO area -->',
        '</textarea>',
        '<xmp><!-- TODO xmp --></xmp>',
        '<iframe><!-- TODO frame --></iframe>',
        '<!-- real -->',
        '<script>// js comment',
        '</script>',
        '<plaintext><!-- TODO plain -->',
        '',
      );
      const file = new SourceFile(text, 'html');
      assert.deepEqual(
        file.comments.map((c) => text.slice(c.start, c.end)),
        ['<!-- real -->', '// js comment'],
      );
    });

    it('stays linear on many unterminated text elements', () => {
      const text = '<textarea>x\n'.repeat(40000);
      assertFast(1500, () => new SourceFile(text, 'html'));
    });
  });

  describe('JSX attribute lists', () => {
    it('records comments between attributes and still lexes the element', () => {
      const text = code(
        'export const A = () => (',
        '  <div>',
        '    <button',
        '      // eslint-disable-next-line',
        '      onClick={() => go(1)} /* inline */ disabled',
        '      title=/* before value */"t"',
        '    >',
        '      don\'t',
        '    </button>',
        '  </div>',
        ');',
        '',
      );
      const file = new SourceFile(text, 'typescript', { jsx: true });
      assert.deepEqual(
        file.comments.map((c) => text.slice(c.start, c.end)),
        ['// eslint-disable-next-line', '/* inline */', '/* before value */'],
      );
      // The apostrophe in the text child is JSX text, not an unterminated string.
      assert.ok(file.strings.some((s) => text.slice(s.start, s.end).includes("don't")));
    });

    it('suppression directives between attributes work', () => {
      const text = code(
        'export const A = () => (',
        '  <button',
        '    // slop-guard-ignore-next-line debug-statement',
        '    onClick={() => console.log(1)}',
        '  >a</button>',
        ');',
        '',
      );
      const issues = scan(new SourceFile(text, 'typescript', { jsx: true }), defaultOptions()).issues;
      assert.equal(issues.filter((i) => i.ruleId === 'debug-statement').length, 0);
    });
  });

  describe('fixes from the final audit', () => {
    /** Applies the safe fixes of the named rules only. */
    const safeFixed = (text: string, languageId: string, ruleIds: readonly string[]): string => {
      const rules = ALL_RULES.filter((r) => ruleIds.includes(r.id));
      const issues = scan(sourceFile(text, languageId, 'mod'), defaultOptions(), rules).issues;
      return applyEdits(text, planFixes(issues.filter((i) => i.fix?.safety === 'safe'), text.length).edits);
    };

    it('never deletes lines that a block comment crosses into or out of', () => {
      const cases: Array<[string, string, string[]]> = [
        [code('function f() {', '  console.log(1); /* note', '     more */ foo();', '  return 0;', '}', ''), 'javascript', ['debug-statement']],
        [code('function f() {', '  /* a', '     b */ console.log(1);', '  foo();', '  return 0;', '}', ''), 'javascript', ['debug-statement']],
        [code('function f() {', '  const x = 1; /* start', '  foo(x);', '  */ const y = 2;', '  return 0;', '}', ''), 'typescript', ['unused-variable']],
        [code("import a from 'a'; /* note", "   more */ import b from 'b';", 'b();', ''), 'typescript', ['unused-import']],
        [code('class A {', '  void f() {', '    System.out.println(1); /* note', '     more */ foo();', '  }', '}', ''), 'java', ['debug-statement']],
      ];
      for (const [text, languageId, rules] of cases) {
        const fixed = safeFixed(text, languageId, rules);
        const comments = (t: string): number => (t.match(/\/\*/g) ?? []).length - (t.match(/\*\//g) ?? []).length;
        assert.equal(comments(fixed), 0, `unbalanced comment after fixing:\n${fixed}`);
        assert.ok(fixed.includes('more */') || fixed.includes('b */') || fixed.includes('*/ const y'), fixed);
      }
    });

    it('removes only the target comment when other comments share its line', () => {
      assert.equal(
        withoutComment(code('function f(x) {', '  /* keep', '     this note */ // Return the value', '  return x;', '}', ''), 'javascript', '// Return'),
        code('function f(x) {', '  /* keep', '     this note */', '  return x;', '}', ''),
      );
      assert.equal(
        withoutComment(code('<body>', '<!-- keep', '   this note --> <!-- <div>old</div> -->', '<p>x</p>', '</body>', ''), 'html', '<div>old'),
        code('<body>', '<!-- keep', '   this note -->', '<p>x</p>', '</body>', ''),
      );
      assert.equal(
        withoutComment(code('.a {', '  /* keep', '     note */ /* color: red; */', '  margin: 0;', '}', ''), 'css', 'color: red'),
        code('.a {', '  /* keep', '     note */', '  margin: 0;', '}', ''),
      );
      assert.equal(withoutComment(code('/* eslint-disable no-console */ // console.log(x);', 'foo();', ''), 'javascript', '// console'), code('/* eslint-disable no-console */', 'foo();', ''));
      assert.equal(withoutComment(code('  /* x */ /* keep */', 'foo();', ''), 'javascript', '/* x'), code('  /* keep */', 'foo();', ''));
      assert.equal(withoutComment(code('  --[[ keep', '  this note ]] -- print(x)', 'go()', ''), 'lua', '-- print'), code('  --[[ keep', '  this note ]]', 'go()', ''));
    });

    it('never lets several statement deletions merge the statements around them', () => {
      const one = safeFixed(code('let a = b', 'console.log(x);', 'console.log(y);', '(c || d).e()', ''), 'javascript', ['debug-statement']);
      assert.match(one, /console\.log/, one);
      const two = safeFixed(code('function f() {', '  let a = b', '  console.log(x);', '  const unused = 1;', '  (c || d).e()', '}', ''), 'javascript', ['debug-statement', 'unused-variable']);
      assert.ok(/console\.log|const unused/.test(two), two);
      const lua = safeFixed(code('local a = f', 'print(x);', 'print(y);', '(g)()', ''), 'lua', ['debug-statement']);
      assert.match(lua, /print/, lua);
      const ts = safeFixed(code('let a = b', 'console.log(1);', 'console.log(2);', '<T>(z)', ''), 'typescript', ['debug-statement']);
      assert.match(ts, /console\.log/, ts);
    });

    it('still removes runs of statements when the line before them ends its statement', () => {
      assert.equal(safeFixed(code('let a = b;', 'console.log(x);', 'console.log(y);', '(c || d).e()', ''), 'javascript', ['debug-statement']), code('let a = b;', '(c || d).e()', ''));
      assert.equal(safeFixed(code('let a = b', 'console.log(x);', 'console.log(y);', 'next()', ''), 'javascript', ['debug-statement']), code('let a = b', 'next()', ''));
    });

    it('deletes a next-line directive standing alone above a deleted statement together with it', () => {
      assert.equal(
        safeFixed(code('const a: number = 1;', '// @ts-expect-error', 'console.log(a.foo);', 'const b = 2;', 'export { b };', ''), 'typescript', ['debug-statement']),
        code('const a: number = 1;', 'const b = 2;', 'export { b };', ''),
      );
      assert.equal(
        safeFixed(code('def f(x):', '    # pylint: disable-next=no-member', '    print(x.y)', '    return 1', ''), 'python', ['debug-statement']),
        code('def f(x):', '    return 1', ''),
      );
    });

    it('keeps a statement whose next-line directive cannot go with it', () => {
      const between = code('const a: number = 1;', '// @ts-expect-error', '// the API is untyped', 'console.log(a.foo);', 'export { a };', '');
      assert.equal(safeFixed(between, 'typescript', ['debug-statement']), between);
      const trailing = code('const a: number = 1;', 'go(); // @ts-ignore', 'console.log(a.foo);', 'export { a };', '');
      assert.equal(safeFixed(trailing, 'typescript', ['debug-statement']), trailing);
    });
  });

  describe('next-line directives above deleted lines', () => {
    /** Applies the safe fixes of the named rules only. */
    const safeFixed = (text: string, languageId: string, ruleIds: readonly string[]): string => {
      const rules = ALL_RULES.filter((r) => ruleIds.includes(r.id));
      const issues = scan(sourceFile(text, languageId, 'mod'), defaultOptions(), rules).issues;
      return applyEdits(text, planFixes(issues.filter((i) => i.fix?.safety === 'safe'), text.length).edits);
    };
    /** The removal edit for the comment containing `marker` applied, or undefined when refused. */
    const commentRemoval = (text: string, languageId: string, marker: string): string | undefined => {
      const file = sourceFile(text, languageId);
      const comment = file.comments.find((c) => file.text.slice(c.start, c.end).includes(marker));
      assert.ok(comment, `no comment containing ${marker}`);
      const edit = removeCommentEdit(file, comment);
      return edit ? applyEdits(text, [edit]) : undefined;
    };

    it('keeps a statement that a directive above blank lines still reaches', () => {
      const cases: Array<[string, string]> = [
        [code('const a: number = 1;', '// @ts-expect-error', '', 'console.log(a.foo);', 'export { a };', ''), 'typescript'],
        [code('function f(x) {', '  /* istanbul ignore next */', '', '  console.log(x);', '  return x;', '}', ''), 'javascript'],
        [code('function f(x) {', '  // prettier-ignore', '', '  console.log( x );', '  return x;', '}', ''), 'javascript'],
        [code('const a: number = 1;', '// @ts-ignore', '', '// eslint-disable-next-line no-console', 'console.log(a.foo);', 'export { a };', ''), 'typescript'],
      ];
      for (const [text, languageId] of cases) {
        assert.equal(statementRemoval(text, languageId, 'console.log('), undefined, text);
      }
    });

    it('still deletes a statement below a line-counting directive that applies to other lines', () => {
      const acrossBlank = code('function f(x) {', '  // eslint-disable-next-line no-console', '', '  console.log(x);', '  go();', '}', '');
      assert.equal(statementRemoval(acrossBlank, 'javascript', 'console.log('), code('function f(x) {', '  // eslint-disable-next-line no-console', '', '  go();', '}', ''));
      const aboveComment = code('function f(x) {', '  // eslint-disable-next-line no-console', '  // for debugging', '  console.log(x);', '  go();', '}', '');
      assert.equal(statementRemoval(aboveComment, 'javascript', 'console.log('), code('function f(x) {', '  // eslint-disable-next-line no-console', '  // for debugging', '  go();', '}', ''));
    });

    it('deletes stacked directives standing alone above a statement together with it', () => {
      const text = code('const a: number = 1;', '// @ts-ignore', '// eslint-disable-next-line no-console', 'console.log(a.foo);', 'export { a };', '');
      assert.equal(statementRemoval(text, 'typescript', 'console.log('), code('const a: number = 1;', 'export { a };', ''));
      const strict = code('function f(x) {', '  // eslint-disable-next-line no-console', '  // eslint-disable-next-line no-undef', '  console.log(y);', '  go();', '}', '');
      assert.equal(statementRemoval(strict, 'javascript', 'console.log('), code('function f(x) {', '  go();', '}', ''));
    });

    it('ignores a node directive that applies to the code after it on the line above', () => {
      const istanbul = code('function f(x) {', '  /* istanbul ignore next */ if (!x) return null;', '  console.log(x);', '  return x;', '}', '');
      assert.equal(statementRemoval(istanbul, 'javascript', 'console.log('), code('function f(x) {', '  /* istanbul ignore next */ if (!x) return null;', '  return x;', '}', ''));
      const prettier = code('function f() {', '  /* prettier-ignore */ const m = [1,0, 0,1];', '  console.log(m);', '  return m;', '}', '');
      assert.equal(statementRemoval(prettier, 'javascript', 'console.log('), code('function f() {', '  /* prettier-ignore */ const m = [1,0, 0,1];', '  return m;', '}', ''));
    });

    it('keeps a statement that a line-keyed directive before code on the line above reaches', () => {
      const eslint = code('function f(x) {', '  /* eslint-disable-next-line no-console */ go();', '  console.log(x);', '  return x;', '}', '');
      assert.equal(statementRemoval(eslint, 'javascript', 'console.log('), undefined);
      const ts = code('const a: number = 1;', '/* @ts-ignore */ go();', 'console.log(a.foo);', 'export { a };', '');
      assert.equal(statementRemoval(ts, 'typescript', 'console.log('), undefined);
    });

    it('keeps a statement inside the lines an ignore-next-N directive counts', () => {
      const c8 = code('function f(x) {', '  /* c8 ignore next 3 */', '  if (x) {', '    console.log(x);', '  }', '  go();', '}', '');
      assert.equal(statementRemoval(c8, 'javascript', 'console.log('), undefined);
      const above = code('function f(x) {', '  /* node:coverage ignore next 2 */', '  console.log(x);', '  go();', '}', '');
      assert.equal(statementRemoval(above, 'javascript', 'console.log('), undefined);
      const past = code('function f(x) {', '  /* c8 ignore next 2 */', '  if (x) {', '  }', '  console.log(x);', '  go();', '}', '');
      assert.equal(statementRemoval(past, 'javascript', 'console.log('), code('function f(x) {', '  /* c8 ignore next 2 */', '  if (x) {', '  }', '  go();', '}', ''));
    });

    it('keeps comment lines right below a next-line directive', () => {
      const js = code('function f() {', '  // eslint-disable-next-line no-undef', '  // Increment the counter', '  counter++;', '}', '');
      assert.equal(commentRemoval(js, 'javascript', 'Increment'), undefined);
      assert.equal(safeFixed(js, 'javascript', ['obvious-comment', 'ai-artifact-comment']), js);
      const run = code('function f() {', '  // eslint-disable-next-line no-console', '  // console.log(a);', '  // console.log(b);', '  foo();', '}', '');
      assert.equal(safeFixed(run, 'javascript', ['commented-out-code']), run);
      const py = code('def f(x):', '    # pylint: disable-next=no-member', '    # print(x.y)', '    x.z()', '');
      assert.equal(safeFixed(py, 'python', ['commented-out-code']), py);
      const block = code('const a: number = 1;', '// @ts-expect-error', '', '/* Log the value */', 'go(a.foo);', '');
      assert.equal(commentRemoval(block, 'typescript', 'Log the value'), undefined);
    });

    it('still removes comment lines that no directive reaches', () => {
      const js = code('function f() {', '  // eslint-disable-next-line no-undef', '  counter++;', '  // Increment the counter', '  counter++;', '}', '');
      assert.equal(commentRemoval(js, 'javascript', 'Increment'), code('function f() {', '  // eslint-disable-next-line no-undef', '  counter++;', '  counter++;', '}', ''));
      const shared = code('function f(x) {', '  // eslint-disable-next-line no-undef', '  /* keep */ // Return the value', '  return x;', '}', '');
      assert.equal(commentRemoval(shared, 'javascript', 'Return the value'), code('function f(x) {', '  // eslint-disable-next-line no-undef', '  /* keep */', '  return x;', '}', ''));
      const ts = code('const a: number = 1;', '// @ts-expect-error', '// Log the value', 'go(a.foo);', '');
      assert.equal(commentRemoval(ts, 'typescript', 'Log the value'), code('const a: number = 1;', '// @ts-expect-error', 'go(a.foo);', ''));
      const node = code('function f(x) {', '  /* istanbul ignore next */', '  // Return the value', '  return x;', '}', '');
      assert.equal(commentRemoval(node, 'javascript', 'Return the value'), code('function f(x) {', '  /* istanbul ignore next */', '  return x;', '}', ''));
    });

    it('replaces a Python block with pass from its next-line directive on', () => {
      const text = code('def f(crsr):', '    if crsr:', '        # pylint: disable-next=no-member', '        print(1)', '        print(2)', '    return 0', '');
      assert.equal(safeFixed(text, 'python', ['debug-statement']), code('def f(crsr):', '    if crsr:', '        pass', '    return 0', ''));
    });

    it('gives pass the indentation of the statement, not of the directive above it', () => {
      const single = code('def f(x):', '    if x:', '    # pylint: disable-next=no-member', '        print(x.y)', '    return 1', '');
      assert.equal(statementRemoval(single, 'python', 'print('), code('def f(x):', '    if x:', '        pass', '    return 1', ''));
      const two = code('def f(x):', '    if x:', '    # pylint: disable-next=no-member', '        print(x.y)', '        print(x.z)', '    return 1', '');
      assert.equal(safeFixed(two, 'python', ['debug-statement']), code('def f(x):', '    if x:', '        pass', '    return 1', ''));
      const column0 = code('def f(x):', '# pylint: disable-next=no-member', '    print(x.y)', '');
      assert.equal(statementRemoval(column0, 'python', 'print('), code('def f(x):', '    pass', ''));
      const tab = code('def f(x):', '    if x:', '\t# pylint: disable-next=no-member', '        print(x.y)', '    return 1', '');
      assert.equal(statementRemoval(tab, 'python', 'print('), code('def f(x):', '    if x:', '        pass', '    return 1', ''));
    });

    it('recognises @ts-ignore / @ts-expect-error on the last line of a block comment, as TypeScript does', () => {
      const jsdoc = code('const a: number = 1;', '/**', ' * Debug output, remove before release.', ' * @ts-ignore */', 'console.log("debug");', 'const b: number = a.foo;', 'export { b };', '');
      assert.equal(statementRemoval(jsdoc, 'typescript', 'console.log('), undefined);
      const block = code('const a: number = 1;', '/* The next call is only for local debugging,', '   @ts-expect-error */', 'console.log(a.foo);', 'export { a };', '');
      assert.equal(statementRemoval(block, 'typescript', 'console.log('), undefined);
      const comment = code('declare const counter: number;', '/* Known issue,', '   @ts-expect-error */', '/* Increment the counter */', 'counter.foo++;', '');
      assert.equal(commentRemoval(comment, 'typescript', 'Increment'), undefined);
      const notLast = code('const a: number = 1;', '/**', ' * @ts-expect-error', ' */', 'console.log(a.foo);', 'export { a };', '');
      assert.equal(statementRemoval(notLast, 'typescript', 'console.log('), undefined, 'a directive on an earlier line still counts, to be safe');
    });

    it('finds directives at any distance above the deleted lines', () => {
      const notes = Array.from({ length: 55 }, (_, i) => `// note ${i}`);
      const farTs = code('const a: number = 1;', '// @ts-expect-error', ...notes, 'console.log(a.foo);', 'export { a };', '');
      assert.equal(statementRemoval(farTs, 'typescript', 'console.log('), undefined);
      const blanks = code('const a: number = 1;', '// @ts-expect-error', ...notes.map(() => ''), 'console.log(a.foo);', 'export { a };', '');
      assert.equal(statementRemoval(blanks, 'typescript', 'console.log('), undefined);
      const calls = Array.from({ length: 230 }, (_, i) => `  a${i}();`);
      const c8 = code('function f() {', '  /* c8 ignore next 250 */', ...calls, '  console.log(1);', '  b();', '}', '');
      assert.equal(statementRemoval(c8, 'javascript', 'console.log('), undefined);
      const stacked = code('/* global console */', ...Array.from({ length: 55 }, () => '// eslint-disable-next-line no-undef'), 'console.log(1);', 'undefinedThing();', '');
      assert.equal(statementRemoval(stacked, 'javascript', 'console.log('), code('/* global console */', 'undefinedThing();', ''));
      const blockBelow = code('const a: number = 1;', '// @ts-ignore', ...notes, '/* const old = compute(a); */', 'const b: number = a.foo;', 'export { b };', '');
      assert.equal(commentRemoval(blockBelow, 'typescript', 'const old'), undefined);
    });

    it('knows the next-line directives of more tools', () => {
      const cspell = code('export function total(items) {', '  // cspell:disable-next-line', '  console.log("itmes", items);', '  const totl = items.length;', '  return totl;', '}', '');
      assert.equal(statementRemoval(cspell, 'javascript', 'console.log('), code('export function total(items) {', '  const totl = items.length;', '  return totl;', '}', ''));
      const cspellComment = code('export function total(items) {', '  // cspell:disable-next-line', '  // const sumz = items.reduce((a, b) => a + b, 0);', '  const totl = items.length;', '  return totl;', '}', '');
      assert.equal(commentRemoval(cspellComment, 'javascript', 'sumz'), undefined);
      const stylelint = code('.a {', '  /* stylelint-disable-next-line color-no-hex */', '  /* color: #fff; */', '  color: #000;', '}', '');
      assert.equal(commentRemoval(stylelint, 'css', 'color: #fff'), undefined);
      const flow = code('function f(a, go) {', '  // $FlowIssue[prop-missing] legacy field', '  console.log(a.foo);', '  go(a.bar);', '}', '');
      assert.equal(statementRemoval(flow, 'javascript', 'console.log('), code('function f(a, go) {', '  go(a.bar);', '}', ''));
      const prose = code('def f(x):', '    # legacy API, pylint: disable-next=no-member', '    print(x.y)', '    return x.z', '');
      assert.equal(statementRemoval(prose, 'python', 'print('), code('def f(x):', '    return x.z', ''));
      const proseComment = code('def f(x):', '    # legacy API, pylint: disable-next=no-member', '    # print(x.y)', '    return x.z', '');
      assert.equal(commentRemoval(proseComment, 'python', 'print('), undefined);
      const selene = code('local function f(x)', '  -- selene: allow(unused_variable)', '', '  print(x)', '  return x', 'end', '');
      assert.equal(statementRemoval(selene, 'lua', 'print('), undefined);
    });

    it('does not take file-wide or range directives for next-line ones', () => {
      for (const directive of ['// deno-lint-ignore-file', '// biome-ignore-all lint: legacy', '// prettier-ignore-start']) {
        const text = code(directive, 'console.log(x);', 'go();', '');
        assert.equal(statementRemoval(text, 'javascript', 'console.log('), code(directive, 'go();', ''), directive);
      }
    });

    it('treats prettier-ignore among CSS, HTML and JSX siblings as applying to the very next node, comments included', () => {
      const css = code('/* prettier-ignore */', '/* .old { color: blue; } */', '.grid{display:grid}', '');
      assert.equal(commentRemoval(css, 'css', '.old'), undefined);
      const scss = code('.a {', '  // prettier-ignore', '  // margin: 0 auto;', '  padding:0    1px;', '}', '');
      assert.equal(commentRemoval(scss, 'scss', 'margin'), undefined);
      const html = code('<body>', '<!-- prettier-ignore -->', '<!-- <div>old</div> -->', '<table><tr><td>a</td></tr></table>', '</body>', '');
      assert.equal(commentRemoval(html, 'html', 'old'), undefined);
      const jsx = code('export const A = () => (', '  <div>', '    {/* prettier-ignore */}', '    {/* <span>old</span> */}', '    <ul><li>a</li>    <li>b</li></ul>', '  </div>', ');', '');
      assert.equal(commentRemoval(jsx, 'javascriptreact', 'old'), undefined);
      const kept = code('/* prettier-ignore */', '/* keep */', '/* .old { color: blue; } */', '.grid{display:grid}', '');
      assert.equal(commentRemoval(kept, 'css', '.old'), code('/* prettier-ignore */', '/* keep */', '.grid{display:grid}', ''));
      const js = code('// prettier-ignore', '// const old = 1;', 'const m = [1,0, 0,1];', 'export { m };', '');
      assert.equal(commentRemoval(js, 'javascript', 'const old'), code('// prettier-ignore', 'const m = [1,0, 0,1];', 'export { m };', ''));
      const htmlFile = sourceFile(code('<body>', '<!-- prettier-ignore -->', '<script>console.log("ready")   ;   start( )</script>', '</body>', ''), 'html');
      assert.equal(commentLineMovesDirective(htmlFile, 2, false), true);
    });

    it('keeps a statement whose deletion would promote what follows it', () => {
      const strict = code('function f() {', '  console.log("enter");', '  "use strict";', '  undeclared = 1;', '  return typeof undeclared;', '}', '');
      assert.equal(statementRemoval(strict, 'javascript', 'console.log('), undefined);
      const docstring = code('def f():', '    print("enter")', '    """', '    >>> f()', '    2', '    """', '    return 1', '');
      assert.equal(statementRemoval(docstring, 'python', 'print('), undefined);
      const nocheck = code('console.log("loaded");', '// @ts-nocheck', 'const x: number = "a";', '');
      assert.equal(statementRemoval(nocheck, 'typescript', 'console.log('), undefined);
      const reference = code('console.log("x");', '/// <reference path="./refd.d.ts" />', 'const y: number = z;', 'export {};', '');
      assert.equal(statementRemoval(reference, 'typescript', 'console.log('), undefined);
      const cookie = code('# Settings module', 'print("loading settings")', '# -*- coding: latin-1 -*-', 'GREETING = "héllo"', '');
      assert.equal(statementRemoval(cookie, 'python', 'print('), undefined);
      const cookieComment = code('# Settings module', '# print("loading settings")', '# -*- coding: latin-1 -*-', 'GREETING = "héllo"', '');
      assert.equal(commentRemoval(cookieComment, 'python', 'print('), undefined);
      const script = code('<body>', '<script>', '  console.log("enter");', '  "use strict";', '  leaked = 1;', '</script>', '</body>', '');
      assert.equal(safeFixed(script, 'html', ['debug-statement']), script);
      const leading = code('// @ts-nocheck', 'console.log("loaded");', 'const x: number = 1;', 'export { x };', '');
      assert.equal(statementRemoval(leading, 'typescript', 'console.log('), code('// @ts-nocheck', 'const x: number = 1;', 'export { x };', ''));
      const afterCode = code('function f() {', '  go();', '  console.log("x");', '  return 1;', '}', '');
      assert.equal(statementRemoval(afterCode, 'javascript', 'console.log('), code('function f() {', '  go();', '  return 1;', '}', ''));
    });
  });

  describe('directives on a deleted statement line', () => {
    it('refuses to delete a statement carrying a directive aimed at the next line', () => {
      const text = code('export function f() {', "  console.log('x'); // @ts-expect-error legacy", "  takesNumber('a');", '}', '');
      assert.equal(statementRemoval(text, 'typescript', "console.log('x')"), undefined);
      const region = code('function g() {', '  log(1); /* eslint-disable no-console */', '  console.info(2);', '}', '');
      assert.equal(statementRemoval(region, 'javascript', 'log(1)'), undefined);
      const py = code('def f():', '    print(1)  # pylint: disable-next=no-member', '    x.y()', '');
      assert.equal(statementRemoval(py, 'python', 'print(1)'), undefined);
    });

    it('deletes directives that only apply to the deleted line', () => {
      const js = code('function f() {', '  console.log(1); // eslint-disable-line no-console', '  go();', '}', '');
      assert.equal(statementRemoval(js, 'javascript', 'console.log(1)'), code('function f() {', '  go();', '}', ''));
      const py = code('def f():', '    print(1)  # noqa: T201', '    go()', '');
      assert.equal(statementRemoval(py, 'python', 'print(1)'), code('def f():', '    go()', ''));
    });
  });

  describe('suppression directives later in a comment', () => {
    const debugIssues = (text: string, languageId: string): number =>
      scanText(text, languageId, defaultOptions(), 'mod')!.issues.filter((i) => i.ruleId === 'debug-statement').length;

    it('ignores a directive quoted in prose', () => {
      assert.equal(debugIssues(code('// Python files can opt out with "# slop-guard-ignore-file" at the top.', 'console.log(1);', ''), 'javascript'), 1);
      assert.equal(debugIssues(code('// see `// slop-guard-ignore-line` in the docs', 'console.log(1);', ''), 'javascript'), 1);
    });

    it('accepts one after another tool directive', () => {
      assert.equal(debugIssues(code('def f():', "    print(1)  # noqa: T201 -- it's fine # slop-guard-ignore-line", '    return 1', ''), 'python'), 0);
    });
  });

  describe('tool directives', () => {
    it('treats a pylint pragma anywhere in a comment as a directive', () => {
      const file = new SourceFile(code('# Rather complex stuff, pylint: disable=too-many-branches', 'x = 1', ''), 'python');
      assert.equal(file.comments[0].directive, true);
    });

    it('treats Google LINT.IfChange / ThenChange markers as directives', () => {
      const file = new SourceFile(code('// LINT.IfChange(names)', 'const a = 1;', '// LINT.ThenChange(other.ts)', ''), 'typescript');
      assert.deepEqual(
        file.comments.map((c) => c.directive),
        [true, true],
      );
    });

    it('does not treat prose that mentions pylint as a directive', () => {
      const file = new SourceFile(code('# pylint is run in CI', 'x = 1', ''), 'python');
      assert.equal(file.comments[0].directive, false);
    });
  });

  describe('default TODO reference pattern', () => {
    const re = new RegExp(DEFAULT_TODO_REFERENCE_PATTERN);
    for (const ref of ['#123', 'ABC-42', 'gh-25229', 'GH4447', 'bpo-1234', 'https://x.test/1', '(alice)', '(@bob)', '(alice@example.com)', '(b/123456)', '(alice, bob)']) {
      it(`counts ${ref} as a reference`, () => {
        assert.match(`TODO ${ref}: fix`, re);
      });
    }
    for (const owner of ['TODO(alice): x', '@todo (bob) x', 'FIXME(b/123456) x', 'XXX(alice, bob)']) {
      it(`counts the owner in "${owner}"`, () => {
        assert.match(owner, re);
      });
    }
    for (const prose of ['fix later', 'handle the high5 case', 'make it (much) faster later']) {
      it(`does not count "${prose}" as a reference`, () => {
        assert.doesNotMatch(`TODO: ${prose}`, re);
      });
    }
  });

  describe('scaling', () => {
    it('openBracketsAt matches a full scan anywhere on a long minified line', () => {
      const text = `var a=${'f(g([{x:1},'.repeat(3000)}0${'])'.repeat(3000)};\n`;
      const file = new SourceFile(text, 'javascript');
      const naive = (offset: number): string => {
        let stack = '';
        for (let i = 0; i < offset; i++) {
          const ch = file.codeOnly[i];
          if ('([{'.includes(ch)) {
            stack += ch;
          } else if (')]}'.includes(ch)) {
            const idx = stack.lastIndexOf('([{'[')]}'.indexOf(ch)]);
            stack = idx === -1 ? stack : stack.slice(0, idx);
          }
        }
        return stack;
      };
      for (const offset of [0, 1, 255, 256, 257, 5000, 30001, text.length - 3, text.length]) {
        assert.equal(file.openBracketsAt(offset), naive(offset), `offset ${offset}`);
      }
      assertFast(1500, () => {
        for (let offset = 0; offset < text.length; offset += 7) {
          file.openBracketsAt(offset);
        }
      });
    });

    it('plans tens of thousands of fixes quickly and keeps the plan correct', () => {
      const issues: Issue[] = [];
      const edit = (start: number, end: number): OffsetEdit => ({ start, end, newText: '' });
      const issue = (edits: OffsetEdit[]): Issue => ({ fix: { title: 'x', safety: 'safe', edits } }) as unknown as Issue;
      for (let i = 0; i < 30000; i++) {
        issues.push(issue([edit(i * 10, i * 10 + 5)]));
      }
      issues.push(issue([edit(12, 14)])); // overlaps [10, 15)
      issues.push(issue([edit(20, 25)])); // identical to an accepted edit
      issues.push(issue([edit(15, 15)])); // empty, touching
      let plan: ReturnType<typeof planFixes> | undefined;
      assertFast(1500, () => {
        plan = planFixes(issues, 400000);
      });
      assert.ok(plan);
      assert.equal(plan.applied.length, 30002);
      assert.equal(plan.skipped.length, 1);
      assert.deepEqual(plan.skipped[0].issue.fix?.edits[0], edit(12, 14));
      for (let i = 1; i < plan.edits.length; i++) {
        assert.ok(plan.edits[i - 1].end <= plan.edits[i].start, `edits ${i - 1} and ${i} overlap`);
      }
    });

    it('builds the snippet of a huge finding without splitting the whole text', () => {
      const text = `${'x\n'.repeat(300000)}`;
      const file = new SourceFile(text, 'python');
      const wholeFile = { id: 'vague-todo' as const, languages: 'all' as const, check: () => [{ start: 0, end: text.length, message: 'm' }] };
      assertFast(1500, () => {
        for (let i = 0; i < 20; i++) {
          scan(file, defaultOptions(), [wholeFile]);
        }
      });
    });
  });
});
