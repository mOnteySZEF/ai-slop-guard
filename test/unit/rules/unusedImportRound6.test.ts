/**
 * Round 6 regressions for `unused-import`:
 *  - R1: removing some names of an import must not leave a directive that
 *    reports itself when unused (`// @ts-expect-error` fails the build with
 *    TS2578, ESLint reports an unused `eslint-disable-next-line`, mypy an
 *    unused `# type: ignore`) with nothing to suppress, also when the cut
 *    stays on its line; a `# type: ignore[import-untyped]` on the first line
 *    of a multi-line Python import still lets the other lines go;
 *  - RECALL-2: a directive that counts lines and applies to a blank or comment
 *    line inside an import list does not block deleting the names below it;
 *  - R4: finding intent markers stays linear in the number of comments;
 *  - R5: a slop-guard suppression on a later line of a single-name multi-line
 *    import is honoured, so the import (and the comment) are kept;
 *  - promotion: partial cuts are refused where {@link editMovesPragma} says
 *    deleting their lines could move a pragma or a coding cookie.
 */
import * as assert from 'node:assert/strict';
import { editMovesPragma } from '../../../src/core/promotion';
import type { Issue, OffsetEdit } from '../../../src/core/types';
import { unusedImportRule } from '../../../src/rules/unusedImport';
import { code, fixAll, run, sourceFile } from '../helpers';

function check(src: string, languageId: string, fileName?: string): Issue[] {
  return run(unusedImportRule, src, languageId, {}, fileName);
}

function keys(issues: readonly Issue[]): Array<string | undefined> {
  return issues.map((i) => i.key);
}

/** Asserts that exactly `unused` are reported, none of them with a fix. */
function expectNoFix(src: string, languageId: string, unused: string[]): void {
  const issues = check(src, languageId);
  assert.deepEqual(keys(issues), unused);
  for (const issue of issues) {
    assert.equal(issue.fix, undefined, `${issue.key} must not carry a fix`);
  }
}

/** Asserts that `unused` are reported with a safe fix that yields `expected`. */
function expectSafeFix(src: string, languageId: string, unused: string[], expected: string): void {
  const issues = check(src, languageId);
  assert.deepEqual(keys(issues), unused);
  for (const issue of issues) {
    assert.equal(issue.fix?.safety, 'safe', `${issue.key} must carry a safe fix`);
  }
  assert.equal(fixAll(src, issues, true), expected);
}

describe('unused-import round 6: directives left with nothing to suppress (R1)', () => {
  it('does not remove a name from the line that @ts-expect-error right above targets (a01)', () => {
    expectNoFix(code('// @ts-expect-error -- not in the published types yet', 'import { unusedThing, usedA } from "./dep";', 'export const z = usedA;'), 'typescript', ['unusedThing']);
  });

  it('does the same with --noUnusedLocals, where the directive suppresses the unused name itself (b01)', () => {
    expectNoFix(code('// @ts-expect-error -- kept until the migration lands', 'import { unusedThing, usedA } from "./dep";', 'export const z = usedA;'), 'typescript', ['unusedThing']);
  });

  it('covers import type, multi-line lists and a cut that stays on the first line (a10, a02, a22)', () => {
    expectNoFix(code('// @ts-expect-error -- not in the published types yet', 'import type { unusedThing, usedA } from "./dep";', 'export const z: typeof usedA = 1;'), 'typescript', ['unusedThing']);
    expectNoFix(code('import {', '  // @ts-expect-error -- not in the published types yet', '  unusedThing, usedA,', '} from "./dep";', 'export const z = usedA;'), 'typescript', ['unusedThing']);
    expectNoFix(code('// @ts-expect-error -- not yet published', 'import { unusedThing, usedA,', '  usedB } from "./dep";', 'export const z = usedA + usedB;'), 'typescript', ['unusedThing']);
  });

  it('finds the directive after code on the line above and at the end of a JSDoc block (a20, a21)', () => {
    expectNoFix(code('export const q = 1; // @ts-expect-error', 'import { unusedThing, usedA } from "./dep";', 'export const z = usedA;'), 'typescript', ['unusedThing']);
    expectNoFix(
      code('/**', ' * Missing from the published types.', ' * @ts-expect-error */', 'import { unusedThing, usedA } from "./dep";', 'export const z = usedA;'),
      'typescript',
      ['unusedThing'],
    );
  });

  it('does not let a trailing eslint-disable-next-line become unused (ESLint repro)', () => {
    expectNoFix(
      code('export const before = 1; // eslint-disable-next-line no-restricted-imports', 'import { unusedThing, usedA } from "./dep.js";', 'export const z = usedA;'),
      'javascript',
      ['unusedThing'],
    );
  });

  it('does not remove a name from a Python line that a type: ignore covers', () => {
    expectNoFix(code('from os.path import basename, join  # type: ignore[attr-defined]', '', 'print(join("a", "b"))'), 'python', ['basename']);
  });

  // mypy reports every missing name of `from m import (…)` on the statement's
  // first line, so a `# type: ignore` there may exist for the removed name only.
  it('does not remove a name of a multi-line Python import whose first line carries a type: ignore', () => {
    expectNoFix(code('from os.path import (  # type: ignore[attr-defined]', '    basename,', '    join,', ')', '', 'print(join("a", "b"))'), 'python', ['basename']);
  });

  it('keeps refusing a cut on the line of a type: ignore for module errors, which pyright applies to every error there', () => {
    expectNoFix(code('from yaml import dump, safe_load  # type: ignore[import-untyped]', '', 'print(safe_load(""))'), 'python', ['dump']);
    expectNoFix(code('from yaml import (dump,  # type: ignore[import-untyped]', '    safe_load)', '', 'print(safe_load(""))'), 'python', ['dump']);
    expectNoFix(code('from yaml import (  # type: ignore[import-untyped, attr-defined]', '    dump,', '    safe_load,', ')', '', 'print(safe_load(""))'), 'python', ['dump']);
  });

  it('withholds the cut below a Biome suppression, which may cover the whole statement', () => {
    expectNoFix(code('// biome-ignore lint/style/useImportType: legacy', 'import {', '  alpha,', '  beta,', '} from "./m";', 'export const x = alpha;'), 'typescript', ['beta']);
  });

  describe('keeps the fix where no directive can become unused', () => {
    it('under @ts-ignore, which never reports itself (a25)', () => {
      expectSafeFix(
        code('// @ts-ignore -- control', 'import { unusedThing, usedA } from "./dep";', 'export const z = usedA;'),
        'typescript',
        ['unusedThing'],
        code('// @ts-ignore -- control', 'import { usedA } from "./dep";', 'export const z = usedA;'),
      );
    });

    it('under slop-guard, prettier and coverage comments', () => {
      for (const directive of ['// slop-guard-ignore-next-line vague-todo', '// prettier-ignore', '/* istanbul ignore next */', '/* c8 ignore next */']) {
        expectSafeFix(
          code(directive, 'import { a, b } from "./m";', 'a();'),
          'typescript',
          ['b'],
          code(directive, 'import { a } from "./m";', 'a();'),
        );
      }
    });

    it('with an import-sorting or formatter comment on the line', () => {
      expectSafeFix(code('from os.path import basename, join  # isort: skip', '', 'print(join("a", "b"))'), 'python', ['basename'], code('from os.path import join  # isort: skip', '', 'print(join("a", "b"))'));
    });

    it('when a line-counting directive applies to a blank line before the import', () => {
      expectSafeFix(
        code('// eslint-disable-next-line no-restricted-imports', '', 'import { a, b } from "./m";', 'a();'),
        'typescript',
        ['b'],
        code('// eslint-disable-next-line no-restricted-imports', '', 'import { a } from "./m";', 'a();'),
      );
    });

    // TypeScript reports each name where it is, and statement-wide errors
    // (TS6133/TS6192 on an unused declaration) stay on the first line.
    it('when @ts-expect-error targets only the first line of a multi-line import', () => {
      expectSafeFix(
        code('// @ts-expect-error', 'import {', '  alpha,', '  beta,', '  gamma,', '} from "./m";', '', 'export const x = alpha + gamma;'),
        'typescript',
        ['beta'],
        code('// @ts-expect-error', 'import {', '  alpha,', '  gamma,', '} from "./m";', '', 'export const x = alpha + gamma;'),
      );
    });

    // mypy reports a missing or untyped module once, on the first line;
    // pyright, which ignores the codes, reports each name on its own line.
    it('below a type: ignore for module errors only on the first line of a multi-line Python import', () => {
      for (const codes of ['import-untyped', 'import-not-found, import-untyped', 'import']) {
        const first = `from yaml import (  # type: ignore[${codes}]`;
        expectSafeFix(code(first, '    dump,', '    safe_load,', ')', '', 'print(safe_load(""))'), 'python', ['dump'], code(first, '    safe_load,', ')', '', 'print(safe_load(""))'));
      }
    });

    it('with an ordinary comment above', () => {
      expectSafeFix(code('// helpers', 'import { a, b } from "./m";', 'a();'), 'typescript', ['b'], code('// helpers', 'import { a } from "./m";', 'a();'));
    });
  });
});

describe('unused-import round 6: line-counting directives above a blank line in a list (RECALL-2)', () => {
  it('deletes the names below a slop-guard-ignore-next-line that applies to a blank line', () => {
    const src = code(
      'from typing import (',
      '    Any,',
      '    Literal,',
      '    # slop-guard-ignore-next-line',
      '',
      '    Sequence,',
      '    Type,',
      '    Union,',
      ')',
      '',
      'x: Any = Literal',
      'y = Union',
    );
    const expected = code('from typing import (', '    Any,', '    Literal,', '    # slop-guard-ignore-next-line', '', '    Union,', ')', '', 'x: Any = Literal', 'y = Union');
    expectSafeFix(src, 'python', ['Sequence', 'Type'], expected);
  });

  it('does the same for other line-counting directives that apply to a blank or comment line', () => {
    for (const between of ['', '    # (kept for the plugin API)']) {
      const src = code('from os.path import (', '    join,', '    # slop-guard-ignore-next-line vague-todo', between, '    basename,', ')', '', 'print(join("a", "b"))');
      expectSafeFix(src, 'python', ['basename'], code('from os.path import (', '    join,', '    # slop-guard-ignore-next-line vague-todo', between, ')', '', 'print(join("a", "b"))'));
    }
    for (const between of ['', '  // (kept for the plugin API)']) {
      const src = code('import {', '  alpha,', '  // tslint:disable-next-line', between, '  beta,', '  gamma,', '} from "./m";', 'export const x = alpha + gamma;');
      expectSafeFix(src, 'typescript', ['beta'], code('import {', '  alpha,', '  // tslint:disable-next-line', between, '  gamma,', '} from "./m";', 'export const x = alpha + gamma;'));
    }
  });

  // CSpell's pattern for disable-next-line runs past an empty line to the line after it.
  it('still refuses below a CSpell directive across an empty line', () => {
    expectNoFix(code('from os.path import (', '    join,', '    # cspell:disable-next-line', '', '    basename,', ')', '', 'print(join("a", "b"))'), 'python', ['basename']);
  });

  it('still refuses when the directive applies to the name line itself', () => {
    expectNoFix(code('from os.path import (', '    join,', '    # slop-guard-ignore-next-line vague-todo', '    basename,', ')', '', 'print(join("a", "b"))'), 'python', ['basename']);
  });

  it('still refuses when a TypeScript directive above a blank line reaches the name', () => {
    expectNoFix(code('import {', '  alpha,', '  // @ts-expect-error', '', '  beta,', '  gamma,', '} from "./m";', 'export const x = alpha + gamma;'), 'typescript', ['beta']);
  });
});

describe('unused-import round 6: slop-guard suppressions inside a single-name import (R5)', () => {
  // A rule id containing "unused" is also an intent marker, so these use
  // suppressions of every rule, which only the suppression itself can silence.
  it('honours slop-guard-ignore-line on the name line and keeps the comment (s9 repro)', () => {
    assert.deepEqual(check(code('from os.path import (', '    join,  # slop-guard-ignore-line', ')', 'print(1)'), 'python'), []);
    assert.deepEqual(check(code('from os.path import (', '    join,  # slop-guard-ignore-line -- kept for plugins', ')', 'print(1)'), 'python'), []);
    assert.deepEqual(check(code('import {', '  helper, // slop-guard-ignore-line', '} from "./m";', 'export {};'), 'typescript'), []);
    assert.deepEqual(check(code('from os.path import (', '    join,  # slop-guard-ignore-line unused-import', ')', 'print(1)'), 'python'), []);
  });

  it('honours slop-guard-ignore-next-line and slop-guard-disable inside the statement', () => {
    assert.deepEqual(check(code('from os.path import (', '    # slop-guard-ignore-next-line', '    join,', ')', 'print(1)'), 'python'), []);
    assert.deepEqual(check(code('from os.path import (  # slop-guard-ignore-next-line', '    join,', ')', 'print(1)'), 'python'), []);
    assert.deepEqual(check(code('import {', '  /* slop-guard-disable */', '  helper,', '} from "./m";', 'export {};'), 'typescript'), []);
  });

  it('still reports the import when the suppression names another rule, or a line outside the statement', () => {
    const otherRule = code('from os.path import (', '    join,  # slop-guard-ignore-line vague-todo', ')', 'print(1)');
    assert.deepEqual(keys(check(otherRule, 'python')), ['join']);
    const below = code('from os.path import (', '    join,', ')  # slop-guard-ignore-next-line', 'print(1)');
    assert.deepEqual(keys(check(below, 'python')), ['join']);
  });

  it('keeps honouring a suppression above the statement, where the finding starts', () => {
    assert.deepEqual(check(code('# slop-guard-ignore-next-line', 'from os.path import (', '    join,', ')', 'print(1)'), 'python'), []);
  });

  // Each name of a multi-name import is its own finding, which starts on the
  // name's line; the fix of the other one must not delete the suppressed name.
  it('keeps a suppressed name of a multi-name import out of the fix of the others', () => {
    const src = code('from os.path import (', '    join,  # slop-guard-ignore-line', '    basename,', ')', 'print(1)');
    const issues = check(src, 'python');
    assert.deepEqual(keys(issues), ['basename']);
    assert.equal(fixAll(src, issues), src);
  });
});

describe('unused-import round 6: pragmas and coding cookies (promotion)', () => {
  // The model of editMovesPragma is conservative: an edit that deletes the
  // last code line before a pragma that is not in effect (`// @ts-nocheck`,
  // `/// <reference …/>`, mypy's module-wide `# type: ignore`) may be one of
  // several that together put it first, so the cut is refused.
  it('refuses a partial cut where editMovesPragma refuses its edit', () => {
    const samples: Array<[string, string, string]> = [
      [code('import {', '  unused,', '  // @ts-nocheck', '  used,', '} from "./m";', 'export const x = used;'), 'typescript', 'unused'],
      [code('import {', '  unused,', '  /// <reference types="node" />', '  used,', '} from "./m";', 'export const x = used;'), 'typescript', 'unused'],
      [code('from os.path import (', '    basename,', '    # type: ignore', '    join,', ')', 'print(join("a", "b"))'), 'python', 'basename'],
    ];
    for (const [src, languageId, name] of samples) {
      const file = sourceFile(src, languageId);
      const cut: OffsetEdit = { start: file.lineStart(1), end: file.lineStart(2), newText: '' };
      assert.equal(editMovesPragma(file, cut), true, src);
      expectNoFix(src, languageId, [name]);
    }
  });

  it('still removes names where no pragma follows, or one that the cut cannot move', () => {
    const src = code('from os.path import (', '    basename,', '    join,', ')', 'print(join("a", "b"))');
    expectSafeFix(src, 'python', ['basename'], code('from os.path import (', '    join,', ')', 'print(join("a", "b"))'));
    const below = code('import {', '  unused,', '  used,', '} from "./m";', '// @ts-nocheck', 'export const x = used;');
    expectSafeFix(below, 'typescript', ['unused'], code('import {', '  used,', '} from "./m";', '// @ts-nocheck', 'export const x = used;'));
  });
});

describe('unused-import round 6: linear time (R4)', () => {
  function timed(src: string, languageId: string): { ms: number; issues: Issue[] } {
    const started = Date.now();
    const issues = check(src, languageId);
    return { ms: Date.now() - started, issues };
  }

  it('checks many imports with trailing comments quickly', () => {
    const n = 20000;
    const rows = Array.from({ length: n }, (_, i) => `import { u${i} } from "./m${i}"; // note ${i}`);
    const { ms, issues } = timed(code(...rows, 'export {};'), 'typescript');
    assert.equal(issues.length, n);
    assert.ok(ms < 1500, `took ${ms} ms`);
  });

  it('checks many Python imports with trailing comments quickly', () => {
    const n = 16000;
    const rows = Array.from({ length: n }, (_, i) => `from m${i} import u${i}  # note ${i}`);
    const { ms, issues } = timed(code(...rows, 'print(1)'), 'python');
    assert.equal(issues.length, n);
    assert.ok(ms < 1500, `took ${ms} ms`);
  });

  it('checks many imports followed by many comment lines quickly', () => {
    const imports = Array.from({ length: 8000 }, (_, i) => `import Q${i.toString(36)} from"m"`);
    const comments = Array.from({ length: 60000 }, () => '//');
    const { ms, issues } = timed(code(...imports, 'export {};', ...comments), 'typescript');
    assert.equal(issues.length, 8000);
    assert.ok(ms < 1500, `took ${ms} ms`);
  });

  it('checks many partial cuts on one line below many comment lines quickly', () => {
    const names = Array.from({ length: 4000 }, (_, i) => `n${i}`);
    const used = names.filter((_, i) => i % 2 === 0);
    const comments = Array.from({ length: 20000 }, (_, i) => `// note ${i}`);
    const src = code(...comments, `import { ${names.join(', ')} } from "./m";`, `export const all = [${used.join(', ')}];`);
    const { ms, issues } = timed(src, 'typescript');
    assert.equal(issues.length, names.length - used.length);
    assert.ok(issues[0].fix, 'the cuts are offered');
    assert.ok(ms < 1500, `took ${ms} ms`);
  });
});
