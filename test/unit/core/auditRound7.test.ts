/**
 * Regressions from the round-7 re-audit: a `/` after a TypeScript type literal
 * or a modified class body, `print` under `fileinput` in-place rewriting, and
 * many block comments after code on one line.
 */
import * as assert from 'node:assert/strict';
import { applyEdits, planFixes } from '../../../src/core/fixEngine';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import { ALL_RULES } from '../../../src/rules';
import { code, sourceFile } from '../helpers';

/** Applies the safe fixes of all rules, as Safe Auto-Fix does. */
function safeFixed(text: string, languageId: string): string {
  const issues = scan(sourceFile(text, languageId, 'mod'), defaultOptions(), ALL_RULES).issues;
  return applyEdits(text, planFixes(issues.filter((i) => i.fix?.safety === 'safe'), text.length).edits);
}

function ruleIssues(text: string, languageId: string, ruleId: string) {
  return scan(sourceFile(text, languageId, 'mod'), defaultOptions(), ALL_RULES).issues.filter((i) => i.ruleId === ruleId);
}

describe('round-7 re-audit regressions', () => {
  describe('a / after a closing brace that may end a type or a declaration', () => {
    const tail = ['/["\']/.test(s) && f("// Here\'s the updated code with error handling");', 'declare const s: string;', 'declare function f(x: string): void;', ''];

    for (const head of ['type Q = { a: 1 }', 'type Q = A & { a: 1 }', 'export type Q = {}', 'abstract class A {}', 'declare class A {}', 'export abstract class A {}', '@dec class A {}']) {
      it(`keeps the string after \`${head}\``, () => {
        const text = code(head, ...tail);
        assert.equal(safeFixed(text, 'typescript'), text);
      });
    }

    it('keeps a template literal after a type alias (a silent change before)', () => {
      const text = code('type Q = {}', "/`/.test(s) || console.info(`// Here's the updated code with error handling", '`);', 'declare const s: string;', 'export type { Q };', '');
      assert.equal(safeFixed(text, 'typescript'), text);
    });

    it('still removes AI comments after a block statement, where the slash is a regex', () => {
      const text = code('if (a) {}', "/x/.test(s); // Here's the updated code", '');
      assert.equal(safeFixed(text, 'javascript'), code('if (a) {}', '/x/.test(s);', ''));
    });
  });

  describe('print under fileinput in-place rewriting', () => {
    it('does not report print inside fileinput.input(..., inplace=True)', () => {
      const text = code('import fileinput', '', '', 'def shout(path):', '    with fileinput.input(path, inplace=True) as f:', '        for line in f:', '            print(line.upper())', '');
      assert.deepEqual(ruleIssues(text, 'python', 'debug-statement'), []);
      assert.equal(safeFixed(text, 'python'), text);
    });

    it('does not report print with a positional inplace argument or a FileInput object', () => {
      const positional = code('import fileinput', 'for line in fileinput.input(paths, True):', '    print(line.rstrip().upper())', '');
      assert.deepEqual(ruleIssues(positional, 'python', 'debug-statement'), []);
      const object = code('from fileinput import FileInput', 'fi = FileInput(files=paths,', '               inplace=1)', 'for line in fi:', '    print(line.strip())', '');
      assert.deepEqual(ruleIssues(object, 'python', 'debug-statement'), []);
    });

    it('still reports print in files that do not rewrite in place', () => {
      const text = code('import fileinput', 'for line in fileinput.input(paths):', '    total += len(line)', 'def f(x):', '    print(x)', '    return x', '');
      assert.equal(ruleIssues(text, 'python', 'debug-statement').length, 1);
    });
  });

  it('scans a line of code followed by many block comments in linear time', () => {
    const text = 'let a = 1; ' + '/* c */ '.repeat(32768) + '\n';
    const started = Date.now();
    scan(sourceFile(text, 'javascript', 'mod'), defaultOptions(), ALL_RULES);
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  });
});
