import * as assert from 'node:assert/strict';
import { aiArtifactCommentRule } from '../../../src/rules/aiArtifactComment';
import { code, fixAll, lines, run } from '../helpers';

const CONVERSATION = 'AI conversation leftover in comment';
const PLACEHOLDER = 'Placeholder comment left by code generation';
const DISCLAIMER = 'Demo disclaimer – make the code production-ready or track the gap in an issue';
const NARRATION = 'Step-by-step narration comment';
const EDIT_MARKER = 'Edit-marker comment – this belongs in the commit message';

function check(source: string, languageId = 'typescript', options = {}) {
  return run(aiArtifactCommentRule, source, languageId, options);
}

/** Asserts that a single comment line above `run();` is reported with `message`. */
function assertFlagged(comment: string, message: string, languageId = 'typescript'): void {
  const issues = check(code(comment, 'run();'), languageId);
  assert.equal(issues.length, 1, `expected a finding for ${JSON.stringify(comment)}`);
  assert.equal(issues[0].message, message, comment);
}

function assertClean(source: string, languageId = 'typescript'): void {
  assert.deepEqual(
    check(source, languageId).map((i) => i.snippet),
    [],
    `expected no findings in:\n${source}`,
  );
}

describe('ai-artifact-comment', () => {
  describe('conversation leftovers', () => {
    const cases = [
      "// Here's the updated code:",
      '// Here is the refactored version of the function',
      "// I've added error handling for the network call",
      '// I have updated the logic to use async/await',
      '// As an AI language model, I cannot run this code',
      '// I hope this helps!',
      '// Let me know if you need any changes',
      '// Feel free to adjust the timeout',
      '// Certainly! Below is the implementation',
      '// Sure! This version handles errors',
      '// You can now call fetchData() from anywhere',
      '// Make sure to replace the placeholder key',
      "// Don't forget to add your API key to .env",
      '// This should fix the issue with the stale cache',
    ];
    for (const comment of cases) {
      it(`flags ${comment}`, () => assertFlagged(comment, CONVERSATION));
    }

    it('flags chat hand-offs naming other kinds of artifacts in C#, Lua, SCSS and HTML', () => {
      assertFlagged('// Here is the updated controller with the changes you requested', CONVERSATION, 'csharp');
      assertFlagged("-- Here's the updated Neovim config", CONVERSATION, 'lua');
      assertFlagged("// Here's the updated stylesheet", CONVERSATION, 'scss');
      assert.deepEqual(lines(check(code('<!-- Here is the updated HTML -->', '<p>hi</p>'), 'html')), [1]);
      assertFlagged('# Applied the changes you asked for', CONVERSATION, 'python');
    });

    it('handles typographic apostrophes', () => {
      assertFlagged('// Here’s the updated code', CONVERSATION);
    });

    it('does not mistake explanations for chat', () => {
      assertClean(
        code(
          '// Here we parse the header (RFC 7230 §3.2)',
          'parseHeader(raw);',
          '// Here is where retries are scheduled',
          'schedule();',
          "// Here's the full version string reported by the server",
          'const version = await server.version();',
          '// Treat the opponent as an AI player',
          'opponent.kind = Kind.Bot;',
          '// Feel the burn: this loop is hot',
          'spin();',
          '// Make sure to update both maps when the schema changes',
          'sync();',
          '// Sure, this is quadratic, but n < 10',
          'sortSmall(items);',
        ),
      );
    });
  });

  describe('placeholders', () => {
    const cases = [
      '// ... rest of the code ...',
      '// ...existing code...',
      '// … other methods …',
      '// The rest of the implementation remains unchanged',
      '// Existing imports remain unchanged',
      '// Your code here',
      '// TODO: add your business logic here',
      '// Implementation goes here',
      '// rest of the component',
    ];
    for (const comment of cases) {
      it(`flags ${comment}`, () => assertFlagged(comment, PLACEHOLDER));
    }

    it('flags an ellipsis-only or "unchanged" comment only when it stands alone', () => {
      assert.deepEqual(lines(check(code('if (ok) {', '  // ...', '}'))), [2]);
      assert.deepEqual(lines(check(code('# same as before', 'x = 1'), 'python')), [1]);
      assertClean(code('// Example:', '//   connect()', '//   ...', 'connect();'));
      assertClean(code('render(); // unchanged', 'if (scalar === 1) return; // no change'));
      assertClean(code("const re = '([0-9]{4})' + // year", "  '(?:[Tt]|[ \\t]+)' + // ...", "  '([0-9]{2})'; // hour"));
      assertClean(code('/**', ' * Usage:', ' *   const c = connect();', ' *   ...', ' */', 'export function connect() {}'));
    });

    it('does not flag ordinary uses of the same words', () => {
      assertClean(
        code(
          '// The rest of the function handles the fallback path',
          'fallback();',
          '// Other methods of this class are thread-safe',
          'lock();',
          '// ...and the remaining bytes are padding',
          'pad();',
          '// Existing code paths keep the old behaviour',
          'legacy();',
        ),
      );
    });
  });

  describe('demo disclaimers', () => {
    const cases = [
      '// In a real application, you would persist this to a database',
      '// In a real-world scenario this would come from the server',
      '// In production, you should use a secrets manager',
      '// For demonstration purposes only',
      '// This is a simplified example',
      '// Placeholder implementation – returns an empty list',
      '// Replace this with your actual API endpoint',
      '// Replace with the real implementation',
      '// For simplicity, we use an in-memory store',
      '// Validation omitted for brevity',
      '// You might want to add caching here',
      '// Not production-ready',
    ];
    for (const comment of cases) {
      it(`flags ${comment}`, () => assertFlagged(comment, DISCLAIMER));
    }

    it('does not flag factual statements about environments', () => {
      assertClean(
        code(
          '// In production builds the logger is a no-op',
          'log.disable();',
          '// Simulate the latency seen in a real environment',
          'await delay(50);',
          '// Exposed for testing purposes',
          'export const internals = { parse };',
          '// This is a naive implementation of Levenshtein distance; fine for short strings',
          'distance(a, b);',
          '// For simplicity we assume a single tenant',
          'const tenant = tenants[0];',
          '// Replace the cached value with the fresh one from the server',
          'cache.set(key, fresh);',
        ),
      );
    });
  });

  describe('step narration', () => {
    const cases = [
      "// Let's create the window",
      "// Now, let's add the event listeners",
      '// First, we import the modules',
      '// Next, we need to configure the router',
      "// Finally, we'll start the server",
    ];
    for (const comment of cases) {
      it(`flags ${comment}`, () => assertFlagged(comment, NARRATION));
    }

    it('flags narration in Python', () => {
      assertFlagged("# Let's load the data", NARRATION, 'python');
    });

    it('leaves explanatory prose that happens to narrate', () => {
      assertClean(code('# Step size for the integrator', 'step = 0.01'), 'python');
      assertClean(
        code(
          '// First we convert our linked list of components in reverse order to an',
          '// array in the right order:',
          'const list = toArray(head);',
          "// let's wrap the whole expression in parens just in case",
          'wrap(node);',
          '// Now we need to remove the arg since it is inlined in the format string',
          'args.splice(index, 1);',
          '// Step 3 of RFC 6455 section 4.2.2',
          'handshake();',
          '// Finally we release the lock',
          'lock.release();',
          '/**',
          ' * Checks whether a property may be reassigned.',
          ' * First we test strings in the allow list.',
          ' * Then we instantiate and test the regular expressions.',
          ' */',
          'function isAllowed(name) {}',
        ),
      );
    });
  });

  describe('edit markers', () => {
    it('flags arrows, capital labels and change narration', () => {
      const issues = check(
        code(
          'save(user); // <-- added',
          'retry(); // <- changed this',
          '// NEW: supports streaming',
          'stream();',
          '// Added this to fix the race condition',
          'await ready;',
          '// This line was added to handle null',
          'value ??= 0;',
          'items.push(item); // new',
          '// Changed',
          'limit = 10;',
          '// added line!',
          'count++;',
        ),
      );
      assert.deepEqual(lines(issues), [1, 2, 3, 5, 7, 9, 10, 12]);
      assert.ok(issues.every((i) => i.message === EDIT_MARKER));
    });

    it('does not flag the words when they describe the code', () => {
      assertClean(
        code(
          '// Added items are kept for undo',
          'history.push(added);',
          '// Updated below when the config changes',
          'let current = defaults;',
          'const obj = new Thing(); // new',
          "case 'updated': // updated",
          '// New',
          'renderNewTab();',
          '// Fixed',
          'layout.mode = mode;',
          '// Changed: fired after the value changes',
          'public event EventHandler Changed;',
        ),
      );
      assertClean(code('.header {', '  position: fixed; /* fixed */', '}'), 'css');
    });
  });

  describe('human-written comments from real code bases', () => {
    it('keeps numbered algorithm steps', () => {
      assertClean(
        code(
          '  // step 2: expand braces',
          '  const set = this.braceExpand();',
          '  // Step 1: Prepare for layout.',
          '  prepare(SPECIFIC_SIZE);',
          '  // Step 2 - Compute J0',
          '  computeJ0();',
        ),
      );
      assertClean(code('# Step 2: nameprep', 'label = nameprep(label)', "# Step 3: Compute m' = c'**d mod n", 'm1 = pow(cp, dp, p)'), 'python');
    });

    it('keeps trailing remarks, exploratory "let\'s try" and narration that references code', () => {
      assertClean(
        code(
          'stick.init()  # now we will receive events for the joystick',
          'try:',
          "    # Let's try default handler.",
          '    default_handler(context)',
          '    # let\'s see if one unique marker is found',
          '    found = find(markers)',
          "    # Now we check if the 'obj' class has an own '__new__' method",
          "    new = obj.__dict__.get('__new__')",
          '    # now we add them only if they are unique',
          '    add_unique(paths)',
          'except Exception:',
          '    pass',
        ),
        'python',
      );
    });

    it('keeps "new line" remarks and history inside longer explanations', () => {
      assertClean(
        code(
          'elif code in (10, 11, 12): # new line',
          '    line += code - 10',
          'nLL = NS - S #new lines',
          "# It's possible that we have adjacent equal blocks in the",
          '# matching_blocks list now.  Starting with 2.5, this code was added',
          '# to collapse them.',
          'i1 = j1 = k1 = 0',
        ),
        'python',
      );
    });

    it('keeps "no change" remarks and separator lines', () => {
      assertClean(
        code('self.assert_log_lines(lines)  # no change', 'if scalar == 1.0:', '    return  # no change', '# No changes.', 'set_(head, tail)', '#......', 'palist = []'),
        'python',
      );
    });

    it('keeps design notes that resemble demo disclaimers', () => {
      assertClean(
        code(
          'def __getattr__(self, attr):',
          '    # For simplicity we just don\'t relay all dunder names',
          '    return relay(attr)',
          '# We might want to use a different one, e.g. importlib',
          'importer = staticmethod(__import__)',
          '# (0x0800 means IPv4 by default, but you might want to use 0x86dd with IPv6)',
          'ETH_P_IP = 0x0800',
          'def content_length(self):',
          '    # Just a placeholder for adding setter',
          '    return super().content_length',
          '# HTTPMessage, parse_headers(), and the HTTP status code constants are',
          '# intentionally omitted for simplicity',
          '__all__ = ["HTTPResponse"]',
        ),
        'python',
      );
      assertClean(
        code('/**', ' * If this quickly becomes unmaintainable, we will want to move towards immutable', ' * objects post-haste.', ' */', 'function breakCircularDeps() {}'),
      );
      assertClean(code('/**', ' * If none of the components have a fixed size,', ' * you might want to use a glue component', ' */', 'public class Box {}'), 'java');
    });

    it('keeps conversational phrases inside longer human explanations', () => {
      assertClean(
        code(
          '# isgmt are off, so it should be in wall time. OTOH, it\'s',
          '# always in gmt time. Let me know if you have comments',
          '# about this.',
          'lastdst = None',
          '# PMTU estimate is wrong? Let\'s try dropping it to the minimum',
          '# and hope that helps.',
          'self._handshake_mtu = 576',
        ),
        'python',
      );
    });

    it('keeps instructions in example, sample and template files', () => {
      const src = code('export default {', "  apiKey: '', // Replace with your API key", '  // Add your custom logic here', '};');
      assert.deepEqual(run(aiArtifactCommentRule, src, 'javascript', {}, 'config.example.js'), []);
      assert.deepEqual(run(aiArtifactCommentRule, src, 'javascript', {}, 'examples/basic/app.js'), []);
      assert.deepEqual(run(aiArtifactCommentRule, src, 'javascript', {}, 'examples\\basic\\app.js'), []);
      assert.deepEqual(lines(run(aiArtifactCommentRule, src, 'javascript', {}, 'src/config.js')), [2, 3]);
    });
  });

  describe('fixes', () => {
    it('removes a standalone line comment', () => {
      const src = code('const a = 1;', "// Here's the updated code:", 'run(a);');
      assert.equal(fixAll(src, check(src), true), code('const a = 1;', 'run(a);'));
    });

    it('removes a trailing comment and the whitespace before it', () => {
      const src = code('save(user);   // <-- added', 'done();');
      assert.equal(fixAll(src, check(src), true), code('save(user);', 'done();'));
    });

    it('removes an inline block comment between code', () => {
      const src = 'connect(/* ...existing options... */ url);';
      assert.equal(fixAll(src, check(src)), 'connect(url);');
    });

    it('removes a block comment whose every line is slop', () => {
      const src = code('/*', ' * Here is the complete implementation.', ' * I hope this helps!', ' */', 'export function f() {}');
      const issues = check(src);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].range.start.line, 0);
      assert.equal(fixAll(src, issues, true), 'export function f() {}');
    });

    it('reports a single slop line inside a larger block comment without a fix', () => {
      const src = code('/**', " * Here's the updated function.", ' * Computes the checksum of a buffer.', ' */', 'function sum() {}');
      const issues = check(src);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].fix, undefined);
      assert.equal(src.slice(issues[0].start, issues[0].end), "Here's the updated function.");
      assert.deepEqual(issues[0].range.start, { line: 1, character: 3 });
    });

    it('removes JSX comment containers together with their braces', () => {
      const src = code('const App = () => (', '  <main>', '    {/* ... rest of the component ... */}', '    <Footer />', '  </main>', ');');
      const issues = run(aiArtifactCommentRule, src, 'typescriptreact');
      assert.equal(fixAll(src, issues), code('const App = () => (', '  <main>', '    <Footer />', '  </main>', ');'));
    });

    it('keeps braces around a comment that is not a JSX child container', () => {
      const cases: Array<[string, string]> = [
        ['const defaults = {/* ...existing options... */};', 'const defaults = {};'],
        ['if (ready)\n{/* ... existing code ... */}\nrun();', 'if (ready)\n{}\nrun();'],
        ['function f() {\n  return {/* ... rest of the code ... */};\n}', 'function f() {\n  return {};\n}'],
        ['const g = () => {/* ... existing code ... */};', 'const g = () => {};'],
        ['const el = <div className={/* ... existing code ... */}>hi</div>;', 'const el = <div className={}>hi</div>;'],
      ];
      for (const [src, expected] of cases) {
        const issues = run(aiArtifactCommentRule, src, 'typescriptreact');
        assert.equal(issues.length, 1, src);
        assert.equal(fixAll(src, issues), expected);
      }
    });

    it('drops the braces of JSX child containers after tags, text and containers', () => {
      const src = code('const P = () => (', '  <p>', '    Hi{/* ... rest of the page ... */}there', '    {name}{/* ...existing code... */}', '  </p>', ');');
      const issues = run(aiArtifactCommentRule, src, 'typescriptreact');
      assert.equal(fixAll(src, issues), code('const P = () => (', '  <p>', '    Hithere', '    {name}', '  </p>', ');'));
    });

    it('never glues the tokens around an inline comment', () => {
      const cases: Array<[string, string, string]> = [
        ['javascript', 'const ab = a/* ...existing code... */b;', 'const ab = a b;'],
        ['javascript', 'function f() { return/* ...existing code... */x; }', 'function f() { return x; }'],
        ['javascript', 'let y = a +/* ...existing code... */+b;', 'let y = a + +b;'],
        ['java', 'int x = 1;/* ... existing code ... */int y = 2;', 'int x = 1;int y = 2;'],
        ['lua', 'x=1--[[ ...existing code... ]]y=2', 'x=1 y=2'],
        ['css', '.a/* ...existing styles... */.b { margin: 1px/* ...existing styles... */2px; }', '.a.b { margin: 1px 2px; }'],
      ];
      for (const [languageId, src, expected] of cases) {
        assert.equal(fixAll(src, check(src, languageId)), expected, src);
      }
    });

    it('offers no fix for a multi-line comment between code, which acts as a line break', () => {
      const src = code('function f() {', '  return /* ...existing code', '  */ x;', '}');
      const issues = check(src);
      assert.equal(issues.length, 1);
      assert.equal(issues[0].fix, undefined);
    });

    it('withholds the fix when the comment is half of a sentence', () => {
      const src = code('// In a real application, you would want to', '// persist this to a database.', 'store.save(item);');
      const issues = check(src);
      assert.deepEqual(lines(issues), [1]);
      assert.equal(issues[0].fix, undefined);
    });

    it('keeps the fix when the neighbouring lines are separate sentences', () => {
      const src = code("// Here's the updated code:", '// Validate input before processing.', 'validate(input);');
      assert.equal(fixAll(src, check(src), true), code('// Validate input before processing.', 'validate(input);'));
    });

    it('reports a line that mixes a description with a chat phrase without a fix', () => {
      const cases: Array<[string, string]> = [
        [code('/**', " * Retries the request up to three times. I've added exponential back-off.", ' */', 'export function retry() {}'), 'typescript'],
        [code("// Retries the request up to three times. I've added exponential back-off.", 'export function retry() {}'), 'typescript'],
        [code("# Rejects expired tokens; here's the updated function with error handling", 'def check(token):', '    return token'), 'python'],
        [code('function f(total) {', "  return total; // clamp to zero first, I've added a guard", '}'), 'javascript'],
        [code("// Retries with back-off — I've added jitter", 'retry();'), 'typescript'],
        [code("// Retry policy: I've added exponential back-off", 'retry();'), 'typescript'],
        [code("// I've added a guard, which clamps the total to zero", 'guard();'), 'typescript'],
        [code("// Parses the header (RFC 7230). Here's the updated code.", 'parse();'), 'typescript'],
      ];
      for (const [src, languageId] of cases) {
        const issues = check(src, languageId);
        assert.deepEqual(
          issues.map((i) => [i.message, i.fix]),
          [[CONVERSATION, undefined]],
          src,
        );
      }
    });

    it('offers no fix for a placeholder that shares a doc comment line with a tag', () => {
      const cases = [
        code('/**', ' * @typedef {{ readonly [type: string]: ReadonlyArray<string> }} VisitorKeys  // ... rest of the code ...', ' */', 'export const keys = {};'),
        code('/**', ' * @see DataReader.readData  // ... rest of the code ...', ' */', 'export function readData() {}'),
        code('/** @typedef {Object} Options ... rest of the code ... */', 'export const options = {};'),
      ];
      for (const src of cases) {
        const issues = check(src, 'javascript');
        assert.deepEqual(
          issues.map((i) => [i.message, i.fix]),
          [[PLACEHOLDER, undefined]],
          src,
        );
      }
    });

    it('keeps the fix when every sentence and clause of a line is chat or filler', () => {
      const cases: Array<[string, 'safe' | 'review']> = [
        ["// Here's the updated code. I hope this helps!", 'safe'],
        ["// Sure, I've added error handling", 'safe'],
        ["// Okay, here's the updated code", 'safe'],
        ['// Note: I hope this helps', 'safe'],
        ['// Here is the updated code, I hope this helps!', 'safe'],
        ["// Here's the updated code: \"a. b\"", 'safe'],
        ["// Now, let's add the event listeners", 'safe'],
        ['// As an AI language model, I cannot run this code', 'safe'],
        ['// TODO: add your business logic here', 'review'],
        ['// … other methods …', 'review'],
        ['// Placeholder implementation – returns an empty list', 'review'],
        ['// In a real application, you would want to add caching', 'review'],
      ];
      for (const [comment, safety] of cases) {
        const src = code(comment, 'run();');
        const issues = check(src);
        assert.deepEqual(
          issues.map((i) => i.fix?.safety),
          [safety],
          comment,
        );
        assert.equal(fixAll(src, issues), 'run();', comment);
      }
    });

    it('keeps a doc comment that shares its line with a slop line comment', () => {
      const src = code("/** @type {import('../types').Rule.RuleModule} */  // ... rest of the code ...", 'module.exports = {};');
      const issues = check(src, 'javascript');
      assert.deepEqual(lines(issues), [1]);
      assert.ok(fixAll(src, issues).startsWith("/** @type {import('../types').Rule.RuleModule} */"), fixAll(src, issues));
    });

  });

  describe('fix safety', () => {
    /** Asserts that `source` gives one finding whose fix has `safety`; a review fix must survive a safe-only fix run. */
    function assertSafety(source: string, safety: 'safe' | 'review', languageId = 'typescript'): void {
      const issues = check(source, languageId);
      assert.equal(issues.length, 1, `expected one finding in:\n${source}`);
      assert.equal(issues[0].fix?.safety, safety, source);
      if (safety === 'review') {
        assert.equal(fixAll(source, issues, true), source, 'a safe-only fix run must keep the marker');
      }
    }

    it('offers a review fix for placeholders and omissions, which show that code is missing', () => {
      const cases = [
        '// ... rest of the code ...',
        '// ...existing code...',
        '// … other methods …',
        '// The rest of the implementation remains unchanged',
        '// Add your logic here',
        '// Your code here',
        '// TODO: add your business logic here',
        '// Implementation goes here',
        '// unchanged',
        '// ...',
        '// Implementation omitted for brevity',
        '// Error handling skipped for simplicity',
      ];
      for (const comment of cases) {
        assertSafety(code('function f() {', `  ${comment}`, '  return 1;', '}'), 'review');
      }
      assertSafety(code('def main():', '    # ... rest of the implementation', '    pass'), 'review', 'python');
      assertSafety(code('<body>', '  <!-- Rest of the page remains unchanged -->', '  <main></main>', '</body>'), 'review', 'html');
      assertSafety(code('.a { color: red; }', '/* Add your custom styles here */'), 'review', 'css');
      assertSafety('connect(/* ...existing options... */ url);', 'review');
      assertSafety(code('const App = () => (', '  <main>', '    {/* ... rest of the component ... */}', '  </main>', ');'), 'review', 'typescriptreact');
    });

    it('offers a review fix for demo disclaimers, which show that code is stubbed or demo-only', () => {
      const cases = [
        '// In a real application, you would persist this to a database',
        '// In production, you should use a secrets manager',
        '// For demonstration purposes only',
        '// This is a simplified example',
        '// Placeholder implementation – returns an empty list',
        '// Replace this with your actual API endpoint',
        '// Replace with the real implementation',
        '// Not production-ready',
        '// You might want to add caching here',
      ];
      for (const comment of cases) {
        assertSafety(code(comment, 'run();'), 'review');
      }
    });

    it('keeps a safe fix for chat hand-offs, narration and edit markers', () => {
      const cases = [
        "// Here's the updated code:",
        '// I hope this helps!',
        '// As an AI language model, I cannot run this code',
        '// Let me know if you need any changes',
        "// I've added error handling for the network call",
        "// Let's parse the input",
        "// Finally, we'll start the server",
        '// NEW: supports streaming',
        'save(user); // <-- added',
      ];
      for (const comment of cases) {
        assertSafety(code(comment, 'run();'), 'safe');
      }
      assertSafety(code('# I hope this helps!', 'x = 1'), 'safe', 'python');
      const src = code("// Here's the updated code:", 'parse();', 'run(); // <-- added');
      assert.equal(fixAll(src, check(src), true), code('parse();', 'run();'));
    });

    it('offers a review fix when any line of a removed block comment marks a gap', () => {
      const src = code('/*', " * Here's the updated code:", ' * ... rest of the code ...', ' */', 'export function f() {}');
      const issues = check(src);
      assert.deepEqual(
        issues.map((i) => [i.message, i.fix?.safety]),
        [[CONVERSATION, 'review']],
      );
      assert.equal(fixAll(src, issues), 'export function f() {}');
      assertSafety(code('/*', ' * Here is the complete implementation.', ' * I hope this helps!', ' */', 'export function f() {}'), 'safe');
    });
  });

  describe('languages', () => {
    it('Python', () => {
      const src = code('# I hope this helps!', 'def main():', '    # ... rest of the implementation', '    pass', 'x = 1  # <-- added');
      const issues = check(src, 'python');
      assert.deepEqual(lines(issues), [1, 3, 5]);
      assert.deepEqual(
        issues.map((i) => i.fix?.safety),
        ['safe', 'review', 'safe'],
      );
      assert.equal(fixAll(src, issues), code('def main():', '    pass', 'x = 1'));
      assert.equal(fixAll(src, issues, true), code('def main():', '    # ... rest of the implementation', '    pass', 'x = 1'));
    });

    it('C# (doc comments included)', () => {
      const src = code(
        '/// <summary>Here is the refactored method.</summary>',
        'public void Run() {',
        '    // In a real application, you would inject this service',
        '    var service = new Service();',
        '}',
      );
      const issues = check(src, 'csharp');
      assert.deepEqual(lines(issues), [1, 3]);
      assert.deepEqual(
        issues.map((i) => i.fix?.safety),
        ['safe', 'review'],
      );
      assert.equal(fixAll(src, issues), code('public void Run() {', '    var service = new Service();', '}'));
    });

    it('Java', () => {
      const src = code(
        'public class Main {',
        '    /* In a real-world scenario, you would inject this via Spring. */',
        '    private final Repo repo = new Repo();',
        '    // TODO: Implement your business logic here',
        '    void run() {}',
        '}',
      );
      assert.deepEqual(lines(check(src, 'java')), [2, 4]);
    });

    it('Lua (line and long comments)', () => {
      const src = code('--[[ Here is the complete implementation ]]', 'local M = {}', '-- ... rest of the code', 'return M');
      const issues = check(src, 'lua');
      assert.deepEqual(lines(issues), [1, 3]);
      assert.equal(fixAll(src, issues), code('local M = {}', 'return M'));
    });

    it('HTML with embedded script and style', () => {
      const src = code(
        '<body>',
        '  <!-- Rest of the page remains unchanged -->',
        '  <main></main>',
        '  <script>',
        "    // Let's initialize the app",
        '    init();',
        '  </script>',
        '  <style>',
        '    /* Add your custom styles here */',
        '    body { margin: 0; }',
        '  </style>',
        '</body>',
      );
      const issues = check(src, 'html');
      assert.deepEqual(lines(issues), [2, 5, 9]);
      assert.deepEqual(issues.map((i) => i.message), [PLACEHOLDER, NARRATION, PLACEHOLDER]);
      assert.deepEqual(
        issues.map((i) => i.fix?.safety),
        ['review', 'safe', 'review'],
      );
      assert.equal(
        fixAll(src, issues),
        code('<body>', '  <main></main>', '  <script>', '    init();', '  </script>', '  <style>', '    body { margin: 0; }', '  </style>', '</body>'),
      );
    });

    it('CSS, SCSS and Less', () => {
      assert.deepEqual(lines(check(code('/* ... existing styles ... */', '.a { color: red; }'), 'css')), [1]);
      assert.deepEqual(lines(check(code("// Here's the updated version", '$primary: #333;'), 'scss')), [1]);
      assert.deepEqual(lines(check(code("// I've updated the colors", '@primary: #333;'), 'less')), [1]);
    });
  });

  describe('options', () => {
    it('reports custom phrases case-insensitively and ignores invalid patterns', () => {
      const src = code('// As requested by the reviewer', 'run();', '// plain comment', 'stop();');
      const issues = check(src, 'typescript', { customPhrases: ['as requested', '(unclosed'] });
      assert.deepEqual(lines(issues), [1]);
      assert.equal(issues[0].message, 'Matches a custom slop phrase: "as requested"');
      assert.equal(issues[0].fix?.safety, 'safe');
    });

    it('prefers built-in categories over custom phrases', () => {
      const issues = check(code('// Your code here', 'run();'), 'typescript', { customPhrases: ['code'] });
      assert.equal(issues[0].message, PLACEHOLDER);
    });

    it('can be switched off', () => {
      assert.deepEqual(check(code('// Your code here', 'run();'), 'typescript', { severities: { 'ai-artifact-comment': 'off' } }), []);
    });
  });

  describe('robustness', () => {
    it('handles CRLF line endings', () => {
      const src = ['const a = 1;', "// Here's the updated code:", 'run(a); // <-- added', ''].join('\r\n');
      const issues = check(src);
      assert.deepEqual(lines(issues), [2, 3]);
      assert.equal(fixAll(src, issues, true), ['const a = 1;', 'run(a);', ''].join('\r\n'));
    });

    it('honours slop-guard-ignore-next-line', () => {
      const src = code('// slop-guard-ignore-next-line ai-artifact-comment', '// Your code here', 'run();', '// Your code here', 'stop();');
      assert.deepEqual(lines(check(src)), [4]);
    });

    it('never flags phrases inside strings or quoted spans', () => {
      assertClean(
        code(
          "const reply = \"Here's the updated code: I hope this helps!\";",
          "// Strip replies that start with 'As an AI language model, I' before showing them",
          'strip(reply);',
          '// Detects `// ... rest of the code ...` markers in generated files',
          'detect(text);',
        ),
      );
    });

    it('ignores directives and license headers', () => {
      assertClean(code('// Copyright (c) 2024 Acme. Licensed under MIT. Step 1: read the license', '// eslint-disable-next-line no-console', 'run();'));
    });

    it('survives empty files, unterminated comments, tabs and unicode', () => {
      assert.deepEqual(check(''), []);
      assert.deepEqual(lines(check('run();\n/* Here is the updated code')), [2]);
      assert.deepEqual(lines(check('\t\t// 🚀 Here’s the updated code ✨\n\trun();')), [1]);
      assert.deepEqual(check('// Ünïcödé — 日本語のコメント\nrun();'), []);
    });

    it('stays fast on large files', () => {
      const block = code("// Here's the updated code:", 'const value = compute(1, 2); // explains the value', '/* a block', ' * with lines */', 'run();');
      const src = Array.from({ length: 2000 }, () => block).join('\n');
      const started = Date.now();
      const issues = check(src);
      assert.equal(issues.length, 2000);
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    });

    it('stays linear on one long run of slop line comments', () => {
      // Each comment looks up its neighbours; position and verdict lookups must not scan the whole group.
      for (const comment of ["// Here's the updated code:", '// ... rest of the code ...']) {
        const src = `${`${comment}\n`.repeat(50000)}run();\n`;
        const started = Date.now();
        const issues = check(src);
        const elapsed = Date.now() - started;
        assert.equal(issues.length, 50000);
        assert.ok(elapsed < 1500, `took ${elapsed} ms`);
      }
      const mixed = `${"// Here's the updated code:\n// the value of\n".repeat(25000)}run();\n`;
      const started = Date.now();
      const issues = check(mixed);
      assert.equal(issues.length, 25000);
      assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
    });
  });
});
