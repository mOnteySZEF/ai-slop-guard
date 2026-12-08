/**
 * Read-only git access for the "Scan Git Changes" command: locates the working tree and
 * lists the files and lines changed since a base ref.
 *
 * The git executable is started directly with an argument vector (never through a shell),
 * and every failure surfaces as a {@link GitError} with a user-facing message.
 */
import { execFile, type ExecFileException } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { t } from '../core/i18n';
import type { LineRange } from '../core/types';
import { parseUnifiedDiff, type FileDiffStatus } from './diffParser';

export type GitErrorCode =
  | 'gitNotFound'
  | 'folderNotFound'
  | 'invalidRef'
  | 'untrustedRepository'
  | 'timeout'
  | 'outputTooLarge'
  | 'commandFailed';

/** A failure to run git or to use its result. `message` is translated and user-facing. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly code: GitErrorCode = 'commandFailed',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'GitError';
  }
}

export type GitChangeStatus = FileDiffStatus | 'untracked';

/** A file to scan and the lines that changed in it since the base ref. */
export interface GitChange {
  absolutePath: string;
  /** Relative to the repository root, `/`-separated. */
  relativePath: string;
  status: GitChangeStatus;
  /**
   * Added or modified lines of the current file (0-based, inclusive); `'all'` for untracked
   * files. Empty for files whose lines were only deleted and for pure renames.
   */
  ranges: LineRange[] | 'all';
}

export interface GitChangeOptions {
  /** Revision the working tree is compared with, e.g. `HEAD` or `origin/main`. */
  baseRef: string;
  /** Also report untracked files that are not ignored. */
  includeUntracked: boolean;
}

interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const TIMEOUT_SECONDS = 30;
const MAX_OUTPUT_MB = 64;
const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EMPTY_TREE_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';
const UNBORN_HEAD_ALIASES: ReadonlySet<string> = new Set(['HEAD', '@']);

/**
 * Pins every setting that would change the parsed output. An empty `core.fsmonitor`
 * disables it, so a repository's own config cannot make git start a monitor program.
 */
const CONFIG_OVERRIDES: readonly string[] = [
  '-c', 'core.quotePath=false',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.relative=false',
  '-c', 'color.ui=false',
  '-c', 'core.fsmonitor=',
];

/**
 * `--no-textconv` keeps line numbers aligned with the file on disk; deleted files are
 * filtered out by git because they cannot be scanned anyway.
 */
const DIFF_ARGS: readonly string[] = [
  'diff',
  '--unified=0',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--submodule=short',
  '-M',
  '--diff-filter=d',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

/** Runs git to find repositories and the changes in their working trees. */
export class GitService {
  private readonly gitPath: string;

  /** @param gitPath git executable; empty or omitted means `git` from `PATH`. */
  constructor(gitPath?: string) {
    this.gitPath = gitPath?.trim() || 'git';
  }

  /**
   * Root of the working tree that contains `cwd`, or `undefined` when there is none or git
   * is not installed. When the root is an ancestor of `cwd`, it is spelled like `cwd`
   * (drive-letter case, symbolic links), so paths built from it match the caller's paths.
   *
   * @throws {GitError} when git refuses the repository or does not finish.
   */
  async findRepoRoot(cwd: string): Promise<string | undefined> {
    const result = await this.runUnlessMissing(cwd, ['rev-parse', '--show-toplevel']);
    if (result === undefined) {
      return undefined;
    }
    if (result.exitCode !== 0) {
      const untrusted = untrustedRepositoryError(result);
      if (untrusted) {
        throw untrusted;
      }
      return undefined;
    }
    const topLevel = result.stdout.replace(/\r?\n$/, '');
    return topLevel ? spellLikeCaller(cwd, path.resolve(topLevel)) : undefined;
  }

  /**
   * Files of the working tree under `repoRoot` (its top level) that differ from
   * `options.baseRef`, staged or not, sorted by relative path. Deleted, binary and
   * submodule entries are left out.
   *
   * @throws {GitError} for an invalid base ref, a folder that is not a repository, or git failures.
   */
  async getChanges(repoRoot: string, options: GitChangeOptions): Promise<GitChange[]> {
    const base = await this.resolveBase(repoRoot, validateBaseRef(options.baseRef));
    const [diff, untracked] = await Promise.all([
      this.runChecked(repoRoot, [...DIFF_ARGS, base, '--']),
      options.includeUntracked ? this.listUntracked(repoRoot) : Promise.resolve<string[]>([]),
    ]);
    const changes = new Map<string, GitChange>();
    for (const file of parseUnifiedDiff(diff)) {
      changes.set(file.path, toChange(repoRoot, file.path, file.status, file.ranges));
    }
    for (const file of untracked) {
      if (!changes.has(file)) {
        changes.set(file, toChange(repoRoot, file, 'untracked', 'all'));
      }
    }
    return [...changes.values()].sort(compareRelativePaths);
  }

  /** Commit id of `ref`, or the empty tree when `ref` is the HEAD of a repository without commits. */
  private async resolveBase(repoRoot: string, ref: string): Promise<string> {
    const verified = await this.run(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (verified.exitCode === 0) {
      return verified.stdout.trim();
    }
    if (verified.exitCode !== 1) {
      throw commandFailure('rev-parse', verified);
    }
    if (UNBORN_HEAD_ALIASES.has(ref) && (await this.isHeadUnborn(repoRoot))) {
      return this.emptyTree(repoRoot);
    }
    throw new GitError(t('"{0}" does not name a commit in this repository.', ref), 'invalidRef');
  }

  /** HEAD points to a branch, yet did not resolve to a commit: the branch has no commits. */
  private async isHeadUnborn(repoRoot: string): Promise<boolean> {
    return (await this.run(repoRoot, ['symbolic-ref', '--quiet', 'HEAD'])).exitCode === 0;
  }

  private async emptyTree(repoRoot: string): Promise<string> {
    const format = await this.run(repoRoot, ['rev-parse', '--show-object-format']);
    return format.exitCode === 0 && format.stdout.trim() === 'sha256' ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1;
  }

  private async listUntracked(repoRoot: string): Promise<string[]> {
    const output = await this.runChecked(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
    return output.split('\0').filter((file) => file !== '' && !file.endsWith('/'));
  }

  private async runChecked(cwd: string, args: readonly string[]): Promise<string> {
    const result = await this.run(cwd, args);
    if (result.exitCode !== 0) {
      throw commandFailure(args[0], result);
    }
    return result.stdout;
  }

  /** Like {@link run}, but resolves `undefined` when git or `cwd` does not exist. */
  private async runUnlessMissing(cwd: string, args: readonly string[]): Promise<GitResult | undefined> {
    try {
      return await this.run(cwd, args);
    } catch (error) {
      if (error instanceof GitError && (error.code === 'gitNotFound' || error.code === 'folderNotFound')) {
        return undefined;
      }
      throw error;
    }
  }

  /** Resolves with git's exit code; rejects only with a {@link GitError} when git could not run to completion. */
  private run(cwd: string, args: readonly string[]): Promise<GitResult> {
    return new Promise((resolve, reject) => {
      const settle = (error: ExecFileException | null, stdout: string, stderr: string): void => {
        if (!error) {
          resolve({ stdout, stderr, exitCode: 0 });
        } else if (typeof error.code === 'number' && !error.killed) {
          resolve({ stdout, stderr, exitCode: error.code });
        } else {
          reject(this.launchFailure(error, cwd));
        }
      };
      try {
        execFile(
          this.gitPath,
          [...CONFIG_OVERRIDES, ...args],
          {
            cwd,
            env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
            encoding: 'utf8',
            maxBuffer: MAX_OUTPUT_MB * 1024 * 1024,
            timeout: TIMEOUT_SECONDS * 1000,
            windowsHide: true,
          },
          settle,
        );
      } catch (error) {
        reject(new GitError(t('Could not run git: {0}', errorMessage(error)), 'commandFailed', { cause: error }));
      }
    });
  }

  private launchFailure(error: ExecFileException, cwd: string): GitError {
    const cause = { cause: error };
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return new GitError(t('Git produced more than {0} MB of output.', MAX_OUTPUT_MB), 'outputTooLarge', cause);
    }
    if (error.killed) {
      return new GitError(t('Git did not finish within {0} seconds.', TIMEOUT_SECONDS), 'timeout', cause);
    }
    if (error.code === 'ENOENT' && !existsSync(cwd)) {
      return new GitError(t('Folder "{0}" does not exist.', cwd), 'folderNotFound', cause);
    }
    if (error.code === 'ENOENT') {
      return new GitError(
        t('Git executable "{0}" was not found. Install Git or configure the path to it.', this.gitPath),
        'gitNotFound',
        cause,
      );
    }
    return new GitError(t('Could not run git: {0}', error.message), 'commandFailed', cause);
  }
}

/** Rejects empty refs, control characters and anything git would parse as an option. */
function validateBaseRef(baseRef: string): string {
  const ref = baseRef.trim();
  if (ref === '' || ref.startsWith('-') || /\p{Cc}/u.test(ref)) {
    throw new GitError(t('"{0}" is not a valid git base ref.', baseRef), 'invalidRef');
  }
  return ref;
}

function commandFailure(command: string, result: GitResult): GitError {
  return (
    untrustedRepositoryError(result) ??
    new GitError(t('git {0} failed: {1}', command, firstStderrLine(result)), 'commandFailed')
  );
}

/** Git's "dubious ownership" refusal; its hint line names the `safe.directory` command to run. */
function untrustedRepositoryError(result: GitResult): GitError | undefined {
  const hint = stderrLines(result).find((line) => line.includes('safe.directory'));
  return hint === undefined
    ? undefined
    : new GitError(
        t('Git does not trust this repository because another user owns it. To trust it, run: {0}', hint),
        'untrustedRepository',
      );
}

function firstStderrLine(result: GitResult): string {
  return stderrLines(result)[0] ?? t('exit code {0}', result.exitCode);
}

function stderrLines(result: GitResult): string[] {
  return result.stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toChange(repoRoot: string, relativePath: string, status: GitChangeStatus, ranges: LineRange[] | 'all'): GitChange {
  return { absolutePath: path.resolve(repoRoot, relativePath), relativePath, status, ranges };
}

function compareRelativePaths(a: GitChange, b: GitChange): number {
  if (a.relativePath === b.relativePath) {
    return 0;
  }
  return a.relativePath < b.relativePath ? -1 : 1;
}

/**
 * Re-expresses git's canonical `topLevel` as an ancestor of `cwd` when both resolve to the
 * same folder; otherwise returns `topLevel` unchanged.
 */
async function spellLikeCaller(cwd: string, topLevel: string): Promise<string> {
  const start = path.resolve(cwd);
  const [realStart, realTop] = await Promise.all([realpathIfExists(start), realpathIfExists(topLevel)]);
  if (realStart === undefined || realTop === undefined) {
    return topLevel;
  }
  const inner = path.relative(realTop, realStart);
  if (isOutside(inner)) {
    return topLevel;
  }
  const depth = inner === '' ? 0 : inner.split(path.sep).length;
  const candidate = path.resolve(start, ...new Array<string>(depth).fill('..'));
  const realCandidate = await realpathIfExists(candidate);
  return realCandidate !== undefined && path.relative(realCandidate, realTop) === '' ? candidate : topLevel;
}

function isOutside(relativePath: string): boolean {
  return relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath);
}

async function realpathIfExists(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch {
    return undefined;
  }
}
