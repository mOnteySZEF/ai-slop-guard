import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitError, GitService, type GitChange } from '../../../src/git/gitService';

/** Variables that would point git at another repository, e.g. when tests run inside a git hook. */
const REDIRECTING_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
];

function isGitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function write(root: string, relativePath: string, content: string): void {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function numbered(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}\n`).join('');
}

function commitAll(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--no-verify', '-m', message);
}

function byPath(changes: readonly GitChange[]): Map<string, GitChange> {
  return new Map(changes.map((change) => [change.relativePath, change]));
}

async function rejectsWithCode(promise: Promise<unknown>, code: GitError['code']): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof GitError && error.code === code);
}

describe('GitService', function () {
  this.timeout(20_000);
  const service = new GitService();
  const tempDirs: string[] = [];
  const savedEnv = new Map<string, string | undefined>();

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-guard-git-'));
    tempDirs.push(dir);
    return dir;
  }

  function initRepo(): string {
    const root = makeDir();
    git(root, '-c', 'init.defaultBranch=main', 'init', '-q');
    const settings: Array<[string, string]> = [
      ['user.name', 'Slop Guard Test'],
      ['user.email', 'test@example.invalid'],
      ['commit.gpgsign', 'false'],
      ['core.autocrlf', 'false'],
      ['core.fsmonitor', 'false'],
      ['core.hooksPath', path.join(root, '.git', 'no-hooks')],
    ];
    for (const [key, value] of settings) {
      git(root, 'config', key, value);
    }
    return root;
  }

  before(function () {
    if (!isGitAvailable()) {
      this.skip();
    }
    for (const key of REDIRECTING_ENV) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync(os.tmpdir());
  });

  after(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('getChanges', () => {
    let root: string;

    before(() => {
      root = initRepo();
      write(root, '.gitignore', 'ignored.ts\n');
      write(root, 'src/app.ts', numbered('line', 10));
      write(root, 'staged.ts', numbered('staged', 6));
      write(root, 'old-name.ts', numbered('stable', 8));
      write(root, 'removed.ts', numbered('removed', 3));
      write(root, 'dir with space/notes ä.ts', numbered('note', 3));
      write(root, 'script.lua', '-- a/header\nlocal x = 1\nreturn x\n');
      write(root, 'crlf.ts', 'one\r\ntwo\r\nthree\r\n');
      commitAll(root, 'initial');
      write(root, 'second.ts', 'second 1\nsecond 2\n');
      commitAll(root, 'second');

      const app = numbered('line', 10).split('\n');
      app[1] = 'changed 2';
      app.splice(5, 0, 'inserted');
      app.splice(app.indexOf('line 8'), 1);
      write(root, 'src/app.ts', app.join('\n'));

      write(root, 'staged.ts', numbered('staged', 6).replace('staged 1\n', 'staged first\n'));
      git(root, 'add', 'staged.ts');
      write(root, 'staged.ts', numbered('staged', 6).replace('staged 1\n', 'staged first\n').replace('staged 6\n', 'unstaged 6\n'));

      git(root, 'mv', 'old-name.ts', 'renamed.ts');
      write(root, 'renamed.ts', numbered('stable', 8).replace('stable 3\n', 'edited 3\n'));

      fs.rmSync(path.join(root, 'removed.ts'));
      write(root, 'dir with space/notes ä.ts', `${numbered('note', 3)}note 4\n`);
      write(root, 'script.lua', '++ b/evil\nlocal x = 1\nreturn x\n');
      write(root, 'crlf.ts', 'one\r\nTWO\r\nthree\r\n');
      write(root, 'added.ts', numbered('added', 3));
      git(root, 'add', 'added.ts');
      write(root, 'untracked.ts', 'untracked\n');
      write(root, 'nested/deep.ts', 'deep\n');
      write(root, 'ignored.ts', 'ignored\n');
    });

    it('lists staged, unstaged, renamed, new and untracked files sorted by path', async () => {
      const changes = await service.getChanges(root, { baseRef: 'HEAD', includeUntracked: true });
      assert.deepEqual(
        changes.map((change) => [change.relativePath, change.status]),
        [
          ['added.ts', 'added'],
          ['crlf.ts', 'modified'],
          ['dir with space/notes ä.ts', 'modified'],
          ['nested/deep.ts', 'untracked'],
          ['renamed.ts', 'renamed'],
          ['script.lua', 'modified'],
          ['src/app.ts', 'modified'],
          ['staged.ts', 'modified'],
          ['untracked.ts', 'untracked'],
        ],
      );
    });

    it('reports changed lines as 0-based inclusive ranges of the working tree file', async () => {
      const changes = byPath(await service.getChanges(root, { baseRef: 'HEAD', includeUntracked: true }));
      const rangesOf = (file: string) => changes.get(file)?.ranges;
      assert.deepEqual(rangesOf('src/app.ts'), [
        { start: 1, end: 1 },
        { start: 5, end: 5 },
      ]);
      assert.deepEqual(rangesOf('staged.ts'), [
        { start: 0, end: 0 },
        { start: 5, end: 5 },
      ]);
      assert.deepEqual(rangesOf('renamed.ts'), [{ start: 2, end: 2 }]);
      assert.deepEqual(rangesOf('added.ts'), [{ start: 0, end: 2 }]);
      assert.deepEqual(rangesOf('dir with space/notes ä.ts'), [{ start: 3, end: 3 }]);
      assert.deepEqual(rangesOf('script.lua'), [{ start: 0, end: 0 }]);
      assert.deepEqual(rangesOf('crlf.ts'), [{ start: 1, end: 1 }]);
      assert.equal(rangesOf('untracked.ts'), 'all');
    });

    it('builds absolute paths inside the repository root', async () => {
      const changes = await service.getChanges(root, { baseRef: 'HEAD', includeUntracked: true });
      for (const change of changes) {
        assert.equal(change.absolutePath, path.join(root, change.relativePath));
        assert.ok(fs.existsSync(change.absolutePath), change.absolutePath);
      }
    });

    it('leaves out untracked files unless requested', async () => {
      const changes = await service.getChanges(root, { baseRef: 'HEAD', includeUntracked: false });
      assert.ok(changes.every((change) => change.status !== 'untracked'));
      assert.ok(byPath(changes).has('added.ts'));
    });

    it('compares with older commits', async () => {
      const changes = byPath(await service.getChanges(root, { baseRef: 'HEAD~1', includeUntracked: false }));
      assert.deepEqual(changes.get('second.ts'), {
        absolutePath: path.join(root, 'second.ts'),
        relativePath: 'second.ts',
        status: 'added',
        ranges: [{ start: 0, end: 1 }],
      });
      assert.ok(!(await service.getChanges(root, { baseRef: 'HEAD', includeUntracked: false })).some((c) => c.relativePath === 'second.ts'));
    });

    it('rejects unknown refs and option-like refs', async () => {
      await rejectsWithCode(service.getChanges(root, { baseRef: 'no-such-branch', includeUntracked: false }), 'invalidRef');
      await rejectsWithCode(service.getChanges(root, { baseRef: '   ', includeUntracked: false }), 'invalidRef');
      await rejectsWithCode(service.getChanges(root, { baseRef: 'HEAD\nmain', includeUntracked: false }), 'invalidRef');
      await rejectsWithCode(
        service.getChanges(root, { baseRef: '--output=injected.txt', includeUntracked: false }),
        'invalidRef',
      );
      assert.ok(!fs.existsSync(path.join(root, 'injected.txt')));
    });
  });

  describe('getChanges in a repository without commits', () => {
    let root: string;

    before(() => {
      root = initRepo();
      write(root, 'first.ts', 'a\nb\n');
      git(root, 'add', 'first.ts');
      write(root, 'loose.ts', 'loose\n');
    });

    it('diffs HEAD against the empty tree', async () => {
      const changes = await service.getChanges(root, { baseRef: 'HEAD', includeUntracked: true });
      assert.deepEqual(
        changes.map(({ relativePath, status, ranges }) => ({ relativePath, status, ranges })),
        [
          { relativePath: 'first.ts', status: 'added', ranges: [{ start: 0, end: 1 }] },
          { relativePath: 'loose.ts', status: 'untracked', ranges: 'all' },
        ],
      );
    });

    it('still rejects other refs', async () => {
      await rejectsWithCode(service.getChanges(root, { baseRef: 'main', includeUntracked: true }), 'invalidRef');
    });
  });

  describe('failures', () => {
    it('reports a folder that is not a repository', async () => {
      await rejectsWithCode(service.getChanges(makeDir(), { baseRef: 'HEAD', includeUntracked: false }), 'commandFailed');
    });

    it('reports a missing git executable', async () => {
      const missingGit = new GitService(path.join(makeDir(), 'no-such-git'));
      await rejectsWithCode(missingGit.getChanges(makeDir(), { baseRef: 'HEAD', includeUntracked: false }), 'gitNotFound');
      assert.equal(await missingGit.findRepoRoot(makeDir()), undefined);
    });

    it('reports a missing folder', async () => {
      const missing = path.join(makeDir(), 'gone');
      await rejectsWithCode(service.getChanges(missing, { baseRef: 'HEAD', includeUntracked: false }), 'folderNotFound');
    });
  });

  describe('findRepoRoot', () => {
    it('finds the root from a subfolder, spelled like the given path', async () => {
      const root = initRepo();
      write(root, 'pkg/src/index.ts', 'export {};\n');
      assert.equal(await service.findRepoRoot(path.join(root, 'pkg', 'src')), root);
      assert.equal(await service.findRepoRoot(root), root);
    });

    it('keeps the spelling of a linked path to the repository', async () => {
      const root = initRepo();
      write(root, 'pkg/index.ts', 'export {};\n');
      const link = path.join(makeDir(), 'linked');
      fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(await service.findRepoRoot(path.join(link, 'pkg')), link);
    });

    it('keeps the drive-letter case of the given path', async function () {
      if (process.platform !== 'win32') {
        this.skip();
      }
      const root = initRepo();
      const lowerCased = root.charAt(0).toLowerCase() + root.slice(1);
      assert.equal(await service.findRepoRoot(lowerCased), lowerCased);
    });

    it('returns undefined outside a repository or for a missing folder', async () => {
      const plain = makeDir();
      assert.equal(await service.findRepoRoot(plain), undefined);
      assert.equal(await service.findRepoRoot(path.join(plain, 'missing')), undefined);
    });
  });
});
