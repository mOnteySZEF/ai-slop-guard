import * as assert from 'node:assert/strict';
import { SourceFile, applyEdits, defaultOptions, scan, type CanonicalLanguage, type Issue } from '../../../src/core';
import { lineSuppressionComment, suppressionComment, suppressionEdit } from '../../../src/services/fixService';
import { code } from '../helpers';

function sourceOf(text: string, language: CanonicalLanguage, jsx = false): SourceFile {
  return new SourceFile(text, language, { jsx });
}

function issueOf(file: SourceFile, ruleId: string, line?: number): Issue {
  const found = scan(file, defaultOptions()).issues.find((issue) => issue.ruleId === ruleId && (line === undefined || issue.range.start.line + 1 === line));
  assert.ok(found, `expected a ${ruleId} issue`);
  return found;
}

/** Text after inserting the suppression, or `undefined` when it was refused. */
function suppressed(file: SourceFile, issue: Issue): string | undefined {
  const edit = suppressionEdit(file, issue);
  return edit ? applyEdits(file.text, [edit]) : undefined;
}

/** True when a rescan of `text` still reports `issue` (ids are position independent). */
function stillReported(text: string, file: SourceFile, issue: Issue): boolean {
  const next = new SourceFile(text, file.language, { jsx: file.jsx });
  return scan(next, defaultOptions()).issues.some((candidate) => candidate.id === issue.id);
}

describe('ui: suppression comments', () => {
  it('inserts an indented line comment above the issue that silences it', () => {
    const file = sourceOf(code('export function f(x: number) {', '    console.log(x);', '    return x;', '}', ''), 'typescript');
    const issue = issueOf(file, 'debug-statement');
    const text = suppressed(file, issue);
    assert.equal(text, code('export function f(x: number) {', '    // slop-guard-ignore-next-line debug-statement', '    console.log(x);', '    return x;', '}', ''));
    assert.equal(stillReported(text, file, issue), false);
  });

  it('keeps CRLF line breaks and uses # comments in Python', () => {
    const file = sourceOf('def f(x):\r\n    breakpoint()\r\n    return x\r\n', 'python');
    const edit = suppressionEdit(file, issueOf(file, 'debug-statement'));
    assert.equal(edit?.newText, '    # slop-guard-ignore-next-line debug-statement\r\n');
  });

  it('uses the comment syntax of the line it goes on in HTML', () => {
    const file = sourceOf(code('<body>', '<script>console.log(1)</script>', '<script>', '  console.log(2);', '</script>', '</body>', ''), 'html');
    assert.equal(suppressionComment(file, issueOf(file, 'debug-statement', 2)), '<!-- slop-guard-ignore-next-line debug-statement -->');
    assert.equal(suppressionComment(file, issueOf(file, 'debug-statement', 4)), '// slop-guard-ignore-next-line debug-statement');
    for (const line of [2, 4]) {
      const issue = issueOf(file, 'debug-statement', line);
      assert.equal(stillReported(suppressed(file, issue) ?? '', file, issue), false, `line ${line}`);
    }
  });

  it('refuses where a new line would change a string or continue a statement', () => {
    const template = sourceOf(code('const s = `a', '${x}`; console.log(1);', ''), 'typescript');
    assert.equal(suppressionEdit(template, issueOf(template, 'debug-statement')), undefined);
    const continued = sourceOf(code('x = 1 + \\', '    breakpoint()', ''), 'python');
    assert.equal(suppressionEdit(continued, issueOf(continued, 'debug-statement')), undefined);
  });

  it('uses a JSX comment on JSX comment lines and refuses JSX element lines in TSX', () => {
    const file = sourceOf(code('export const A = () => (', '  <div>', '    {/* TODO */}', '    <b onClick={() => console.log(1)}>x</b>', '  </div>', ');', ''), 'typescript', true);
    const todo = issueOf(file, 'vague-todo');
    assert.equal(suppressionEdit(file, todo)?.newText, '    {/* slop-guard-ignore-next-line vague-todo */}\n');
    assert.equal(stillReported(suppressed(file, todo) ?? '', file, todo), false);
    assert.equal(suppressionEdit(file, issueOf(file, 'debug-statement')), undefined);
  });

  it('accepts a comment between the attributes of a top-level JSX element', () => {
    const file = sourceOf(code('export const B = () => <button', '  type="button"', '  onClick={() => console.log(1)}', '/>;', ''), 'typescript', true);
    const issue = issueOf(file, 'debug-statement');
    const text = suppressed(file, issue);
    assert.ok(text?.includes('  // slop-guard-ignore-next-line debug-statement\n  onClick'));
    assert.equal(stillReported(text ?? '', file, issue), false);
  });

  // Regression: `.js` files get JSX parsing but `file.jsx` is false, so a `//`
  // line was inserted into JSX children, where React renders it as text.
  it('never inserts a // comment into JSX children of a .js file', () => {
    const children = sourceOf(code('export function App({ x }) {', '  return (', '    <div>', '      {console.log(x)}', '    </div>', '  );', '}', ''), 'javascript');
    assert.equal(suppressionEdit(children, issueOf(children, 'debug-statement')), undefined);
    const element = sourceOf(code('export function App({ x }) {', '  return (', '    <div>', '      <span onClick={() => console.log(x)}>a</span>', '    </div>', '  );', '}', ''), 'javascript');
    assert.equal(suppressionEdit(element, issueOf(element, 'debug-statement')), undefined);
  });

  // Regression: inside a nested element's attribute list the engine does not
  // recognise the inserted comment, so "Ignore" changed the file but not the result.
  it('refuses a suppression the engine would not recognise', () => {
    const file = sourceOf(
      code('export const A = () => (', '  <div>', '    <button', '      onClick={() => console.log(1)}', '    >', '      a', '    </button>', '  </div>', ');', ''),
      'typescript',
      true,
    );
    const issue = issueOf(file, 'debug-statement');
    const text = suppressed(file, issue);
    assert.ok(text === undefined || !stillReported(text, file, issue), 'an inserted suppression must silence the issue');
  });

  // Regression: a new line right below `// eslint-disable-next-line` became
  // the line that directive applies to.
  it('refuses right below a next-line directive of another tool', () => {
    const js = sourceOf(code('export function f() {', '  // eslint-disable-next-line no-undef', '  console.log(missing);', '  return 1;', '}', ''), 'javascript');
    assert.equal(suppressed(js, issueOf(js, 'debug-statement')), undefined);
    const py = sourceOf(code('def f(x):', '    # pylint: disable-next=no-member', '    print(x.y)', '    return 1', ''), 'python');
    assert.equal(suppressed(py, issueOf(py, 'debug-statement')), undefined);
    const c8 = sourceOf(code('export function f(x) {', '  /* c8 ignore next 3 */', '  if (x) {', '    console.log(x);', '  }', '  return 1;', '}', ''), 'javascript');
    assert.equal(suppressed(c8, issueOf(c8, 'debug-statement')), undefined);
  });

  // In HTML, CSS and JSX children `prettier-ignore` applies to the very next
  // node, so a new comment line below it would take the place of the markup.
  it('refuses right below an HTML or CSS prettier-ignore, and inserts below a JavaScript one', () => {
    const html = sourceOf(code('<body>', '<!-- prettier-ignore -->', '<script>console.log("ready")   ;   start( )</script>', '</body>', ''), 'html');
    assert.equal(suppressed(html, issueOf(html, 'debug-statement')), undefined);
    const css = sourceOf(code('/* prettier-ignore */', '/* TODO */', '.grid{display:grid}', ''), 'css');
    assert.equal(suppressed(css, issueOf(css, 'vague-todo')), undefined);
    const js = sourceOf(code('export function f() {', '  // prettier-ignore', '  console.log( 1,2 );', '  return 1;', '}', ''), 'javascript');
    const issue = issueOf(js, 'debug-statement');
    const text = suppressed(js, issue);
    assert.equal(text, code('export function f() {', '  // prettier-ignore', '  // slop-guard-ignore-next-line debug-statement', '  console.log( 1,2 );', '  return 1;', '}', ''));
    assert.equal(stillReported(text, js, issue), false);
  });

  it('inserts a line comment below a TypeScript directive, which looks past it', () => {
    const file = sourceOf(code('export function f(a: number) {', '  // @ts-expect-error', '  console.log(a.foo);', '  return a;', '}', ''), 'typescript');
    const issue = issueOf(file, 'debug-statement');
    const text = suppressed(file, issue);
    assert.equal(text, code('export function f(a: number) {', '  // @ts-expect-error', '  // slop-guard-ignore-next-line debug-statement', '  console.log(a.foo);', '  return a;', '}', ''));
    assert.equal(stillReported(text, file, issue), false);
  });

  // Regression: a comment line inside <pre> adds a rendered blank line, and
  // inside <textarea> the "comment" is literal text.
  it('refuses inside HTML elements that render whitespace or text verbatim', () => {
    const file = sourceOf(code('<body>', '<pre>', 'one', '<!-- TODO -->', '</pre>', '<textarea>', '<!-- TODO -->', '</textarea>', '<p>', '  <!-- TODO -->', '</p>', '</body>', ''), 'html');
    assert.equal(suppressionEdit(file, issueOf(file, 'vague-todo', 4)), undefined);
    // Inside <textarea> the "comment" is text: the lexer records no comment, so there is no issue to suppress.
    assert.equal(
      scan(file, defaultOptions()).issues.some((issue) => issue.range.start.line + 1 === 7),
      false,
    );
    assert.equal(suppressionEdit(file, issueOf(file, 'vague-todo', 10))?.newText, '  <!-- slop-guard-ignore-next-line vague-todo -->\n');
  });

  it('still suppresses plain JavaScript statements', () => {
    const file = sourceOf(code('function f(x) {', '  console.log(x);', '  return x;', '}', ''), 'javascript');
    const issue = issueOf(file, 'debug-statement');
    const text = suppressed(file, issue);
    assert.ok(text?.includes('  // slop-guard-ignore-next-line debug-statement\n  console.log'));
    assert.equal(stillReported(text ?? '', file, issue), false);
  });
});

describe('ui: same-line suppression advice', () => {
  /** The text after following the advice literally: `" " + comment` at the end of the issue's first line. */
  function followed(file: SourceFile, issue: Issue, comment: string): string {
    const end = file.lineEnd(issue.range.start.line);
    return file.text.slice(0, end) + ' ' + comment + file.text.slice(end);
  }

  it('suggests a comment that silences the issue when appended to its line', () => {
    const cases: Array<[SourceFile, string]> = [
      [sourceOf(code('export function f() {', '  // eslint-disable-next-line no-undef', '  console.log(missing);', '}', ''), 'javascript'), '// slop-guard-ignore-line debug-statement'],
      [sourceOf('export function f() {\r\n  // eslint-disable-next-line no-undef\r\n  console.log(missing); /* why */\r\n}\r\n', 'javascript'), '// slop-guard-ignore-line debug-statement'],
      [sourceOf(code('def f(x):', '    # pylint: disable-next=no-member', '    print(x.y)', ''), 'python'), '# slop-guard-ignore-line debug-statement'],
      [sourceOf(code('local function f(x)', '  ---@diagnostic disable-next-line: undefined-global', '  print(x)', 'end', ''), 'lua'), '-- slop-guard-ignore-line debug-statement'],
    ];
    for (const [file, expected] of cases) {
      const issue = issueOf(file, 'debug-statement');
      assert.equal(lineSuppressionComment(file, issue), expected, file.language);
      assert.equal(stillReported(followed(file, issue, expected), file, issue), false, file.language);
    }
  });

  // Regression: the comment syntax followed the start of the line, so `//`
  // text went after `</script>`, where the browser renders it.
  it('uses the comment syntax of the end of the line in HTML', () => {
    const file = sourceOf(code('<body>', '<script>', '  // eslint-disable-next-line no-undef', '  console.log(appState)</script>', '<p>Hello</p>', '</body>', ''), 'html');
    const issue = issueOf(file, 'debug-statement');
    const comment = lineSuppressionComment(file, issue);
    assert.equal(comment, '<!-- slop-guard-ignore-line debug-statement -->');
    assert.equal(stillReported(followed(file, issue, comment), file, issue), false);
  });

  // Regression: following the advice literally changed the program (inside a
  // template literal, after a `\` continuation), rendered text in the page or
  // left the issue reported (inside an existing comment).
  it('gives no advice where the end of the line is not a place for a comment of its own', () => {
    const cases: Array<[string, SourceFile]> = [
      ['template literal', sourceOf(code('export function greet(name) {', '  // eslint-disable-next-line prefer-template', '  console.log(`Hello ${name},', 'welcome`);', '}', ''), 'javascript')],
      ['backslash continuation', sourceOf(code('def f(x):', '    # pylint: disable-next=no-member', '    print(x.y, \\', '          x.z)', ''), 'python')],
      ['trailing comment', sourceOf(code('export function f() {', '  // eslint-disable-next-line no-undef', '  console.log(missing); // see #12', '}', ''), 'javascript')],
      ['open block comment', sourceOf(code('export function f() {', '  // eslint-disable-next-line no-undef', '  console.log(missing); /* see', '  #12 */', '}', ''), 'javascript')],
      ['JSX children', sourceOf(code('export const A = ({ x }) => (', '  <div>', '    {/* eslint-disable-next-line no-undef */}', '    {console.log(x)}', '  </div>', ');', ''), 'javascript')],
      ['HTML tag', sourceOf(code('<body>', '<script>', '  // eslint-disable-next-line no-undef', '  console.log(appState)</script><div', '  class="a">Hello</div>', '</body>', ''), 'html')],
      ['HTML attribute value', sourceOf(code('<body>', '<script>', '  // eslint-disable-next-line no-undef', '  console.log(appState)</script><p title="a', '  b">Hello</p>', '</body>', ''), 'html')],
      ['HTML <pre>', sourceOf(code('<body>', '<pre>', '<script>', '  // eslint-disable-next-line no-undef', '  console.log(appState)</script>', '</pre>', '</body>', ''), 'html')],
    ];
    for (const [name, file] of cases) {
      assert.equal(lineSuppressionComment(file, issueOf(file, 'debug-statement')), undefined, name);
    }
  });
});
