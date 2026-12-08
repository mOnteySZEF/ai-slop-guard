import * as assert from 'node:assert/strict';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { Issue } from '../../../src/core/types';
import { debugStatementRule } from '../../../src/rules/debugStatement';
import { code, fixAll, lines, run, sourceFile } from '../helpers';

function check(src: string, languageId: string, options = {}): Issue[] {
  return run(debugStatementRule, src, languageId, options);
}

function checkFile(src: string, languageId: string, fileName: string): Issue[] {
  return scan(sourceFile(src, languageId, fileName), defaultOptions(), [debugStatementRule]).issues;
}

function safeties(issues: readonly Issue[]): Array<string | undefined> {
  return issues.map((i) => i.fix?.safety);
}

describe('debug-statement', () => {
  describe('JavaScript / TypeScript', () => {
    it('reports console calls with the exact callee in the message', () => {
      const issues = check(code('console.log(a);', 'console.debug(b);', 'console.table(rows);'), 'javascript');
      assert.deepEqual(
        issues.map((i) => i.message),
        ['Debug leftover: console.log', 'Debug leftover: console.debug', 'Debug leftover: console.table'],
      );
      assert.equal(issues[0].snippet, 'console.log(a)');
    });

    it('removes a standalone call terminated by a semicolon', () => {
      const src = code('function total(items) {', '  console.log(items);', '  return items.length;', '}');
      const issues = check(src, 'typescript');
      assert.deepEqual(safeties(issues), ['safe']);
      assert.equal(fixAll(src, issues, true), code('function total(items) {', '  return items.length;', '}'));
    });

    it('removes a standalone call in semicolon-free code', () => {
      const src = code('const user = load()', 'console.log(user)', 'save(user)');
      assert.equal(fixAll(src, check(src, 'javascript'), true), code('const user = load()', 'save(user)'));
    });

    it('removes a call spanning several lines', () => {
      const src = code('function f(user) {', '  console.log(', "    'user:',", '    JSON.stringify(user),', '  );', '  return user;', '}');
      const issues = check(src, 'typescript');
      assert.deepEqual(lines(issues), [2]);
      assert.equal(issues[0].fix?.safety, 'safe');
      assert.equal(fixAll(src, issues, true), code('function f(user) {', '  return user;', '}'));
    });

    it('removes a debugger statement', () => {
      const src = code('function f() {', '  debugger;', '  run();', '}');
      const issues = check(src, 'javascript');
      assert.equal(issues[0].message, 'Debugger statement left in code');
      assert.equal(issues[0].fix?.safety, 'safe');
      assert.equal(fixAll(src, issues, true), code('function f() {', '  run();', '}'));
    });

    it('tolerates optional chaining and window.console', () => {
      const src = code('console?.log(a);', 'window.console.info(b);', 'console.log?.(c);');
      assert.deepEqual(
        check(src, 'javascript').map((i) => i.message),
        ['Debug leftover: console?.log', 'Debug leftover: window.console.info', 'Debug leftover: console.log'],
      );
    });

    it('offers no fix for the body of a brace-less if on one line', () => {
      const issues = check(code('if (ready) console.log(state);', 'next();'), 'javascript');
      assert.deepEqual(lines(issues), [1]);
      assert.equal(issues[0].fix, undefined);
    });

    it('offers no fix for the body of a brace-less if on two lines', () => {
      const issues = check(code('if (ready)', '  console.log(state);', 'next();'), 'javascript');
      assert.deepEqual(lines(issues), [2]);
      assert.equal(issues[0].fix, undefined);
    });

    it('offers no fix when the call is part of an expression', () => {
      const src = code(
        'x && console.log(x);',
        'const r = console.log(x);',
        'promise.then(() =>',
        '  console.log(done)',
        ');',
        'console.log(a)',
        '(async () => run())()',
      );
      const issues = check(src, 'javascript');
      assert.deepEqual(lines(issues), [1, 2, 4, 6]);
      assert.ok(issues.every((i) => i.fix === undefined));
    });

    it('does not flag console calls mentioned in JSX text', () => {
      const src = code(
        'export const Tip = () => (',
        '  <p>',
        '    Use console.log(value) to inspect it, or <code>console.table(rows)</code>.',
        '  </p>',
        ');',
        'export function Debug() {',
        '  return console.log(1);',
        '}',
      );
      assert.deepEqual(lines(check(src, 'typescriptreact')), [7]);
    });

    it('offers no fix inside JSX', () => {
      const src = code('const view = (', '  <div>', '    {console.log(props)}', '  </div>', ');');
      const issues = check(src, 'typescriptreact');
      assert.deepEqual(lines(issues), [3]);
      assert.equal(issues[0].fix, undefined);
    });

    it('marks removal as review when arguments have side effects', () => {
      const src = code(
        'console.log(counter++);',
        'console.log(save(item));',
        'console.log(await load());',
        'console.log(items.map(persist));',
        'console.log(`${next()}`);',
        'console.log(state = 1);',
      );
      assert.deepEqual(safeties(check(src, 'typescript')), ['review', 'review', 'review', 'review', 'review', 'review']);
    });

    it('treats optional calls, template tags and spread iteration as side effects', () => {
      const src = code(
        'console.log(x?.y?.());',
        'console.log(handler?.());',
        'console.log(sql`select ${id}`);',
        'console.log([...iterator]);',
        'console.log(Math.max(...values));',
        'console.log({ ...state }, `plain ${x}`, user?.name);',
      );
      assert.deepEqual(safeties(check(src, 'javascript')), ['review', 'review', 'review', 'review', 'review', 'safe']);
    });

    it('offers no fix inside template literal holes and assigned braces', () => {
      const src = code('const s = `${', '  console.log(x)', '}`;', 'const msg = `a ${(() => {', '  console.log(x);', '  return 1;', '})()}`;');
      const tsx = code('export const B = () => (', '  <button', '    onClick={', '      console.log(x)', '    }', '  />', ');');
      assert.ok(check(src, 'javascript').every((i) => i.fix === undefined));
      const issues = check(tsx, 'typescriptreact');
      assert.deepEqual(lines(issues), [4]);
      assert.equal(issues[0].fix, undefined);
    });

    it('offers no fix when the call is all that keeps its neighbours apart', () => {
      const src = code(
        'const a = foo',
        'console.log(x);',
        '(function () {})();',
        'let b = bar',
        'console.log(y);',
        '[1, 2].forEach(f)',
        'let c = 1;',
        'console.log(z);',
        '(function () {})();',
        'if (ready) {',
        '}',
        'console.log(w);',
        '++count',
      );
      const issues = check(src, 'javascript');
      assert.deepEqual(lines(issues), [2, 5, 8, 12]);
      assert.deepEqual(safeties(issues), [undefined, undefined, 'safe', 'safe']);
    });

    it('offers no fix when a block comment crosses the first or last line of the call', () => {
      const cases: Array<[string, string]> = [
        [code('function f() {', '  console.log(1); /* note', '     more */ foo();', '  return 0;', '}'), 'javascript'],
        [code('function f() {', '  /* a', '     b */ console.log(1);', '  foo();', '  return 0;', '}'), 'typescript'],
        [code('function f() {', '  debugger; /* note', '  more */ foo();', '}'), 'javascript'],
        [code('class A {', '  void f() {', '    System.out.println(1); /* note', '       more */ foo();', '    return;', '  }', '}'), 'java'],
        [code('class A {', '  void F() {', '    Console.WriteLine(1); /* note', '       more */ Foo();', '  }', '}'), 'csharp'],
        [code('print(1) --[[ start', '  more ]] foo()'), 'lua'],
      ];
      for (const [src, languageId] of cases) {
        assert.deepEqual(safeties(check(src, languageId)), [undefined], src);
      }
    });

    it('keeps removal safe for pure arguments', () => {
      const src = code(
        "console.log('total', total.toFixed(2), items.map((i) => i.id), a === b, x >= 1);",
        'console.debug(`user ${user.name}`, Object.keys(obj), typeof value, String(id));',
        "console.log('result (final):', JSON.stringify(data, null, 2));",
      );
      assert.deepEqual(safeties(check(src, 'typescript')), ['safe', 'safe', 'safe']);
    });

    it('does not flag legitimate code', () => {
      const src = code(
        'console.error(err);',
        "console.warn('deprecated');",
        "logger.log('info');",
        'myconsole.log(x);',
        'this.console.log(x);',
        'this.#console.log(x);',
        'const s = "console.log(x)";',
        'const t = `console.log(${x})`;',
        '// console.log(debugInfo);',
        '/* debugger; */',
        'const log = console.log;',
        'promise.then(console.log);',
        'const flags = { debugger: true };',
        'settings.debugger = false;',
        'console.log.bind(console);',
        'console.assert(ok);',
        'class Logger { log(msg) { return msg; } }',
      );
      assert.deepEqual(check(src, 'typescript'), []);
    });

    it('does not flag program output of executable scripts', () => {
      const src = code('#!/usr/bin/env node', "console.log('usage: tool <file>');", 'console.debug(args);');
      assert.deepEqual(
        check(src, 'javascript').map((i) => i.message),
        ['Debug leftover: console.debug'],
      );
    });

    it('does not flag logging wrappers or functions whose job is output', () => {
      const src = code(
        'export const logger = {',
        "  info: (...args) => console.log('[app]', ...args),",
        '  debug(...args) { console.debug(...args); },',
        '};',
        'function printUsage(): void {',
        "  console.log('usage: tool <file>');",
        '}',
        'async function main() {',
        '  const report = await build();',
        '  console.table(report.rows);',
        '}',
      );
      assert.deepEqual(check(src, 'typescript'), []);
    });

    it('still flags diagnostics inside output functions and calls of output functions', () => {
      const src = code('function main() {', '  console.debug(state);', '  debugger;', '}', 'printUsage();', 'console.log(x);');
      assert.deepEqual(lines(check(src, 'javascript')), [2, 3, 6]);
    });

    it('does not flag debugging kept behind a debug or verbosity switch', () => {
      const src = code(
        'if (options.verbose) console.log(state);',
        'if (process.env.DEBUG) {',
        '  console.log(state);',
        '  debugger;',
        '}',
        'debug && console.log(state);',
        'if (isTracing()) {',
        '  if (ready) {',
        '    console.debug(state);',
        '  }',
        '}',
        'if (ready) console.debug(state);',
        'if (ready) {',
        '  console.debug(state);',
        '}',
        'if (verbose) {',
        '}',
        'console.log(state);',
      );
      assert.deepEqual(lines(check(src, 'javascript')), [12, 14, 18]);
    });

    it('does not flag lines a linter was told to allow', () => {
      const src = code(
        'console.log(a); // eslint-disable-line no-console',
        '// eslint-disable-next-line no-console -- startup banner',
        'console.log(b);',
        'console.log(c); // eslint-disable-line',
        'debugger; // eslint-disable-line no-debugger',
        'console.log(d); // NOSONAR',
        'console.log(e); // eslint-disable-line no-unused-vars',
        '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
        'console.log(f as any);',
        '/* eslint-disable no-console */',
        'console.log(g);',
      );
      assert.deepEqual(lines(check(src, 'typescript')), [7, 9]);
    });

    it('does not flag program output of bin, example and CLI entry files', () => {
      const src = code("console.log('done');", 'console.debug(state);');
      for (const fileName of ['bin/tool.js', 'examples/basic.js', 'src/cli.ts', 'cli.mjs']) {
        assert.deepEqual(lines(checkFile(src, 'javascript', fileName)), [2], fileName);
      }
      for (const fileName of ['src/binary.js', 'src/client.ts', 'src/example.js']) {
        assert.deepEqual(lines(checkFile(src, 'javascript', fileName)), [1, 2], fileName);
      }
    });

    it('does not flag program output of dev scripts, CLI folders and benchmarks', () => {
      const src = code("console.log('done');", 'console.debug(state);');
      for (const fileName of ['scripts/build.mjs', 'tools/gen.ts', 'packages/core/scripts/release.js', 'lib/cli/run.js', 'bench.js']) {
        assert.deepEqual(lines(checkFile(src, 'javascript', fileName)), [2], fileName);
      }
      for (const fileName of ['public/scripts/app.js', 'src/tools/search.ts', 'src/scripts.ts']) {
        assert.deepEqual(lines(checkFile(src, 'javascript', fileName)), [1, 2], fileName);
      }
    });

    it('does not flag program output of build scripts and tool configurations at a project or package root', () => {
      const src = code("console.log('done');", 'console.debug(state);');
      const roots = [
        'esbuild.mjs',
        'build.ts',
        'build.cjs',
        'webpack.config.js',
        'webpack.config.babel.js',
        'rollup.config.mjs',
        'vite.config.ts',
        'gulpfile.js',
        'Gruntfile.js',
        'jest.config.ts',
        'eslint.config.cjs',
        'packages/core/rollup.config.js',
        'packages/core/esbuild.mjs',
        'apps/web/vite.config.ts',
      ];
      for (const fileName of roots) {
        assert.deepEqual(lines(checkFile(src, 'javascript', fileName)), [2], fileName);
      }
      const modules = [
        'src/config.ts',
        'src/app.config.ts',
        'config.ts',
        'src/build.ts',
        'src/esbuild.ts',
        'src/webpack.config.js',
        'packages/core/src/rollup.config.js',
        'packages/core/lib/vite.config.ts',
        'lib/build.js',
        'rebuild.js',
        'build.tsx',
      ];
      for (const fileName of modules) {
        assert.deepEqual(lines(checkFile(src, 'javascript', fileName)), [1, 2], fileName);
      }
    });

    it('does not flag output of files in the scripts folder, such as scripts/check-l10n.mjs', () => {
      const src = code("console.log('done');");
      assert.deepEqual(run(debugStatementRule, src, 'javascript', {}, 'scripts/check-l10n.mjs'), []);
      assert.deepEqual(lines(run(debugStatementRule, src, 'typescript', {}, 'src/scripts.ts')), [1]);
    });

    it('does not flag output of example and sandbox files, or timings and groups in scripts', () => {
      const src = code("console.log('done');", 'console.debug(state);');
      for (const fileName of ['example.js', 'test/example.ts', '.tonic_example.js', 'basic-demo.mjs', 'sandbox.js', 'example_usage.py']) {
        assert.deepEqual(lines(checkFile(src, 'javascript', fileName)), [2], fileName);
      }
      for (const fileName of ['src/components/ExampleCard.tsx', 'src/counterexamples.ts']) {
        assert.deepEqual(lines(checkFile(src, 'javascript', fileName)), [1, 2], fileName);
      }
      const timed = code("console.time('build');", 'build();', "console.timeEnd('build');", "console.group('files');", 'console.groupEnd();');
      assert.deepEqual(checkFile(timed, 'javascript', 'bench.js'), []);
      assert.deepEqual(lines(checkFile(timed, 'javascript', 'src/app.js')), [1, 3, 4, 5]);
    });

    it('does not flag console output in logging utilities and printer classes', () => {
      const src = code(
        'export const logger = {',
        "  info: (...args: unknown[]) => console.info('[app]', ...args),",
        '  warn: (msg: string): void => console.warn(msg),',
        '};',
        'export class Logger {',
        '  info(msg: string): void {',
        '    console.log(`[INFO] ${msg}`);',
        '  }',
        '  debug(msg: string): void {',
        '    console.debug(msg);',
        '  }',
        '}',
        'export function createLogger(name: string) {',
        '  return { info: (msg: string) => console.log(name, msg) };',
        '}',
        'class TreePrinter extends Visitor<string> {',
        '  visit(node: Node): void {',
        '    console.log(node.name);',
        '  }',
        '}',
        'class Dialog {',
        '  open(): void {',
        '    console.log(this.title);',
        '  }',
        '}',
        'export function handler(event: Event) {',
        '  console.log(event);',
        '}',
      );
      assert.deepEqual(lines(check(src, 'typescript')), [23, 27]);
    });

    it('does not flag output of command-line programs and entry-point blocks', () => {
      const cli = code("import { Command } from 'commander';", 'export function list(items) {', '  console.log(items.join("\\n"));', '}');
      assert.deepEqual(check(cli, 'typescript'), []);
      const script = code(
        'function run(args) {',
        "  console.log('running', args);",
        '}',
        'function helper(x) {',
        '  console.log(x);',
        '  return x;',
        '}',
        'if (require.main === module) {',
        '  run(process.argv.slice(2));',
        '}',
        "if (!module.parent) console.log('loaded');",
      );
      assert.deepEqual(lines(check(script, 'javascript')), [5]);
    });

    it('does not flag output switched on by a print or verb flag', () => {
      const src = code('if (shouldPrint) console.log(a);', 'if (PRINT_TIMING) console.log(b);', 'if (fingerprint) console.log(c);');
      assert.deepEqual(lines(check(src, 'javascript')), [3]);
    });

    it('honours the consoleMethods option', () => {
      const src = code('console.log(a);', 'console.debug(b);', 'console.error(c);');
      assert.deepEqual(lines(check(src, 'javascript', { consoleMethods: ['log', 'error'] })), [1, 3]);
    });

    it('handles CRLF line endings', () => {
      const src = 'function f() {\r\n  console.log(1);\r\n  debugger;\r\n  return 2;\r\n}\r\n';
      const issues = check(src, 'javascript');
      assert.deepEqual(lines(issues), [2, 3]);
      assert.equal(fixAll(src, issues, true), 'function f() {\r\n  return 2;\r\n}\r\n');
    });

    it('honours suppression comments', () => {
      const src = code('// slop-guard-ignore-next-line debug-statement', 'console.log(a);', 'console.log(b);');
      assert.deepEqual(lines(check(src, 'javascript')), [3]);
    });

    it('never throws on malformed input', () => {
      for (const src of ['console.log(', 'console.log("unterminated', 'debugger', '', ')))(((', 'console.log(a', 'éconsole.log(1)']) {
        assert.doesNotThrow(() => check(src, 'typescript'));
      }
    });
  });

  describe('HTML', () => {
    it('reports and removes console calls in script regions only', () => {
      const src = code(
        '<body>',
        '<button onclick="console.log(1)">Go</button>',
        '<script>',
        "  console.log('ready');",
        '  init();',
        '</script>',
        '<p>console.log("text")</p>',
        '</body>',
      );
      const issues = check(src, 'html');
      assert.deepEqual(lines(issues), [4]);
      assert.equal(
        fixAll(src, issues, true),
        code('<body>', '<button onclick="console.log(1)">Go</button>', '<script>', '  init();', '</script>', '<p>console.log("text")</p>', '</body>'),
      );
    });

    it('removes the last statement of a script region', () => {
      const src = code('<script>', '  init();', '  debugger;', '</script>');
      assert.equal(fixAll(src, check(src, 'html'), true), code('<script>', '  init();', '</script>'));
    });

    it('offers no fix for the first statement of a script when a block comment crosses its lines', () => {
      // Deleting the line would cut the comment in half: `more */ foo();` or an unterminated `/* a`.
      const crossing = [
        code('<script>', '  console.log(1); /* note', '     more */ foo();', '  bar();', '</script>'),
        code('<script>', '  /* a', '     b */ console.log(1);', '  foo();', '</script>'),
      ];
      for (const src of crossing) {
        const issues = check(src, 'html');
        assert.deepEqual(safeties(issues), [undefined], src);
      }
      const own = code('<script>', '  console.log(1); /* note */', '  foo();', '</script>');
      assert.equal(fixAll(own, check(own, 'html'), true), code('<script>', '  foo();', '</script>'));
    });

    it('offers no fix for the first statement of a script under a tool directive', () => {
      // The directive would move on to `alert(2)`.
      const src = code('<script>', '  // eslint-disable-next-line no-alert', '  console.log(1);', '  alert(2);', '</script>');
      assert.deepEqual(safeties(check(src, 'html')), [undefined]);
    });

    it('ignores non-code script types', () => {
      const src = code('<script type="application/json">', '{"console.log(x)": 1}', '</script>');
      assert.deepEqual(check(src, 'html'), []);
    });

    it('reports calls in every script region, also after regions without any', () => {
      const src = code(
        '<script>init();</script>',
        '<p>console.log("text") and a debugger</p>',
        '<style>a::after { content: "console.log(1)"; }</style>',
        '<script>',
        '  console.log(1);',
        '</script>',
        '<script>start();</script>',
        '<p>console.debug(3)</p>',
        '<script>debugger; console.debug(2);</script>',
      );
      const issues = check(src, 'html');
      assert.deepEqual(lines(issues).sort(), [5, 9, 9]);
      assert.deepEqual(issues.map((i) => i.snippet).sort(), ['console.debug(2)', 'console.log(1)', 'debugger']);
    });
  });

  describe('Python', () => {
    it('removes print among other statements', () => {
      const src = code('def total(items):', '    print(items)', '    return sum(items)');
      const issues = check(src, 'python');
      assert.equal(issues[0].message, 'Debug leftover: print');
      assert.equal(fixAll(src, issues, true), code('def total(items):', '    return sum(items)'));
    });

    it('replaces a print that is the only statement of a block with pass', () => {
      const src = code('def record(x):', '    print(x)', '', 'record(1)');
      assert.equal(fixAll(src, check(src, 'python'), true), code('def record(x):', '    pass', '', 'record(1)'));
    });

    it('keeps a block valid when every one of its statements is removed', () => {
      const src = code(
        'def update(x):',
        '    print(x)',
        '    print(x + 1)',
        '',
        'if x:',
        '    # inspect',
        '    print(a)',
        '    breakpoint()',
        'else:',
        '    run()',
        '    print(b)',
      );
      const issues = check(src, 'python');
      assert.deepEqual(lines(issues), [2, 3, 7, 8, 11]);
      assert.equal(
        fixAll(src, issues, true),
        code('def update(x):', '    pass', '', 'if x:', '    # inspect', '    pass', 'else:', '    run()', ''),
      );
      assert.equal(
        fixAll(src, [issues[1], issues[3]]),
        code('def update(x):', '    print(x)', '', 'if x:', '    # inspect', '    print(a)', 'else:', '    run()', '    print(b)'),
      );
    });

    it('treats comprehensions and unpacking as side effects', () => {
      const src = code('def f(it):', '    print([x for x in it])', '    print([*it])', '    print(len(it), it.name)', '    return it');
      assert.deepEqual(safeties(check(src, 'python')), ['review', 'review', 'safe']);
    });

    it('marks removal as review in a try body, where an argument that raises is handled', () => {
      const src = code(
        'def f(bad):',
        '    try:',
        '        if bad:',
        '            print(undefined_name)',
        '        print("checked", 1)',
        '    except NameError:',
        '        print(bad)',
        '    print(bad)',
      );
      assert.deepEqual(safeties(check(src, 'python')), ['review', 'safe', 'safe', 'safe']);
      const js = code('try {', '  console.log(user.name);', "  console.log('loaded', 2);", '} catch (e) {', '  console.log(e);', '}');
      assert.deepEqual(safeties(check(js, 'javascript')), ['review', 'safe', 'safe']);
    });

    it('looks through class bodies, which run where they are defined, for an enclosing try', () => {
      const src = code('try:', '    class Foo:', '        print(spam.__doc__)', '        def f(self):', '            print(self.x)', 'except AttributeError:', '    pass');
      assert.deepEqual(safeties(check(src, 'python')), ['review', 'safe']);
    });

    it('does not flag functions defined behind a debug switch, or prints flushed on purpose', () => {
      const src = code(
        'if DEBUG:',
        '    def snapshot(state):',
        '        print(state)',
        'def sleep_and_print(t, msg):',
        '    time.sleep(t)',
        '    print(msg)',
        '    sys.stdout.flush()',
        'def run(x):',
        '    print(x)',
        '    return x',
      );
      assert.deepEqual(lines(check(src, 'python')), [9]);
    });

    it('does not flag headers printed before writing the body to stdout (CGI)', () => {
      const src = code(
        'def handle_xmlrpc(self, request_text):',
        '    response = self._marshaled_dispatch(request_text)',
        "    print('Content-Type: text/xml')",
        "    print('Content-Length: %d' % len(response))",
        '    print()',
        '    sys.stdout.buffer.write(response)',
      );
      assert.deepEqual(check(src, 'python'), []);
    });

    it('removes breakpoint()', () => {
      const src = code('def f(x):', '    breakpoint()', '    return x');
      const issues = check(src, 'python');
      assert.equal(issues[0].message, 'Debug leftover: breakpoint');
      assert.equal(fixAll(src, issues, true), code('def f(x):', '    return x'));
    });

    it('reports and removes an import-and-break one-liner as one finding', () => {
      const src = code('def f(x):', '    import pdb; pdb.set_trace()', '    return x');
      const issues = check(src, 'python');
      assert.equal(issues.length, 1);
      assert.equal(issues[0].message, 'Debug leftover: pdb.set_trace');
      assert.equal(issues[0].snippet, 'import pdb; pdb.set_trace()');
      assert.equal(fixAll(src, issues, true), code('def f(x):', '    return x'));
    });

    it('reports other debugger entry points', () => {
      const src = code(
        'from icecream import ic',
        'ipdb.set_trace()',
        'pudb.set_trace()',
        'from IPython import embed; embed()',
        'ic(value)',
        'pprint(data)',
      );
      assert.deepEqual(
        check(src, 'python').map((i) => i.message),
        [
          'Debug leftover: ipdb.set_trace',
          'Debug leftover: pudb.set_trace',
          'Debug leftover: embed',
          'Debug leftover: ic',
          'Debug leftover: pprint',
        ],
      );
    });

    it('does not flag pprint writing to a stream or formatting on purpose', () => {
      const src = code(
        'def save(data, f):',
        '    pprint.pprint(data, f)',
        '    pprint(data, stream=f)',
        '    pprint(data, width=120)',
        '    pprint(data,)',
        "    pprint({'a': 1, 'b': [2, 3]})",
        '    return f',
      );
      assert.deepEqual(lines(check(src, 'python')), [5, 6]);
    });

    it('checks f-string expressions and the walrus operator for side effects', () => {
      const src = code(
        'def f(items):',
        '    print(f"{len(items)} items: {items!r}")',
        '    print(f"{consume(items)}")',
        '    print(n := len(items))',
        '    print(", ".join(items), "{} left".format(len(items)))',
        '    return items',
      );
      assert.deepEqual(safeties(check(src, 'python')), ['safe', 'review', 'review', 'safe']);
    });

    it('offers no fix when print is not a statement of its own', () => {
      const src = code('if ready: print(state)', 'values = [', '    print(x)', ']', 'result = print(x)');
      const issues = check(src, 'python');
      assert.deepEqual(lines(issues), [1, 3, 5]);
      assert.ok(issues.every((i) => i.fix === undefined));
    });

    it('does not flag legitimate code', () => {
      const src = code(
        'import sys',
        'class Printer:',
        '    def print(self, text):',
        '        self.print(text)',
        '        self.device.print(text)',
        'def report(msg):',
        '    logger.info("print(%s)", msg)',
        '    # print(msg)',
        '    print(msg, file=sys.stderr)',
        '    obj.breakpoint()',
        '    ic(msg)',
        '    embed()',
        '    return "breakpoint()"',
        'def main():',
        '    print("usage: tool FILE")',
        '@click.command()',
        '@click.option("--name")',
        'def greet(name):',
        '    print(f"Hello {name}")',
        'if __name__ == "__main__":',
        '    print("starting")',
        '    main()',
      );
      assert.deepEqual(check(src, 'python'), []);
    });

    it('does not flag output of scripts and __main__ modules', () => {
      assert.deepEqual(check(code('#!/usr/bin/env python3', 'print("done")'), 'python'), []);
      assert.deepEqual(checkFile('print("done")', 'python', 'pkg/__main__.py'), []);
    });

    it('does not flag output functions and print wrappers', () => {
      const src = code(
        'def print_summary(results):',
        '    for r in results:',
        '        print(f"{r.name}: {r.score}")',
        'def show_help():',
        '    print(HELP)',
        'def log(*args, **kwargs):',
        '    print(*args, **kwargs)',
      );
      assert.deepEqual(check(src, 'python'), []);
    });

    it('stops treating code as a CLI block after the block ends', () => {
      const src = code('def main():', '    print("usage")', '', 'def helper(x):', '    print(x)', '    return x');
      assert.deepEqual(lines(check(src, 'python')), [5]);
    });

    it('does not flag report and dump functions or click commands', () => {
      const src = code(
        'def report(results):',
        '    print(len(results))',
        'def dump_state(state):',
        '    print(state)',
        '@cli.command()',
        'def sync():',
        '    print("synced")',
        'def compute(x):',
        '    print(x)',
        '    return x * 2',
      );
      assert.deepEqual(lines(check(src, 'python')), [9]);
    });

    it('does not flag self-tests, CamelCase output functions and functions run by the __main__ block', () => {
      const src = code(
        'def _test():',
        '    print("self test")',
        'def DumpRelations(db):',
        '    print(db)',
        'def testall(names):',
        '    for n in names:',
        '        print(n)',
        'def helper(x):',
        '    print(x)',
        '    return x',
        "if __name__ == '__main__':",
        '    testall(sys.argv[1:])',
        '    unittest.main()',
        'def test_parse(self):',
        '    print(self.result)',
      );
      assert.deepEqual(lines(check(src, 'python')), [9, 15]);
    });

    it('does not flag prints in logging helpers and reporter classes', () => {
      const src = code(
        'def warn(msg):',
        '    print("warning:", msg)',
        'class ConsoleReporter(Reporter):',
        '    def add_result(self, result):',
        '        print(result.name, result.status)',
        'class Catalog:',
        '    def load(self, path):',
        '        print(path)',
      );
      assert.deepEqual(lines(check(src, 'python')), [8]);
    });

    it('does not flag output of command-line programs or prints switched on by a flag', () => {
      assert.deepEqual(check(code('import argparse', 'def run(path):', '    print(path)'), 'python'), []);
      const src = code('def run(self):', '    if self.verb:', '        print(1)', '    if PRINT_TIMING:', '        print(2)', '    if fingerprint:', '        print(3)');
      assert.deepEqual(lines(check(src, 'python')), [7]);
    });

    it('does not flag prints into captured or redirected output, or bare line breaks', () => {
      const src = code(
        'def test_report(self):',
        '    with support.captured_stdout() as stdout:',
        '        print("hello")',
        '    with contextlib.redirect_stdout(buf), open(path) as f:',
        '        if f:',
        '            print(report)',
        '    print()',
        '    print(state)',
        '    self.assertEqual(stdout.getvalue(), "hello\\n")',
      );
      assert.deepEqual(lines(check(src, 'python')), [8]);
    });

    it('does not flag prints the author marked or formatted as intended', () => {
      const src = code(
        'print(a)  # noqa: T201',
        'print(b)  # noqa',
        'if args.verbose:',
        '    print(state)',
        'if self.debug: print(state)',
        'print("progress", end="")',
        'print(c, flush=True)',
        'print(d)  # noqa: E501',
        'print(e)',
        'if ready:',
        '    print(f)',
      );
      assert.deepEqual(lines(check(src, 'python')), [8, 9, 11]);
    });

    it('honours the flagPrint option', () => {
      const src = code('print(a)', 'breakpoint()');
      assert.deepEqual(lines(check(src, 'python', { flagPrint: false })), [2]);
    });

    it('handles CRLF line endings', () => {
      const src = 'def f(x):\r\n    print(x)\r\n\r\ndef g(x):\r\n    breakpoint()\r\n    return x\r\n';
      assert.equal(fixAll(src, check(src, 'python'), true), 'def f(x):\r\n    pass\r\n\r\ndef g(x):\r\n    return x\r\n');
    });
  });

  describe('C#', () => {
    it('removes Debug, Trace and Debugger calls', () => {
      const src = code(
        'public int Sum(int[] values)',
        '{',
        '    Debug.WriteLine("sum");',
        '    System.Diagnostics.Trace.WriteLine(values.Length);',
        '    Debugger.Break();',
        '    return values.Sum();',
        '}',
      );
      const issues = check(src, 'csharp');
      assert.deepEqual(
        issues.map((i) => i.message),
        ['Debug leftover: Debug.WriteLine', 'Debug leftover: System.Diagnostics.Trace.WriteLine', 'Debug leftover: Debugger.Break'],
      );
      assert.equal(fixAll(src, issues, true), code('public int Sum(int[] values)', '{', '    return values.Sum();', '}'));
    });

    it('reports Unity Debug.Log but not its error and warning variants', () => {
      const src = code(
        'void Update()',
        '{',
        '    Debug.Log("tick");',
        '    Debug.LogError("broken");',
        '    Debug.LogWarning("slow");',
        '    Debug.LogException(ex);',
        '    Debug.Assert(ok);',
        '}',
      );
      assert.deepEqual(lines(check(src, 'csharp')), [3]);
    });

    it('does not flag the implementation of logging methods', () => {
      const src = code(
        'public sealed class Diagnostics',
        '{',
        '    public void Warn(string message) => Console.WriteLine(message);',
        '    public void Save()',
        '    {',
        '        Console.WriteLine("saved");',
        '    }',
        '}',
      );
      assert.deepEqual(lines(check(src, 'csharp')), [6]);
    });

    it('does not flag debug output compiled only into debug builds', () => {
      const src = code(
        'class Foo',
        '{',
        '    [Conditional("DEBUG")]',
        '    private void DumpState()',
        '    {',
        '        Debug.WriteLine(state);',
        '    }',
        '    public void Run()',
        '    {',
        '#if DEBUG',
        '        Debug.WriteLine("debug build");',
        '#else',
        '        Debug.WriteLine("release build");',
        '#endif',
        '        Debug.Log("always");',
        '    }',
        '}',
      );
      assert.deepEqual(lines(check(src, 'csharp')), [13, 15]);
    });

    it('reports Console output in library code only', () => {
      const library = code('class Parser', '{', '    void Parse()', '    {', '        Console.WriteLine("parsing");', '    }', '}');
      assert.deepEqual(lines(check(library, 'csharp')), [5]);
      const program = code('class App', '{', '    static async Task Main(string[] args)', '    {', '        Console.WriteLine("hi");', '    }', '}');
      assert.deepEqual(check(program, 'csharp'), []);
      assert.deepEqual(check(code('using System;', 'Console.WriteLine("top-level");'), 'csharp'), []);
      assert.deepEqual(checkFile(library, 'csharp', 'src/Program.cs'), []);
    });

    it('allows Console output in output methods but not Debug output', () => {
      const src = code('class Cli', '{', '    static void ShowHelp()', '    {', '        Console.WriteLine("usage");', '        Debug.WriteLine("help shown");', '    }', '}');
      assert.deepEqual(lines(check(src, 'csharp')), [6]);
    });

    it('checks interpolated strings for side effects', () => {
      const src = code('void F()', '{', '    Debug.WriteLine($"Count: {items.Count}");', '    Debug.WriteLine($"Next: {Next()}");', '}');
      assert.deepEqual(safeties(check(src, 'csharp')), ['safe', 'review']);
    });

    it('does not flag legitimate code', () => {
      const src = code(
        'void F()',
        '{',
        '    _logger.LogDebug("x");',
        '    Logger.Debug("x");',
        '    MyApp.Debug.WriteLine("x");',
        '    var s = "Debug.WriteLine(x)";',
        '    // Debug.WriteLine(x);',
        '    Trace.TraceInformation("x");',
        '    Debug.Assert(x > 0);',
        '}',
      );
      assert.deepEqual(check(src, 'csharp'), []);
    });

    it('offers no fix for expression-bodied members', () => {
      const issues = check(code('Action<int> log = x => Debug.WriteLine(x);'), 'csharp');
      assert.equal(issues.length, 1);
      assert.equal(issues[0].fix, undefined);
    });

    it('offers no fix after a preprocessor directive that may sit in a brace-less if', () => {
      const src = code(
        'void F()',
        '{',
        '    if (ready)',
        '#if UNITY_EDITOR',
        '        Debug.Log("ready");',
        '#endif',
        '    Run();',
        '#if UNITY_EDITOR',
        '    Debug.Log("ran");',
        '#endif',
        '}',
      );
      assert.deepEqual(safeties(check(src, 'csharp')), [undefined, 'safe']);
    });
  });

  describe('Java', () => {
    it('removes System.out/err calls outside main', () => {
      const src = code('int total(List<Integer> xs) {', '    System.out.println("xs=" + xs);', '    System.err.printf("%d%n", xs.size());', '    return xs.size();', '}');
      const issues = check(src, 'java');
      assert.deepEqual(
        issues.map((i) => i.message),
        ['Debug leftover: System.out.println', 'Debug leftover: System.err.printf'],
      );
      assert.equal(fixAll(src, issues, true), code('int total(List<Integer> xs) {', '    return xs.size();', '}'));
    });

    it('reports printStackTrace() with a review fix', () => {
      const src = code('try {', '    run();', '} catch (IOException e) {', '    e.printStackTrace();', '}');
      const issues = check(src, 'java');
      assert.equal(issues[0].message, 'Debug leftover: e.printStackTrace');
      assert.equal(issues[0].fix?.safety, 'review');
      assert.equal(fixAll(src, issues, true), src);
      assert.equal(fixAll(src, issues), code('try {', '    run();', '} catch (IOException e) {', '}'));
    });

    it('keeps the space after new in the reported callee', () => {
      const issues = check(code('void fail(String msg) {', '    new RuntimeException(msg).printStackTrace();', '}'), 'java');
      assert.deepEqual(
        issues.map((i) => i.message),
        ['Debug leftover: new RuntimeException(msg).printStackTrace'],
      );
    });

    it('does not flag stack traces printed by a logging class', () => {
      const src = code('final class ConsoleLog {', '    static void error(Throwable t) {', '        t.printStackTrace();', '    }', '}');
      assert.deepEqual(check(src, 'java'), []);
    });

    it('does not flag output in classes whose job is printing', () => {
      const src = code(
        'class ShowInfo {',
        '    static void tls(boolean verbose) {',
        '        System.out.println("Enabled Protocols");',
        '    }',
        '}',
        'class Showcase {',
        '    void run() {',
        '        System.out.println("x");',
        '    }',
        '}',
      );
      assert.deepEqual(lines(check(src, 'java')), [8]);
    });

    it('does not flag output in logging helpers', () => {
      const src = code('class Parser {', '    private void debug(String msg) {', '        System.out.println(msg);', '    }', '}');
      assert.deepEqual(check(src, 'java'), []);
      assert.deepEqual(check(code('def log(msg):', '    print(msg)'), 'python'), []);
    });

    it('does not flag main methods, loggers or stack traces written to a target', () => {
      const src = code(
        'public class Tool {',
        '    public static void main(String[] args) throws IOException {',
        '        if (args.length == 0) {',
        '            System.out.println("usage: tool <file>");',
        '            System.exit(1);',
        '        }',
        '    }',
        '    void log(Exception e, PrintWriter out) {',
        '        e.printStackTrace(out);',
        '        out.println("done");',
        '        logger.info("System.out.println");',
        '        // System.out.println(e);',
        '    }',
        '}',
      );
      assert.deepEqual(check(src, 'java'), []);
    });

    it('does not flag usage printers', () => {
      const src = code('class Cli {', '    private static void printUsage() throws IOException {', '        System.err.println("usage: cli <cmd>");', '    }', '}');
      assert.deepEqual(check(src, 'java'), []);
    });

    it('does not flag System.out in classes with a main method, but still flags printStackTrace', () => {
      const src = code(
        'public class Tool {',
        '    public static void main(String args[]) {',
        '        new Tool().run();',
        '    }',
        '    void run() {',
        '        System.out.println("signed");',
        '        try { sign(); } catch (IOException e) {',
        '            e.printStackTrace();',
        '        }',
        '    }',
        '}',
      );
      assert.deepEqual(lines(check(src, 'java')), [8]);
    });

    it('offers no fix for the body of a brace-less if', () => {
      const issues = check(code('if (ready)', '    System.out.println(state);', 'run();'), 'java');
      assert.equal(issues.length, 1);
      assert.equal(issues[0].fix, undefined);
    });

    it('does not flag output behind a debug flag or marked NOSONAR', () => {
      const src = code(
        'void run() {',
        '    if (DEBUG) {',
        '        System.out.println(state);',
        '    }',
        '    System.out.println(total); // NOSONAR',
        '    System.out.println(state);',
        '}',
      );
      assert.deepEqual(lines(check(src, 'java')), [6]);
    });
  });

  describe('Lua', () => {
    it('removes print and debug.debug()', () => {
      const src = code('local function add(a, b)', '  print(a, b)', '  debug.debug()', '  return a + b', 'end');
      const issues = check(src, 'lua');
      assert.deepEqual(
        issues.map((i) => i.message),
        ['Debug leftover: print', 'Debug leftover: debug.debug'],
      );
      assert.equal(fixAll(src, issues, true), code('local function add(a, b)', '  return a + b', 'end'));
    });

    it('checks arguments and expression context', () => {
      const src = code('print(string.format("%d", n), tostring(x))', 'print(compute())', 'local y =', '  print(x)');
      const issues = check(src, 'lua');
      assert.deepEqual(safeties(issues), ['safe', 'review', undefined]);
    });

    it('offers no fix when the call is all that keeps its neighbours apart', () => {
      const src = code('local a = f', 'print(x);', '(g)()', 'local b = 1', 'print(y);', 'run()');
      assert.deepEqual(safeties(check(src, 'lua')), [undefined, 'safe']);
    });

    it('does not flag legitimate code', () => {
      const src = code(
        'function print(msg) io.write(msg) end',
        'local function print2(msg) end',
        'obj:print("x")',
        'self.print("x")',
        '-- print(x)',
        'local s = "print(x)"',
        'local t = [[print(x)]]',
        'debug.traceback()',
        'local function log(...)',
        '  print(...)',
        'end',
      );
      assert.deepEqual(check(src, 'lua'), []);
    });

    it('honours the flagPrint option', () => {
      assert.deepEqual(lines(check(code('print(a)', 'debug.debug()'), 'lua', { flagPrint: false })), [2]);
    });
  });

  it('does not run on style sheets', () => {
    assert.deepEqual(check('a { content: "console.log(1)"; }', 'css'), []);
  });

  describe('performance', () => {
    function assertFast(src: string, languageId: string): void {
      const started = Date.now();
      check(src, languageId);
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    }

    it('scans calls nested in thousands of blocks quickly', () => {
      assertFast('{'.repeat(50000) + 'console.log(a)\n'.repeat(20000) + '}'.repeat(50000), 'javascript');
    });

    it('scans a long line of Python statements quickly', () => {
      assertFast('print(x); '.repeat(50000), 'python');
    });

    it('scans long Python blocks quickly', () => {
      assertFast('def f():\n' + '    print(x)\n'.repeat(40000), 'python');
    });

    it('scans many output functions quickly', () => {
      assertFast('def show_x():\n    print(1)\n'.repeat(20000), 'python');
      assertFast('function info(m) { console.log(m); }\n'.repeat(14000), 'javascript');
    });

    /** Runs the rule and checks it took less than 1.5 s – generous, so that slow CI machines do not fail. */
    function checkWithin1500ms(src: string, languageId: string): Issue[] {
      const started = Date.now();
      const issues = check(src, languageId);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1500, `took ${elapsed} ms`);
      return issues;
    }

    it('searches the script regions of a large HTML file in one pass, not once per region', () => {
      assert.equal(checkWithin1500ms('<script>console.log(1)</script>\n'.repeat(15000), 'html').length, 15000);
      assert.equal(checkWithin1500ms('<style>a{}</style>\n'.repeat(20000), 'html').length, 0);
      assert.equal(checkWithin1500ms('<script>console.log(1)</script>\n<style>a{}</style>\n'.repeat(10000), 'html').length, 10000);
      // No match after a region used to mean a search to the end of the file for every region.
      assert.equal(checkWithin1500ms('<script>f()</script>\n'.repeat(50000), 'html').length, 0);
    });

    it('reads a bounded condition before `&&` on long minified lines', () => {
      assert.equal(checkWithin1500ms('x&&console.log(1);'.repeat(40000), 'javascript').length, 40000);
      // The switch is still found right before `&&`, but not 400 characters back on the same line.
      const src = 'verbose&&console.log(1);' + 'f();'.repeat(100) + 'x&&console.log(2);' + 'f();'.repeat(100) + 'options.verbose&&console.log(3);';
      assert.deepEqual(
        check(src, 'javascript').map((i) => i.snippet),
        ['console.log(2)'],
      );
    });

    it('scans a long one-line Python block quickly', () => {
      assert.equal(checkWithin1500ms('if x: ' + 'print(1); '.repeat(30000), 'python').length, 30000);
    });
  });
});
