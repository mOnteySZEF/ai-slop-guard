import * as assert from 'node:assert/strict';
import { applyEdits, planFixes } from '../../../src/core/fixEngine';
import { removeCommentEdit, removeStatementEdit } from '../../../src/core/fixes';
import { lex } from '../../../src/core/lexer';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { CanonicalLanguage, Rule } from '../../../src/core/types';
import { code, sourceFile } from '../helpers';

function commentTexts(text: string, language: CanonicalLanguage, jsx = false): string[] {
  return lex(text, language, jsx).comments.map((c) => text.slice(c.start, c.end));
}

function stringTexts(text: string, language: CanonicalLanguage, jsx = false): string[] {
  return lex(text, language, jsx).strings.map((s) => text.slice(s.start, s.end));
}

/** Runs `fn` and asserts it finishes within `ms` milliseconds. */
function assertFast(ms: number, fn: () => void): void {
  const started = Date.now();
  fn();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < ms, `took ${elapsed}ms`);
}

/** Flags every `BAD` call statement; the fix removes it via removeStatementEdit. */
const removeBadRule: Rule = {
  id: 'debug-statement',
  languages: 'all',
  check(file) {
    return file.wordOccurrences('BAD', { in: 'code' }).map((start) => {
      const end = file.text.indexOf(')', start) + 1;
      const edit = removeStatementEdit(file, start, end);
      return { start, end, message: 'bad', fix: edit ? { title: 'remove', safety: 'safe' as const, edits: [edit] } : undefined };
    });
  },
};

function fixWithRule(src: string, languageId: string): string {
  const file = sourceFile(src, languageId);
  const issues = scan(file, defaultOptions(), [removeBadRule]).issues;
  return applyEdits(src, planFixes(issues, src.length).edits);
}

describe('core robustness', () => {
  describe('combined fixes', () => {
    it('never deletes every statement of a Python block', () => {
      const src = code('def f(x):', '    BAD(1)', '    BAD(2)', '    BAD(3)', 'else_ = 1');
      const fixed = fixWithRule(src, 'python');
      assert.equal(fixed, code('def f(x):', '    BAD(3)', 'else_ = 1'));
      assert.equal(fixWithRule(fixed, 'python'), code('def f(x):', '    pass', 'else_ = 1'));
    });

    it('counts only the statements of the block itself', () => {
      const src = code('if a:', '    BAD(1)', '    if b:', '        BAD(2)', '        keep()', '    else:', '        x = 1', 'else:', '    BAD(3)');
      assert.equal(fixWithRule(src, 'python'), code('if a:', '    if b:', '        keep()', '    else:', '        x = 1', 'else:', '    pass'));
    });

    it('keeps blocks whose statements continue over several lines', () => {
      const src = code('try:', '    BAD(1)', '    value = compute(', '        1)', 'except ValueError:', '    BAD(2)');
      assert.equal(fixWithRule(src, 'python'), code('try:', '    value = compute(', '        1)', 'except ValueError:', '    pass'));
    });

    it('does not restrict deletions at module level or in brace languages', () => {
      assert.equal(fixWithRule(code('BAD(1)', 'BAD(2)'), 'python'), '');
      assert.equal(fixWithRule(code('if (x) {', '  BAD(1);', '  BAD(2);', '}'), 'javascript'), code('if (x) {', '}'));
    });
  });

  describe('JSX comment containers', () => {
    it('keeps the braces of blocks and object literals in JSX-capable files', () => {
      const allman = code('try { g(); } catch (e)', '{ /* console.log(e); */ }', 'run();');
      const file = sourceFile(allman, 'javascriptreact');
      assert.equal(file.comments[0].trailing, true);
      assert.equal(applyEdits(allman, [removeCommentEdit(file, file.comments[0])!]), code('try { g(); } catch (e)', '{ }', 'run();'));
      const object = 'const style = {/* color: red */};';
      const objectFile = sourceFile(object, 'typescriptreact');
      assert.equal(applyEdits(object, [removeCommentEdit(objectFile, objectFile.comments[0])!]), 'const style = {};');
    });

    it('removes a child container together with its braces, also in .js files', () => {
      const src = code('const A = () => (', '  <div>', '    {/* <Old /> */}', '    <New />', '  </div>', ');');
      const file = sourceFile(src, 'javascript');
      assert.equal(file.jsxChildContainers.length, 1);
      assert.equal(applyEdits(src, [removeCommentEdit(file, file.comments[0])!]), code('const A = () => (', '  <div>', '    <New />', '  </div>', ');'));
    });

    it('keeps an empty container where it keeps two lines of text apart', () => {
      const src = code('const A = () => (', '  <p>', '    Hello', '    {/* note */}', '    world', '  </p>', ');');
      const file = sourceFile(src, 'typescriptreact');
      assert.equal(file.jsxChildContainers[0].separatesTextLines, true);
      assert.equal(applyEdits(src, [removeCommentEdit(file, file.comments[0])!]), src.replace('{/* note */}', '{}'));
      const sameLine = code('<p>', '  Hi{/* note */}there', '</p>');
      assert.equal(sourceFile(sameLine, 'typescriptreact').jsxChildContainers[0].separatesTextLines, false);
    });

    it('lexes TSX components with type arguments as elements', () => {
      const src = "const el = <Select<Option> label=\"Don't // stop\" items={items} />; // tail";
      assert.deepEqual(commentTexts(src, 'typescript', true), ['// tail']);
    });
  });

  describe('regex literals versus division', () => {
    const cases: Array<[string, string[]]> = [
      ["if (ok) /a'b/.test(s); // c", ['// c']],
      ["while (more()) /\"/.exec(s); // c", ['// c']],
      ["export default /'re/; // c", ['// c']],
      ["x = i++ / 2; y = 'q'; // c", ['// c']],
      ["x = a.return / 2 / 3; // c", ['// c']],
      ["const ratio = width! / height; // c", ['// c']],
      ["x = !/'/.test(s); // c", ['// c']],
      ["if (f(a) / 2) {} // c", ['// c']],
    ];
    for (const [src, expected] of cases) {
      it(`lexes ${src}`, () => {
        assert.deepEqual(commentTexts(src, 'typescript'), expected);
      });
    }
  });

  describe('Python f-strings (PEP 701)', () => {
    it('allows the same quote inside replacement fields', () => {
      const src = code('x = f"{row["name"]} # not"  # real', "y = f'{' '.join(parts)!r}'  # also real");
      assert.deepEqual(commentTexts(src, 'python'), ['# real', '# also real']);
      assert.deepEqual(stringTexts(src, 'python'), ['f"{row["name"]} # not"', "f'{' '.join(parts)!r}'"]);
    });

    it('handles format specs, doubled braces and nested f-strings', () => {
      const src = code('a = f"{x:>{width}} {{literal}} {f\'{y}\'}"  # c', 'b = rf"\\d{n}"  # d', 'c = f"{d[\'k\']:%Y-%m-%d}"  # e');
      assert.deepEqual(commentTexts(src, 'python'), ['# c', '# d', '# e']);
    });

    it('still ends an unterminated single-quoted f-string at the line end', () => {
      const src = code('x = f"{value', '# comment');
      assert.deepEqual(commentTexts(src, 'python'), ['# comment']);
    });
  });

  describe('other languages', () => {
    it('skips escaped characters in stylesheets', () => {
      assert.deepEqual(commentTexts('.a\\"b { color: red; } /* c */', 'css'), ['/* c */']);
    });

    it('marks SassDoc comments as documentation', () => {
      const docs = lex(code('/// Spacing unit.', '// plain', '//// banner', '$unit: 8px;'), 'scss').comments.map((c) => c.isDoc);
      assert.deepEqual(docs, [true, false, false]);
    });

    it('analyses scripts with legacy or parameterised JavaScript types', () => {
      const src = code('<script type="text/javascript; charset=utf-8">// a</script>', '<script language="javascript" type="application/x-javascript">// b</script>');
      const result = lex(src, 'html');
      assert.deepEqual(
        result.comments.map((c) => [src.slice(c.start, c.end), c.language]),
        [
          ['// a', 'javascript'],
          ['// b', 'javascript'],
        ],
      );
    });

    it('finds the region of any offset among many regions', () => {
      const src = '<p>x</p><script>a()</script>\n'.repeat(200);
      const file = sourceFile(src, 'html');
      for (const region of file.regions) {
        assert.equal(file.regionAt(region.start), region);
        assert.equal(file.regionAt(region.end - 1), region);
      }
      assert.equal(file.regionAt(src.length), file.regions[file.regions.length - 1]);
    });
  });

  describe('suppressions', () => {
    /** 1-based lines of the BAD statements still reported. */
    function reported(src: string, languageId = 'javascript'): number[] {
      return scan(sourceFile(src, languageId), defaultOptions(), [removeBadRule]).issues.map((i) => i.range.start.line + 1);
    }

    it('ignores prose that merely mentions a directive', () => {
      assert.deepEqual(reported(code('// To silence a file, add slop-guard-ignore-file at its top.', 'BAD(1);')), [2]);
      assert.deepEqual(reported(code('/*', ' * Usage:', ' *   slop-guard-disable', ' */', 'BAD(1);')), [5]);
    });

    it('accepts a directive after another tool directive in the same comment', () => {
      assert.deepEqual(reported(code('BAD(1)  # noqa: T201 # slop-guard-ignore-line debug-statement', 'BAD(2)'), 'python'), [2]);
    });

    it('treats ESLint-style disable-next-line and disable-line as aliases', () => {
      assert.deepEqual(reported(code('// slop-guard-disable-next-line debug-statement', 'BAD(1);', 'BAD(2);', 'BAD(3); // slop-guard-disable-line')), [3]);
    });

    it('re-enables only the named rules inside a disable-all range', () => {
      const src = code('// slop-guard-disable', '// slop-guard-disable debug-statement', 'BAD(1);', '// slop-guard-enable debug-statement', 'BAD(2);', '// slop-guard-enable', 'BAD(3);');
      assert.deepEqual(reported(src), [5, 7]);
      const other = scan(sourceFile(src, 'javascript'), defaultOptions(), [{ ...removeBadRule, id: 'vague-todo' }]).issues;
      assert.deepEqual(
        other.map((i) => i.range.start.line + 1),
        [7],
      );
    });

    it('reads directives in HTML, CSS and Lua comments', () => {
      assert.deepEqual(reported(code('<!-- slop-guard-ignore-next-line debug-statement -- legacy page -->', '<script>BAD(1);</script>'), 'html'), []);
      assert.deepEqual(reported(code('--[[ slop-guard-disable debug-statement ]]', 'BAD(1)', '--[[ slop-guard-enable ]]', 'BAD(2)'), 'lua'), [4]);
    });
  });

  describe('scanner', () => {
    it('drops findings with non-finite offsets and ignores invalid weights', () => {
      const sloppy: Rule = {
        id: 'vague-todo',
        languages: 'all',
        check: () => [
          { start: Number.NaN, end: 3, message: 'nan' },
          { start: 0, end: 3, message: 'weighted', weight: Number.NaN },
          { start: 0, end: 3, message: 'negative', weight: -5, key: 'neg' },
        ],
      };
      const result = scan(sourceFile('abc', 'javascript'), defaultOptions(), [sloppy]);
      assert.deepEqual(
        result.issues.map((i) => [i.message, i.weight]),
        [
          ['weighted', 1],
          ['negative', 1],
        ],
      );
      assert.ok(Number.isFinite(result.score.score));
    });
  });

  describe('pathological input', () => {
    it('lexes unclosed JSX elements in linear time', () => {
      assertFast(2000, () => {
        lex('x = (' + '<a>'.repeat(5000), 'javascript');
        lex('<a b={'.repeat(5000), 'javascript');
        lex('<a>{'.repeat(5000), 'typescript', true);
        lex('<a>{<b>'.repeat(5000), 'typescript', true);
      });
    });

    it('survives nesting deeper than the call stack', () => {
      const deepJsx = 'x = ' + '<a>'.repeat(20000) + '</a>'.repeat(20000) + '; // end';
      assert.deepEqual(commentTexts(deepJsx, 'javascript').slice(-1), ['// end']);
      const deepCs = 'var x = ' + '$"{'.repeat(50000) + '1' + '}"'.repeat(50000) + '; // end';
      assert.deepEqual(commentTexts(deepCs, 'csharp').slice(-1), ['// end']);
      const deepPy = 'x = ' + 'f"{'.repeat(50000) + '1' + '}"'.repeat(50000) + '  # end';
      assert.deepEqual(commentTexts(deepPy, 'python').slice(-1), ['# end']);
      const html = '<script>'.repeat(50000);
      assert.doesNotThrow(() => sourceFile(html, 'html'));
    });

    it('stops looking for script tags after an unterminated start tag', () => {
      assertFast(2000, () => {
        lex('<script x="'.repeat(50000), 'html');
        lex('<style '.repeat(50000), 'html');
      });
    });

    it('matches brackets in constant time per call', () => {
      const src = 'f(\n'.repeat(50000) + 'g(x);';
      const file = sourceFile(src, 'javascript');
      assertFast(2000, () => {
        for (let offset = 1; offset < src.length - 5; offset += 3) {
          assert.equal(file.findMatchingBracket(offset), -1);
        }
      });
      assert.equal(file.findMatchingBracket(src.length - 4), src.length - 2);
      assert.equal(file.findMatchingBracket(src.length - 2), src.length - 4);
    });
  });
});
