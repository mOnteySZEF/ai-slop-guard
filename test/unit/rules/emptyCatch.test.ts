import * as assert from 'node:assert/strict';
import type { Issue } from '../../../src/core/types';
import { emptyCatchRule } from '../../../src/rules/emptyCatch';
import { code, lines, run } from '../helpers';

const CATCH_MESSAGE = 'Empty catch block silently swallows errors – handle, log or rethrow';
const EXCEPT_MESSAGE = '"except" with only "pass" silently swallows errors – handle, log or re-raise';
const PROMISE_MESSAGE = 'Empty .catch() handler silently swallows promise rejections';

function check(src: string, languageId: string): Issue[] {
  return run(emptyCatchRule, src, languageId);
}

function snippets(issues: readonly Issue[]): string[] {
  return issues.map((i) => i.snippet);
}

describe('empty-catch', () => {
  describe('JavaScript / TypeScript', () => {
    it('reports empty catch blocks from the keyword to the closing brace', () => {
      const src = code('try {', '  connect();', '} catch (e) {}', 'try { a(); } catch {', '}');
      const issues = check(src, 'javascript');
      assert.deepEqual(lines(issues), [3, 4]);
      assert.equal(issues[0].message, CATCH_MESSAGE);
      assert.equal(src.slice(issues[0].start, issues[0].end), 'catch (e) {}');
      assert.equal(src.slice(issues[1].start, issues[1].end), 'catch {\n}');
      assert.ok(issues.every((i) => i.fix === undefined));
    });

    it('reports typed catch variables and catch blocks followed by finally', () => {
      const src = code('try {', '  run();', '} catch (err: unknown) {', '} finally {', '  close();', '}');
      assert.deepEqual(lines(check(src, 'typescript')), [3]);
    });

    it('reports empty promise rejection handlers', () => {
      const src = code(
        'save().catch(() => {});',
        'save().catch(function () {});',
        'save().catch((e) => {});',
        'save().catch(_ => {});',
        'save()?.catch(async (err: Error) => { });',
        'save().catch(() => undefined);',
        'await save().catch(() => null);',
        'save()',
        '  .then(done)',
        '  .catch(() => {});',
      );
      const issues = check(src, 'typescript');
      assert.deepEqual(lines(issues), [1, 2, 3, 4, 5, 6, 7, 10]);
      assert.ok(issues.every((i) => i.message === PROMISE_MESSAGE));
      assert.equal(snippets(issues)[0], 'catch(() => {})');
    });

    it('does not flag handled, documented or deliberate cases', () => {
      const src = code(
        'try { a(); } catch (e) { log(e); }',
        'try { a(); } catch (e) { throw e; }',
        'try { a(); } catch (e) {',
        '  // optional feature, absent in old browsers',
        '}',
        'try { a(); } catch { /* best effort */ }',
        'try { a(); } catch (ignored) {}',
        "const s = 'try {} catch (e) {}';",
        '// } catch (e) {}',
        'catchAll(); catch_up(); const catcher = 1;',
        'save().catch(console.error);',
        'save().catch(noop);',
        'save().catch((e) => { report(e); });',
        'save().catch(() => { /* already reported by the server */ });',
        'const user = await getUser(id).catch(() => null);',
        'return fetch(url).catch(() => undefined);',
        'render(load().catch(() => null));',
        'save().catch(() => ({}));',
      );
      assert.deepEqual(check(src, 'typescript'), []);
    });

    it('does not flag a fallback whose value the chain goes on to use, but flags one that is discarded', () => {
      const used = code(
        'load().catch(() => null).then(render);',
        'load().catch(() => null)?.then(render);',
        'load().catch(() => undefined) || useDefault();',
        'load().catch(() => undefined) ?? useDefault();',
        'load()',
        '  .catch(() => null)',
        '  .then(render);',
      );
      assert.deepEqual(check(used, 'typescript'), []);
      const chained = 'load().catch(() => null).catch(() => null);';
      const discarded = code('load().catch(() => null);', chained, 'load().catch(() => null)', 'next()');
      const issues = check(discarded, 'javascript');
      assert.deepEqual(lines(issues), [1, 2, 3]);
      // Only the last handler of a chain is reported: the first one's value is passed on to it.
      assert.equal(issues[1].start, discarded.indexOf(chained) + chained.lastIndexOf('catch'));
    });

    it('does not flag handlers explained by a comment beside or above them, or with a _-prefixed variable', () => {
      const src = code(
        'try { a(); } catch (e) {} // best effort',
        'try { a(); } catch (e) {} /* cookies may be blocked */',
        'save().catch(() => {}); // fire and forget',
        '// Mute errors if cookies are blocked',
        'try { a(); } catch (e) {}',
        'try {',
        '  a();',
        '  // failures are reported by the watchdog',
        '} catch (e) {}',
        'save()',
        '  // rejections are reported by the caller',
        '  .catch(() => {});',
        'try { a(); } catch (_e) {}',
        'try { a(); } catch (_) {}',
        'try { a(); } catch (ignoredError) {}',
      );
      assert.deepEqual(check(src, 'typescript'), []);
    });

    it('still reports handlers whose nearby comments describe other code', () => {
      const src = code(
        '// Load the configuration',
        'try {',
        '  load();',
        '} catch (e) {}',
        '// best effort',
        '',
        'try { a(); } catch (e) {}',
        'try { a(); } catch (e) {}',
        '// the next step parses',
        'parse();',
      );
      assert.deepEqual(lines(check(src, 'typescript')), [4, 7, 8]);
    });

    it('handles CRLF line endings', () => {
      const src = 'try {\r\n  run();\r\n} catch (e) {\r\n}\r\nnext();\r\n';
      const issues = check(src, 'javascript');
      assert.deepEqual(lines(issues), [3]);
      assert.equal(src.slice(issues[0].start, issues[0].end), 'catch (e) {\r\n}');
    });

    it('honours suppression comments', () => {
      const src = code('try { a(); }', '// slop-guard-ignore-next-line empty-catch', 'catch (e) {}', 'try { b(); } catch (e) {}');
      assert.deepEqual(lines(check(src, 'javascript')), [4]);
    });

    it('never throws on malformed input', () => {
      for (const src of ['} catch', '} catch (', '} catch (e) {', 'x.catch(', 'x.catch(() => {', '', '}catch{}']) {
        assert.doesNotThrow(() => check(src, 'typescript'));
      }
    });
  });

  describe('HTML', () => {
    it('checks script regions only', () => {
      const src = code('<p>try {} catch (e) {}</p>', '<script>', '  try { init(); } catch (e) {}', '</script>');
      assert.deepEqual(lines(check(src, 'html')), [3]);
    });

    it('checks every script region, also after regions without handlers', () => {
      const src = code(
        '<script>init();</script>',
        '<p>try {} catch (e) {} and p.catch(() => {})</p>',
        '<script>',
        '  try { a(); } catch (e) {}',
        '</script>',
        '<style>a { b: c; }</style>',
        '<script>start();</script>',
        '<p>load().catch(() => {})</p>',
        '<script>load().catch(() => {}); try { b(); } catch {}</script>',
      );
      assert.deepEqual(lines(check(src, 'html')).sort(), [4, 9, 9]);
    });
  });

  describe('Java', () => {
    it('reports empty catch blocks including multi-catch', () => {
      const src = code(
        'try {',
        '    read();',
        '} catch (IOException e) {',
        '} catch (SQLException | TimeoutException e) {}',
        'try (var in = open()) {',
        '    use(in);',
        '} catch (final Exception e) { }',
      );
      assert.deepEqual(lines(check(src, 'java')), [3, 4, 7]);
    });

    it('does not flag handled or deliberately ignored exceptions', () => {
      const src = code(
        'try {',
        '    Thread.sleep(100);',
        '} catch (InterruptedException e) {',
        '    Thread.currentThread().interrupt();',
        '}',
        'try { close(); } catch (IOException ignored) {}',
        'try { close(); } catch (IOException expected) {}',
        'try { close(); } catch (IOException e) { throw new UncheckedIOException(e); }',
        'try { close(); } catch (IOException e) { /* closing is best effort */ }',
        'try { c = clone(); } catch (CloneNotSupportedException e) {} // cannot happen',
        'try { c = clone(); } catch (CloneNotSupportedException cannotHappen) {}',
      );
      assert.deepEqual(check(src, 'java'), []);
    });
  });

  describe('C#', () => {
    it('reports empty catch blocks, with and without filters', () => {
      const src = code(
        'try { Load(); }',
        'catch (Exception) { }',
        'try { Load(); } catch { }',
        'try { Load(); }',
        'catch (Exception ex) when (ex is IOException)',
        '{',
        '}',
      );
      assert.deepEqual(lines(check(src, 'csharp')), [2, 3, 5]);
    });

    it('does not flag cancellation or handled exceptions', () => {
      const src = code(
        'try { await Task.Delay(1000, token); }',
        'catch (OperationCanceledException) { }',
        'try { await Task.Delay(1000, token); } catch (TaskCanceledException) { }',
        'try { Load(); } catch (Exception ex) { _logger.LogError(ex, "load failed"); }',
        'try { Load(); } catch (IOException) { // file may be locked by the IDE',
        '}',
      );
      assert.deepEqual(check(src, 'csharp'), []);
    });
  });

  describe('Python', () => {
    it('reports broad except clauses whose body is only pass or ellipsis', () => {
      const src = code(
        'try:',
        '    connect()',
        'except Exception:',
        '    pass',
        'try:',
        '    connect()',
        'except:',
        '',
        '    pass',
        'try:',
        '    parse()',
        'except (ValueError, Exception) as e:',
        '    ...',
        'try:',
        '    parse()',
        'except* builtins.BaseException:',
        '    pass',
        'try:',
        '    parse()',
        'except Exception: pass',
      );
      const issues = check(src, 'python');
      assert.deepEqual(lines(issues), [3, 7, 12, 16, 20]);
      assert.ok(issues.every((i) => i.message === EXCEPT_MESSAGE && i.fix === undefined));
      assert.equal(src.slice(issues[0].start, issues[0].end), 'except Exception:\n    pass');
      assert.equal(src.slice(issues[4].start, issues[4].end), 'except Exception: pass');
    });

    it('reports nested clauses using indentation', () => {
      const src = code('def f():', '    try:', '        g()', '    except Exception:', '        pass', '    return 1');
      assert.deepEqual(lines(check(src, 'python')), [4]);
    });

    it('does not flag idiomatic EAFP with specific exception types', () => {
      const src = code(
        'try:',
        '    del cache[key]',
        'except KeyError:',
        '    pass',
        'try:',
        '    import ujson as json',
        'except ImportError: pass',
        'try:',
        '    os.remove(path)',
        'except (FileNotFoundError, PermissionError):',
        '    pass',
        'try:',
        '    serve()',
        'except KeyboardInterrupt:',
        '    pass',
      );
      assert.deepEqual(check(src, 'python'), []);
    });

    it('does not flag handled, documented or deliberate broad clauses', () => {
      const src = code(
        'try:',
        '    import ujson as json',
        'except Exception:',
        '    json = None',
        'for item in items:',
        '    try:',
        '        value = next(it)',
        '    except Exception:',
        '        break',
        'try:',
        '    cleanup()',
        'except Exception:',
        '    # cleanup is best effort during shutdown',
        '    pass',
        'try:',
        '    cleanup()',
        'except Exception:',
        '    pass  # best effort during shutdown',
        'try:',
        '    cleanup()',
        'except Exception:  # best effort during shutdown',
        '    pass',
        'try:',
        '    cleanup()',
        'except Exception as ignored:',
        '    pass',
        'try:',
        '    cleanup()',
        'except Exception as _:',
        '    pass',
        'try:',
        '    cleanup()',
        '# pywintypes.error: the publisher may be missing',
        'except Exception:',
        '    pass',
        'try:',
        '    run()',
        'except Exception:',
        '    pass',
        '    cleanup()',
        'try:',
        '    run()',
        'except Exception:',
        '    """Failures are reported by the watchdog."""',
        'def stub():',
        '    pass',
        'class Empty:',
        '    pass',
        'if ready:',
        '    pass',
        's = "except: pass"',
        '# except Exception: pass',
      );
      assert.deepEqual(check(src, 'python'), []);
    });

    it('handles CRLF line endings and tabs', () => {
      const src = 'try:\r\n\trun()\r\nexcept Exception:\r\n\tpass\r\nnext()\r\n';
      const issues = check(src, 'python');
      assert.deepEqual(lines(issues), [3]);
      assert.equal(src.slice(issues[0].start, issues[0].end), 'except Exception:\r\n\tpass');
    });

    it('honours suppression comments', () => {
      const src = code('try:', '    run()', '# slop-guard-ignore-next-line empty-catch', 'except Exception:', '    pass');
      assert.deepEqual(check(src, 'python'), []);
    });

    it('never throws on malformed input', () => {
      for (const src of ['except', 'except (', 'except:', 'try:\n    x()\nexcept E:\n', 'except E: pass\n\n\n']) {
        assert.doesNotThrow(() => check(src, 'python'));
      }
    });
  });

  it('scans minified code with many handlers on one line quickly', () => {
    for (const unit of ['try{a()}catch(e){}', 'p.catch(()=>{});']) {
      const started = Date.now();
      check(unit.repeat(Math.floor(512000 / unit.length)), 'javascript');
      assert.ok(Date.now() - started < 3000, `${unit}: took ${Date.now() - started} ms`);
    }
  });

  describe('performance', () => {
    /** Runs the rule and checks it took less than 1.5 s – generous, so that slow CI machines do not fail. */
    function checkWithin1500ms(src: string, languageId: string): Issue[] {
      const started = Date.now();
      const issues = check(src, languageId);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1500, `took ${elapsed} ms`);
      return issues;
    }

    it('searches the script regions of a large HTML file in one pass, not once per region', () => {
      assert.equal(checkWithin1500ms('<script>console.log(1)</script>\n'.repeat(15000), 'html').length, 0);
      assert.equal(checkWithin1500ms('<style>a{}</style>\n'.repeat(20000), 'html').length, 0);
      assert.equal(checkWithin1500ms('<script>console.log(1)</script>\n<style>a{}</style>\n'.repeat(10000), 'html').length, 0);
      assert.equal(checkWithin1500ms('<script>f()</script>\n'.repeat(50000), 'html').length, 0);
      assert.equal(checkWithin1500ms('<script>try{f()}catch(e){} p.catch(() => {})</script>\n'.repeat(10000), 'html').length, 20000);
    });

    it('follows a long chain of fallbacks once, not once per handler', () => {
      assert.equal(checkWithin1500ms('p' + '.catch(() => null)'.repeat(10000) + ';', 'javascript').length, 1);
    });

    it('checks a long comment line above minified handlers once', () => {
      const src = '/*' + ' x'.repeat(100000) + ' */\n' + 'try{a()}catch(e){}'.repeat(40000);
      assert.equal(checkWithin1500ms(src, 'javascript').length, 0);
    });
  });

  it('does not run on Lua or style sheets', () => {
    assert.deepEqual(check('pcall(function() end)', 'lua'), []);
    assert.deepEqual(check('a { b: c; }', 'css'), []);
  });
});
