/**
 * `unused-import` fixes that delete one name's line from a multi-line import
 * list must not move a directive: a next-line directive reaching that line
 * would then apply to the next name (`@ts-expect-error` fails the build,
 * `@ts-ignore` hides a real error), and a directive on the deleted line would
 * stop covering the line below it. Such names are reported without a fix.
 */
import * as assert from 'node:assert/strict';
import type { Issue } from '../../../src/core/types';
import { unusedImportRule } from '../../../src/rules/unusedImport';
import { code, fixAll, run } from '../helpers';

function check(src: string, languageId: string): Issue[] {
  return run(unusedImportRule, src, languageId);
}

/** Asserts that exactly `unused` are reported, none of them with a fix. */
function expectNoFix(src: string, languageId: string, unused: string[]): void {
  const issues = check(src, languageId);
  assert.deepEqual(
    issues.map((i) => i.key),
    unused,
  );
  for (const issue of issues) {
    assert.equal(issue.fix, undefined, `${issue.key} must not carry a fix`);
  }
}

/** Asserts that `unused` are reported with a safe fix that yields `expected`. */
function expectSafeFix(src: string, languageId: string, unused: string[], expected: string): void {
  const issues = check(src, languageId);
  assert.deepEqual(
    issues.map((i) => i.key),
    unused,
  );
  for (const issue of issues) {
    assert.equal(issue.fix?.safety, 'safe', `${issue.key} must carry a safe fix`);
  }
  assert.equal(fixAll(src, issues, true), expected);
}

describe('unused-import: directives in multi-line import lists', () => {
  describe('TypeScript', () => {
    it('does not delete a name that @ts-expect-error right above targets (F3 repro)', () => {
      const src = code(
        'import {',
        '  // @ts-expect-error -- not in the published types yet',
        '  unusedThing,',
        '  usedA,',
        '} from "./dep";',
        'export const z = usedA;',
      );
      expectNoFix(src, 'typescript', ['unusedThing']);
    });

    it('does not delete a name between used ones that a directive targets (S-A repro)', () => {
      const src = code(
        'import {',
        '  alpha,',
        '  // @ts-expect-error -- beta is not exported by ./m yet',
        '  beta,',
        '  gamma,',
        '} from "./m";',
        '',
        'export const x = alpha + gamma;',
      );
      expectNoFix(src, 'typescript', ['beta']);
    });

    it('does not let @ts-ignore move on to the next name, where it would hide a real error', () => {
      const src = code('import {', '  // @ts-ignore -- not in the published types yet', '  unusedThing,', '  usedB,', '} from "./dep";', 'export const z = usedB;');
      expectNoFix(src, 'typescript', ['unusedThing']);
    });

    it('looks past blank and comment lines between the directive and the name, as TypeScript does', () => {
      const src = code(
        'import {',
        '  // @ts-expect-error -- not in the published types yet',
        '',
        '  // (kept for the plugin API)',
        '  unusedThing,',
        '  usedA,',
        '} from "./dep";',
        'export const z = usedA;',
      );
      expectNoFix(src, 'typescript', ['unusedThing']);
    });

    it('does not delete a name that a directive trailing the name above targets', () => {
      const src = code('import {', '  alpha, // @ts-expect-error', '  beta,', '  gamma,', '} from "./m";', 'export const x = alpha + gamma;');
      expectNoFix(src, 'typescript', ['beta']);
    });

    it('does not delete a line that carries a directive for the line below', () => {
      const src = code('import {', '  alpha,', '  beta, // @ts-expect-error', '  gamma,', '} from "./m";', 'export const x = alpha + gamma;');
      expectNoFix(src, 'typescript', ['beta']);
    });

    it('withholds the shared fix when only one of several names is targeted', () => {
      const src = code(
        'import {',
        '  one,',
        '  // @ts-ignore',
        '  two,',
        '  three,',
        '} from "./m";',
        'export const x = three;',
      );
      expectNoFix(src, 'typescript', ['one', 'two']);
    });

    it('treats directives for the next syntax node and other tools like next-line directives', () => {
      for (const directive of ['// prettier-ignore', '/* istanbul ignore next */', '// biome-ignore lint: legacy', '// cspell:disable-next-line', '// slop-guard-ignore-next-line vague-todo']) {
        const src = code('import {', '  alpha,', `  ${directive}`, '  beta,', '  gamma,', '} from "./m";', 'export const x = alpha + gamma;');
        expectNoFix(src, 'typescript', ['beta']);
      }
    });

    it('recognises @ts-expect-error at the end of a block comment above the name', () => {
      const src = code('import {', '  /**', '   * Missing from the published types.', '   * @ts-expect-error */', '  unusedThing,', '  usedA,', '} from "./dep";', 'export const z = usedA;');
      expectNoFix(src, 'typescript', ['unusedThing']);
    });

    it('does not cut a block comment that crosses into the deleted line in two', () => {
      const src = code('import {', '  alpha, /* note', '  */ beta,', '  gamma,', '} from "./m";', 'export const x = alpha + gamma;');
      expectNoFix(src, 'typescript', ['beta']);
    });

    it('does not join lines below a directive when a cut spans a line break', () => {
      const src = code('import { alpha,', '  // @ts-ignore', '  missing,', '  beta } from "./m";', 'export const x = [alpha, missing];');
      expectNoFix(src, 'typescript', ['beta']);
    });

    it('still removes the line when no directive is near it', () => {
      const src = code('import {', '  // Names from the dependency.', '  unusedThing,', '  usedA,', '} from "./dep";', 'export const z = usedA;');
      expectSafeFix(src, 'typescript', ['unusedThing'], code('import {', '  // Names from the dependency.', '  usedA,', '} from "./dep";', 'export const z = usedA;'));
    });

    it('still removes a line when a directive between other names does not reach it', () => {
      const src = code(
        'import {',
        '  unusedThing,',
        '  // @ts-expect-error -- not in the published types yet',
        '  missingA,',
        '  usedA,',
        '} from "./dep";',
        'export const z = [missingA, usedA];',
      );
      const expected = code(
        'import {',
        '  // @ts-expect-error -- not in the published types yet',
        '  missingA,',
        '  usedA,',
        '} from "./dep";',
        'export const z = [missingA, usedA];',
      );
      expectSafeFix(src, 'typescript', ['unusedThing'], expected);
    });

    it('still removes a line below a directive that targets a used name further up', () => {
      const src = code('import {', '  // @ts-ignore', '  missing,', '  unusedThing,', '  usedA,', '} from "./dep";', 'export const z = [missing, usedA];');
      expectSafeFix(src, 'typescript', ['unusedThing'], code('import {', '  // @ts-ignore', '  missing,', '  usedA,', '} from "./dep";', 'export const z = [missing, usedA];'));
    });

    it('keeps single-line cuts, which do not move lines, unchanged', () => {
      const src = code('// @ts-ignore -- untyped module', "import { a, b } from 'legacy-lib';", 'a();');
      expectSafeFix(src, 'typescript', ['b'], code('// @ts-ignore -- untyped module', "import { a } from 'legacy-lib';", 'a();'));
    });
  });

  describe('Python', () => {
    it('does not delete a name that slop-guard-ignore-next-line right above targets (F3 repro)', () => {
      const src = code('from os.path import (', '    # slop-guard-ignore-next-line vague-todo', '    basename,', '    join,', ')', '', 'print(join("a", "b"))');
      expectNoFix(src, 'python', ['basename']);
    });

    it('does not delete a name that pylint: disable-next targets', () => {
      const src = code('from os.path import (', '    # pylint: disable-next=no-name-in-module', '    basename,', '    join,', ')', '', 'print(join("a", "b"))');
      for (const issue of check(src, 'python')) {
        assert.equal(issue.fix, undefined);
      }
    });

    it('does not delete a line that carries a directive reaching beyond it', () => {
      const src = code('from os.path import (', '    join,', '    basename,  # pragma: no cover', '    isdir,', ')', '', 'print(join("a", "b"), isdir("."))');
      expectNoFix(src, 'python', ['basename']);
    });

    it('does not move a trailing type: ignore onto the first line when a cut joins lines', () => {
      const src = code('from os.path import (join,', '    basename)  # type: ignore', '', 'print(join("a", "b"))');
      expectNoFix(src, 'python', ['basename']);
    });

    it('still removes a line whose own slop-guard line suppression names another rule', () => {
      const src = code('from os.path import (', '    join,', '    basename,  # slop-guard-ignore-line vague-todo', '    isdir,', ')', '', 'print(join("a", "b"), isdir("."))');
      expectSafeFix(src, 'python', ['basename'], code('from os.path import (', '    join,', '    isdir,', ')', '', 'print(join("a", "b"), isdir("."))'));
    });

    it('still removes the first name below a statement-wide directive on the opening line', () => {
      const src = code('from os.path import (  # isort: skip', '    basename,', '    join,', ')', '', 'print(join("a", "b"))');
      expectSafeFix(src, 'python', ['basename'], code('from os.path import (  # isort: skip', '    join,', ')', '', 'print(join("a", "b"))'));
      // mypy reports a missing name of `from m import (…)` on the first line, so this ignore may be for basename alone.
      const typeIgnore = code('from os.path import (  # type: ignore[attr-defined]', '    basename,', '    join,', ')', '', 'print(join("a", "b"))');
      expectNoFix(typeIgnore, 'python', ['basename']);
    });

    it('still removes a line when a directive between other names does not reach it', () => {
      const src = code('from os.path import (', '    basename,', '    # slop-guard-ignore-next-line vague-todo', '    join,', ')', '', 'print(join("a", "b"))');
      expectSafeFix(src, 'python', ['basename'], code('from os.path import (', '    # slop-guard-ignore-next-line vague-todo', '    join,', ')', '', 'print(join("a", "b"))'));
    });
  });
});
