import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT_CLEAN, EXIT_ERROR, EXIT_ISSUES, analysisFileName, runCli, type CliIo } from '../../../scripts/slop-scan';

const SCRIPT = path.join(__dirname, '..', '..', '..', 'scripts', 'slop-scan.ts');

/** Runs the CLI in `cwd` and captures what it prints. */
function cli(argv: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    cwd,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const code = runCli(argv, io);
  return { code, stdout, stderr };
}

describe('slop-scan CLI', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-scan-'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'scripts', 'release.js'), "console.log('done');\n");
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), "console.log('done');\n");
    fs.writeFileSync(path.join(dir, 'src', 'clean.js'), 'export const answer = 42;\n');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('analysisFileName', () => {
    it('is the path relative to the current directory, with forward slashes', () => {
      assert.equal(analysisFileName(path.join(dir, 'scripts', 'release.js'), dir), 'scripts/release.js');
      assert.equal(analysisFileName(path.join('scripts', 'release.js'), dir), 'scripts/release.js');
      assert.equal(analysisFileName('src/app.js', dir), 'src/app.js');
      assert.equal(analysisFileName(path.join('..foo', 'bar.ts'), dir), '..foo/bar.ts');
    });

    it('falls back to the base name for files outside the current directory', () => {
      assert.equal(analysisFileName(path.join(dir, '..', 'examples', 'demo.js'), dir), 'demo.js');
      assert.equal(analysisFileName(path.join('..', 'bin', 'tool.js'), dir), 'tool.js');
      if (process.platform === 'win32') {
        const otherDrive = /^[Cc]:/.test(dir) ? 'D:\\bin\\tool.js' : 'C:\\bin\\tool.js';
        assert.equal(analysisFileName(otherDrive, dir), 'tool.js');
      }
    });
  });

  it('passes cwd-relative paths to the rules, so folder exemptions apply', () => {
    const result = cli(['scripts/release.js', 'src/app.js'], dir);
    assert.equal(result.code, EXIT_ISSUES);
    assert.match(result.stdout, /scripts\/release\.js {2}— {2}Slop Score 100\/100 \(A\), 0 issue\(s\)/);
    assert.match(result.stdout, /src\/app\.js {2}— {2}Slop Score \d+\/100 \([A-F]\), 1 issue\(s\)/);
    assert.equal(result.stderr, '');
  });

  it('exits with 0 when no issues are found and 1 when there are issues', () => {
    assert.equal(cli(['src/clean.js'], dir).code, EXIT_CLEAN);
    assert.equal(cli(['src/app.js', '--json'], dir).code, EXIT_ISSUES);
  });

  it('reports an unreadable file, keeps going and exits with 2', () => {
    const result = cli(['missing.ts', 'src/app.js', 'src', 'scripts/../src/clean.js'], dir);
    assert.equal(result.code, EXIT_ERROR);
    assert.match(result.stderr, /^slop-scan: cannot read missing\.ts: ENOENT: no such file or directory$/m);
    assert.doesNotMatch(result.stderr, /\bat \w|readFileSync/, 'no stack trace');
    assert.match(result.stdout, /src\/app\.js .* 1 issue\(s\)/);
    assert.match(result.stdout, /scripts\/\.\.\/src\/clean\.js .* 0 issue\(s\)/);
  });

  it('still prints the JSON report of the readable files when one cannot be read', () => {
    const result = cli(['--json', 'src/app.js', 'missing.js'], dir);
    assert.equal(result.code, EXIT_ERROR);
    const report = JSON.parse(result.stdout) as Array<{ file: string; issues: unknown[] }>;
    assert.deepEqual(
      report.map((entry) => [entry.file, entry.issues.length]),
      [['src/app.js', 1]],
    );
  });

  it('treats a malformed command line as a usage error', () => {
    for (const argv of [[], ['--json'], ['src/app.js', '--lang'], ['src/app.js', '--lang', '--json'], ['src/app.js', '--frobnicate']]) {
      const result = cli(argv, dir);
      assert.equal(result.code, EXIT_ERROR, argv.join(' '));
      assert.match(result.stderr, /^slop-scan: .+\nusage: slop-scan /, argv.join(' '));
    }
  });

  // Regression: only `--` arguments counted as options, so `-x` was taken for
  // a file name, skipped as an unsupported file type, and the run exited 0.
  it('treats an unknown single-dash option as a usage error instead of a file name', () => {
    for (const argv of [['-x'], ['src/app.js', '-x'], ['-H', 'src/clean.js'], ['src/app.js', '--lang', '-x'], ['src/app.js', '-json']]) {
      const result = cli(argv, dir);
      assert.equal(result.code, EXIT_ERROR, argv.join(' '));
      assert.match(result.stderr, /^slop-scan: (unknown option -\S+|--lang needs a VS Code language id)\nusage: slop-scan .+\n$/, argv.join(' '));
      assert.doesNotMatch(result.stderr, /skipping/, argv.join(' '));
      assert.equal(result.stdout, '', argv.join(' '));
    }
  });

  it('rejects a lone - because standard input is not supported', () => {
    const result = cli(['src/app.js', '-'], dir);
    assert.equal(result.code, EXIT_ERROR);
    assert.equal(result.stderr, 'slop-scan: reading standard input (-) is not supported\nusage: slop-scan <files…> [--json] [--fix] [--write] [--all-fixes] [--lang <id>]\n');
    assert.equal(result.stdout, '');
  });

  it('prints the usage line to stdout and exits with 0 for -h and --help', () => {
    for (const argv of [['-h'], ['--help'], ['src/app.js', '--help'], ['--frobnicate', '-h'], ['--lang', 'ruby', '--help']]) {
      const result = cli(argv, dir);
      assert.equal(result.code, EXIT_CLEAN, argv.join(' '));
      assert.equal(result.stdout, 'usage: slop-scan <files…> [--json] [--fix] [--write] [--all-fixes] [--lang <id>]\n', argv.join(' '));
      assert.equal(result.stderr, '', argv.join(' '));
    }
  });

  // Regression: with an id the engine does not support, every file was skipped
  // silently and the run exited 0, so a typo made a CI step always pass.
  it('rejects an unsupported --lang id as a usage error before scanning', () => {
    for (const lang of ['ruby', 'foo', 'TypeScript', 'constructor', 'toString']) {
      for (const extra of [[], ['--fix', '--write']]) {
        const argv = ['src/app.js', '--lang', lang, ...extra];
        const result = cli(argv, dir);
        assert.equal(result.code, EXIT_ERROR, argv.join(' '));
        assert.equal(result.stderr, `slop-scan: unsupported language id ${lang}\nusage: slop-scan <files…> [--json] [--fix] [--write] [--all-fixes] [--lang <id>]\n`, argv.join(' '));
        assert.equal(result.stdout, '', argv.join(' '));
      }
    }
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'app.js'), 'utf8'), "console.log('done');\n", 'nothing was written');
  });

  it('scans with a supported --lang id', () => {
    fs.writeFileSync(path.join(dir, 'src', 'app.txt'), "console.log('done');\n");
    const result = cli(['src/app.txt', '--lang', 'typescript'], dir);
    assert.equal(result.code, EXIT_ISSUES);
    assert.match(result.stdout, /src\/app\.txt .* 1 issue\(s\)/);
    assert.equal(result.stderr, '');
  });

  it('reports a file that cannot be written with --write and exits with 2', function () {
    if (process.platform !== 'win32' && process.getuid?.() === 0) {
      this.skip();
    }
    const file = path.join(dir, 'src', 'app.js');
    fs.chmodSync(file, 0o444);
    try {
      const result = cli(['src/app.js', 'src/clean.js', '--fix', '--write'], dir);
      assert.equal(result.code, EXIT_ERROR);
      assert.match(result.stderr, /^slop-scan: cannot write src\/app\.js: E[A-Z]+: /m);
      assert.match(result.stderr, /^src\/clean\.js: applied 0 fix\(es\), skipped 0$/m);
      assert.equal(fs.readFileSync(file, 'utf8'), "console.log('done');\n");
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });

  it('applies fixes with --fix --write and reports the issues found before fixing', () => {
    const result = cli(['src/app.js', '--fix', '--write'], dir);
    assert.equal(result.code, EXIT_ISSUES);
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'app.js'), 'utf8'), '');
    assert.equal(cli(['src/app.js'], dir).code, EXIT_CLEAN);
  });

  it('sets the process exit code when run as a script', () => {
    const result = spawnSync(process.execPath, ['--require', require.resolve('tsx/cjs'), SCRIPT, 'scripts/release.js', 'missing.ts'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(result.status, EXIT_ERROR, result.stderr);
    assert.match(result.stderr, /slop-scan: cannot read missing\.ts: ENOENT/);
    assert.match(result.stdout, /scripts\/release\.js .* 0 issue\(s\)/);
  });
});
