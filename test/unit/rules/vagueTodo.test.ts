import * as assert from 'node:assert/strict';
import type { Issue, ScanOptions } from '../../../src/core/types';
import { vagueTodoRule } from '../../../src/rules/vagueTodo';
import { code, lines, run } from '../helpers';

const VAGUE = (marker: string): string => `${marker} without context – say what is missing and link a ticket or owner`;

function check(src: string, languageId: string, options: Partial<ScanOptions> = {}): Issue[] {
  return run(vagueTodoRule, src, languageId, options);
}

function snippets(issues: readonly Issue[]): string[] {
  return issues.map((i) => i.snippet);
}

describe('vague-todo', () => {
  it('reports bare and generic markers with the marker in the message', () => {
    const src = code(
      '// TODO',
      '// TODO: implement this',
      '// FIXME: fix later',
      '// XXX',
      '// HACK',
      '// TBD',
      '// BUG: broken',
      '// todo: add validation',
      '// Fixme: handle errors',
    );
    const issues = check(src, 'typescript');
    assert.deepEqual(lines(issues), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(
      issues.map((i) => i.message),
      [VAGUE('TODO'), VAGUE('TODO'), VAGUE('FIXME'), VAGUE('XXX'), VAGUE('HACK'), VAGUE('TBD'), VAGUE('BUG'), VAGUE('TODO'), VAGUE('FIXME')],
    );
    assert.ok(issues.every((i) => i.fix === undefined));
  });

  it('reports from the marker to the end of its line', () => {
    const src = code('const limit = 10; // TODO: change this  ', '/**', ' * Loads users.', ' * @todo add tests', ' */');
    const issues = check(src, 'typescript');
    assert.deepEqual(snippets(issues), ['TODO: change this', '@todo add tests']);
    assert.equal(src.slice(issues[0].start, issues[0].end), 'TODO: change this');
    assert.deepEqual(lines(issues), [1, 4]);
  });

  it('treats stock phrases as vague even when they are long', () => {
    const src = code('// TODO: Need to clean up this code section.', '// TODO: we should add error handling here properly');
    assert.deepEqual(lines(check(src, 'javascript')), [1, 2]);
  });

  it('accepts markers with a reference, an owner or a real description', () => {
    const src = code(
      '// TODO(#123): x',
      '// TODO: JIRA-42 migrate',
      '// TODO(alice): refactor',
      '// FIXME: see https://github.com/acme/app/issues/9',
      '// FIXME: the parser drops BOMs on Windows; normalize before hashing',
      '// TODO: support RTL languages in the toolbar layout',
      '// TODO: poprawić obsługę błędów w parserze konfiguracji',
      '/* HACK: Safari 16 ignores flex gap, so margins emulate it */',
    );
    assert.deepEqual(check(src, 'typescript'), []);
  });

  it('accepts short descriptions that name something specific', () => {
    const src = code(
      '// TODO: support Windows CRLF',
      '// TODO: refactor to use Set',
      '// FIXME: fix availability extraction',
      '// TODO add index to file',
      '// TODO(Python 3.10): use TypeGuard',
      '// XXX: fix svid_value',
      '// TODO: call parser.reset()',
      '// TODO: switch to sha256',
      '// TODO: support DES',
      '// XXX (see comment in testSend)',
    );
    assert.deepEqual(check(src, 'typescript'), []);
  });

  it('reports descriptions made only of generic words, however long', () => {
    const src = code(
      '// TODO: Implement actual logic',
      '// TODO: Add proper error handling',
      '// TODO: Add more test cases',
      '// TODO: Handle the error case appropriately',
      '// TODO: Add input validation',
      '// TODO: replace with real implementation',
      '// FIXME: cache',
      '// TODO: FIX THIS NOW',
      '// TODO: use it',
      '// TODO: refine error handling',
      '// TODO: feature not finished',
      '// TODO: FIX BUG',
      '// TODO: not sure this is needed',
    );
    assert.deepEqual(lines(check(src, 'typescript')), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it('reads the description from continuation lines', () => {
    const src = code(
      '// TODO: refactor',
      '//   the session handling to use the shared token store',
      '/*',
      ' * FIXME: cleanup',
      ' * tracked in PAY-17',
      ' */',
      '// TODO: optimize',
      '',
      '// Loads the configuration from disk.',
    );
    assert.deepEqual(lines(check(src, 'javascript')), [7]);
  });

  it('does not flag words that are not markers', () => {
    const src = code(
      'const todos = loadTodos();',
      'const TODOS = [];',
      '// Renders the todo list and the TODOS counter',
      '// Mastodon client for the timeline',
      'const placeholder = "XXX";',
      "const s = '// TODO: not a comment';",
      '// Fix the BUG where the cursor jumps',
      '// Phone format: XXX-XXX-XXXX',
      '// See TODO.md for the roadmap',
      '// eslint-disable-next-line no-console -- TODO remove',
      '// Debugging helpers, e.g. hack/bug trackers',
      '// See BUG-1234 for the original report',
      '// Flags placeholders such as `// TODO: implement this` or a bare `# FIXME`',
    );
    assert.deepEqual(check(src, 'typescript'), []);
  });

  it('skips license headers', () => {
    const src = code('/*', ' * Copyright (c) 2024 Acme. Licensed under MIT.', ' * TODO', ' */', 'export const x = 1;');
    assert.deepEqual(check(src, 'typescript'), []);
  });

  describe('languages', () => {
    it('Python', () => {
      const src = code('def f():', '    # TODO', '    x = 1  # FIXME: temp', '    s = "# TODO"', '    return x');
      assert.deepEqual(lines(check(src, 'python')), [2, 3]);
    });

    it('C# and Java', () => {
      assert.deepEqual(lines(check(code('/// TODO: document', 'void F() { } // TODO: handle errors'), 'csharp')), [1, 2]);
      assert.deepEqual(lines(check(code('/* TODO */', 'class A {}'), 'java')), [1]);
    });

    it('Lua', () => {
      assert.deepEqual(lines(check(code('-- TODO', '--[[ FIXME: later ]]', 'local s = "-- TODO"'), 'lua')), [1, 2]);
    });

    it('HTML with embedded script and style', () => {
      const src = code('<!-- TODO -->', '<script>', '  // FIXME', '</script>', '<style>', '  /* XXX: temp */', '</style>');
      assert.deepEqual(lines(check(src, 'html')), [1, 3, 6]);
    });

    it('CSS, SCSS and Less', () => {
      assert.deepEqual(lines(check('a { color: red; } /* TODO: fix */', 'css')), [1]);
      assert.deepEqual(lines(check(code('// HACK', '.a { b: c; }'), 'scss')), [1]);
      assert.deepEqual(lines(check(code('/* TBD */', '.a { b: c; }'), 'less')), [1]);
    });
  });

  describe('options', () => {
    it('todoRequireReference reports descriptive markers without a reference', () => {
      const src = code(
        '// TODO: migrate the session store to the Redis cluster',
        '// TODO(#88): migrate the session store to the Redis cluster',
        '// TODO',
      );
      const issues = check(src, 'typescript', { todoRequireReference: true });
      assert.deepEqual(lines(issues), [1, 3]);
      assert.equal(issues[0].message, 'TODO has no ticket reference or owner');
      assert.equal(issues[1].message, VAGUE('TODO'));
    });

    it('todoReferencePattern defines what counts as a reference', () => {
      const src = code('// TODO: PROJ-7', '// TODO: #12');
      assert.deepEqual(lines(check(src, 'typescript', { todoReferencePattern: 'PROJ-\\d+' })), [2]);
    });

    it('falls back to the default pattern when the configured one is invalid', () => {
      const src = code('// TODO: #12', '// TODO');
      assert.deepEqual(lines(check(src, 'typescript', { todoReferencePattern: '(' })), [2]);
    });
  });

  it('handles CRLF line endings', () => {
    const src = '// TODO: fix this\r\n/*\r\n * FIXME\r\n */\r\nx();\r\n';
    const issues = check(src, 'javascript');
    assert.deepEqual(lines(issues), [1, 3]);
    assert.deepEqual(
      issues.map((i) => src.slice(i.start, i.end)),
      ['TODO: fix this', 'FIXME'],
    );
  });

  it('honours suppression comments', () => {
    const src = code('// slop-guard-ignore-next-line vague-todo', '// TODO', '// TODO');
    assert.deepEqual(lines(check(src, 'typescript')), [3]);
  });

  it('reads each marker up to the next marker on its line', () => {
    const issues = check('// TODO: x TODO(#12): migrate the cache', 'typescript');
    assert.deepEqual(snippets(issues), ['TODO: x']);
  });

  it('scans long comment lines with many markers quickly', () => {
    for (const unit of ['TODO: ', 'x TODO ', '`TODO: x` ', 'TODO: fix this now please ']) {
      const started = Date.now();
      check('// ' + unit.repeat(Math.floor(512000 / unit.length)), 'typescript');
      assert.ok(Date.now() - started < 3000, `${unit}: took ${Date.now() - started} ms`);
    }
  });

  it('never throws on unusual input', () => {
    for (const src of ['//', '/*', '/* TODO', '// TODO(', '// TODO(unclosed: x', '// \u{1F600} TODO \u{1F600}', '']) {
      assert.doesNotThrow(() => check(src, 'typescript'));
    }
  });
});
