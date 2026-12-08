import * as assert from 'node:assert/strict';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { Issue, ScanOptions } from '../../../src/core/types';
import { unusedVariableRule } from '../../../src/rules/unusedVariable';
import { code, fixAll, lines, run, sourceFile } from '../helpers';

function check(src: string, languageId: string, options: Partial<ScanOptions> = {}): Issue[] {
  return run(unusedVariableRule, src, languageId, options);
}

function checkFile(src: string, languageId: string, fileName: string): Issue[] {
  return scan(sourceFile(src, languageId, fileName), defaultOptions(), [unusedVariableRule]).issues;
}

function names(issues: readonly Issue[]): string[] {
  return issues.map((i) => i.key ?? '');
}

function safeties(issues: readonly Issue[]): Array<string | undefined> {
  return issues.map((i) => i.fix?.safety);
}

function assertClean(src: string, languageId: string): void {
  assert.deepEqual(names(check(src, languageId)), []);
}

describe('unused-variable', () => {
  describe('TypeScript / JavaScript', () => {
    it('removes an unused literal constant inside a function (safe)', () => {
      const src = code('export function total(): number {', '  const unused = 42;', '  return 1;', '}');
      const issues = check(src, 'typescript');
      assert.deepEqual(names(issues), ['unused']);
      assert.deepEqual(lines(issues), [2]);
      assert.equal(issues[0].message, '"unused" is declared but never used');
      assert.equal(src.slice(issues[0].start, issues[0].end), 'unused');
      assert.deepEqual(safeties(issues), ['safe']);
      assert.equal(fixAll(src, issues, true), code('export function total(): number {', '  return 1;', '}'));
    });

    it('handles semicolon-free JavaScript', () => {
      const src = code('function render() {', '  const title = load()', "  const unused = 'text'", '  return title', '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(names(issues), ['unused']);
      assert.equal(fixAll(src, issues, true), code('function render() {', '  const title = load()', '  return title', '}'));
    });

    it("removes a value-less 'let tmp;'", () => {
      const src = code('function f() {', '  let tmp;', '  return 1;', '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(safeties(issues), ['safe']);
      assert.equal(fixAll(src, issues, true), code('function f() {', '  return 1;', '}'));
    });

    it('removes a declaration with a type annotation', () => {
      const src = code('export function f(): void {', '  const limits: Record<string, number> = { low: 1, high: 2 };', '  let label: string | undefined;', '  run();', '}');
      const issues = check(src, 'typescript');
      assert.deepEqual(names(issues), ['limits', 'label']);
      assert.deepEqual(safeties(issues), ['safe', 'safe']);
      assert.equal(fixAll(src, issues, true), code('export function f(): void {', '  run();', '}'));
    });

    it('keeps the call of a call initializer (review)', () => {
      const src = code('export async function save(a: number) {', '  const result = compute(a, 2);', '  const response = await fetch(url, {', "    method: 'POST',", '  });', '  const cache = new Map<string, number>();', '}');
      const issues = check(src, 'typescript');
      assert.deepEqual(names(issues), ['result', 'response', 'cache']);
      assert.deepEqual(safeties(issues), ['review', 'review', 'review']);
      assert.equal(fixAll(src, issues, true), src);
      assert.equal(
        fixAll(src, issues),
        code('export async function save(a: number) {', '  compute(a, 2);', '  await fetch(url, {', "    method: 'POST',", '  });', '  new Map<string, number>();', '}'),
      );
    });

    it('removes function expressions safely and member reads for review', () => {
      const src = code(
        'export function setup(config) {',
        '  const double = (n: number): number => n * 2;',
        '  const handler = async function () {',
        '    await config.reload();',
        '  };',
        '  const timeout = config.server.delay;',
        '  return 0;',
        '}',
      );
      const issues = check(src, 'typescript');
      assert.deepEqual(names(issues), ['double', 'handler', 'timeout']);
      assert.deepEqual(safeties(issues), ['safe', 'safe', 'review']);
      assert.equal(fixAll(src, issues, true), code('export function setup(config) {', '  const timeout = config.server.delay;', '  return 0;', '}'));
      assert.equal(fixAll(src, issues), code('export function setup(config) {', '  return 0;', '}'));
    });

    it('reports top-level declarations of ES modules', () => {
      const src = code("import { api } from './api';", '', 'const unused = [1, 2, 3];', '', 'export const value = api();');
      const issues = check(src, 'typescript');
      assert.deepEqual(names(issues), ['unused']);
      assert.equal(fixAll(src, issues, true), code("import { api } from './api';", '', 'export const value = api();'));
    });

    it('still reports names only mentioned in doc comment prose', () => {
      const src = code('/** Returns the result; @see unusedSeen */', 'export function f() {', '  const result = 1;', '  const unusedSeen = 2;', '  return 0;', '}');
      assert.deepEqual(names(check(src, 'typescript')), ['result', 'unusedSeen']);
      const java = code('public class A {', '    /** Computes the {@code target} value. */', '    void run() {', '        int target = 0;', '    }', '}');
      assert.deepEqual(names(check(java, 'java')), ['target']);
    });

    it("still reports in files calling methods named 'eval' or 'with'", () => {
      const src = code('export async function f(page, list) {', "  const unused = 'x';", "  await page.$eval('a', (el) => el.href);", '  model.eval();', '  return list.with(0, 1);', '}');
      assert.deepEqual(names(check(src, 'javascript')), ['unused']);
    });

    it('reports but does not fix initializers with operators, ternaries or interpolation', () => {
      const src = code('export function f(a, b) {', '  const sum = a + b;', '  const pick = a ? b : 0;', '  const text = `${a} items`;', '  return 0;', '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(names(issues), ['sum', 'pick', 'text']);
      assert.deepEqual(safeties(issues), [undefined, undefined, undefined]);
    });

    it('does not fix a declaration sharing its line with other code', () => {
      const src = code('export function f() {', '  const unused = 1; run();', '  const other = load(); run();', '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(names(issues), ['unused', 'other']);
      assert.deepEqual(safeties(issues), [undefined, undefined]);
    });

    it('treats comments as non-usage', () => {
      const src = code('export function f() {', '  const retries = 3; // retries before giving up', '  return 1;', '}');
      const issues = check(src, 'typescript');
      assert.deepEqual(names(issues), ['retries']);
      assert.equal(fixAll(src, issues, true), code('export function f() {', '  return 1;', '}'));
    });

    it('keeps the call in semicolon-free code without creating an ASI hazard', () => {
      const src = code('function main() {', '  const before = 1', '  const result = run(before)', '  next()', '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(names(issues), ['result']);
      assert.equal(fixAll(src, issues), code('function main() {', '  const before = 1', '  run(before)', '  next()', '}'));
    });

    it('reads multi-line initializers that continue on the next line', () => {
      const src = code('function f(list) {', '  const total = list', '    .map((x) => x * 2)', '    .reduce((a, b) => a + b)', '  return 1', '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(names(issues), ['total']);
      assert.equal(fixAll(src, issues), code('function f(list) {', '  list', '    .map((x) => x * 2)', '    .reduce((a, b) => a + b)', '  return 1', '}'));
    });

    it('does not offer a fix that would create an ASI hazard', () => {
      const src = code('function f() {', '  const value = 1', '  const unused = 2', '  ;[value].forEach(print)', '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(names(issues), ['unused']);
      assert.equal(fixAll(src, issues, true), code('function f() {', '  const value = 1', '  ;[value].forEach(print)', '}'));
    });

    it('protects the body of a brace-less if', () => {
      const src = code('function f(debug) {', '  if (debug)', '    var level = 2;', '  return 1;', '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(names(issues), ['level']);
      assert.deepEqual(safeties(issues), [undefined]);
    });

    it('does not remove a terminated declaration whose neighbours would merge (ASI)', () => {
      const paren = code('function f() {', '  const a = foo()', '  const unused = 2;', '  (bar)()', '  return a', '}');
      assert.deepEqual(safeties(check(paren, 'javascript')), [undefined]);
      const bracket = code('function f() {', '  const a = foo()', '  let unused;', '  [a.x, a.y] = [1, 2]', '}');
      assert.deepEqual(safeties(check(bracket, 'javascript')), [undefined]);
      const run = code('function f() {', '  const a = foo()', '  const u1 = 1;', '  const u2 = 2;', '  `${a}`.trim()', '}');
      assert.deepEqual(safeties(check(run, 'javascript')), [undefined, undefined]);
      const terminated = code('function f() {', '  const a = foo();', '  const unused = 2;', '  (bar)(a);', '}');
      assert.equal(fixAll(terminated, check(terminated, 'javascript'), true), code('function f() {', '  const a = foo();', '  (bar)(a);', '}'));
    });

    describe('must not flag', () => {
      it('variables used later, in closures or in JSX', () => {
        assertClean(code('export function f() {', '  const a = 1;', '  const run = () => a + 1;', '  return run();', '}'), 'typescript');
        assertClean(code('export function Card() {', "  const label = 'Hi';", '  return <p className="card">{label}</p>;', '}'), 'typescriptreact');
      });

      it('variables used in template literals or strings', () => {
        assertClean(code('export function f() {', "  const name = 'x';", '  return `Hello ${name}`;', '}'), 'javascript');
        assertClean(code('export function f() {', '  const counter = 0;', '  setTimeout("tick(counter)", 10);', '}'), 'javascript');
      });

      it('exported and ambient declarations', () => {
        assertClean(code("import x from 'x';", 'export const unused = 1;', 'export let other = x;'), 'typescript');
        assertClean(code("import x from 'x';", 'declare const VERSION: string;', 'declare global {', '  var __DEV__: boolean;', '}'), 'typescript');
        assertClean(code("import x from 'x';", "declare module 'y' {", '  let internal: number;', '}'), 'typescript');
      });

      it('.d.ts files', () => {
        assert.deepEqual(names(checkFile(code("import x from 'x';", 'let unused: number;'), 'typescript', 'types.d.ts')), []);
      });

      it('destructuring patterns', () => {
        assertClean(code("import { useState } from 'react';", 'export function C() {', '  const [state, setState] = useState(0);', '  const { a, b } = props;', '  return 1;', '}'), 'typescriptreact');
      });

      it('variables used only through shorthand properties', () => {
        assertClean(code('export function f() {', "  const name = 'x';", '  return { name };', '}'), 'typescript');
      });

      it('for-of / for-in heads and classic for loops', () => {
        assertClean(code('export function f(items) {', '  for (const item of items) {', '    count++;', '  }', '  for (let i = 0; i < 3; i++) {}', '}'), 'javascript');
      });

      it('a declaration assigned later', () => {
        assertClean(code('export function f() {', '  let x: number;', '  x = 5;', '}'), 'typescript');
      });

      it('top-level declarations of a script (globals for other scripts)', () => {
        assertClean(code('var config = { debug: true };', 'let counter = 0;', 'const VERSION = "1.0";', 'if (ready) {', '  var shared = 1;', '}'), 'javascript');
      });

      it('multiple declarators in one statement', () => {
        assertClean(code('export function f() {', '  let a = 1, b = 2;', '  return 0;', '}'), 'javascript');
      });

      it('declarations silenced for other linters', () => {
        assertClean(code('export function f() {', '  // eslint-disable-next-line @typescript-eslint/no-unused-vars', '  const keep = 1;', '}'), 'typescript');
      });

      it('files using direct eval', () => {
        assertClean(code('export function f(src) {', '  const secret = 1;', '  return eval(src);', '}'), 'javascript');
      });

      it('files that switch off unused-variable warnings of other linters', () => {
        const body = ['export function f() {', '  const keep = 1;', '}'];
        assertClean(code('/* eslint-disable no-unused-vars */', ...body), 'javascript');
        assertClean(code('/* eslint-disable @typescript-eslint/no-unused-vars -- generated */', ...body), 'typescript');
        assertClean(code('/* eslint-disable */', ...body), 'javascript');
        assert.deepEqual(names(check(code('/* eslint-disable no-console */', ...body), 'javascript')), ['keep']);
        assert.deepEqual(names(check(code('// eslint-disable-next-line no-unused-vars', 'const other = 1;', ...body), 'typescript')), ['keep']);
      });

      it("files using 'with', whose object may own the declared name", () => {
        assertClean(code('function f(o) {', '  with (o) {', '    var x = 1;', '  }', '}'), 'javascript');
      });

      it('names referenced from JSDoc types and links', () => {
        assertClean(code('const DEFAULTS = { retries: 3 };', '/** @typedef {typeof DEFAULTS} Options */', '/** @param {Options} o */', 'export function run(o) { return o; }'), 'javascript');
        assertClean(code('const LINKED = 1;', '/** See {@link LINKED}. */', 'export function g() {}'), 'typescript');
      });

      it('React in classic-runtime JSX files and names used by directive comments', () => {
        assertClean(code('export function C() {', '  const React = loadReact();', '  return <div />;', '}'), 'javascriptreact');
        assertClean(code('/** @jsx h */', 'export function C() {', "  const h = require('preact').h;", '  return <div />;', '}'), 'javascriptreact');
      });

      it('JSX text the lexer mistakes for a comment ("//", "/*")', () => {
        assertClean(code('export function Link() {', "  const path = 'docs';", '  return <a>https://example.com/{path}</a>;', '}'), 'typescriptreact');
        assertClean(code('export function Hint() {', "  const pattern = '*.ts';", '  log(<p>Matches /*</p>, pattern);', '}'), 'javascriptreact');
      });

      it('require bindings, which belong to the unused-import rule', () => {
        assertClean(code("import x from 'x';", "const fs = require('fs');", 'export default x;'), 'javascript');
      });

      it('script regions embedded in HTML', () => {
        assertClean(code('<script>', 'function f() {', '  const unused = 1;', '}', '</script>'), 'html');
      });
    });
  });

  describe('Python', () => {
    it('removes an unused local literal', () => {
      const src = code('def f():', '    unused = 42', '    return 1');
      const issues = check(src, 'python');
      assert.deepEqual(names(issues), ['unused']);
      assert.deepEqual(safeties(issues), ['safe']);
      assert.equal(fixAll(src, issues, true), code('def f():', '    return 1'));
    });

    it("inserts 'pass' when the declaration is the only statement of a block", () => {
      const src = code('def f(flag):', '    if flag:', '        temp = "x"', '    return flag');
      const issues = check(src, 'python');
      assert.equal(fixAll(src, issues, true), code('def f(flag):', '    if flag:', '        pass', '    return flag'));
    });

    it('keeps the call of a call initializer (review)', () => {
      const src = code('async def f(client):', '    result = compute(1)', '    reply: Response = await client.get(', '        "/items",', '    )', '    return 0');
      const issues = check(src, 'python');
      assert.deepEqual(names(issues), ['result', 'reply']);
      assert.deepEqual(safeties(issues), ['review', 'review']);
      assert.equal(fixAll(src, issues), code('async def f(client):', '    compute(1)', '    await client.get(', '        "/items",', '    )', '    return 0'));
    });

    it('removes annotated literals, containers and lambdas; attribute reads need review', () => {
      const src = code('class A:', '    def m(self):', '        count: int = 0', '        table = {"a": [1, 2], "b": (None, True)}', '        key = lambda item: item.id', '        limit = self.config.port', '        return 1');
      const issues = check(src, 'python');
      assert.deepEqual(names(issues), ['count', 'table', 'key', 'limit']);
      assert.deepEqual(safeties(issues), ['safe', 'safe', 'safe', 'review']);
      assert.equal(fixAll(src, issues), code('class A:', '    def m(self):', '        return 1'));
    });

    it('reports but does not fix computed values, f-strings and containers with calls', () => {
      const src = code('def f(a, b):', '    total = a + b', '    text = f"{a}!"', '    items = [load()]', '    return 0');
      const issues = check(src, 'python');
      assert.deepEqual(names(issues), ['total', 'text', 'items']);
      assert.deepEqual(safeties(issues), [undefined, undefined, undefined]);
    });

    it('does not treat a tuple starting with a lambda as a function', () => {
      const src = code('def f():', '    pair = lambda: 1, load()', '    key = lambda item: (item.a, item.b)', '    return 0');
      const issues = check(src, 'python');
      assert.deepEqual(names(issues), ['pair', 'key']);
      assert.deepEqual(safeties(issues), [undefined, 'safe']);
    });

    it('never empties a block when every statement in it is removed', () => {
      const src = code('def f(a):', '    if a:', '        x = 1', '        # note', '        y = "s"', '    return a');
      const issues = check(src, 'python');
      assert.equal(fixAll(src, issues, true), code('def f(a):', '    if a:', '        # note', '        pass', '    return a'));
      assert.equal(fixAll(src, issues.slice(1), true), code('def f(a):', '    if a:', '        x = 1', '        # note', '        pass', '    return a'));
      const body = code('def g():', '    x = 1', '    y = None');
      assert.equal(fixAll(body, check(body, 'python'), true), code('def g():', '    pass'));
      const kept = code('def h():', '    x = 1', '    y = load()', '    z = 2');
      assert.equal(fixAll(kept, check(kept, 'python')), code('def h():', '    load()', ''));
    });

    it("still reports in files calling methods named 'eval' or 'exec'", () => {
      assert.deepEqual(names(check(code('def evaluate(model):', '    model.eval()', '    unused = 0'), 'python')), ['unused']);
      assert.deepEqual(names(check(code('def main(app):', '    title = "x"', '    sys.exit(app.exec())'), 'python')), ['title']);
    });

    describe('must not flag', () => {
      it('module-level constants and class attributes', () => {
        assertClean(code('MAX_RETRIES = 3', '', 'class Config:', '    debug = False', '    name: str = "app"'), 'python');
      });

      it('class bodies nested in functions', () => {
        assertClean(code('def factory():', '    class Local:', '        flag = True', '    return Local'), 'python');
      });

      it('loop, with, except and comprehension targets', () => {
        assertClean(code('def f(items):', '    for item in items:', '        pass', '    with open("x") as handle:', '        pass', '    try:', '        pass', '    except ValueError as error:', '        pass', '    return [y for y in items]'), 'python');
      });

      it('variables used later or inside f-strings', () => {
        assertClean(code('def f():', '    name = "x"', '    return f"hello {name}"'), 'python');
      });

      it('tuple, attribute, subscript and chained targets', () => {
        assertClean(code('def f(self, d):', '    a, b = 1, 2', '    self.value = 3', '    d["k"] = 4', '    x = y = 5'), 'python');
      });

      it('names declared global or nonlocal', () => {
        assertClean(code('def f():', '    global counter', '    counter = 1'), 'python');
      });

      it('functions using locals() and dunder locals', () => {
        assertClean(code('def view(request):', '    title = "Home"', '    return render(request, locals())'), 'python');
        assertClean(code('def test_x():', '    __tracebackhide__ = True', '    assert ok()'), 'python');
        assertClean(code('def run(source):', '    limit = 10', '    exec(source)'), 'python');
      });

      it('continuation lines and keyword arguments', () => {
        assertClean(code('def f():', '    return call(', '        key=1,', '    )'), 'python');
      });

      it('declarations silenced with noqa', () => {
        assertClean(code('def f():', '    keep = 1  # noqa: F841', '    return 0'), 'python');
      });

      it('files that switch off unused-variable warnings of other linters', () => {
        const body = ['def f():', '    keep = 1', '    return 0'];
        assertClean(code('# pylint: disable=unused-variable', ...body), 'python');
        assertClean(code('# ruff: noqa: F841', ...body), 'python');
        assertClean(code('# flake8: noqa', ...body), 'python');
        assert.deepEqual(names(check(code('# ruff: noqa: E501', ...body), 'python')), ['keep']);
        assert.deepEqual(names(check(code('def g():', '    other = 1  # pylint: disable=unused-variable', ...body), 'python')), ['keep']);
      });

      it('annotation-only declarations and augmented assignments', () => {
        assertClean(code('def f():', '    pending: int', '    total += 1'), 'python');
      });
    });
  });

  describe('C#', () => {
    const wrap = (...body: string[]): string =>
      code('namespace App', '{', '    public class Service', '    {', '        public int Run()', '        {', ...body.map((l) => `            ${l}`), '            return 1;', '        }', '    }', '}');

    it("removes 'var x = 5;' in a method", () => {
      const src = wrap('var x = 5;', 'string? name = null;');
      const issues = check(src, 'csharp');
      assert.deepEqual(names(issues), ['x', 'name']);
      assert.deepEqual(safeties(issues), ['safe', 'safe']);
      assert.equal(fixAll(src, issues, true), wrap());
    });

    it('keeps calls and object creation (review)', () => {
      const src = wrap('var result = Compute();', 'var list = new List<int>();', 'var data = await client.GetAsync(url);');
      const issues = check(src, 'csharp');
      assert.deepEqual(safeties(issues), ['review', 'review', 'review']);
      assert.equal(fixAll(src, issues), wrap('Compute();', 'new List<int>();', 'await client.GetAsync(url);'));
    });

    it('looks through preprocessor directive lines', () => {
      const src = wrap('#region Setup', 'var a = 1;', '#endregion', '#if DEBUG', 'var b = "x";', '#endif');
      const issues = check(src, 'csharp');
      assert.deepEqual(names(issues), ['a', 'b']);
      assert.equal(fixAll(src, issues, true), wrap('#region Setup', '#endregion', '#if DEBUG', '#endif'));
      assertClean(wrap('Use(', '#if DEBUG', '    1,', '#endif', '    2);'), 'csharp');
    });

    it('works with file-scoped namespaces and lambdas', () => {
      const src = code('namespace App;', 'public class S', '{', '    public void Run()', '    {', '        Func<int, int> f = x => x * 2;', '        var g = (int a) => a + 1;', '        Use(f);', '    }', '}');
      const issues = check(src, 'csharp');
      assert.deepEqual(names(issues), ['g']);
      assert.deepEqual(safeties(issues), ['safe']);
    });

    describe('must not flag', () => {
      it('fields and properties', () => {
        assertClean(code('namespace App', '{', '    public class S', '    {', '        private int count = 0;', '        string name = "x";', '        public int Value { get; set; } = 5;', '    }', '}'), 'csharp');
      });

      it('out var, using var, foreach, patterns and const', () => {
        assertClean(wrap('int.TryParse(s, out var parsed);', 'using var stream = Open();', 'foreach (var item in items) { }', 'if (o is int n) { }', 'const int Max = 5;'), 'csharp');
      });

      it('variables used later or in interpolated strings', () => {
        assertClean(wrap('var total = 5;', 'Console.WriteLine($"{total}");'), 'csharp');
      });

      it('locals used through nameof, lambdas, LINQ and accessors', () => {
        assertClean(wrap('var key = "id";', 'Log(nameof(key));'), 'csharp');
        assertClean(wrap('var limit = 3;', 'var top = items.Where(i => i.Rank < limit);', 'Use(top);'), 'csharp');
        assertClean(code('class S', '{', '    public int X', '    {', '        private set', '        {', '            var old = field;', '            Notify(old);', '        }', '    }', '}'), 'csharp');
      });

      it('files disabling the compiler warning for unused locals', () => {
        assertClean(code('#pragma warning disable CS0219', wrap('var reserved = 5;')), 'csharp');
        assertClean(code('// ReSharper disable UnusedVariable', wrap('var reserved = 5;')), 'csharp');
      });

      it('multiple declarators and top-level statements', () => {
        assertClean(wrap('int a = 1, b = 2;'), 'csharp');
        assertClean(code('var x = 5;', 'Console.WriteLine("hi");'), 'csharp');
      });

      it('fields of attributed types with primary constructors', () => {
        assertClean(code('namespace App', '{', '    [Route("api/[controller]")]', '    public class Foo(int a)', '    {', '        int count = 0;', '        public int A => a;', '    }', '}'), 'csharp');
        assertClean(code('namespace App', '{', '    [JsonSerializable(typeof(Bar[]))]', '    public partial record Foo(int A)', '    {', '        string label = "x";', '    }', '}'), 'csharp');
      });
    });
  });

  describe('Java', () => {
    const wrap = (...body: string[]): string => code('public class A {', '    public void run() {', ...body.map((l) => `        ${l}`), '    }', '}');

    it("removes 'int count = 0;' in a method", () => {
      const src = wrap('int count = 0;', 'final String label = "x";', 'int[] values = {1, 2};');
      const issues = check(src, 'java');
      assert.deepEqual(names(issues), ['count', 'label', 'values']);
      assert.deepEqual(safeties(issues), ['safe', 'safe', 'safe']);
      assert.equal(fixAll(src, issues, true), wrap());
    });

    it('keeps calls and object creation (review)', () => {
      const src = wrap('List<String> items = new ArrayList<>();', 'var size = compute(1);', 'Runnable task = () -> work();');
      const issues = check(src, 'java');
      assert.deepEqual(safeties(issues), ['review', 'review', 'safe']);
      assert.equal(fixAll(src, issues), wrap('new ArrayList<>();', 'compute(1);'));
    });

    describe('must not flag', () => {
      it('fields, interface constants and anonymous class members', () => {
        assertClean(code('public class A {', '    private int count = 0;', '    static final String NAME = "a";', '    interface I {', '        int MAX = 5;', '    }', '    void run() {', '        Runnable r = new Runnable() {', '            int calls = 0;', '            public void run() { }', '        };', '        r.run();', '    }', '}'), 'java');
      });

      it('try-with-resources, enhanced for and lambda parameters', () => {
        assertClean(wrap('try (InputStream in = open()) { }', 'for (String s : items) { }', 'items.forEach(x -> print(1));'), 'java');
      });

      it('fields of local classes, enum constant bodies and nested classes', () => {
        assertClean(wrap('class Local {', '    int hits = 0;', '}', 'new Local();'), 'java');
        assertClean(code('enum Op {', '    PLUS {', '        int arity = 2;', '    };', '}'), 'java');
        assertClean(code('public class A {', '    static class Inner {', '        String label = "x";', '    }', '}'), 'java');
      });

      it('methods annotated with @SuppressWarnings("unused")', () => {
        assertClean(code('public class A {', '    @SuppressWarnings("unused")', '    void run() {', '        int reserved = 0;', '    }', '}'), 'java');
      });

      it('annotated locals and variables used later', () => {
        assertClean(wrap('@SuppressWarnings("unused")', 'int reserved = 0;', 'int used = 1;', 'print(used);'), 'java');
      });
    });
  });

  describe('Lua', () => {
    it("removes 'local x = 5' (top-level locals are module-private)", () => {
      const src = code('local x = 5', 'local y', 'print("hi")');
      const issues = check(src, 'lua');
      assert.deepEqual(names(issues), ['x', 'y']);
      assert.deepEqual(safeties(issues), ['safe', 'safe']);
      assert.equal(fixAll(src, issues, true), code('print("hi")'));
    });

    it('keeps the call of a call initializer (review)', () => {
      const src = code('local function main()', '  local data = loadData()', '  local conn = db:connect("x")', '  return 1', 'end');
      const issues = check(src, 'lua');
      assert.deepEqual(safeties(issues), ['review', 'review']);
      assert.equal(fixAll(src, issues), code('local function main()', '  loadData()', '  db:connect("x")', '  return 1', 'end'));
    });

    it('does not remove a declaration when the next line would become a call argument', () => {
      assert.deepEqual(safeties(check(code('local a = g', 'local x', '(f)()', 'return a'), 'lua')), [undefined]);
      assert.deepEqual(safeties(check(code('local a = g', 'local x = 5;', '(f)()', 'return a'), 'lua')), [undefined]);
      const terminated = code('local a = g;', 'local x = 5', ';(f)(a)');
      assert.equal(fixAll(terminated, check(terminated, 'lua'), true), code('local a = g;', ';(f)(a)'));
    });

    it('removes tables and function values safely', () => {
      const src = code('local defaults = { size = 1, ["k"] = "v", 3 }', 'local handler = function(a)', '  if a then return 1 end', 'end', 'run()');
      const issues = check(src, 'lua');
      assert.deepEqual(safeties(issues), ['safe', 'safe']);
      assert.equal(fixAll(src, issues, true), code('run()'));
    });

    describe('must not flag', () => {
      it('globals, loop variables, module functions and multiple results', () => {
        assertClean(code('counter = 5', 'for i = 1, 10 do end', 'function M.helper() end', 'local ok, err = pcall(run)'), 'lua');
      });

      it('local functions, multiple names and attributes', () => {
        assertClean(code('local function helper() end', 'local a, b = 1, 2', 'local c <const> = 3'), 'lua');
      });

      it('variables used later and _ENV', () => {
        assertClean(code('local count = 0', 'count = count + 1', 'local _ENV = {}'), 'lua');
      });

      it('require bindings, which belong to the unused-import rule', () => {
        assertClean(code('local json = require("json")', 'local util = require "util"', 'print(1)'), 'lua');
      });

      it('values that would be ambiguous with the next line', () => {
        assertClean(code('local x = 1, f()'), 'lua');
      });

      it('files that switch off unused-variable warnings of other linters', () => {
        assertClean(code('-- luacheck: ignore 211', 'local keep = 1'), 'lua');
        assertClean(code('---@diagnostic disable: unused-local', 'local keep = 1'), 'lua');
        assert.deepEqual(names(check(code('-- luacheck: ignore 212', '', 'local keep = 1'), 'lua')), ['keep']);
        assert.deepEqual(names(check(code('---@diagnostic disable-next-line: unused-local', 'local other = 1', 'local keep = 1'), 'lua')), ['keep']);
      });
    });
  });

  describe('directives of other tools', () => {
    it('limits eslint-disable-line and other same-line directives to their own line', () => {
      const js = (directive: string): string => code('export function f() {', `  run(); // ${directive}`, '  const below = 1;', `  const own = 2; // ${directive}`, '}');
      for (const directive of ['eslint-disable-line no-console', 'eslint-disable-line no-unused-vars', 'tslint:disable-line', 'oxlint-disable-line', 'jshint ignore:line', 'NOSONAR']) {
        assert.deepEqual(names(check(js(directive), 'javascript')), ['below'], directive);
      }
      const py = (directive: string): string => code('def f():', `    run()  # ${directive}`, '    below = 1', `    own = 2  # ${directive}`);
      for (const directive of ['noqa: E501', 'noqa: F841', 'type: ignore', 'pyright: ignore', 'pylint: disable=no-member', 'pylint: disable=unused-variable']) {
        assert.deepEqual(names(check(py(directive), 'python')), ['below'], directive);
      }
      const lua = (directive: string): string => code('local function f()', `  run() ${directive}`, '  local below = 1', `  local own = 2 ${directive}`, 'end');
      for (const directive of ['-- luacheck: ignore', '-- selene: allow(unused_variable)', '---@diagnostic disable-line: unused-local']) {
        assert.deepEqual(names(check(lua(directive), 'lua')), ['below'], directive);
      }
      const java = code('class A {', '  void run() {', '    go(); // NOSONAR', '    int below = 1;', '    int own = 2; // NOSONAR', '  }', '}');
      assert.deepEqual(names(check(java, 'java')), ['below']);
    });

    it('does not let a standalone same-line directive cover the line below it', () => {
      assert.deepEqual(names(check(code('def f():', '    # noqa: F841', '    below = 1'), 'python')), ['below']);
      assert.deepEqual(names(check(code('export function f() {', '  // eslint-disable-line no-unused-vars', '  const below = 1;', '}'), 'javascript')), ['below']);
    });

    it('limits eslint-disable-next-line and its kin to the line that follows', () => {
      const js = (directive: string): string => code('export function f() {', `  // ${directive}`, '  const covered = 1;', '  const after = 2;', '}');
      for (const directive of ['eslint-disable-next-line no-unused-vars', 'oxlint-disable-next-line', 'tslint:disable-next-line', 'deno-lint-ignore no-unused-vars']) {
        assert.deepEqual(names(check(js(directive), 'typescript')), ['after'], directive);
      }
      const gap = code('export function f() {', '  // eslint-disable-next-line no-unused-vars', '', '  const below = 1;', '}');
      assert.deepEqual(names(check(gap, 'javascript')), ['below']);
      const py = code('def f():', '    # pylint: disable-next=unused-variable', '    covered = 1', '    after = 2');
      assert.deepEqual(names(check(py, 'python')), ['after']);
      const lua = code('---@diagnostic disable-next-line: unused-local', 'local covered = 1', 'local after = 2');
      assert.deepEqual(names(check(lua, 'lua')), ['after']);
    });

    it('applies @ts-expect-error and @ts-ignore to the next line of code, past comment lines', () => {
      const src = code('export function f() {', '  // @ts-expect-error legacy API', '  // explains why', '', "  const covered: number = 'a';", '  const after = 2;', '}');
      assert.deepEqual(names(check(src, 'typescript')), ['after']);
      const trailing = code('export function f() {', '  run(); // @ts-ignore', "  const covered: number = 'a';", '}');
      assert.deepEqual(names(check(trailing, 'typescript')), []);
      const csharp = code('class S {', '  void Run() {', '    // ReSharper disable once UnusedVariable', '    var covered = 1;', '    var after = 2;', '  }', '}');
      assert.deepEqual(names(check(csharp, 'csharp')), ['after']);
    });

    it('reports a declaration carrying a next-line directive but does not delete the directive with it', () => {
      const src = code('export function f() {', '  const unused = 1; // @ts-expect-error legacy API', "  takesNumber('a');", '}');
      const issues = check(src, 'typescript');
      assert.deepEqual(names(issues), ['unused']);
      assert.deepEqual(safeties(issues), [undefined]);
      const eslint = code('export function f() {', '  const unused = 1; // eslint-disable-next-line no-console', '  console.log(2);', '}');
      assert.deepEqual(safeties(check(eslint, 'javascript')), [undefined]);
      const call = code('export function f() {', '  const result = compute(); // eslint-disable-next-line no-console', '  console.log(2);', '}');
      const callIssues = check(call, 'javascript');
      assert.deepEqual(safeties(callIssues), ['review']);
      assert.equal(fixAll(call, callIssues), code('export function f() {', '  compute(); // eslint-disable-next-line no-console', '  console.log(2);', '}'));
    });

    it('keeps marking the declaration right below a region directive as deliberate', () => {
      assertClean(code('export function f() {', '  /* eslint-disable no-console */', '  const keep = 1;', '}'), 'javascript');
      assertClean(code('def f():', '    # pylint: disable=invalid-name', '    keep = 1'), 'python');
    });

    it('scans thousands of consecutive directive lines quickly', () => {
      const directives = Array.from({ length: 20000 }, () => '  // @ts-ignore');
      const src = code('export function f() {', ...directives, '  const covered = 1;', '  const after = 2;', '}');
      const started = Date.now();
      assert.deepEqual(names(check(src, 'typescript')), ['after']);
      assert.ok(Date.now() - started < 1500);
    });
  });

  describe('robustness and options', () => {
    it('handles CRLF line endings', () => {
      const ts = ['export function f() {', '  const unused = 1;', '  return 2;', '}'].join('\r\n');
      assert.equal(fixAll(ts, check(ts, 'typescript'), true), ['export function f() {', '  return 2;', '}'].join('\r\n'));
      const py = ['def f():', '    unused = compute(', '        1)', '    return 2'].join('\r\n');
      assert.equal(fixAll(py, check(py, 'python')), ['def f():', '    compute(', '        1)', '    return 2'].join('\r\n'));
      const lua = ['local x = 5', 'print(1)'].join('\r\n');
      assert.equal(fixAll(lua, check(lua, 'lua'), true), 'print(1)');
    });

    it('honours suppression comments', () => {
      const src = code('export function f() {', '  // slop-guard-ignore-next-line unused-variable', '  const kept = 1;', '  const reported = 2;', '}');
      assert.deepEqual(names(check(src, 'typescript')), ['reported']);
    });

    it('skips names matching unusedIgnorePattern and the built-in ignore list', () => {
      const src = code('def f(self):', '    _unused = 1', '    _ = 2', '    tmp_value = 3', '    other = 4');
      assert.deepEqual(names(check(src, 'python')), ['tmp_value', 'other']);
      assert.deepEqual(names(check(src, 'python', { unusedIgnorePattern: '^tmp' })), ['_unused', 'other']);
      assert.deepEqual(names(check(src, 'python', { unusedIgnorePattern: '(' })), ['_unused', 'tmp_value', 'other']);
    });

    it('counts identifiers with combining marks as whole words', () => {
      assert.deepEqual(names(check(code('export function f() {', '  const name = 1;', '  return nameँ;', '}'), 'javascript')), ['name']);
    });

    it('gives each finding a unique id', () => {
      const src = code('export function f() {', '  const a = 1;', '  const b = 1;', '}');
      const ids = check(src, 'typescript').map((i) => i.id);
      assert.equal(new Set(ids).size, 2);
    });

    it('never throws on malformed input', () => {
      const inputs: Array<[string, string]> = [
        ['', 'typescript'],
        ['const', 'typescript'],
        ["export function f() {\n  const s = 'unterminated\n}", 'typescript'],
        ['function f() {\n\tconst x = `a ${', 'javascript'],
        ['const ü = 1;\nconst x: = ;', 'typescript'],
        ['def f(:\n    x = (\n', 'python'],
        ['def f():\n    x =', 'python'],
        ['local x = function(', 'lua'],
        ['local x = [[unterminated', 'lua'],
        ['class A { void m() { int x = ', 'java'],
        ['class A { void m() { var x = new List<int(; } }', 'csharp'],
      ];
      for (const [src, language] of inputs) {
        const result = scan(sourceFile(src, language), defaultOptions(), [unusedVariableRule]);
        assert.deepEqual(result.errors, [], `${language}: ${JSON.stringify(src)}`);
      }
    });

    it('classifies deeply nested literals without exhausting the stack', () => {
      const depth = 20000;
      const src = code('export function f() {', `  const nested = ${'['.repeat(depth)}1${']'.repeat(depth)};`, '}');
      const started = Date.now();
      const result = scan(sourceFile(src, 'javascript'), defaultOptions(), [unusedVariableRule]);
      assert.deepEqual(result.errors, []);
      assert.deepEqual(names(result.issues), ['nested']);
      assert.ok(Date.now() - started < 1000);
    });

    it('scans declarations nested in many blocks quickly', () => {
      const open = Array.from({ length: 30 }, (_, i) => `if (a${i}) {`);
      const body = Array.from({ length: 20000 }, (_, i) => `const v${i} = ${i};`);
      const src = code('export function f() {', ...open, ...body, ...open.map(() => '}'), '}');
      const started = Date.now();
      assert.equal(check(src, 'javascript').length, 20000);
      assert.ok(Date.now() - started < 1500);
    });

    it('scans large files quickly', () => {
      const body = Array.from({ length: 4000 }, (_, i) => `  const value${i} = compute(${i});`).join('\n');
      const src = code('export function big() {', body, '}');
      const started = Date.now();
      assert.equal(check(src, 'typescript').length, 4000);
      const pyBody = Array.from({ length: 4000 }, (_, i) => `    value${i} = compute(${i})`).join('\n');
      assert.equal(check(code('def big():', pyBody), 'python').length, 4000);
      assert.ok(Date.now() - started < 3000);
    });
  });
});
