import * as assert from 'node:assert/strict';
import { applyEdits, planFixes } from '../../../src/core/fixEngine';
import { deleteLinesEdit, removeCommentEdit, removeStatementEdit } from '../../../src/core/fixes';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import { computeScore } from '../../../src/core/score';
import type { Issue, Rule } from '../../../src/core/types';
import { code, sourceFile } from '../helpers';

/** A tiny test rule: flags every `BAD` token, fix removes the statement. */
const badRule: Rule = {
  id: 'debug-statement',
  languages: 'all',
  check(file) {
    return file.wordOccurrences('BAD', { in: 'code' }).map((start) => {
      const edit = removeStatementEdit(file, start, start + 3);
      return {
        start,
        end: start + 3,
        message: 'bad',
        fix: edit ? { title: 'remove', safety: 'safe' as const, edits: [edit] } : undefined,
      };
    });
  },
};

function fakeIssue(id: string, edits: Array<[number, number, string]>): Issue {
  return {
    id,
    ruleId: 'debug-statement',
    category: 'debug',
    severity: 'warning',
    start: edits[0][0],
    end: edits[0][1],
    message: id,
    weight: 1,
    snippet: id,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    fix: { title: id, safety: 'safe', edits: edits.map(([start, end, newText]) => ({ start, end, newText })) },
  };
}

describe('fix engine', () => {
  it('applies non-overlapping edits and merges identical ones', () => {
    const plan = planFixes(
      [fakeIssue('a', [[0, 2, '']]), fakeIssue('b', [[0, 2, '']]), fakeIssue('c', [[4, 5, 'X']])],
      10,
    );
    assert.equal(plan.applied.length, 3);
    assert.equal(plan.edits.length, 2);
    assert.equal(applyEdits('0123456789', plan.edits), '23X56789');
  });

  it('skips an issue whose edits conflict, never applying it partially', () => {
    const plan = planFixes([fakeIssue('a', [[0, 5, '']]), fakeIssue('b', [[3, 4, ''], [8, 9, '']])], 10);
    assert.deepEqual(
      plan.applied.map((i) => i.id),
      ['a'],
    );
    assert.deepEqual(
      plan.skipped.map((s) => [s.issue.id, s.reason]),
      [['b', 'conflict']],
    );
  });

  it('rejects out-of-range edits', () => {
    const plan = planFixes([fakeIssue('a', [[5, 50, '']])], 10);
    assert.equal(plan.skipped[0].reason, 'invalid');
  });
});

describe('fix builders', () => {
  it('deletes lines and tidies doubled blank lines', () => {
    const src = code('a', '', 'x', '', 'b');
    const file = sourceFile(src, 'javascript');
    assert.equal(applyEdits(src, [deleteLinesEdit(file, 2, 2)]), code('a', '', 'b'));
  });

  it('removes trailing, standalone and JSX comments', () => {
    const src = code('foo(); // note', '// alone', 'bar(/* x */ 1);', 'const el = (', '  <div>', '    {/* <Old /> */}', '  </div>', ');');
    const file = sourceFile(src, 'typescriptreact');
    const edits = file.comments.map((c) => removeCommentEdit(file, c)!);
    assert.equal(applyEdits(src, edits), code('foo();', 'bar(1);', 'const el = (', '  <div>', '  </div>', ');'));
  });

  it('refuses to remove the body of a brace-less if', () => {
    const src = code('if (debug)', '  BAD;', 'next();');
    const file = sourceFile(src, 'javascript');
    assert.equal(removeStatementEdit(file, src.indexOf('BAD'), src.indexOf('BAD') + 3), undefined);
  });

  it('removes statements in no-semicolon style code', () => {
    const src = code('const a = foo()', 'BAD', 'count++', 'BAD', 'next()');
    const result = scan(sourceFile(src, 'javascript'), defaultOptions(), [badRule]);
    const plan = planFixes(result.issues, src.length);
    assert.equal(applyEdits(src, plan.edits), code('const a = foo()', 'count++', 'next()'));
  });

  it('replaces the only statement of a Python block with pass', () => {
    const src = code('def f():', '    BAD', '', 'def g():', '    BAD', '    return 1');
    const result = scan(sourceFile(src, 'python'), defaultOptions(), [badRule]);
    const plan = planFixes(result.issues, src.length);
    assert.equal(applyEdits(src, plan.edits), code('def f():', '    pass', '', 'def g():', '    return 1'));
  });

  it('does not remove statements that share a line with other code', () => {
    const src = 'x = 1; BAD;';
    const file = sourceFile(src, 'javascript');
    assert.equal(removeStatementEdit(file, src.indexOf('BAD'), src.indexOf('BAD') + 3), undefined);
  });
});

describe('scanner', () => {
  it('honours suppression comments', () => {
    const src = code(
      'BAD;',
      '// slop-guard-ignore-next-line',
      'BAD;',
      'BAD; // slop-guard-ignore-line debug-statement',
      'BAD; // slop-guard-ignore-line unused-import',
      '// slop-guard-disable',
      'BAD;',
      '// slop-guard-enable',
      'BAD;',
    );
    const result = scan(sourceFile(src, 'javascript'), defaultOptions(), [badRule]);
    assert.deepEqual(
      result.issues.map((i) => i.range.start.line + 1),
      [1, 5, 9],
    );
  });

  it('ignores the whole file with slop-guard-ignore-file', () => {
    const src = code('// slop-guard-ignore-file', 'BAD;');
    const result = scan(sourceFile(src, 'javascript'), defaultOptions(), [badRule]);
    assert.equal(result.issues.length, 0);
    assert.equal(result.fileIgnored, true);
  });

  it('filters by git line ranges and severity settings', () => {
    const src = code('BAD;', 'BAD;', 'BAD;');
    const ranged = scan(sourceFile(src, 'javascript'), { ...defaultOptions(), lineRanges: [{ start: 1, end: 1 }] }, [badRule]);
    assert.equal(ranged.issues.length, 1);
    const off = scan(sourceFile(src, 'javascript'), { ...defaultOptions(), severities: { 'debug-statement': 'off' } }, [badRule]);
    assert.equal(off.issues.length, 0);
    const err = scan(sourceFile(src, 'javascript'), { ...defaultOptions(), severities: { 'debug-statement': 'error' } }, [badRule]);
    assert.equal(err.issues[0].severity, 'error');
  });

  it('produces stable ids that survive edits above', () => {
    const a = scan(sourceFile(code('x;', 'BAD;'), 'javascript'), defaultOptions(), [badRule]);
    const b = scan(sourceFile(code('x;', 'y;', 'z;', 'BAD;'), 'javascript'), defaultOptions(), [badRule]);
    assert.equal(a.issues[0].id, b.issues[0].id);
  });

  it('isolates crashing rules', () => {
    const boom: Rule = {
      id: 'vague-todo',
      languages: 'all',
      check() {
        throw new Error('boom');
      },
    };
    const result = scan(sourceFile('BAD;', 'javascript'), defaultOptions(), [boom, badRule]);
    assert.equal(result.errors.length, 1);
    assert.equal(result.issues.length, 1);
  });
});

describe('score', () => {
  it('is 100 for a clean file and decreases with issues', () => {
    const file = sourceFile(code('a();', 'b();'), 'javascript');
    assert.equal(computeScore(file, []).score, 100);
    const issues = scan(sourceFile(code('BAD;', 'BAD;', 'BAD;'), 'javascript'), defaultOptions(), [badRule]).issues;
    const score = computeScore(file, issues);
    assert.ok(score.score < 100 && score.score > 0);
    assert.equal(score.byCategory.debug, 3);
  });
});
