import * as assert from 'node:assert/strict';
import { obviousCommentRule } from '../../../src/rules/obviousComment';
import { code, fixAll, lines, run } from '../helpers';

const OBVIOUS = 'Obvious comment – it restates what the code already says';

function check(source: string, languageId = 'typescript', options = {}) {
  return run(obviousCommentRule, source, languageId, options);
}

function assertClean(source: string, languageId = 'typescript', options = {}): void {
  assert.deepEqual(
    check(source, languageId, options).map((i) => i.snippet),
    [],
    `expected no findings in:\n${source}`,
  );
}

describe('obvious-comment', () => {
  describe('trivial phrase dictionary', () => {
    const cases: Array<[string, string, string]> = [
      ['typescript', '// Increment counter', 'counter++;'],
      ['typescript', '// Return the result', 'return total * rate;'],
      ['typescript', '// Helper function', 'function clamp(value: number) {'],
      ['typescript', '// Constructor', 'constructor(private readonly repo: Repo) {'],
      ['typescript', '// Imports', "import { readFile } from 'node:fs';"],
      ['typescript', '// Constants', 'const MAX_RETRIES = 3;'],
      ['typescript', '// Create a new instance', 'const client = new HttpClient(config);'],
      ['javascript', '// Initialize variables', 'let total = 0;'],
      ['javascript', '// Loop through the array', 'for (const item of items) {'],
      ['javascript', '// Print the result', 'console.log(result);'],
      ['python', '# Import the necessary libraries', 'import numpy as np'],
      ['python', '# Constructor', 'def __init__(self, name):'],
      ['python', '# Main function', 'def main():'],
      ['csharp', '// Getters and setters', 'public string Name { get; set; }'],
      ['csharp', '// Default constructor', 'public Player() {'],
      ['java', '// Close the connection', 'connection.close();'],
      ['java', '// Initialize the counter', 'int counter = 0;'],
      ['lua', '-- Constructor', 'function Player.new(name)'],
    ];
    for (const [languageId, comment, line] of cases) {
      it(`${languageId}: ${comment}`, () => {
        const issues = check(code(comment, line, '  body();', '}'), languageId);
        assert.deepEqual(lines(issues), [1]);
        assert.equal(issues[0].message, OBVIOUS);
      });
    }

    it('flags end-of-block markers next to the closing line', () => {
      assert.deepEqual(lines(check(code('while (busy) {', '  tick();', '} // end while'))), [3]);
      assert.deepEqual(lines(check(code('function f()', '  g()', 'end -- end of function'), 'lua')), [3]);
      assert.deepEqual(lines(check(code('for (;;) {', '  tick();', '}', '// end of loop', 'done();'))), [4]);
    });

    it('requires the code to match the phrase', () => {
      assertClean(
        code(
          '// constructor',
          'context.report({ node, messageId: "noNew" });',
          '// Constants.',
          'if (canBeConsideredConst(variable)) {',
          '}',
          '// Getters',
          "'public-static-get',",
          '// Return result',
          'cache.clear();',
          '// Imports',
          '',
          "import { a } from './a';",
        ),
      );
    });
  });

  describe('restating the adjacent code', () => {
    const cases: Array<[string, string, string]> = [
      ['typescript', '// Check if user is admin', 'if (user.isAdmin) {'],
      ['typescript', '// Set the name', 'this.name = name;'],
      ['typescript', '// Get user by id', 'const user = await getUserById(id);'],
      ['typescript', '// Parse JSON body', 'const body = JSON.parse(raw);'],
      ['typescript', '// Wait for the DOM', 'await domReady();'],
      ['javascript', '// Add the item to the list', 'list.push(item);'],
      ['python', '# Loop through users', 'for user in users:'],
      ['python', '# Check if the file exists', 'if os.path.exists(path):'],
      ['lua', '-- Create new player', 'local player = Player.new()'],
      ['csharp', '// Save the order', 'await repository.SaveAsync(order);'],
      ['java', '// Validate the request', 'validator.validate(request);'],
    ];
    for (const [languageId, comment, line] of cases) {
      it(`${languageId}: ${comment}`, () => {
        const issues = check(code(comment, line), languageId);
        assert.deepEqual(lines(issues), [1]);
        assert.equal(issues[0].message, `Comment restates the code below: "${line}"`);
      });
    }

    it('flags trailing comments that restate their own line', () => {
      const issues = check(code('x = x + 1; // add one to x', 'counter -= 1; // decrease the counter'));
      assert.deepEqual(lines(issues), [1, 2]);
      assert.equal(issues[0].message, 'Comment restates the code on its line: "x = x + 1;"');
      assert.equal(issues[1].message, OBVIOUS);
    });

    it('shortens long code in the message', () => {
      const line = 'const configuration = loadConfigurationFromEnvironment(process.env);';
      const issues = check(code('// Load configuration from environment', line));
      assert.equal(issues[0].message, 'Comment restates the code below: "const configuration = loadConfiguration…"');
    });

    it('treats a one-word label as restating only for a single statement or declaration', () => {
      assert.deepEqual(lines(check(code('// Logger', 'class Logger {', '  log() {}', '}'), 'typescript', { checkDocComments: true })), [1]);
      assert.deepEqual(lines(check(code('function f() {', '  // Logger', '  const logger = createLogger();', '}'))), [2]);
      assertClean(code('// Users', 'const users = await loadUsers();', 'const admins = users.filter(isAdmin);'));
      assertClean(code('// Commands', 'const list = commands.map((command) => {', '  return command.name;', '});'));
    });

    it('handles JSX comment containers consistently', () => {
      const src = code(
        'const Page = () => (',
        '  <div>',
        '    {/* Header */}',
        '    <Header />',
        '    <Main />',
        '    {/* Render the footer */}',
        '    <Footer />',
        '    {/* Sidebar */}',
        '    <Sidebar />',
        '  </div>',
        ');',
      );
      const issues = run(obviousCommentRule, src, 'typescriptreact');
      assert.deepEqual(lines(issues), [6, 8]);
      assert.equal(
        fixAll(src, issues, true),
        code('const Page = () => (', '  <div>', '    {/* Header */}', '    <Header />', '    <Main />', '    <Footer />', '    <Sidebar />', '  </div>', ');'),
      );
    });
  });

  describe('legitimate comments are left alone', () => {
    it('explanations, reasons and qualifiers', () => {
      assertClean(
        code(
          '// Retry because the API is flaky',
          'retry(request);',
          '// Users without email cannot receive invoices',
          'if (!user.email) return;',
          '// O(n log n) — sorted input lets us binary search',
          'const index = binarySearch(sorted, key);',
          '// Cache miss: fall back to the database',
          'return db.get(key);',
          '// Sort descending',
          'items.sort((a, b) => b.score - a.score);',
          '// Convert to seconds',
          'const seconds = ms / 1000;',
          '// Remove duplicates',
          'const unique = [...new Set(items)];',
          '// Explicitly visit the type annotation',
          'this.visitType(node.typeAnnotation);',
          '// Should we cache the user?',
          'cache(user);',
          '// Default to UTC',
          "const timeZone = options.timeZone ?? 'UTC';",
          '// Only check admins',
          'if (user.isAdmin) {',
          '}',
        ),
      );
    });

    it('statements of fact and references to code', () => {
      assertClean(
        code(
          '// i is zero-indexed, line numbers are one-indexed',
          'const lineNumber = i + 1;',
          '// loc.column is zero-indexed',
          'const column = loc.column + 1;',
          "// Replace 'type' with 'interface'",
          "fixer.replaceText(typeToken, 'interface');",
          '// Set the `baseURI` to the final URL',
          'const baseURI = history.at(-1);',
          'const CHAR_UPPERCASE_Z = 90; /* Z */',
          'connect(/* retries */ 3);',
        ),
      );
    });

    it('long, multi-line and banner comments', () => {
      assertClean(
        code(
          '// Load the user.',
          '// The session may be stale here,',
          '// so load the user from the primary.',
          'const user = await loadUser(id);',
          '//-----------------------------------------------------------------------------',
          '// Exports',
          '//-----------------------------------------------------------------------------',
          'export { loadUser };',
          '// Load the user record for the current request from the primary replica',
          'const record = await loadUser(id);',
        ),
      );
    });

    it('numbered algorithm steps and format tables', () => {
      assertClean(
        code(
          '// 9. Set signal to input’s signal.',
          'signal = input.signal',
          '// 4. Let signal be null.',
          'let signal = null',
          '// 12 - File last modification time',
          'entry.lastModFileTime = buffer.readUInt16LE(12);',
          '// 3. Check for inline comments.',
          'if (options.ignoreInlineComments && isInlineComment(comment)) {',
          '}',
        ),
        'javascript',
      );
    });

    it('comments that document a function, method or class declaration', () => {
      assertClean(
        code(
          '//Surrogates',
          'function isSurrogate(cp) {',
          '  return cp >= 0xd800 && cp <= 0xdfff;',
          '}',
          '// Run a function **n** times.',
          'function times(n, iteratee) {}',
          '// get the default worker script',
          'function getDefaultWorker() {}',
          'class Ajv {',
          '  // Remove keyword',
          '  removeKeyword(keyword) {',
          '  }',
          '}',
        ),
        'javascript',
      );
      assertClean(code('class TestIter:', '    # Test a range', '    def test_iter_range(self):', '        pass'), 'python');
      assertClean(code('// SCROLL_BAR', 'public void paintScrollBarBackground(SynthContext context) {', '}'), 'java');
    });

    it('banners and marker comments', () => {
      assertClean(
        code(
          '# ------------------ ok button -------------------------------',
          'okButton = tk.Button(buttonsFrame, text=OK_TEXT)',
          '### groups ###',
          'groups = start_group()',
          '#--! DEBUG',
          "debug.info('Result : %s', result)",
          '#--! DEBUG',
        ),
        'python',
      );
    });

    it('math on single-letter variables, code expressions and identifiers the code does not mention', () => {
      assertClean(
        code(
          'j = i * m // n  # rescale i to m/n',
          '# directory_depth > recursion_limit',
          'directory_depth = recursion_limit + 10',
          '# --python',
          'if general_options.python:',
          '    pass',
        ),
        'python',
      );
      assertClean(
        code(
          'y = __HI(y, __HI(y) + ((k + 1000) << 20)); /* add k to y\'s exponent */',
          'set(WEEK_OF_YEAR, weekOfYear); // update stamp[WEEK_OF_YEAR]',
          '// Initialize EMPTY_CONFIGURATION from the archive.',
          'CDS.initializeFromArchive(Configuration.class);',
        ),
        'java',
      );
    });

    it('labels with a value, parenthetical details and continued sentences', () => {
      assertClean(
        code(
          '# Block size: 4',
          'nb_block, nb_extra_bytes = divmod(len(to_hash), 4)',
          '# Reserved (2 bits)',
          'reserved = BitField("reserved", 0, 2)',
          '# the subset shares memory ...',
          'assert np.shares_memory(get_array(subset, "a"), get_array(df, "a"))',
          '# ... but parent uses CoW parent when it is modified',
        ),
        'python',
      );
      assertClean(code('// dow: relative day of week from first day of week', 'int dow = internalGet(DAY_OF_WEEK) - getFirstDayOfWeek();'), 'java');
      assertClean(code('// Load the authentication record directly from the path', 'const record = await this.loadAuthRecord(recordPath);'));
    });

    it('section headings, test phases and separate sentences', () => {
      assertClean(
        code(
          'class codes(IntEnum):',
          '    # server errors',
          '    INTERNAL_SERVER_ERROR = 500',
          '    NOT_IMPLEMENTED = 501',
          'def test_rect(self):',
          '    actual = Rect(0, 0, 1, 1)',
          '    # assert',
          '    self.assertEqual(expected, actual)',
          'if comment_end != -1:',
          '    # Comment ends in this block',
          '    # Delete comment',
          '    block = block[:comment_start] + block[comment_end + 1 :]',
        ),
        'python',
      );
      assertClean(code('// Sign up state types', 'export const SIGN_UP_CODE_STATE_TYPE = "SignUpCodeState";', 'export const SIGN_UP_PASSWORD_STATE_TYPE = "SignUpPasswordState";'));
    });

    it('numbers inside names and statements of fact', () => {
      assertClean(
        code(
          'mask0.set_at(pos, expected_bit)  # set 0 to 0',
          'if scheme:',
          "    # It's a url, download it to tmpdir",
          '    found = self._download_url(scheme.group(1), spec, tmpdir)',
        ),
        'python',
      );
    });

    it('aligned columns of trailing comments', () => {
      assertClean(
        code(
          'g.drawLine( 1,2 , right - 6,2 );                 // top',
          'g.drawLine( right - 2,6 , right - 2,bottom );    // right',
          'g.drawLine( 1,2 , 1,bottom );                    // left',
          'g.drawLine( 1,bottom , right - 2,bottom );       // bottom',
          'Node<K,V> current;          // current node',
          'int index;                  // current index, modified on advance/split',
        ),
        'java',
      );
    });

    it('redundant cells of an annotated column whose other cells add information', () => {
      assertClean(
        code(
          'BINARY = bytes([0]) # 8-bit data path',
          'ECHO = bytes([1]) # echo',
          'RCP = bytes([2]) # prepare to reconnect',
          'self.HookKeyStroke(self.OnKeyCtrlG, 7)  # ^G',
          'self.HookKeyStroke(self.OnKeyTab, 9)  # TAB',
          'self.HookKeyStroke(self.OnKeyEnter, 13)  # Enter',
        ),
        'python',
      );
      const slop = code('const user = getUser(); // get user', 'const posts = loadPosts(user); // load posts', 'const total = posts.length; // total');
      assert.deepEqual(lines(check(slop)), [1, 2, 3]);
    });

    it('names glossed with a spaced dash', () => {
      assertClean(code('## SE_OBJECT_TYPE - securable objects', 'SE_OBJECT_TYPE = Enum("SE_UNKNOWN_OBJECT_TYPE")'), 'python');
    });

    it('comments not directly attached to code', () => {
      assertClean(code('// Initialize the logger', '', 'this.logger = new Logger();', '', '// Logger', ''));
    });

    it('directives, switch labels and Python pragmas', () => {
      assertClean(code('switch (node.kind) {', '  // Expressions', '  case Kind.Expression:', '    break;', '}'));
      assertClean(code('import os  # noqa: F401', 'x = compute()  # type: ignore', '# pylint: disable=unused-import'), 'python');
    });
  });

  describe('doc comments', () => {
    const src = code('class Player {', '  /** Constructor */', '  constructor(name: string) {}', '}');

    it('are skipped by default', () => {
      assertClean(src);
    });

    it('are checked with checkDocComments', () => {
      const issues = check(src, 'typescript', { checkDocComments: true });
      assert.deepEqual(lines(issues), [2]);
      assert.equal(fixAll(src, issues, true), code('class Player {', '  constructor(name: string) {}', '}'));
    });

    it('unwraps C# summary tags and keeps structured docs', () => {
      const getter = code('/// <summary>Gets the name.</summary>', 'public string Name { get; set; }');
      assertClean(getter, 'csharp');
      assert.deepEqual(lines(check(getter, 'csharp', { checkDocComments: true })), [1]);
      const documented = code('/**', ' * Returns the user.', ' * @param id the user id', ' */', 'getUser(id) {');
      assertClean(documented, 'typescript', { checkDocComments: true });
    });

    it('treats Lua --- and Python #: as doc comments', () => {
      assertClean(code('--- Create new player', 'local player = Player.new()'), 'lua');
      assertClean(code('#: The user name', 'name = None'), 'python');
    });
  });

  describe('stylesheets and HTML', () => {
    it('uses only the phrase dictionary in CSS, SCSS and Less', () => {
      assert.deepEqual(lines(check(code('.card {', '  /* Set the background color */', '  background-color: #fff;', '}'), 'css')), [2]);
      assert.deepEqual(lines(check(code('.card {', '  // Set the width', '  width: 100%;', '}'), 'less')), [2]);
      assert.deepEqual(lines(check(code('@media (max-width: 600px) {', '  .a { display: none; }', '} /* end of media query */'), 'scss')), [3]);
      assertClean(code('/* Header */', '.header {', '  color: red;', '}'), 'css');
    });

    it('keeps conventional section headings in stylesheets', () => {
      assertClean(code('// Variables', '$primary: #333;', '$secondary: #666;'), 'scss');
      assertClean(code('/* Variables */', ':root {', '  --primary: #333;', '}'), 'css');
    });

    it('ignores HTML comments but checks embedded scripts', () => {
      const src = code('<!-- Header -->', '<header></header>', '<script>', '  // Increment counter', '  counter++;', '</script>');
      assert.deepEqual(lines(check(src, 'html')), [4]);
    });
  });

  describe('fixes', () => {
    it('removes a standalone comment line', () => {
      const src = code('function f() {', '  // Increment counter', '  counter++;', '}');
      assert.equal(fixAll(src, check(src), true), code('function f() {', '  counter++;', '}'));
    });

    it('removes a two-line group', () => {
      const src = code('// Check if user', '// is admin', 'if (user.isAdmin) {', '}');
      assert.equal(fixAll(src, check(src), true), code('if (user.isAdmin) {', '}'));
    });

    it('removes trailing comments without touching the code', () => {
      const src = code('x = x + 1;   // add one to x', 'done();');
      assert.equal(fixAll(src, check(src), true), code('x = x + 1;', 'done();'));
      const python = code('x = 5  # set x', 'print(x)');
      assert.equal(fixAll(python, check(python, 'python'), true), code('x = 5', 'print(x)'));
    });

    it('keeps the braces of a comment-only block in TSX', () => {
      const src = code('if (ready)', '{/* Increment counter */}', 'counter++;');
      const issues = run(obviousCommentRule, src, 'typescriptreact');
      assert.equal(fixAll(src, issues, true), code('if (ready)', '{}', 'counter++;'));
    });

    it('marks every fix as safe', () => {
      const issues = check(code('// Increment counter', 'counter++;', '// Set the name', 'this.name = name;'));
      assert.equal(issues.length, 2);
      assert.ok(issues.every((i) => i.fix?.safety === 'safe'));
    });
  });

  describe('options and suppression', () => {
    it('can be switched off', () => {
      assertClean(code('// Increment counter', 'counter++;'), 'typescript', { severities: { 'obvious-comment': 'off' } });
    });

    it('honours slop-guard-ignore-next-line', () => {
      const src = code('// slop-guard-ignore-next-line obvious-comment', '// Increment counter', 'counter++;', '// Increment counter', 'counter++;');
      assert.deepEqual(lines(check(src)), [4]);
    });
  });

  describe('robustness', () => {
    it('handles CRLF line endings', () => {
      const src = ['// Increment counter', 'counter++;', 'x = x + 1; // add one to x', ''].join('\r\n');
      const issues = check(src);
      assert.deepEqual(lines(issues), [1, 3]);
      assert.equal(fixAll(src, issues, true), ['counter++;', 'x = x + 1;', ''].join('\r\n'));
    });

    it('copes with identifiers that shadow Object.prototype members', () => {
      const src = code('// Constructor', 'constructor() {}', '// toString', 'toString() {', '}', '// valueOf', 'obj.__proto__ = hasOwnProperty;');
      assert.doesNotThrow(() => check(src));
      assert.deepEqual(lines(check(src)), [1]);
      assert.deepEqual(lines(check(src, 'typescript', { checkDocComments: true })), [1, 3]);
    });

    it('survives empty files, unterminated comments, tabs and unicode', () => {
      assert.deepEqual(check(''), []);
      assert.deepEqual(check('/* Increment counter'), []);
      assert.deepEqual(lines(check('\t// Increment counter\n\tcounter++;')), [1]);
      assert.deepEqual(check('// Zähler erhöhen — 日本語\nzähler++;'), []);
    });

    it('stays fast on large files', () => {
      const block = code('// Increment counter', 'counter++;', '// Retry because the API is flaky', 'retry(request);', '// Set the name', 'this.name = name;');
      const src = Array.from({ length: 1500 }, () => block).join('\n');
      const started = Date.now();
      assert.equal(check(src).length, 3000);
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    });
  });
});
