import * as assert from 'node:assert/strict';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { Issue, ScanOptions } from '../../../src/core/types';
import { commentedOutCodeRule } from '../../../src/rules/commentedOutCode';
import { code, fixAll, lines, run, sourceFile } from '../helpers';

const MESSAGE = 'Commented-out code – delete it; version control remembers';

function linesMessage(count: number): string {
  return `Commented-out code (${count} lines) – delete it; version control remembers`;
}

function check(src: string, languageId: string, options: Partial<ScanOptions> = {}): Issue[] {
  return run(commentedOutCodeRule, src, languageId, options);
}

/** Every fix must be safe, and applying all of them must give `expected`. */
function assertFixed(src: string, languageId: string, expected: string): Issue[] {
  const issues = check(src, languageId);
  assert.ok(issues.length > 0, `expected a finding in:\n${src}`);
  for (const issue of issues) {
    assert.equal(issue.fix?.safety, 'safe', `expected a safe fix for line ${issue.range.start.line + 1}`);
  }
  assert.equal(fixAll(src, issues), expected);
  return issues;
}

function assertClean(languageId: string, sources: readonly string[]): void {
  for (const src of sources) {
    const issues = check(src, languageId);
    assert.deepEqual(
      issues.map((i) => src.slice(i.start, i.end)),
      [],
      `unexpected finding in ${languageId}:\n${src}`,
    );
  }
}

describe('commented-out-code', () => {
  describe('JavaScript / TypeScript', () => {
    it('reports a commented-out function as one finding and deletes its lines', () => {
      const src = code(
        'export function total(items) {',
        '  return items.reduce((sum, i) => sum + i.price, 0);',
        '}',
        '',
        '// function legacyTotal(items) {',
        '//   let sum = 0;',
        '//   for (const item of items) {',
        '//     sum += item.price;',
        '//   }',
        '//   return sum;',
        '// }',
        '',
        'export const VERSION = 2;',
      );
      const issues = assertFixed(
        src,
        'javascript',
        code('export function total(items) {', '  return items.reduce((sum, i) => sum + i.price, 0);', '}', '', 'export const VERSION = 2;'),
      );
      assert.deepEqual(lines(issues), [5]);
      assert.equal(issues[0].message, linesMessage(7));
    });

    it('reports a single commented-out console.log', () => {
      const src = code('function save(user) {', "  // console.log('saving', user);", '  db.put(user);', '}');
      const issues = assertFixed(src, 'typescript', code('function save(user) {', '  db.put(user);', '}'));
      assert.equal(issues[0].message, MESSAGE);
    });

    it('reports commented-out statements in a block comment and removes the comment', () => {
      const src = code('init();', '/*', 'const cache = new Map();', 'cache.clear();', '*/', 'run();');
      assertFixed(src, 'javascript', code('init();', 'run();'));
    });

    it('reports only the code run after a prose header and keeps the header', () => {
      const src = code(
        '// The old pricing rules are kept for the audit.',
        '// const price = base * 1.2;',
        '// applyDiscount(price);',
        'calculate();',
      );
      const issues = assertFixed(src, 'typescript', code('// The old pricing rules are kept for the audit.', 'calculate();'));
      assert.deepEqual(lines(issues), [2]);
      assert.equal(issues[0].message, linesMessage(2));
    });

    it('includes a short label line in the run', () => {
      const src = code('// Old implementation:', '// const total = items.length * price;', '// render(total);', 'render(sum(items));');
      const issues = assertFixed(src, 'javascript', 'render(sum(items));');
      assert.equal(issues[0].message, linesMessage(3));
    });

    it('reports each run of a mixed group separately', () => {
      const src = code(
        '// Retry settings.',
        '// const retries = 3;',
        '// connect(retries);',
        '// The timeout now comes from the server.',
        '// const timeout = 500;',
        '// wait(timeout);',
        'start();',
      );
      const issues = assertFixed(
        src,
        'javascript',
        code('// Retry settings.', '// The timeout now comes from the server.', 'start();'),
      );
      assert.deepEqual(lines(issues), [2, 5]);
    });

    it('reports code in a block comment that also holds prose, without a fix', () => {
      const src = code('/*', ' * Kept while the API is migrated.', ' * const client = createClient();', ' * client.connect();', ' */', 'run();');
      const issues = check(src, 'javascript');
      assert.deepEqual(lines(issues), [3]);
      assert.equal(issues[0].fix, undefined);
      assert.equal(src.slice(issues[0].start, issues[0].end), 'const client = createClient();\n * client.connect();');
    });

    it('reports a commented-out JSX component and removes its braces', () => {
      const src = code(
        'export const App = () => (',
        '  <main>',
        '    {/* <OldHeader title="Shop" /> */}',
        '    <Header />',
        '  </main>',
        ');',
      );
      assertFixed(src, 'typescriptreact', code('export const App = () => (', '  <main>', '    <Header />', '  </main>', ');'));
    });

    it('reports multi-line commented-out JSX markup', () => {
      const src = code(
        'return (',
        '  <ul>',
        '    {/*',
        '    <li className="old">',
        '      Legacy entry',
        '    </li>',
        '    */}',
        '    <Item />',
        '  </ul>',
        ');',
      );
      assertFixed(src, 'javascriptreact', code('return (', '  <ul>', '    <Item />', '  </ul>', ');'));
    });

    it('reports a trailing comment only when it is a complete statement', () => {
      const src = code(
        'const total = sum(items); // const total = items.length * price;',
        'const limit = 10; // max items per page',
        '} // if (ready)',
        'const max = 9007199254740991; // Math.pow(2, 53) - 1;',
      );
      const issues = check(src, 'javascript');
      assert.deepEqual(lines(issues), [1]);
      assert.equal(fixAll(src, issues).split('\n')[0], 'const total = sum(items);');
    });

    it('leaves a space for an inline comment only where the tokens around it would join', () => {
      assertFixed('if (ok) { save(); }/* load(); */render();', 'javascript', 'if (ok) { save(); } render();');
      assertFixed('save();/* load(); */render();', 'javascript', 'save();render();');
      assertFixed('class A { void f() { save();/* load(); */render(); } }', 'java', 'class A { void f() { save();render(); } }');
    });

    it('keeps commented code that sits under a TODO', () => {
      assertClean('javascript', [code('// TODO: make it return a web stream', '// return Readable.toWeb(stream);', 'return stream;')]);
      assert.equal(check(code('// return Readable.toWeb(stream);', 'return stream;'), 'javascript').length, 1);
    });

    it('does not report a lone expression that is quoted rather than disabled', () => {
      assertClean('javascript', [
        '// value.outer.middle?.inner;\nrun();',
        '// #_head;\nrun();',
        '// x === 1;\nrun();',
        '// not ;\nrun();',
      ]);
      assert.equal(check('// result.value = outer.middle?.inner;\nrun();', 'javascript').length, 1);
    });

    it('does not report documentation, directives and notes', () => {
      assertClean('typescript', [
        code('// eslint-disable-next-line no-console', 'console.log(x);'),
        '// TODO: return early when the cache is warm\nrun();',
        '// e.g. foo(bar)\nrun();',
        '// Returns the user or null.\nrun();',
        '// If the list is empty we bail out.\nrun();',
        '// See: https://example.com/a?b=c;d\nrun();',
        '// --------------------------------\nrun();',
        '// Note: values are cached\nrun();',
        '// (a + b) / 2 is the midpoint\nrun();',
        code('// #region Helpers', 'function a() {}', '// #endregion'),
        code('//#region', 'function a() {}', '//#endregion'),
        code('/**', ' * Adds two numbers.', ' * @example', ' * add(1, 2); // 3', ' */', 'export function add(a, b) {}'),
        code('/*', ' * @example', ' * const sum = add(1, 2);', ' * print(sum);', ' */'),
        code('/*', ' * Copyright (c) 2024 Acme Inc.', ' * Licensed under the MIT License.', ' */', 'run();'),
        '// SPDX-License-Identifier: MIT\nrun();',
        code(
          '// ## Usage',
          '// - call `init()` first',
          '// - then `run()` for every request',
          '// **Important**: never call `stop()` twice',
          'run();',
        ),
        code('// +-------+--------+', '// | key   | value  |', '// +-------+--------+', '// | a     | 1      |', '// +-------+--------+'),
        '// @ts-expect-error legacy typing\nrun();',
        '// prettier-ignore\nconst m = [1,0,0,1];',
        '// Usage: retry(fn, { attempts: 3 })\nrun();',
        '// The callback is invoked with (err, result).\nrun();',
        '// We call init() before run() so the state is ready\nrun();',
        '// Same as Array.prototype.map, but async\nrun();',
        '// x => x * 2\nrun();',
        '// foo\nrun();',
        'if (ready) {\n  start();\n} // end if',
        '// For example:\n// const user = await getUser(id);\n// render(user);',
        code('// Instead of calling', '// fetchAll(ids);', '// we batch the requests.'),
        code('// The handler should look like this:', '// app.use(handler);'),
        '// istanbul ignore next\nrun();',
        '// value.outer.middle?.inner;\nrun();',
        "// await caches.open('v1') !== await caches.open('v1')\nrun();",
        '/* global window, document */\nrun();',
        '// return early when the cache is warm\nrun();',
        '// return value is ignored;\nrun();',
        '// new Foo() is expensive\nrun();',
        '// Format: key=value;key2=value2\nrun();',
        '// Default: 30s\nrun();',
        '// See also: foo();\nrun();',
        '// Calls foo(); then bar();\nrun();',
        '// $ npm install;\nrun();',
      ]);
    });

    it('does not report a trailing comment that annotates a list item or a value', () => {
      assertClean('javascript', [
        code(
          'const kinds = [',
          '  Kind.Arrow, // const x = (...args: any[]) => {};',
          '  Kind.Func, // function f(...args: any[]) {}',
          '];',
        ),
        code('function reset(strm) {', '  strm.adler = 0; //crc32(0L, Z_NULL, 0);', '  copy = 3 + (hold & 0x03);//BITS(2);', '}'),
        code('strm.adler = state.check = /*UPDATE(state.check, out);*/', '  compute(out);'),
        'if (ready) { // start();\n  run();\n}',
        'return total; // return items.length * price;',
      ]);
      assert.deepEqual(lines(check(code('init(); // start();', 'const total = sum(items); // const total = count * price;'), 'javascript')), [1, 2]);
    });

    it('treats statements inside an expression or object literal as examples', () => {
      assertClean('javascript', [
        code(
          'export function create(context) {',
          '  return {',
          '    // var {x} = y;',
          '    ObjectPattern: checkForObject,',
          '',
          '    // export {name} from "yo";',
          '    ExportNamedDeclaration: checkForExport,',
          '  };',
          '}',
        ),
        code('const needsParens = (', '  // new (a().b)(); new (a.b().c);', '  node.type === "NewExpression"', ');'),
        code(
          'const mismatch = parts.some((part) =>',
          '  // const fruit: Fruit = 1;',
          '  isNumberLike(part));',
        ),
      ]);
      const object = code('const handlers = {', '  // onOpen: () => connect(),', '  // onClose: () => disconnect(),', '  onError: report,', '};');
      assert.deepEqual(lines(check(object, 'javascript')), [2]);
      const callback = code('app.get("/", (req, res) => {', '  // console.log(req.url);', '  res.send("ok");', '});');
      assert.deepEqual(lines(check(callback, 'javascript')), [2]);
    });

    it('treats import and export declarations nested in a block as examples', () => {
      assertClean('typescript', [
        code('function fix(fixer, node) {', '  if (all) {', "    // import {Type1, Type2} from 'foo'", '    fixAll(fixer, node);', '  }', '}'),
        code('function visit(node) {', '  if (!node.declaration) {', '    // export { x };', '    visitChildren(node);', '  }', '}'),
      ]);
      assert.deepEqual(lines(check(code("import { a } from 'a';", "// import { motion } from 'framer-motion';", 'run(a);'), 'typescript')), [2]);
      assert.deepEqual(lines(check(code('declare module "x" {', "  // export const legacy: number;", '  export const v: number;', '}'), 'typescript')), [2]);
    });

    it('treats code pointed at by a caret line as an example', () => {
      assertClean('typescript', [
        code('function fix(fixer) {', "  // import type Foo from 'foo'", '  //        ^^^^ insert', "  return fixer.insertTextAfter(token, ' type');", '}'),
        code('// const total = items.length * price;', '//       ^^^^^ rename', 'run();'),
      ]);
    });

    it('reports code that keeps its original indentation under an explanation', () => {
      const ide = code('class A {', '    // Kept for the audit.', '//    public void legacy() {', '//        run();', '//    }', '}');
      assert.deepEqual(lines(check(ide, 'java')), [3]);
      const python = code('def f(self):', '    # We dont use this ATM.', '    #        self.ret = Arg(ret_def)', '    return 1');
      assert.deepEqual(lines(check(python, 'python')), [3]);
    });

    it('reads an adjacent introducing comment as context', () => {
      assertClean('typescript', [
        code(
          'if (isReference(type)) {',
          '  // TODO - figure out how to handle cases like this,',
          '  // where the types are assignable, but not the same type',
          '  /*',
          '  function foo(): ReadonlySet<number> { return new Set<any>(); }',
          '  const b: Test2 = a;',
          '  */',
          '  return true;',
          '}',
        ),
        code('// For example:', '/* const user = await getUser(id); */', 'run();'),
        code('// eg', '// if (Math.random() < 0.5) {', '//     x!.toFixed();', '// }', 'run();'),
      ]);
    });

    it('still reports disabled code next to labels, notes and differently placed comments', () => {
      const labelled = code('/* Deal with !@#$% 64K limit: */', '//if (sizeof(int) <= 2) {', '//    more = wsize;', '//}', 'run();');
      assert.deepEqual(lines(check(labelled, 'javascript')), [2]);
      const sentence = code('/* For some embedded targets, global variables are not initialized: */', '/*', 'static_l_desc.static_tree = static_ltree;', 'static_d_desc.static_tree = static_dtree;', '*/');
      assert.deepEqual(lines(check(sentence, 'javascript')), [2]);
      const note = code('/* Allowed flush values; see deflate() and inflate() below for details */', '//var Z_NO_FLUSH = 0;', '//var Z_SYNC_FLUSH = 2;', 'var Z_FINISH = 4;');
      assert.deepEqual(lines(check(note, 'javascript')), [2]);
      const preprocessor = code('function f(state) {', '  if (bad) {', '    return;', '  }', '//#endif', '  //Tracev((stderr, "table sizes ok"));', '  state.have = 0;', '}');
      assert.deepEqual(lines(check(preprocessor, 'javascript')), [6]);
      const triple = code('// From: https://github.com/sindresorhus/has-flag/blob/main/index.js', '/// function hasFlag(flag, argv = process.argv) {', 'function hasFlag(flag, argv = process.argv) {}');
      assert.deepEqual(lines(check(triple, 'javascript')), [2]);
      const ifdef = code('//#ifdef INFLATE_ALLOW_INVALID_DISTANCE', '//          Trace((stderr, "too far"));', '//          copy -= state.whave;', 'run();');
      assert.deepEqual(lines(check(ifdef, 'javascript')), [2]);
      const declared = code('/*', 'var foo = Symbol("foo");', 't.notEqual(String(foo), String(Symbol("bar")));', '*/', 'run();');
      assert.deepEqual(lines(check(declared, 'javascript')), [1]);
    });

    it('does not treat a lone else opener as code', () => {
      assertClean('java', [
        code(
          'if (ch == upper) {',
          '    mapChar = ch - 1;',
          '}',
          '// else {',
          '// The character has both an uppercase and a lowercase equivalent.',
          'return mapChar;',
        ),
      ]);
      assertClean('javascript', ['// } else {\nrun();', '// try {\nrun();']);
    });

    it('does not report formulas and grammar productions', () => {
      assertClean('java', ['// state(n + 1) = (state(n) + output(n) + 1) % 2^160;\nvoid step() {}']);
      assertClean('javascript', [
        '// f(x) = x * x + 1;\nrun();',
        '// sum = Σ x_i;\nrun();',
        code('// expr   = term { ("+" | "-") term } ;', '// term   = factor { ("*" | "/") factor } ;', 'parse();'),
        '// Then: result = a * b;\nrun();',
      ]);
      assert.equal(check('// area = width * height;\nrun();', 'javascript').length, 1);
    });

    it('does not report examples written with placeholder names', () => {
      assertClean('javascript', [
        code('function check(node) {', '  // if (foo) foo = bar', '  report(node);', '}'),
        code('function check(node) {', '  // [...this.#unused] = bar;', '  report(node);', '}'),
      ]);
      assert.equal(check(code('const foo = load();', 'let bar = 0;', '// if (foo) foo = bar', 'save(foo, bar);'), 'javascript').length, 1);
    });

    it('does not report REPL-style examples that show their output', () => {
      assertClean('javascript', [
        "// console.log(await getUser(1)); // { id: 1, name: 'Ann' }\nrun();",
        '// [1, 2, 3].map((x) => x * 2); // => [2, 4, 6]\nrun();',
        '// add(1, 2); // 3\nrun();',
      ]);
      assert.equal(check('// console.log(user); // debug\nrun();', 'javascript').length, 1);
    });
  });

  describe('Python', () => {
    it('reports a commented-out loop', () => {
      const src = code(
        'def total(items):',
        '    result = 0',
        '    # for item in items:',
        '    #     result += item.price',
        '    return sum(i.price for i in items)',
      );
      const issues = assertFixed(src, 'python', code('def total(items):', '    result = 0', '    return sum(i.price for i in items)'));
      assert.equal(issues[0].message, linesMessage(2));
    });

    it('reports a commented-out print call', () => {
      assertFixed(code('x = load()', '# print(x)', 'save(x)'), 'python', code('x = load()', 'save(x)'));
    });

    it('does not report docstring-like blocks, pragmas and prose', () => {
      assertClean('python', [
        'x = foo()  # type: ignore',
        '# type: ignore\nx = foo()',
        'line = "x" * 200  # noqa: E501',
        '# noqa: E501\nx = 1',
        code('# Args:', '#     name: the user name', '#     retries (int): how many times to retry', '# Returns:', '#     The created user.', 'x = 1'),
        '# pylint: disable=invalid-name\nx = 1',
        '# -*- coding: utf-8 -*-\nx = 1',
        '#!/usr/bin/env python3\nx = 1',
        '# If the list is empty we bail out.\nx = 1',
        '# Returns the user or None.\nx = 1',
        code('# region Helpers', 'def a():', '    pass', '# endregion'),
        code('# >>> add(1, 2)', '# 3', 'x = 1'),
        '# fmt: off\nx = 1',
        '# pragma: no cover\nx = 1',
        '# Note: values are cached\nx = 1',
        '# TODO: return early when the cache is warm\nx = 1',
        '# See https://docs.python.org/3/library/os.html\nx = 1',
        '# for each user we send one email\nx = 1',
        '# import order matters here\nx = 1',
        '# e.g. foo(bar)\nx = 1',
        '# (a + b) / 2 is the midpoint\nx = 1',
        '# --------------------------------\nx = 1',
        code('# Example:', '#     client = Client()', '#     client.run()', 'x = 1'),
        '# return None if empty\nx = 1',
        '# print(x) for debugging\nx = 1',
        '# os.path.join(a, b) is slow on Windows\nx = 1',
        code('# Caller is responsible for ensuring', '#  lib.is_np_dtype(data.dtype)', 'x = 1'),
      ]);
    });

    it('does not report a trailing comment that describes the value or the case', () => {
      assertClean('python', [
        '_MAXORDINAL = 3652059  # date.max.toordinal()',
        'def split(url, start, delim):\n    return url[start:delim], url[delim:]   # return (domain, rest)',
        "if is_in_obj(gpr):  # df.groupby(df['name'])\n    pass",
        'flags = make(\n    0x400,  # dwLanguageId = MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT)\n)',
        'print((x.f(), None))  # x.f())',
      ]);
      assert.deepEqual(lines(check(code('for k in keys:', '    pass  # slist.append(k)', 'z = compute()  # z = legacy_compute()'), 'python')), [2, 3]);
    });

    it('does not report statements inside brackets or examples that show their output', () => {
      assertClean('python', [code('result = compute(', '    x,', '    # def helper(): return 1', '    y,', ')'), '# add(1, 2)  # -> 3\nx = 1']);
    });

    it('does not delete a line that carries a pylint pragma', () => {
      assertClean('python', [code('def f(x):', '    # return driven, pylint: disable=too-many-return-statements', '    if x:', '        return 1', '    return 2')]);
      const nearby = code('def f(self):', '    # Rather complex stuff, pylint: disable=too-many-branches', '    # print("Enter loop body", self.source_ref)', '    return 1');
      assert.deepEqual(lines(check(nearby, 'python')), [3]);
    });

    it('does not mistake a version number before parentheses for a call', () => {
      assertClean('python', [code('def version_info(self):', '    #    8.0.1', '    #    8.0.1 (trial)', '    #    8.0.1 (basic), 002000', '    return 1')]);
    });

    it('does not report LINT.IfChange markers', () => {
      assertClean('python', [code('# LINT.IfChange(wktbases)', 'WKTBASES = {}', '# LINT.ThenChange(//depot/gen.cc:wktbases)')]);
    });

    it('still reports a lone line whose bracket closes on an unclassified line', () => {
      const imports = code('from .a import A', '# from .b import (B1,', '#                B2)', 'from .c import C');
      assert.deepEqual(lines(check(imports, 'python')), [2]);
      const guard = code('if (isEmpty(cont)) {', '  // if (cont.unusable) {', '  cont.close();', '  // }', '}');
      assert.deepEqual(lines(check(guard, 'javascript')), [2]);
    });

    it('does not report an API name used as a label for the definition below', () => {
      assertClean('python', [
        code('# psutil.Process.memory_info()', "pmem = namedtuple('pmem', ['rss', 'vms'])"),
        code('# psutil.Process().memory_maps(grouped=True)', "pmmap = namedtuple('pmmap', ['path', 'rss'])"),
      ]);
      assert.deepEqual(lines(check(code('import sys', '# sys.stdout.flush()', 'x = 1'), 'python')), [2]);
      assert.deepEqual(lines(check(code('# print(line)', 'x = 1'), 'python')), [1]);
      assert.deepEqual(lines(check(code('# sys.stderr.write("warning")', 'x = 1'), 'python')), [1]);
    });

    it('still reports code under an issue reference or a caret that starts a sentence', () => {
      const issue = code('def f():', '    # Avoid normcasing: see issue #143', '    # result = os.path.normcase(sys.executable)', '    return 1');
      assert.deepEqual(lines(check(issue, 'python')), [3]);
      const caret = code('def test(self):', '    # self.assertRaises(IndexError, f, 0)', '    # ^ Fails although it should not', '    pass');
      assert.deepEqual(lines(check(caret, 'python')), [2]);
    });
  });

  describe('C#', () => {
    it('reports a commented-out method', () => {
      const src = code(
        'public class Cart',
        '{',
        '    // public decimal OldTotal()',
        '    // {',
        '    //     return items.Sum(i => i.Price);',
        '    // }',
        '',
        '    public decimal Total() => items.Sum(i => i.Price * i.Qty);',
        '}',
      );
      const issues = assertFixed(
        src,
        'csharp',
        code('public class Cart', '{', '', '    public decimal Total() => items.Sum(i => i.Price * i.Qty);', '}'),
      );
      assert.equal(issues[0].message, linesMessage(4));
    });

    it('does not report XML docs, tool comments and prose', () => {
      assertClean('csharp', [
        code('/// <param name="x">The x value.</param>', 'void F(int x) {}'),
        code('/// <summary>Gets the user.</summary>', 'User Get() => user;'),
        '// Returns the user or null.\nRun();',
        '// TODO: return early when the cache is warm\nRun();',
        '// ReSharper disable once InconsistentNaming\nint X;',
        '// <auto-generated />\nnamespace A {}',
        '// Note: values are cached\nRun();',
        '// If the list is empty we bail out.\nRun();',
        '// --------------------------------\nRun();',
        '// (a + b) / 2 is the midpoint\nRun();',
        '// e.g. Foo(bar)\nRun();',
        '// See: https://learn.microsoft.com/dotnet\nRun();',
        '// for each order we compute the total\nRun();',
        '#region Helpers\n// Helper methods\n#endregion',
      ]);
    });
  });

  describe('Java', () => {
    it('reports commented-out field assignments', () => {
      const src = code(
        'public User(String name, int age) {',
        '    this.name = name;',
        '    // this.age = age;',
        '    // this.createdAt = Instant.now();',
        '}',
      );
      assertFixed(src, 'java', code('public User(String name, int age) {', '    this.name = name;', '}'));
    });

    it('does not report Javadoc, tool comments and prose', () => {
      assertClean('java', [
        '/** @param x the value */\nvoid f(int x) {}',
        '// Returns the user or null.\nrun();',
        '// TODO: return early when the cache is warm\nrun();',
        '//noinspection unchecked\nList<String> a = (List<String>) o;',
        '// CHECKSTYLE:OFF\nint x;',
        'String s = "a"; // $NON-NLS-1$',
        '/*@ requires x > 0; @*/\nvoid f(int x) {}',
        '// Note: values are cached\nrun();',
        '// If the list is empty we bail out.\nrun();',
        '// see {@link Foo#bar()}\nrun();',
        code('// <editor-fold desc="Getters">', 'int getX() { return x; }', '// </editor-fold>'),
        '// e.g. foo(bar)\nrun();',
        '// --------------------------------\nrun();',
        '// (a + b) / 2 is the midpoint\nrun();',
      ]);
    });

    it('does not report trailing comments on array initializer elements', () => {
      assertClean('java', [
        code('private static int[] systemColors = {', '    0xFF005C5C,  // desktop = new Color(0,92,92);', '    0xFF000080,  // activeCaption = new Color(0,0,128);', '};'),
        code('int[] table = {', '    0, // return = 177 (0xb1)', '};'),
      ]);
      assert.equal(check('value = newInternal; // firstChild = newInternal;', 'java').length, 1);
    });
  });

  describe('Lua', () => {
    it('reports a commented-out block that ends with end', () => {
      const src = code(
        'local function update(dt)',
        '  -- if player.health <= 0 then',
        '  --   respawn(player)',
        '  -- end',
        '  move(player, dt)',
        'end',
      );
      const issues = assertFixed(src, 'lua', code('local function update(dt)', '  move(player, dt)', 'end'));
      assert.equal(issues[0].message, linesMessage(3));
    });

    it('reports a commented-out function in a long comment', () => {
      const src = code('--[[', 'function oldUpdate(dt)', '  player.x = player.x + dt', 'end', ']]', 'return M');
      assertFixed(src, 'lua', 'return M');
    });

    it('does not report LuaDoc, tool comments and prose', () => {
      assertClean('lua', [
        '-- Returns the player or nil.\nrun()',
        '-- TODO: return early when the cache is warm\nrun()',
        '-- luacheck: ignore 212\nrun()',
        '---@param dt number\nlocal function f(dt) end',
        '-- If the list is empty we bail out.\nrun()',
        '-- Note: values are cached\nrun()',
        '-- e.g. update(dt)\nrun()',
        '----------------------------------\nrun()',
        '-- (a + b) / 2 is the midpoint\nrun()',
        '-- See: https://www.lua.org/manual/5.4/\nrun()',
        '--[[ Module for player movement. ]]\nrun()',
        '-- end of movement section\nrun()',
        '-- local helpers\nlocal function a() end',
      ]);
    });
  });

  describe('CSS / SCSS / Less', () => {
    it('reports commented-out declarations', () => {
      const src = code('.button {', '  color: red;', '  /* padding: 4px 8px; */', '  /* border: 1px solid #ccc; */', '}');
      const issues = assertFixed(src, 'css', code('.button {', '  color: red;', '}'));
      assert.deepEqual(lines(issues), [3, 4]);
    });

    it('reports a commented-out rule', () => {
      const src = code('/*', '.legacy {', '  display: none;', '}', '*/', '.new { display: block; }');
      assertFixed(src, 'css', '.new { display: block; }');
    });

    it('reports a commented-out SCSS variable', () => {
      assertFixed(code('$gap: 8px;', '// $old: 4px;', '.a { margin: $gap; }'), 'scss', code('$gap: 8px;', '.a { margin: $gap; }'));
    });

    it('reports single-line rules and declaration lists', () => {
      const src = code('/* width: 100%; height: auto; */', '/* .old { color: red; } */', '.a {}');
      assertFixed(src, 'css', '.a {}');
      assertClean('css', ['/* margin: 0 auto; padding: the same; */\n.a {}', '/* Use .btn { color: red } for buttons */\n.a {}']);
    });

    it('keeps the values on both sides of a removed comment apart', () => {
      assertFixed('.a { margin: 1px/* color: red; */2px; }', 'css', '.a { margin: 1px 2px; }');
      assertFixed('.a { color: red; /* margin: 0; */ padding: 0; }', 'css', '.a { color: red; padding: 0; }');
    });

    it('keeps a compound selector compound when a comment inside it is removed', () => {
      // A space would turn `.a.b` into the descendant selector `.a .b`.
      for (const languageId of ['css', 'scss', 'less']) {
        assertFixed('.a/* display: none; */.b { color: red; }', languageId, '.a.b { color: red; }');
        assertFixed('a:hover/* color: red; */.active { color: blue; }', languageId, 'a:hover.active { color: blue; }');
        assertFixed('.a/* margin: 0; */>.c { color: blue; }', languageId, '.a>.c { color: blue; }');
        assertFixed('.x { margin: 1px/* padding: 0; */2px; }', languageId, '.x { margin: 1px 2px; }');
      }
    });

    it('reports a commented-out Less mixin call', () => {
      assertFixed(code('.a {', '  // .rounded(4px);', '  color: red;', '}'), 'less', code('.a {', '  color: red;', '}'));
    });

    it('does not report section titles, tool comments and prose', () => {
      assertClean('css', [
        '/* Layout */\n.a {}',
        '/* ========== Buttons ========== */\n.a {}',
        '/* stylelint-disable-next-line color-no-hex */\n.a { color: #fff; }',
        '/* Primary brand colour, see the design tokens. */\n.a {}',
        '/* TODO: use a variable for this */\n.a {}',
        '/*! normalize.css v8.0.1 | MIT License */\n.a {}',
        '.a {\n  /* 1. Correct the line height in all browsers. */\n  line-height: 1.15;\n}',
        '/* Note: values are cached */\n.a {}',
        '/* e.g. color: red; */\n.a {}',
        '/* Fallback for older browsers: */\n.a {}',
        '/* (a + b) / 2 is the midpoint */\n.a {}',
        '/* margin and padding are reset here */\n.a {}',
      ]);
      assertClean('scss', ['// Variables\n$a: 1px;', '// @include respond-to(mobile) is defined in _mixins\n.a {}', '// ---------\n.a {}']);
    });
  });

  describe('HTML', () => {
    it('reports commented-out markup on one line', () => {
      const src = code('<ul>', '  <li>Home</li>', '  <!-- <li><a href="/old">Old page</a></li> -->', '</ul>');
      assertFixed(src, 'html', code('<ul>', '  <li>Home</li>', '</ul>'));
    });

    it('reports a commented-out element spanning lines', () => {
      const src = code('<body>', '<!--', '<div class="banner">', '  <p>Sale ends soon</p>', '</div>', '-->', '<main></main>', '</body>');
      const issues = assertFixed(src, 'html', code('<body>', '<main></main>', '</body>'));
      assert.equal(issues[0].message, linesMessage(3));
    });

    it('does not report section markers, conditionals and build markers', () => {
      assertClean('html', [
        '<!-- Navigation -->\n<nav></nav>',
        '<!--[if lt IE 9]><script src="html5shiv.js"></script><![endif]-->\n<p></p>',
        '<!-- build:js scripts/app.js -->\n<script src="a.js"></script>\n<!-- endbuild -->',
        '<!-- ko if: visible -->\n<p></p>\n<!-- /ko -->',
        '<!-- TODO: add the footer -->\n<p></p>',
        '<!-- End of header -->\n<p></p>',
        '<!-- Google Tag Manager (noscript) -->\n<p></p>',
        '<!-- Note: values are cached -->\n<p></p>',
        '<!--#include virtual="/footer.html" -->\n<p></p>',
        '<!-- ======================= -->\n<p></p>',
        '<!-- e.g. <div class="x"></div> -->\n<p></p>',
        '<!-- If the list is empty we bail out. -->\n<p></p>',
      ]);
    });

    it('leaves comments inside elements that show their content as written alone', () => {
      assertClean('html', [
        code('<textarea name="t">', '<!-- <div class="a">x</div> -->', '</textarea>'),
        code('<PRE>', '<!-- <span>y</span> -->', '</PRE>'),
      ]);
      assert.deepEqual(lines(check(code('<pre></pre>', '<!-- <span>y</span> -->', '<p></p>'), 'html')), [2]);
      const quoted = code('<script>', 'var tag = "<pre>";', '</script>', '<!-- <div class="old">x</div> -->', '<p></p>');
      assert.deepEqual(lines(check(quoted, 'html')), [4]);
    });
  });

  describe('comments sharing a line with the commented-out code', () => {
    it('keeps the end of a Javadoc and removes only the line comment after it', () => {
      const src = code('class A {', '    /**', '     * Doc.', '     */ // int y = compute(a, b);', '    void f() {}', '}');
      assertFixed(src, 'java', code('class A {', '    /**', '     * Doc.', '     */', '    void f() {}', '}'));
    });

    it('still deletes the other lines of a run whose first line is shared', () => {
      const src = code('class A {', '    /**', '     * Doc.', '     */ // int y = compute(a, b);', '    // int z = y + 1;', '    void f() {}', '}');
      assertFixed(src, 'java', code('class A {', '    /**', '     * Doc.', '     */', '    void f() {}', '}'));
    });

    it('keeps directives, type annotations and notes before the commented-out code', () => {
      assertFixed(code('/* eslint-disable no-console */ // console.log(x);', 'console.info(1);'), 'javascript', code('/* eslint-disable no-console */', 'console.info(1);'));
      assertFixed(
        code("/** @type {import('../types').Rule.RuleModule} */  // if (x) { return null; }", 'module.exports = { meta: {} };'),
        'javascript',
        code("/** @type {import('../types').Rule.RuleModule} */", 'module.exports = { meta: {} };'),
      );
      assertFixed(code('/* keep this note */ // const y = getValue(a, b);', 'module.exports = 1;'), 'javascript', code('/* keep this note */', 'module.exports = 1;'));
    });

    it('keeps the end of a Lua long comment', () => {
      const src = code('local function f(x)', '  --[[ keep', '  this note ]] -- print(x)', '  return x', 'end');
      assertFixed(src, 'lua', code('local function f(x)', '  --[[ keep', '  this note ]]', '  return x', 'end'));
    });

    it('removes only the commented-out markup next to another HTML comment', () => {
      assertFixed(
        code('<body>', '<!-- keep', '   this note --> <!-- <div>old</div> -->', '<p>x</p>', '</body>'),
        'html',
        code('<body>', '<!-- keep', '   this note -->', '<p>x</p>', '</body>'),
      );
      assertFixed(
        code('<body>', '<!-- <div>old</div> --> <!-- keep', '   this note -->', '<p>x</p>', '</body>'),
        'html',
        code('<body>', '<!-- keep', '   this note -->', '<p>x</p>', '</body>'),
      );
    });

    it('removes only the commented-out declaration next to another CSS comment', () => {
      assertFixed(code('.a {', '  /* keep', '     note */ /* color: red; */', '  margin: 0;', '}'), 'css', code('.a {', '  /* keep', '     note */', '  margin: 0;', '}'));
      assertFixed(code('.a {', '  /* color: red; */ /* keep', '     note */', '  margin: 0;', '}'), 'css', code('.a {', '  /* keep', '     note */', '  margin: 0;', '}'));
    });

    it('still deletes whole lines that hold only the commented-out code', () => {
      assertFixed(code('/* keep */', '// save(a);', 'run();'), 'javascript', code('/* keep */', 'run();'));
      assertFixed(code('<!-- keep -->', '<!-- <div>old</div> -->', '<p>x</p>'), 'html', code('<!-- keep -->', '<p>x</p>'));
    });
  });

  describe('engine integration', () => {
    const src = code('function save(user) {', "  // console.log('saving', user);", '  db.put(user);', '}');

    it('handles CRLF line endings', () => {
      const crlf = code(
        'export function total(items) {',
        '  return 0;',
        '}',
        '',
        '// function legacyTotal(items) {',
        '//   return items.length;',
        '// }',
        '',
        'export const VERSION = 2;',
      ).replace(/\n/g, '\r\n');
      const issues = assertFixed(crlf, 'javascript', ['export function total(items) {', '  return 0;', '}', '', 'export const VERSION = 2;'].join('\r\n'));
      assert.equal(issues[0].message, linesMessage(3));
    });

    it('honours slop-guard-ignore-next-line', () => {
      const suppressed = code('// slop-guard-ignore-next-line commented-out-code', "// console.log('saving', user);", 'db.put(user);');
      assert.deepEqual(check(suppressed, 'javascript'), []);
      const otherRule = code('// slop-guard-ignore-next-line debug-statement', "// console.log('saving', user);", 'db.put(user);');
      assert.deepEqual(lines(check(otherRule, 'javascript')), [2]);
    });

    it('respects severity settings and git line ranges', () => {
      assert.deepEqual(check(src, 'javascript', { severities: { 'commented-out-code': 'off' } }), []);
      assert.equal(check(src, 'javascript', { severities: { 'commented-out-code': 'error' } })[0].severity, 'error');
      assert.deepEqual(check(src, 'javascript', { lineRanges: [{ start: 2, end: 3 }] }), []);
      assert.equal(check(src, 'javascript', { lineRanges: [{ start: 1, end: 1 }] }).length, 1);
    });

    it('never throws on malformed input', () => {
      const inputs = [
        '// const s = "unterminated;\n/* never closed',
        '\t//\tconst\tx\t=\t1;\r\n\t//\tfoo(x);',
        '// const ż = "źdźbło";\n// zróbCoś(ż);\n',
        '<!-- <div',
        '/*/',
        '//',
        '--[==[ unterminated',
        `// ${'('.repeat(500)}`,
        `// ${'a = '.repeat(150)}1;`,
      ];
      for (const input of inputs) {
        for (const languageId of ['javascript', 'typescriptreact', 'python', 'csharp', 'java', 'lua', 'css', 'scss', 'html']) {
          const result = scan(sourceFile(input, languageId), defaultOptions(), [commentedOutCodeRule]);
          assert.deepEqual(result.errors, [], `rule threw on ${languageId} input ${JSON.stringify(input)}`);
        }
      }
    });
  });

  describe('performance', () => {
    const SIZE = 512 * 1024;

    function assertFast(unit: string, languageId: string, head = '', tail = ''): void {
      const src = head + unit.repeat(Math.floor(SIZE / unit.length)) + tail;
      const started = Date.now();
      check(src, languageId);
      assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
    }

    it('scans a minified line full of code-like comments quickly', () => {
      assertFast('a=b;/* c = d; */', 'javascript');
    });

    it('scans thousands of comments inside one huge call or list quickly', () => {
      assertFast('// a = b;\nx,\n', 'javascript', 'f(\n', ')\n');
      assertFast('    # x = f(y)\n    1,\n', 'python', 'a = [\n', ']\n');
    });

    it('scans thousands of pre elements quickly', () => {
      assertFast('<pre>\n<!-- <b>x</b> -->\n</pre>\n', 'html');
    });

    /** Generous bound: these inputs took seconds to minutes while group analysis was quadratic. */
    const BOUND_MS = 1500;

    function timedCheck(src: string, languageId: string): Issue[] {
      const started = Date.now();
      const issues = check(src, languageId);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < BOUND_MS, `took ${elapsed} ms for ${src.length} chars of ${languageId}`);
      return issues;
    }

    it('scans one 50 000-line group of prose or unclassifiable lines in linear time', () => {
      assert.deepEqual(timedCheck(`${'// x\n'.repeat(50000)}console.log(1);\n`, 'javascript'), []);
      assert.deepEqual(timedCheck(`${'# hello world\n'.repeat(50000)}x = 1\n`, 'python'), []);
      // Only weak lines (`x = 1`) and only placeholder names (`foo`) are not reported, but must still be fast.
      assert.deepEqual(timedCheck(`${'# x = 1\n'.repeat(50000)}y = 2\n`, 'python'), []);
      assert.deepEqual(timedCheck(`${'// foo(1);\n'.repeat(50000)}console.log(1);\n`, 'javascript'), []);
    });

    it('reports and deletes a 50 000-line run of commented-out code quickly', () => {
      const cases: Array<[string, string, string]> = [
        ['// save(1);\n', 'run();\n', 'javascript'],
        ['// foo(1);\n', 'foo(2);\n', 'javascript'],
        ['# print(x)\n', 'x = 1\n', 'python'],
        ['-- local a = 1\n', 'print(1)\n', 'lua'],
      ];
      for (const [unit, live, languageId] of cases) {
        const src = unit.repeat(50000) + live;
        const issues = timedCheck(src, languageId);
        assert.deepEqual(
          issues.map((i) => [i.message, i.fix?.safety]),
          [[linesMessage(50000), 'safe']],
          languageId,
        );
        assert.equal(fixAll(src, issues), live);
      }
    });

    it('reports and removes a 512 KB block comment of code quickly', () => {
      const unit = 'const a = save(1);\n';
      const count = Math.floor(SIZE / unit.length);
      const src = `/*\n${unit.repeat(count)}*/\nrun();\n`;
      const issues = timedCheck(src, 'javascript');
      assert.deepEqual(
        issues.map((i) => i.message),
        [linesMessage(count)],
      );
      assert.equal(fixAll(src, issues), 'run();\n');
    });

    it('analyses a group with thousands of separate runs in linear time', () => {
      const lineRuns = `${'// The value.\n// save(1);\n'.repeat(25000)}run();\n`;
      const lineIssues = timedCheck(lineRuns, 'javascript');
      assert.equal(lineIssues.length, 25000);
      assert.equal(fixAll(lineRuns, lineIssues), `${'// The value.\n'.repeat(25000)}run();\n`);

      const blockRuns = `/*\n${'The value.\nconst a = save(1);\n'.repeat(15000)}*/\nrun();\n`;
      const blockIssues = timedCheck(blockRuns, 'javascript');
      assert.equal(blockIssues.length, 15000);
      assert.ok(blockIssues.every((i) => i.fix === undefined));

      assert.deepEqual(timedCheck(`${'// save(1);\n// x\n// x\n'.repeat(17000)}run();\n`, 'javascript'), []);
      timedCheck(`<!--\n${'<div class="a">\nHello there friend.\nAnother line of prose.\n</div>\n'.repeat(8000)}-->\n<p></p>\n`, 'html');
    });
  });

  describe('markup text between tags', () => {
    it('turns only the first prose line after a tag into element text', () => {
      // Pinned when the pass was made linear: a line turned into text ends the markup stretch above it,
      // so a second prose line stays prose and splits the run.
      const one = code('<!--', '<div class="banner">', 'Sale ends soon', '</div>', '-->', '<main></main>');
      assert.deepEqual(
        check(one, 'html').map((i) => [i.range.start.line + 1, i.message, i.fix?.safety]),
        [[1, linesMessage(3), 'safe']],
      );
      const two = code('<!--', '<div class="banner">', 'Sale ends soon', 'Prices may vary', '</div>', '-->', '<main></main>');
      assert.deepEqual(
        check(two, 'html').map((i) => [i.range.start.line + 1, i.message, i.fix]),
        [[2, MESSAGE, undefined]],
      );
    });
  });
});
