/**
 * Round 6 regressions for "Ignore This Issue":
 *  - R2: the end-of-line advice (`slop-guard-ignore-line` at the end of the
 *    issue's line) is proven by re-lexing with the engine's own lexer, which
 *    can misread the text before it (a regex after `}`, Java `\u` escapes,
 *    `<![CDATA[` in SVG). There no advice is given, since following it
 *    literally would change a string, break compilation or render text;
 *  - D15 / D4: the suppression line is not inserted where it would demote a
 *    Python coding cookie or come between `<!-- prettier-ignore-attribute -->`
 *    and its element (the logic lives in `editMovesPragma` and
 *    `commentLineMovesDirective`; these tests pin the outcome).
 */
import * as assert from 'node:assert/strict';
import { SourceFile, defaultOptions, scan, type CanonicalLanguage, type Issue } from '../../../src/core';
import { lineSuppressionComment, suppressionEdit } from '../../../src/services/fixService';
import { code } from '../helpers';

function sourceOf(text: string, language: CanonicalLanguage, jsx = false): SourceFile {
  return new SourceFile(text, language, { jsx });
}

function issueOf(file: SourceFile, ruleId: string, line?: number): Issue {
  const found = scan(file, defaultOptions()).issues.find((issue) => issue.ruleId === ruleId && (line === undefined || issue.range.start.line + 1 === line));
  assert.ok(found, `expected a ${ruleId} issue`);
  return found;
}

/** The text after following the advice literally: `" " + comment` at the end of the issue's first line. */
function followed(file: SourceFile, issue: Issue, comment: string): string {
  const end = file.lineEnd(issue.range.start.line);
  return file.text.slice(0, end) + ' ' + comment + file.text.slice(end);
}

/** The end-of-line advice given for the `ruleId` issues the engine reports in `file` (none where its lexer reads the text right). */
function adviceGiven(file: SourceFile, ruleId: string): string[] {
  return scan(file, defaultOptions())
    .issues.filter((issue) => issue.ruleId === ruleId)
    .map((issue) => lineSuppressionComment(file, issue))
    .filter((comment): comment is string => comment !== undefined);
}

function stillReported(text: string, file: SourceFile, issue: Issue): boolean {
  const next = new SourceFile(text, file.language, { jsx: file.jsx });
  return scan(next, defaultOptions()).issues.some((candidate) => candidate.id === issue.id);
}

describe('ui round 6: no end-of-line advice where the lexer may misread the line (R2)', () => {
  it('gives none after a `}` followed by a regex the lexer reads as a division (j12)', () => {
    const file = sourceOf(code('export function g(s, log) {', '  // eslint-disable-next-line no-undef', '  console.log(s); if (s) {} /`/.test(s) && log(`a', 'b`);', '}', ''), 'javascript');
    assert.equal(lineSuppressionComment(file, issueOf(file, 'debug-statement')), undefined);
  });

  // Here the issue lies inside the template literal; a lexer that reads the
  // regex right does not report it, one that does not must give no advice.
  it('gives none when the `}` and the regex are on earlier lines', () => {
    const file = sourceOf(
      code('export function g(s, log) {', '  if (s) {}', '  /`/.test(s) && log(`a', '  // eslint-disable-next-line no-undef', '  console.log(s);', 'b`);', '}', ''),
      'javascript',
    );
    assert.deepEqual(adviceGiven(file, 'debug-statement'), []);
  });

  it('gives none inside a text block that a Java unicode escape opens on an earlier line (J07)', () => {
    const file = sourceOf(
      code('public class J07 {', '  public static String f(int x) {', '    String s = \\u0022\\u0022\\u0022', '      //noinspection ResultOfMethodCallIgnored', '      System.out.println(x);', '      """;', '    return s;', '  }', '}', ''),
      'java',
    );
    assert.deepEqual(adviceGiven(file, 'debug-statement'), []);
  });

  it('gives none for a comment inside a CDATA section opened on an earlier line', () => {
    const file = sourceOf(code('<html><body>', '<svg><text><![CDATA[ a > b', '<!-- TODO: fix this -->', 'c ]]></text></svg>', '</body></html>', ''), 'html');
    assert.deepEqual(adviceGiven(file, 'vague-todo'), []);
  });

  it('gives none after a Java unicode escape of a quote (J02)', () => {
    const file = sourceOf(
      code('public class J02 {', '  public static String f(int x) {', '    //noinspection ResultOfMethodCallIgnored', '    System.out.println(x); String s = \\u0022\\u0022\\u0022', '      a', '      """;', '    return s;', '  }', '}', ''),
      'java',
    );
    assert.equal(lineSuppressionComment(file, issueOf(file, 'debug-statement')), undefined);
  });

  it('gives none inside a CDATA section of inline SVG (h12)', () => {
    const file = sourceOf(code('<html><body>', '<!-- prettier-ignore -->', '<!-- TODO: fix this --><svg><text><![CDATA[ a > b', 'c ]]></text></svg>', '<p>after</p>', '</body></html>', ''), 'html');
    assert.equal(lineSuppressionComment(file, issueOf(file, 'vague-todo')), undefined);
  });

  // The guard reads the text itself, so it holds whatever the lexer makes of
  // these lines (here it reads them right, and the advice would work).
  it('gives none after a regex that follows a block, also where the lexer reads it right', () => {
    const sameLine = sourceOf(code('export function g(s) {', '  // eslint-disable-next-line no-undef', '  if (s) {} /x/.test(s) && console.log(s);', '}', ''), 'javascript');
    assert.equal(lineSuppressionComment(sameLine, issueOf(sameLine, 'debug-statement')), undefined);
    const earlier = sourceOf(code('export function g(s) {', '  if (s) {} /x/.test(s);', '  // eslint-disable-next-line no-undef', '  console.log(s);', '}', ''), 'javascript');
    assert.equal(lineSuppressionComment(earlier, issueOf(earlier, 'debug-statement')), undefined);
  });

  it('gives none after a Java unicode escape of a quote or a line break, also where the lexer reads it right', () => {
    const u = `${String.fromCharCode(92)}u`;
    for (const statement of [`String s = ${u}0022a${u}0022;`, `String s = "a"; // x ${u}000a s = s + "b";`]) {
      const file = sourceOf(code('public class J {', '  public static String f(int x) {', '    //noinspection ResultOfMethodCallIgnored', `    System.out.println(x); ${statement}`, '    return s;', '  }', '}', ''), 'java');
      assert.equal(lineSuppressionComment(file, issueOf(file, 'debug-statement')), undefined, statement);
    }
  });

  it('still advises after a brace followed by a slash that cannot start a regex', () => {
    const fraction = sourceOf(
      code('export function A({ count, total }) {', '  const el = (', '    <p>', '      {count}/{total}', '    </p>', '  );', '  // eslint-disable-next-line no-undef', '  console.log(el);', '}', ''),
      'javascript',
    );
    const division = sourceOf(code('export function g(s) {', '  const n = { valueOf() { return 4; } } / 2;', '  // eslint-disable-next-line no-undef', '  console.log(s, n);', '}', ''), 'javascript');
    for (const file of [fraction, division]) {
      const issue = issueOf(file, 'debug-statement');
      const expected = '// slop-guard-ignore-line debug-statement';
      assert.equal(lineSuppressionComment(file, issue), expected);
      assert.equal(stillReported(followed(file, issue, expected), file, issue), false);
    }
  });

  it('checks a long file of braces followed by divisions quickly', () => {
    const rows = Array.from({ length: 60000 }, (_, i) => `  const n${i} = { valueOf() { return ${i}; } } / 2;`);
    const file = sourceOf(code('export function g(s) {', ...rows, '  // eslint-disable-next-line no-undef', '  console.log(s);', '}', ''), 'javascript');
    const issue = issueOf(file, 'debug-statement');
    const started = Date.now();
    assert.equal(lineSuppressionComment(file, issue), '// slop-guard-ignore-line debug-statement');
    const ms = Date.now() - started;
    assert.ok(ms < 1500, `took ${ms} ms`);
  });

  describe('still advises on ordinary lines', () => {
    const cases: Array<[string, SourceFile, string]> = [
      [
        'JSX tag closed after an expression',
        sourceOf(code('export function A({ x }) {', '  // eslint-disable-next-line no-undef', '  console.log(x); return <input value={x}/>;', '}', ''), 'javascript'),
        '// slop-guard-ignore-line debug-statement',
      ],
      [
        'block followed by other code',
        sourceOf(code('export function g(s) {', '  if (s) {}', '  // eslint-disable-next-line no-undef', '  console.log(s / 2);', '}', ''), 'javascript'),
        '// slop-guard-ignore-line debug-statement',
      ],
      [
        'Java escape of a non-ASCII letter',
        sourceOf(code('public class J {', '  public static String f(int x) {', '    //noinspection ResultOfMethodCallIgnored', '    System.out.println(x); String s = "caf\\u00e9";', '    return s;', '  }', '}', ''), 'java'),
        '// slop-guard-ignore-line debug-statement',
      ],
      [
        'Java escape of a NUL character',
        sourceOf(code('public class J {', '  public static String f(String x) {', '    //noinspection ResultOfMethodCallIgnored', '    System.out.println(x); return x.replace("\\u0000", "");', '  }', '}', ''), 'java'),
        '// slop-guard-ignore-line debug-statement',
      ],
      [
        'Java string holding an escaped backslash before u0022',
        sourceOf(code('public class J {', '  public static String f(int x) {', '    //noinspection ResultOfMethodCallIgnored', '    System.out.println(x); String s = "\\\\u0022";', '    return s;', '  }', '}', ''), 'java'),
        '// slop-guard-ignore-line debug-statement',
      ],
      [
        'HTML after a closed CDATA section',
        sourceOf(code('<html><body>', '<svg><text><![CDATA[ a > b ]]></text></svg>', '<!-- prettier-ignore -->', '<!-- TODO: fix this --><p>x</p>', '</body></html>', ''), 'html'),
        '<!-- slop-guard-ignore-line vague-todo -->',
      ],
    ];
    for (const [name, file, expected] of cases) {
      it(name, () => {
        const ruleId = file.language === 'html' ? 'vague-todo' : 'debug-statement';
        const issue = issueOf(file, ruleId);
        assert.equal(lineSuppressionComment(file, issue), expected);
        assert.equal(stillReported(followed(file, issue, expected), file, issue), false);
      });
    }
  });
});

describe('ui round 6: Ignore This Issue refuses insertions that change other tools (D15, D4)', () => {
  // Inserting a line above line 1 would push the cookie on line 2 to line 3,
  // where Python no longer reads it: the file then decodes as UTF-8.
  it('does not insert a line above an effective coding cookie on line 2 (D15)', () => {
    const file = sourceOf(code('# TODO: fix', '# -*- coding: latin-1 -*-', 'NAME = "café"', 'import sys', 'sys.stdout.write(str(len(NAME)) + chr(10))', ''), 'python');
    assert.equal(suppressionEdit(file, issueOf(file, 'vague-todo', 1)), undefined);
  });

  // Prettier applies the directive to the element whose previous sibling it is.
  it('does not insert a line between <!-- prettier-ignore-attribute --> and its element (D4)', () => {
    const todo = sourceOf(code('<div>', '  <!-- prettier-ignore-attribute -->', '  <img class="a    b" alt="x" /><!-- TODO: fix -->', '</div>', ''), 'html');
    assert.equal(suppressionEdit(todo, issueOf(todo, 'vague-todo', 3)), undefined);
    const script = sourceOf(code('<div>', '  <!-- prettier-ignore-attribute -->', '  <script class="boot    early" type="module">console.log("ready")</script>', '</div>', ''), 'html');
    assert.equal(suppressionEdit(script, issueOf(script, 'debug-statement', 3)), undefined);
  });
});
