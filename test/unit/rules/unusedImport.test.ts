import * as assert from 'node:assert/strict';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { Issue, ScanOptions } from '../../../src/core/types';
import { unusedImportRule } from '../../../src/rules/unusedImport';
import { code, fixAll, run, sourceFile } from '../helpers';

function check(src: string, languageId: string, options: Partial<ScanOptions> = {}): Issue[] {
  return run(unusedImportRule, src, languageId, options);
}

function checkFile(src: string, languageId: string, fileName: string): Issue[] {
  return scan(sourceFile(src, languageId, fileName), defaultOptions(), [unusedImportRule]).issues;
}

function names(issues: readonly Issue[]): string[] {
  return issues.map((i) => i.key ?? '');
}

/** Asserts which names are reported and what the file looks like after applying every fix. */
function expectFixed(src: string, languageId: string, unused: string[], expected: string): Issue[] {
  const issues = check(src, languageId);
  assert.deepEqual(names(issues), unused);
  assert.equal(fixAll(src, issues), expected);
  return issues;
}

function expectClean(cases: ReadonlyArray<[string, string]>, languageId: string): void {
  for (const [title, src] of cases) {
    it(`does not flag: ${title}`, () => {
      assert.deepEqual(names(check(src, languageId)), []);
    });
  }
}

describe('unused-import rule', () => {
  describe('TypeScript / JavaScript', () => {
    it('flags an unused default import over the whole statement and deletes its line', () => {
      const src = code("import a from 'a';", "import b from 'b';", '', 'b();');
      const issues = expectFixed(src, 'typescript', ['a'], code("import b from 'b';", '', 'b();'));
      assert.equal(issues[0].message, 'Unused import "a"');
      assert.equal(issues[0].snippet, "import a from 'a';");
      assert.equal(issues[0].fix?.safety, 'safe');
      assert.equal(issues[0].fix?.title, 'Remove unused import "a"');
    });

    it('removes one of three named specifiers on a single line', () => {
      const tail = ['use(a, b, c);'];
      const first = code('import { a, b, c } from "./m";', 'use(b, c);');
      const middle = code('import { a, b, c } from "./m";', 'use(a, c);');
      const last = code('import { a, b, c } from "./m";', 'use(a, b);');
      expectFixed(first, 'typescript', ['a'], code('import { b, c } from "./m";', 'use(b, c);'));
      expectFixed(middle, 'typescript', ['b'], code('import { a, c } from "./m";', 'use(a, c);'));
      const issues = expectFixed(last, 'typescript', ['c'], code('import { a, b } from "./m";', 'use(a, b);'));
      assert.equal(issues[0].snippet, 'c');
      assert.deepEqual(check(code('import { a, b, c } from "./m";', ...tail), 'typescript'), []);
    });

    it('drops the lines of unused specifiers in a multi-line list with a trailing comma', () => {
      const src = code('import {', '  alpha,', '  beta,', '  gamma,', "} from './m';", 'alpha(gamma);');
      expectFixed(src, 'typescript', ['beta'], code('import {', '  alpha,', '  gamma,', "} from './m';", 'alpha(gamma);'));
    });

    it('keeps the no-trailing-comma style when the last specifier of a multi-line list goes', () => {
      const src = code('import {', '  alpha,', '  beta', "} from './m';", 'alpha();');
      expectFixed(src, 'typescript', ['beta'], code('import {', '  alpha', "} from './m';", 'alpha();'));
    });

    it('drops the first specifier line and rewrites a multi-line default + named import', () => {
      expectFixed(code('import {', '  a,', '  b', "} from 'x';", 'b();'), 'typescript', ['a'], code('import {', '  b', "} from 'x';", 'b();'));
      const src = code('import D, {', '  a,', '  b,', "} from 'x';", 'b();');
      expectFixed(src, 'typescript', ['D', 'a'], code('import {', '  b,', "} from 'x';", 'b();'));
    });

    it('removes a specifier line together with its trailing comment', () => {
      const src = code('import {', '  a, // primary', '  b, // legacy', "} from 'x';", 'a();');
      expectFixed(src, 'typescript', ['b'], code('import {', '  a, // primary', "} from 'x';", 'a();'));
    });

    it('removes the whole statement when every named specifier is unused, with identical edits', () => {
      const src = code("import { a, b } from './m';", "import { c } from './n';", 'c();');
      const issues = expectFixed(src, 'typescript', ['a', 'b'], code("import { c } from './n';", 'c();'));
      assert.deepEqual(issues[0].fix?.edits, issues[1].fix?.edits);
      assert.equal(issues[0].fix?.title, 'Remove 2 unused imports');
    });

    it('removes an unused namespace import', () => {
      const src = code("import * as path from 'path';", 'export const x = 1;');
      expectFixed(src, 'typescript', ['path'], 'export const x = 1;');
    });

    it('handles type-only imports and inline type modifiers', () => {
      expectFixed(code("import type { Props } from './types';", 'export const y = 2;'), 'typescript', ['Props'], 'export const y = 2;');
      expectFixed(
        code("import type { A, B } from './t';", 'let v: B;'),
        'typescript',
        ['A'],
        code("import type { B } from './t';", 'let v: B;'),
      );
      expectFixed(
        code("import { type A, B } from './t';", 'let v: A;'),
        'typescript',
        ['B'],
        code("import { type A } from './t';", 'let v: A;'),
      );
    });

    it('rewrites default + named imports', () => {
      expectFixed(code('import D, { a } from "x";', 'a();'), 'javascript', ['D'], code('import { a } from "x";', 'a();'));
      expectFixed(code('import D, { a } from "x";', 'D();'), 'javascript', ['a'], code('import D from "x";', 'D();'));
      expectFixed(code('import D, { a, b } from "x";', 'b();'), 'javascript', ['D', 'a'], code('import { b } from "x";', 'b();'));
      expectFixed(code('import D, { a } from "x";', 'go();'), 'javascript', ['D', 'a'], 'go();');
    });

    it('keeps inline type modifiers when rewriting default + named imports', () => {
      expectFixed(code("import X, { type Y } from 'm';", 'let v: Y;'), 'typescript', ['X'], code("import { type Y } from 'm';", 'let v: Y;'));
      expectFixed(code("import X, { type Y } from 'm';", 'X();'), 'typescript', ['Y'], code("import X from 'm';", 'X();'));
      const multiline = code("import X, {", '  type Y,', '  Z,', "} from 'm';", 'let v: Y;');
      expectFixed(multiline, 'typescript', ['X', 'Z'], code("import {", '  type Y,', "} from 'm';", 'let v: Y;'));
    });

    it('rewrites default + namespace imports', () => {
      expectFixed(code("import D, * as ns from 'x';", 'ns.f();'), 'javascript', ['D'], code("import * as ns from 'x';", 'ns.f();'));
      expectFixed(code("import D, * as ns from 'x';", 'D();'), 'javascript', ['ns'], code("import D from 'x';", 'D();'));
    });

    it('handles CommonJS require, including partially unused destructuring (review)', () => {
      const whole = code("const fs = require('fs');", "const path = require('path');", 'path.join();');
      const issues = expectFixed(whole, 'javascript', ['fs'], code("const path = require('path');", 'path.join();'));
      assert.equal(issues[0].fix?.safety, 'review');
      assert.equal(fixAll(whole, issues, true), whole);
      const partial = code("const { readFile, writeFile: write, stat } = require('fs');", 'readFile(); stat();');
      const partialIssues = expectFixed(partial, 'javascript', ['write'], code("const { readFile, stat } = require('fs');", 'readFile(); stat();'));
      assert.equal(partialIssues[0].fix?.safety, 'review');
    });

    it('offers only a review fix for top-level CommonJS requires, whose removal stops the module from running', () => {
      const forms = [
        "const g = require('g');",
        "let g = require('./register-globals');",
        "var g = require('core-js/stable')",
        "const { a } = require('./patch-promise');",
        "const { a, b: g } = require('x');",
      ];
      for (const form of forms) {
        const src = code(form, 'run();');
        const issues = check(src, 'javascript');
        assert.ok(issues.length > 0, form);
        assert.deepEqual(issues.map((i) => i.fix?.safety), issues.map(() => 'review'), form);
        assert.equal(fixAll(src, issues, true), src, form);
        assert.equal(fixAll(src, issues), 'run();', form);
      }
      const ts = code("const g = require('g');", 'export {};');
      assert.equal(check(ts, 'typescript')[0].fix?.safety, 'review');
    });

    it('keeps ES imports and TypeScript import-equals safe to remove', () => {
      assert.equal(check(code("import g from 'g';", 'run();'), 'javascript')[0].fix?.safety, 'safe');
      assert.equal(check(code("import { a } from 'x';", 'run();'), 'typescript')[0].fix?.safety, 'safe');
      assert.equal(check(code("import g = require('g');", 'export {};'), 'typescript')[0].fix?.safety, 'safe');
    });

    it('does not delete an import that a next-line directive targets or carries', () => {
      const above = code('// @ts-expect-error -- untyped module', "import legacy from 'legacy-lib';", 'export const x = 1;');
      const issues = check(above, 'typescript');
      assert.deepEqual(names(issues), ['legacy']);
      assert.equal(issues[0].fix, undefined);
      const commentBetween = code('// @ts-ignore', '// no types published', "import legacy from 'legacy-lib';", 'export const x = 1;');
      assert.equal(check(commentBetween, 'typescript')[0].fix, undefined);
      const trailing = code("import legacy from 'legacy-lib'; // @ts-ignore", 'export const x: number = "a";');
      assert.equal(check(trailing, 'typescript')[0].fix, undefined);
      const biome = code('// biome-ignore lint/style/noDefaultExport: legacy', "import legacy from 'legacy-lib';", 'export const x = 1;');
      assert.equal(check(biome, 'typescript')[0].fix, undefined);
      const partial = code('// @ts-expect-error -- untyped module', "import { a, b } from 'legacy-lib';", 'a();');
      // The removed name may be the very error @ts-expect-error covers (TS2578 once it is gone).
      const partialIssues = check(partial, 'typescript');
      assert.deepEqual(names(partialIssues), ['b']);
      assert.equal(partialIssues[0].fix, undefined);
      const silent = code('// @ts-ignore -- untyped module', "import { a, b } from 'legacy-lib';", 'a();');
      expectFixed(silent, 'typescript', ['b'], code('// @ts-ignore -- untyped module', "import { a } from 'legacy-lib';", 'a();'));
      const unrelated = code('// @ts-expect-error -- intentional', 'takesNumber("a");', "import legacy from 'legacy-lib';", 'export const x = 1;');
      expectFixed(unrelated, 'typescript', ['legacy'], code('// @ts-expect-error -- intentional', 'takesNumber("a");', 'export const x = 1;'));
    });

    it('handles TypeScript import-equals and import attributes', () => {
      expectFixed(code("import fs = require('fs');", 'export {};'), 'typescript', ['fs'], 'export {};');
      expectFixed(code("import data from './d.json' with { type: 'json' };", 'export {};'), 'typescript', ['data'], 'export {};');
    });

    it('offers only a review fix for requires nested in functions', () => {
      const src = code('function setup() {', "  const hooks = require('./register-hooks');", '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(names(issues), ['hooks']);
      assert.equal(issues[0].fix?.safety, 'review');
      assert.equal(fixAll(src, issues), code('function setup() {', '}'));
    });

    it('does not flag a React binding from require or import-equals in JSX-capable files', () => {
      const jsx = 'module.exports = () => <div />;';
      assert.deepEqual(check(code("const React = require('react');", jsx), 'javascriptreact'), []);
      assert.deepEqual(check(code("var React = require('react');", jsx), 'javascript'), []);
      assert.deepEqual(check(code("import React = require('react');", 'export const A = () => <div />;'), 'typescriptreact'), []);
      assert.deepEqual(names(check(code("const React = require('react');", 'export const x = 1;'), 'typescript')), ['React']);
    });

    it('keeps the imports that make a module-augmentation file a module', () => {
      const augmentation = code("import { Plugin } from 'vue';", "declare module 'vue' {", '  export interface Extra { $http: string }', '}');
      assert.deepEqual(check(augmentation, 'typescript'), []);
      const global = code("import type { Router } from './router';", 'declare global {', '  interface Window { appVersion: string }', '}');
      assert.deepEqual(check(global, 'typescript'), []);
      assert.deepEqual(names(check(code(augmentation, 'export const version = 1;'), 'typescript')), ['Plugin']);
      assert.deepEqual(names(check(code("import { Plugin } from 'vue';", 'declare module Legacy {', '  const x: number;', '}'), 'typescript')), ['Plugin']);
    });

    it('honours eslint-disable comments that switch off unused-variable checks for the rest of the file', () => {
      const tail = ['', 'export const x = 1;', "import { a } from './a';"];
      assert.deepEqual(check(code('/* eslint-disable @typescript-eslint/no-unused-vars */', ...tail), 'typescript'), []);
      assert.deepEqual(check(code('/* eslint-disable */', ...tail), 'typescript'), []);
      assert.deepEqual(check(code('/* eslint-disable -- generated file */', ...tail), 'typescript'), []);
      assert.deepEqual(names(check(code('/* eslint-disable no-console */', ...tail), 'typescript')), ['a']);
      assert.deepEqual(names(check(code('const y = 1; // eslint-disable-line no-unused-vars', ...tail), 'typescript')), ['a']);
      const before = code("import { b } from './b';", '', '/* eslint-disable no-unused-vars */', 'export const y = 2;');
      assert.deepEqual(names(check(before, 'typescript')), ['b']);
    });

    it('skips generated files but not files that merely mention generated output', () => {
      assert.deepEqual(check(code('// Code generated by protoc-gen-ts. DO NOT EDIT.', "import { a } from './a';", 'export const x = 1;'), 'typescript'), []);
      assert.deepEqual(check(code('/** @generated */', "import { a } from './a';", 'export const x = 1;'), 'typescript'), []);
      const license = code('// Licensed under the Apache License; covers generated documentation.', "import { a } from './a';", 'export const x = 1;');
      assert.deepEqual(names(check(license, 'typescript')), ['a']);
    });

    it('flags an unused h import outside JSX-capable files', () => {
      assert.deepEqual(names(check(code("import { h } from 'preact';", 'export const x = 1;'), 'typescript')), ['h']);
    });

    it('handles semicolon-less files', () => {
      const src = code("import a from 'a'", "import { b, c } from 'b'", 'c()');
      expectFixed(src, 'javascript', ['a', 'b'], code("import { c } from 'b'", 'c()'));
    });

    it('reports but does not fix a statement that shares its line with other code', () => {
      const issues = check(code("import a from 'a'; import b from 'b';", 'b();'), 'typescript');
      assert.deepEqual(names(issues), ['a']);
      assert.equal(issues[0].fix, undefined);
    });

    it('reports but does not fix a require that is the body of a brace-less if', () => {
      const issues = check(code('if (debug)', "  var dbg = require('debug');", 'run();'), 'javascript');
      assert.deepEqual(names(issues), ['dbg']);
      assert.equal(issues[0].fix, undefined);
    });

    it('does not fix an inline removal that would delete a comment', () => {
      const issues = check(code("import { a, /* legacy */ b } from 'x';", 'a();'), 'typescript');
      assert.deepEqual(names(issues), ['b']);
      assert.equal(issues[0].fix, undefined);
    });

    it('preserves CRLF line endings', () => {
      const inline = 'import { a, b } from "x";\r\nimport c from "c";\r\na();\r\n';
      expectFixed(inline, 'typescript', ['b', 'c'], 'import { a } from "x";\r\na();\r\n');
      const multiline = 'import {\r\n  a,\r\n  b,\r\n} from "x";\r\na();\r\n';
      expectFixed(multiline, 'typescript', ['b'], 'import {\r\n  a,\r\n} from "x";\r\na();\r\n');
    });

    it('honours slop-guard-ignore-next-line', () => {
      const src = code('// slop-guard-ignore-next-line unused-import', "import a from 'a';", "import b from 'b';");
      assert.deepEqual(names(check(src, 'typescript')), ['b']);
    });

    it('applies unusedIgnorePattern and survives an invalid pattern', () => {
      const src = code("import _ from 'lodash';", "import unusedHelper from './h';", "import other from './o';");
      assert.deepEqual(names(check(src, 'typescript')), ['unusedHelper', 'other']);
      assert.deepEqual(names(check(src, 'typescript', { unusedIgnorePattern: '^unused' })), ['_', 'other']);
      assert.deepEqual(names(check(src, 'typescript', { unusedIgnorePattern: '(' })), ['_', 'unusedHelper', 'other']);
      assert.deepEqual(names(check(src, 'typescript', { unusedIgnorePattern: '' })), ['_', 'unusedHelper', 'other']);
    });

    it('skips declaration files and HTML script regions', () => {
      assert.deepEqual(checkFile(code("import { A } from './a';", 'export declare const x: number;'), 'typescript', 'types.d.ts'), []);
      const html = code('<script type="module">', "import a from './a.js';", '</script>');
      assert.deepEqual(check(html, 'html'), []);
    });

    it('never throws on malformed or unusual input', () => {
      for (const src of ['', 'import', 'import {', 'import { a, b', "import a from 'unterminated", 'const { a', 'import * as', '\uFEFF']) {
        assert.doesNotThrow(() => check(src, 'typescript'));
      }
      assert.deepEqual(names(check(code("import { café, naïve } from './x';", 'café();'), 'typescript')), ['naïve']);
      assert.deepEqual(check(code("import { नमस्ते } from './x';", 'नमस्ते();'), 'typescript'), []);
      expectFixed(code("\timport {\ta,\tb } from 'x';", '\ta();'), 'javascript', ['b'], code("\timport {\ta } from 'x';", '\ta();'));
    });

    it('stays fast on large files', () => {
      const rows: string[] = [];
      for (let i = 0; i < 500; i++) {
        rows.push(`import { name${i}, other${i} } from './module${i}';`);
      }
      for (let i = 0; i < 5000; i++) {
        rows.push(`export const value${i} = name${i % 500}(${i});`);
      }
      const started = Date.now();
      const issues = check(code(...rows), 'typescript');
      assert.equal(issues.length, 500);
      assert.ok(Date.now() - started < 3000);
    });

    describe('negatives', () => {
      expectClean(
        [
          ['names used only in type positions', code("import { Foo } from './foo';", 'let x: Foo | undefined;', 'export function f(a: Array<Foo>): void {}')],
          ['decorators', code("import { Injectable } from '@angular/core';", '@Injectable()', 'export class S {}')],
          ['re-exports', code("import { a } from './a';", "import b from './b';", 'export { a };', 'export default b;')],
          ['usage inside template literal expressions', code("import { name } from './n';", 'const s = `hello ${name}`;')],
          ['shorthand properties', code("import { foo } from './f';", 'export const o = { foo };')],
          ['JSDoc {@link} references', code("import { Service } from './s';", '/** Uses {@link Service} under the hood. */', 'export function f() {}')],
          ['JSDoc @type references', code("import { Config } from './c';", '/** @type {Config} */', 'let cfg;')],
          ['side-effect imports', code("import './polyfills';", "import 'reflect-metadata';")],
          ['export-from statements', code("export { a } from './a';", "export * from './b';", "export * as ns from './c';")],
          ['dynamic import and import.meta', code("const m = await import('./m');", 'console.log(import.meta.url, m);')],
          ['import-like text in comments and strings', code("// import foo from 'foo';", 'const s = "import bar from \'bar\'";', "/* import baz from 'baz' */")],
          ['names matching the default ignore pattern', code("import _ from 'lodash';", "import { _internal } from './x';")],
          ['imports marked with eslint-disable', code('// eslint-disable-next-line @typescript-eslint/no-unused-vars', "import { a } from './a';")],
          ['imports annotated as kept for side effects', code("import { b } from './b'; // keep: registers custom elements")],
          ['names that appear in strings', code("import { handler } from './h';", "export const route = { name: 'handler' };")],
          ['export assignment of an import-equals', code("import fs = require('fs');", 'export = fs;')],
          ['used CommonJS destructuring', code("const { join } = require('path');", 'module.exports = join;')],
          [
            'CommonJS shapes that are not plain imports',
            code("const x = require('x').default;", "const y = require('y')(opts);", "const { a = 1 } = require('z');", "const { ...rest } = require('w');", 'const v = require(name);'),
          ],
          ['a require continued on the next line', code("const x = require('x')", '  .default;')],
          ['`type` used as a default import name', code("import type from './type';", 'type();')],
          ['module augmentation', code("import { Foo } from 'lib';", "declare module 'lib' {", '  interface Foo { extra: string }', '}')],
        ],
        'typescript',
      );

      expectClean([['React in a plain .js file', code("import React from 'react';", 'export default function A() { return null; }')]], 'javascript');

      expectClean(
        [
          ['JSX usage', code("import { Button } from './ui';", 'export const App = () => <Button />;')],
          ['React default import in a .tsx file', code("import React from 'react';", 'export const A = () => <div />;')],
          ['the h factory configured through tsconfig jsxFactory', code("import { h, Fragment } from 'preact';", 'export const A = () => <div />;')],
          ['import statements inside JSX text', code('export const Doc = () => (', '  <pre>', '    import thing from "thing"', '  </pre>', ');')],
        ],
        'typescriptreact',
      );

      expectClean(
        [
          ['React namespace import in a .jsx file', code("import * as React from 'react';", 'export const A = () => <div />;')],
          ['the classic @jsx pragma factory', code('/** @jsx h */', "import { h, Fragment } from 'preact';", 'export const v = <div />;')],
        ],
        'javascriptreact',
      );
    });
  });

  describe('Python', () => {
    it('removes one name of a plain multi-module import', () => {
      expectFixed(code('import os, sys', 'print(os.getcwd())'), 'python', ['sys'], code('import os', 'print(os.getcwd())'));
      expectFixed(code('import os, sys', 'sys.exit()'), 'python', ['os'], code('import sys', 'sys.exit()'));
    });

    it('removes an unused plain import line', () => {
      const issues = expectFixed(code('import os', 'import json', '', 'json.dumps({})'), 'python', ['os'], code('import json', '', 'json.dumps({})'));
      assert.equal(issues[0].fix?.safety, 'safe');
    });

    it('binds the top package for dotted imports and the alias otherwise', () => {
      expectFixed(code('import os.path', 'import numpy as np', 'x = 1'), 'python', ['os', 'np'], 'x = 1');
    });

    it('removes one name of a from-import', () => {
      const src = code('from typing import List, Dict as D', 'x: List[int] = []');
      const issues = expectFixed(src, 'python', ['D'], code('from typing import List', 'x: List[int] = []'));
      assert.equal(issues[0].snippet, 'Dict as D');
    });

    it('drops the line of an unused name in a parenthesized multi-line from-import', () => {
      const src = code('from .models import (', '    User,', '    Group,', '    Permission,', ')', '', 'User.objects.all()', 'Permission.check()');
      const expected = code('from .models import (', '    User,', '    Permission,', ')', '', 'User.objects.all()', 'Permission.check()');
      expectFixed(src, 'python', ['Group'], expected);
      const noTrailingComma = code('from m import (', '    a,', '    b', ')', 'a()');
      expectFixed(noTrailingComma, 'python', ['b'], code('from m import (', '    a', ')', 'a()'));
    });

    it('rewrites parenthesized lists that do not put one name per line', () => {
      expectFixed(code('from x import (a, b)', 'a()'), 'python', ['b'], code('from x import (a)', 'a()'));
      expectFixed(code('from x import (a,', '               b)', 'b()'), 'python', ['a'], code('from x import (b)', 'b()'));
    });

    it('handles relative imports', () => {
      expectFixed(code('from . import views', 'from .. import utils as u', 'views.index()'), 'python', ['u'], code('from . import views', 'views.index()'));
    });

    it("replaces the only statement of a TYPE_CHECKING block with 'pass'", () => {
      const typing = code('from typing import TYPE_CHECKING', 'if TYPE_CHECKING:', '    from x import A', 'run()');
      const issues = expectFixed(typing, 'python', ['A'], code('from typing import TYPE_CHECKING', 'if TYPE_CHECKING:', '    pass', 'run()'));
      assert.equal(issues[0].fix?.safety, 'safe');
      const qualified = code('import typing', 'if typing.TYPE_CHECKING:', '    from x import A', 'typing.cast(int, 1)');
      assert.deepEqual(names(check(qualified, 'python')), ['A']);
      const runtimeBranch = code('from typing import TYPE_CHECKING', 'if TYPE_CHECKING:', '    from x import A', 'else:', '    from y import A');
      assert.deepEqual(names(check(runtimeBranch, 'python')), ['A']);
    });

    it('still flags a function-local import whose function is defined under a condition', () => {
      const src = code('import sys', 'if sys.platform == "win32":', '    def getch():', '        import msvcrt', '        return 1');
      const issues = check(src, 'python');
      assert.deepEqual(names(issues), ['msvcrt']);
      assert.equal(issues[0].fix?.safety, 'review');
    });

    it('still flags imports when a file-level noqa targets other codes', () => {
      assert.deepEqual(names(check(code('# ruff: noqa: E501', '', 'import os', 'x = 1'), 'python')), ['os']);
      assert.deepEqual(names(check(code('# pylint: disable=line-too-long', '', 'import os', 'x = 1'), 'python')), ['os']);
    });

    it('stays fast on long indented blocks', () => {
      const guarded = ['if True:'];
      const local = ['class A:'];
      for (let i = 0; i < 20000; i++) {
        guarded.push(`    import mod${i}`);
        local.push(`    x${i} = ${i}`);
      }
      for (let i = 0; i < 2000; i++) {
        local.push(`    import mod${i}`);
      }
      const started = Date.now();
      assert.deepEqual(check(code(...guarded), 'python'), []);
      assert.equal(check(code(...local), 'python').length, 2000);
      assert.ok(Date.now() - started < 3000);
    });

    it('offers only a review fix for imports inside functions', () => {
      const src = code('class AppConfig:', '    def ready(self):', '        from . import signals', '', 'x = 1');
      const issues = check(src, 'python');
      assert.deepEqual(names(issues), ['signals']);
      assert.equal(issues[0].fix?.safety, 'review');
      assert.equal(fixAll(src, issues), code('class AppConfig:', '    def ready(self):', '        pass', '', 'x = 1'));
    });

    it('reports but does not fix an import sharing its line', () => {
      const issues = check(code('import os; import sys', 'sys.exit()'), 'python');
      assert.deepEqual(names(issues), ['os']);
      assert.equal(issues[0].fix, undefined);
    });

    it('preserves CRLF line endings', () => {
      expectFixed('import os, sys\r\nimport re\r\nos.getcwd()\r\n', 'python', ['sys', 're'], 'import os\r\nos.getcwd()\r\n');
    });

    it('skips package __init__ modules and pytest conftest files', () => {
      assert.deepEqual(checkFile('from .core import Engine\n', 'python', 'pkg/__init__.py'), []);
      assert.deepEqual(checkFile('from .fixtures import db_session\n', 'python', 'tests/conftest.py'), []);
      assert.deepEqual(checkFile('from .core import Engine\n', 'python', 'C:\\src\\pkg\\__init__.py'), []);
      assert.deepEqual(names(checkFile('from .core import Engine\n\nrun()\n', 'python', 'pkg/main.py')), ['Engine']);
    });

    it('skips modules that hold nothing but imports, docstrings and __all__', () => {
      const aliases = code(
        '"""',
        '    Just export lexer classes previously contained in this module.',
        '"""',
        'from pygments.lexers.jvm import JavaLexer, \\',
        '    ScalaLexer',
        'from pygments.lexers.c_cpp import CLexer',
        '',
        'from pygments.lexers.objective import ObjectiveCLexer',
        'from pygments.lexers.data import JsonLexer',
        'JSONLexer = JsonLexer  # for backwards compatibility',
        '',
        '__all__ = []',
        '__all__ += ["Other"]',
      );
      assert.deepEqual(check(aliases, 'python'), []);
      assert.deepEqual(names(check(code('import os', '', 'def f():', '    return 1'), 'python')), ['os']);
      assert.deepEqual(names(check(code('import os', '"".join([])'), 'python')), ['os']);
      assert.deepEqual(names(check(code('import os', 'if True:', '    x = 1'), 'python')), ['os']);
      assert.deepEqual(names(check(code('import os', 'x = compute()'), 'python')), ['os']);
    });

    it('skips generated modules, whose imports often register dependencies', () => {
      const protobuf = code(
        '# -*- coding: utf-8 -*-',
        '# Generated by the protocol buffer compiler.  DO NOT EDIT!',
        '# source: google/api/policy.proto',
        'from google.protobuf import descriptor_pb2 as google_dot_protobuf_dot_descriptor__pb2',
        '',
        "DESCRIPTOR = _pool.AddSerializedFile(b'...')",
      );
      assert.deepEqual(check(protobuf, 'python'), []);
      const docstring = code('"""Auto-generated file, do not edit by hand. XK metadata"""', 'from ..phonemetadata import NumberFormat', 'X = 1');
      assert.deepEqual(check(docstring, 'python'), []);
      const notHeader = code('import os', '# Do not edit the table below by hand.', 'TABLE = []');
      assert.deepEqual(names(check(notHeader, 'python')), ['os']);
    });

    it('does not flag unittest protocol functions imported into a module', () => {
      assert.deepEqual(check(code('from . import load_tests', 'import unittest', 'unittest.main()'), 'python'), []);
      assert.deepEqual(check(code('from .fixtures import setUpModule, tearDownModule', 'x = 1'), 'python'), []);
    });

    it('does not flag what a public module imports from a private one, the facade idiom', () => {
      const ssl = code('from _ssl import RAND_status, HAS_SNI', 'from _ssl import _test_decode_cert', '', 'def wrap(sock):', '    return sock');
      assert.deepEqual(names(checkFile(ssl, 'python', 'Lib/ssl.py')), []);
      const machinery = code('from ._bootstrap import ModuleSpec', 'import os', '', 'def all_suffixes():', '    return []');
      assert.deepEqual(names(checkFile(machinery, 'python', 'importlib/machinery.py')), ['os']);
      const privateModule = code('from ._helpers import helper', '', 'def run():', '    return 1');
      assert.deepEqual(names(checkFile(privateModule, 'python', 'pkg/_impl.py')), ['helper']);
      assert.deepEqual(names(checkFile(code('from __main__ import config', 'x = 1'), 'python', 'app.py')), ['config']);
    });

    it('skips compatibility shim modules, which exist to re-export names', () => {
      assert.deepEqual(checkFile('from collections.abc import Mapping\n', 'python', 'requests/compat.py'), []);
      assert.deepEqual(checkFile('import cPickle as pickle\n', 'python', 'jinja2/_compat.py'), []);
      assert.deepEqual(checkFile('from sys import maxsize as maxint\n', 'python', 'Util/py3compat.py'), []);
    });

    describe('negatives', () => {
      expectClean(
        [
          ['names listed in __all__', code('from .core import Engine', '__all__ = ["Engine"]')],
          [
            'TYPE_CHECKING blocks and string annotations',
            code('from typing import TYPE_CHECKING', 'if TYPE_CHECKING:', '    from .models import User', '', 'def f(u: "User") -> None: ...'),
          ],
          ['type comments', code('from typing import List', 'from .models import Foo', '', 'def f(a):', '    # type: (int) -> List[Foo]', '    return []')],
          ['f-strings', code('import os', 'print(f"{os.sep}")')],
          ['doctests', code('import math', 'def f():', '    """', '    >>> math.pi', '    """')],
          ['star imports', 'from os.path import *'],
          ['__future__ imports', 'from __future__ import annotations'],
          ['noqa markers', 'from .compat import json  # noqa: F401'],
          ['explicit re-export aliases', code('from .core import Engine as Engine', 'import numpy as numpy')],
          ['backslash continuations', code('from x import a, \\', '    b')],
          ['side-effect modules', code('import readline', 'import mpl_toolkits.mplot3d')],
          ['decorators and base classes', code('from functools import lru_cache', 'from abc import ABC', '@lru_cache', 'def f(): pass', 'class A(ABC): pass')],
          ['import-like text in comments and strings', code('# import os', 's = "import sys"', 'doc = """', 'from x import y', '"""')],
          ['names matching the ignore pattern', 'import _thread'],
          ['availability probes in try blocks', code('try:', '    import numpy', 'except ImportError:', '    HAS_NUMPY = False', 'else:', '    HAS_NUMPY = True')],
          ['optional imports with an empty handler', code('try:', '    import simplejson', 'except ImportError:', '    pass')],
          ['fallback imports in try/except', code('try:', '    import simplejson as json', 'except ImportError:', '    import json')],
          [
            'version-dependent imports',
            code('import sys', 'if sys.version_info >= (3, 8):', '    from typing import Literal', 'else:', '    from typing_extensions import Literal'),
          ],
          [
            'availability probes in functions',
            code('def has_msvcrt():', '    try:', '        import msvcrt', '    except ImportError:', '        return False', '    return True'),
          ],
          ['imports inside with blocks', code('import warnings', 'with warnings.catch_warnings():', '    warnings.simplefilter("ignore")', '    from legacy import old_api')],
          ['a multi-line condition', code('import sys', 'if (sys.platform == "win32" and', '        sys.version_info >= (3, 8)):', '    import winreg')],
          ['a file-level flake8 noqa', code('import os', '', '# flake8: noqa', 'import sys')],
          ['a file-level ruff noqa for F401', code('# ruff: noqa: F401', '"""Registry of all extractors."""', '', 'from .a import A', 'from .b import B')],
          ['pylint disable=unused-import for the rest of the module', code('# pylint: disable=unused-import', '', 'import os', 'import sys')],
          ['pyright reportUnusedImport=false', code('# pyright: reportUnusedImport=false', '', 'import os')],
        ],
        'python',
      );
    });
  });

  describe('Java', () => {
    it('removes an unused single-type import', () => {
      const src = code('import java.util.List;', 'import java.util.Map;', '', 'public class A { List<String> xs; }');
      const issues = expectFixed(src, 'java', ['Map'], code('import java.util.List;', '', 'public class A { List<String> xs; }'));
      assert.equal(issues[0].snippet, 'import java.util.Map;');
      assert.equal(issues[0].fix?.safety, 'safe');
    });

    it('removes an unused static import', () => {
      const src = code('import static org.junit.Assert.assertEquals;', 'import static org.junit.Assert.assertTrue;', 'class T { void t() { assertTrue(true); } }');
      expectFixed(src, 'java', ['assertEquals'], code('import static org.junit.Assert.assertTrue;', 'class T { void t() { assertTrue(true); } }'));
    });

    it('still flags names mentioned only in non-doc comments', () => {
      assert.deepEqual(names(check(code('import java.util.Set;', 'class A { /* Set */ }'), 'java')), ['Set']);
    });

    describe('negatives', () => {
      expectClean(
        [
          ['Javadoc {@link}', code('import java.util.List;', '/** Returns a {@link List}. */', 'class A {}')],
          ['Javadoc @throws', code('import java.io.IOException;', 'class A {', '  /** @throws IOException never */', '  void f() {}', '}')],
          ['annotations', code('import org.junit.Test;', 'class T { @Test void t() {} }')],
          ['generic arguments', code('import java.util.Map;', 'class A { Map<String, Integer> m; }')],
          ['static imports in calls', code('import static java.lang.Math.max;', 'class A { int f() { return max(1, 2); } }')],
          ['wildcard imports', code('import java.util.*;', 'import static java.lang.Math.*;', 'class A {}')],
          ['class literals', code('import java.util.Optional;', 'class A { Object c = Optional.class; }')],
          ['implemented interfaces', code('import java.io.Serializable;', 'class A implements Serializable {}')],
          ['casts', code('import java.util.Date;', 'class A { Object f(Object o) { return (Date) o; } }')],
          ['throws clauses', code('import java.io.IOException;', 'class A { void f() throws IOException {} }')],
          ['package declarations', code('package com.example.app;', 'class A {}')],
        ],
        'java',
      );
    });
  });

  describe('C#', () => {
    it('removes an unused alias directive', () => {
      const src = code('using System;', 'using Json = Newtonsoft.Json.JsonConvert;', '', 'class A { }');
      const issues = expectFixed(src, 'csharp', ['Json'], code('using System;', '', 'class A { }'));
      assert.equal(issues[0].fix?.safety, 'safe');
      expectFixed(code('using Dict = System.Collections.Generic.Dictionary<string, int>;', 'class A {}'), 'csharp', ['Dict'], 'class A {}');
    });

    describe('negatives', () => {
      expectClean(
        [
          ['used aliases', code('using Json = Newtonsoft.Json.JsonConvert;', 'class A { string F(object o) => Json.SerializeObject(o); }')],
          ['namespace usings', code('using System;', 'using System.Linq;', 'class A {}')],
          ['using static', code('using static System.Math;', 'class A {}')],
          ['global usings', code('global using Foo = Bar.Baz;', 'class A {}')],
          ['using declarations', code('class A {', '  void F() {', '    using var stream = File.OpenRead(p);', '  }', '}')],
          ['using statements', code('class A {', '  void F() {', '    using (var x = new Foo()) { }', '  }', '}')],
          ['doc comment crefs', code('using Json = Newtonsoft.Json.JsonConvert;', '/// <see cref="Json"/>', 'class A {}')],
          ['attributes', code('using Obs = System.ObsoleteAttribute;', '[Obs] class A {}')],
          ['generic arguments', code('using Dict = System.Collections.Generic.Dictionary<string, int>;', 'class A { List<Dict> xs; }')],
          ['tuple aliases', code('using Pair = (int, int);', 'class A {}')],
          ['auto-generated files', code('// <auto-generated />', 'using Json = Newtonsoft.Json.JsonConvert;', 'class A {}')],
          [
            'attribute aliases applied without the Attribute suffix',
            code('using RequiredAttribute = System.ComponentModel.DataAnnotations.RequiredAttribute;', 'class M { [Required] public string N { get; set; } }'),
          ],
        ],
        'csharp',
      );
    });
  });

  describe('Lua', () => {
    it('flags unused requires with a review-only fix', () => {
      const src = code('local json = require("json")', 'local util = require "util"', "local cfg = require('app.config')", '', 'util.run(cfg)');
      const issues = check(src, 'lua');
      assert.deepEqual(names(issues), ['json']);
      assert.equal(issues[0].fix?.safety, 'review');
      assert.equal(fixAll(src, issues, true), src);
      assert.equal(fixAll(src, issues), code('local util = require "util"', "local cfg = require('app.config')", '', 'util.run(cfg)'));
    });

    it('recognises every require call form', () => {
      const src = code('local a = require("a")', 'local b = require "b"', "local c = require('x.c');", 'return {}');
      assert.deepEqual(names(check(src, 'lua')), ['a', 'b', 'c']);
    });

    describe('negatives', () => {
      expectClean(
        [
          ['used modules', code('local json = require("json")', 'print(json.encode({}))')],
          ['method calls', code('local log = require("log")', 'log:info("x")')],
          ['modules passed as arguments', code('local m = require("m")', 'register(m)')],
          ['chained requires', code('local sub = require("x").sub', 'local f = require("y")()')],
          ['attribs', 'local x <const> = require("x")'],
          ['dynamic module names', 'local x = require(name)'],
          ['global assignments', 'x = require("x")'],
          ['multiple assignment', 'local a, b = require("a"), require("b")'],
          ['LuaLS annotations', code('local json = require("json")', '---@type json', 'local codec')],
          ['requires continued on the next line', code('local x = require("x")', '  .field')],
          ['luacheck ignore directives', code('-- luacheck: ignore 211', '', 'local json = require("json")')],
          ['inline luacheck, selene and LuaLS markers', code('local json = require("json") -- luacheck: ignore', 'local a = require("a") -- selene: allow(unused_variable)', '---@diagnostic disable-next-line: unused-local', 'local b = require("b")')],
          ['LuaLS diagnostic directives', code('---@diagnostic disable: unused-local', '', 'local json = require("json")')],
        ],
        'lua',
      );
    });
  });
});
