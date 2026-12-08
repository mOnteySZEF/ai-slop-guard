/**
 * Rules do not see slop-guard suppressions; the scanner applies them to the
 * findings afterwards. A fix may be shared by sibling findings (one edit that
 * removes every unused name of an import list), so the scanner drops the fix
 * of any finding whose edits touch a suppressed finding of the same rule,
 * while the finding itself stays reported.
 */
import * as assert from 'node:assert/strict';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { Finding, Issue, Rule, RuleId, ScanOptions } from '../../../src/core/types';
import { unusedImportRule } from '../../../src/rules/unusedImport';
import { code, fixAll, run, sourceFile } from '../helpers';

/** Issues of the unused-import rule, through the real scanner. */
function unusedImports(src: string, languageId: string, options: Partial<ScanOptions> = {}): Issue[] {
  return run(unusedImportRule, src, languageId, options);
}

/** What the rule itself reports, before the scanner applies suppressions. */
function ruleFindings(src: string, languageId: string): Finding[] {
  return unusedImportRule.check(sourceFile(src, languageId), defaultOptions());
}

/** Asserts that `unused` are reported without a fix and that Fix All leaves the text alone. */
function expectKeptWithoutFix(src: string, languageId: string, unused: string[]): void {
  const issues = unusedImports(src, languageId);
  assert.deepEqual(
    issues.map((i) => i.key),
    unused,
  );
  for (const issue of issues) {
    assert.equal(issue.fix, undefined, `${issue.key} must not carry a fix`);
  }
  assert.equal(fixAll(src, issues), src);
}

/**
 * A test rule that reports every `HIT` word; each finding carries `editFor`
 * applied to the offsets of all the rule's findings, like a shared fix.
 */
function sharedFixRule(id: RuleId, editFor: (hits: number[]) => { start: number; end: number; newText: string }): Rule {
  return {
    id,
    languages: 'all',
    check(file) {
      const hits = file.wordOccurrences('HIT', { in: 'code' });
      return hits.map((start, i) => ({
        start,
        end: start + 3,
        message: 'hit',
        key: String(i),
        fix: { title: 'remove', safety: 'safe' as const, edits: [editFor(hits)] },
      }));
    },
  };
}

function scanWith(src: string, rules: readonly Rule[], options: Partial<ScanOptions> = {}): Issue[] {
  return scan(sourceFile(src, 'typescript'), { ...defaultOptions(), ...options }, rules).issues;
}

describe('scanner: fixes that would edit suppressed findings', () => {
  describe('unused-import (S-B)', () => {
    it('keeps a Python name suppressed by slop-guard-ignore-next-line (S-B repro)', () => {
      const src = code(
        'from os.path import (',
        '    join,',
        '    # slop-guard-ignore-next-line',
        '    exists,',
        '    isdir,',
        '    getsize,',
        ')',
        '',
        '',
        'def f():',
        '    return join("a", "b")',
      );
      expectKeptWithoutFix(src, 'python', ['isdir', 'getsize']);
    });

    it('keeps a Python name suppressed by a trailing slop-guard-ignore-line', () => {
      const src = code('from os.path import (', '    join,', '    exists,  # slop-guard-ignore-line', '    isdir,', ')', '', '', 'def f():', '    return join("a", "b")');
      // The rule cannot see the suppression and offers one shared edit that deletes `exists` too.
      const shared = ruleFindings(src, 'python').find((f) => f.key === 'isdir')?.fix?.edits[0];
      assert.ok(shared && src.slice(shared.start, shared.end).includes('exists'));
      expectKeptWithoutFix(src, 'python', ['isdir']);
    });

    it('keeps a Python name inside a slop-guard-disable / slop-guard-enable range', () => {
      const right = code('from os.path import (', '    join,', '    # slop-guard-disable', '    exists,', '    # slop-guard-enable', '    isdir,', ')', '', 'print(join("a", "b"))');
      expectKeptWithoutFix(right, 'python', ['isdir']);
      const around = code('# slop-guard-disable', 'from os.path import (', '    exists,', '    # slop-guard-enable', '    join,', '    isdir,', ')', '', 'print(join("a", "b"))');
      expectKeptWithoutFix(around, 'python', ['isdir']);
    });

    it('keeps a TypeScript name suppressed by a trailing or next-line comment', () => {
      const trailing = code('import {', '  alpha,', '  beta, // slop-guard-ignore-line', '  gamma,', '} from "./m";', '', 'export const x = alpha;');
      expectKeptWithoutFix(trailing, 'typescript', ['gamma']);
      const above = code('import {', '  alpha,', '  // slop-guard-ignore-next-line', '  beta,', '  gamma,', '  delta,', '} from "./m";', '', 'export const x = alpha;');
      expectKeptWithoutFix(above, 'typescript', ['gamma', 'delta']);
    });

    it('still fixes the names when the suppression is for another rule', () => {
      const src = code('from os.path import (', '    join,', '    exists,  # slop-guard-ignore-line vague-todo', '    isdir,', ')', '', 'print(join("a", "b"))');
      const issues = unusedImports(src, 'python');
      assert.deepEqual(
        issues.map((i) => i.key),
        ['exists', 'isdir'],
      );
      assert.equal(fixAll(src, issues, true), code('from os.path import (', '    join,', ')', '', 'print(join("a", "b"))'));
    });

    it('still fixes a statement whose suppressed name is not part of the edit', () => {
      const src = code("import { a } from 'a'; // slop-guard-ignore-line", "import { b } from 'b';", 'export {};');
      const issues = unusedImports(src, 'typescript');
      assert.deepEqual(
        issues.map((i) => i.key),
        ['b'],
      );
      assert.equal(fixAll(src, issues, true), code("import { a } from 'a'; // slop-guard-ignore-line", 'export {};'));
    });
  });

  describe('any rule', () => {
    const deleteAllHits = (hits: number[]) => ({ start: hits[0], end: hits[hits.length - 1] + 3, newText: '' });
    const src = code('HIT;', '// slop-guard-ignore-next-line', 'HIT;');

    it('drops a shared fix that would edit a suppressed finding, but keeps the finding', () => {
      const issues = scanWith(src, [sharedFixRule('debug-statement', deleteAllHits)]);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].start, 0);
      assert.equal(issues[0].fix, undefined);
    });

    it('honours rule lists: only a suppression of the same rule counts', () => {
      const same = code('HIT;', '// slop-guard-ignore-next-line debug-statement', 'HIT;');
      assert.equal(scanWith(same, [sharedFixRule('debug-statement', deleteAllHits)])[0].fix, undefined);
      const other = code('HIT;', '// slop-guard-ignore-next-line vague-todo', 'HIT;');
      const issues = scanWith(other, [sharedFixRule('debug-statement', deleteAllHits)]);
      assert.equal(issues.length, 2);
      assert.ok(issues.every((i) => i.fix !== undefined));
    });

    it('ignores suppressed findings of other rules', () => {
      const onlyTodo = code('HIT;', '// slop-guard-ignore-next-line vague-todo', 'HIT;');
      const issues = scanWith(onlyTodo, [sharedFixRule('debug-statement', deleteAllHits), sharedFixRule('vague-todo', deleteAllHits)]);
      assert.deepEqual(
        issues.map((i) => [i.ruleId, i.fix !== undefined]),
        [
          ['debug-statement', true],
          ['vague-todo', false],
          ['debug-statement', true],
        ],
      );
    });

    it('keeps fixes whose edits only touch the edge of a suppressed finding', () => {
      const upTo = (hits: number[]) => ({ start: 0, end: hits[hits.length - 1], newText: '' });
      assert.ok(scanWith(src, [sharedFixRule('debug-statement', upTo)])[0].fix);
      const insertAtStart = (hits: number[]) => ({ start: hits[hits.length - 1], end: hits[hits.length - 1], newText: 'x' });
      assert.ok(scanWith(src, [sharedFixRule('debug-statement', insertAtStart)])[0].fix);
      const insertInside = (hits: number[]) => ({ start: hits[hits.length - 1] + 1, end: hits[hits.length - 1] + 1, newText: 'x' });
      assert.equal(scanWith(src, [sharedFixRule('debug-statement', insertInside)])[0].fix, undefined);
    });

    it('does not count findings filtered out by changed-line ranges as suppressed', () => {
      const plain = code('HIT;', '', 'HIT;');
      const issues = scanWith(plain, [sharedFixRule('debug-statement', deleteAllHits)], { lineRanges: [{ start: 0, end: 0 }] });
      assert.equal(issues.length, 1);
      assert.ok(issues[0].fix);
    });

    it('keeps ids and the score unchanged', () => {
      const rule = sharedFixRule('debug-statement', deleteAllHits);
      const noShared = sharedFixRule('debug-statement', (hits) => ({ start: hits[0], end: hits[0] + 3, newText: '' }));
      const dropped = scan(sourceFile(src, 'typescript'), defaultOptions(), [rule]);
      const kept = scan(sourceFile(src, 'typescript'), defaultOptions(), [noShared]);
      assert.equal(dropped.issues[0].fix, undefined);
      assert.ok(kept.issues[0].fix);
      assert.equal(dropped.issues[0].id, kept.issues[0].id);
      assert.deepEqual(dropped.score, kept.score);
    });
  });
});
