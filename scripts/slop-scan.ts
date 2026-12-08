/**
 * Command-line front end for the AI Slop Guard engine (development / CI aid).
 *
 *   npm run scan -- <files…> [--json] [--fix] [--write] [--all-fixes] [--lang <vscodeLanguageId>]
 *
 *   --json       machine-readable output
 *   --fix        print the fixed file to stdout (safe fixes only)
 *   --all-fixes  with --fix/--write: include fixes marked "review"
 *   --write      apply the fixes in place
 *   --lang       force a supported VS Code language id instead of guessing from the extension
 *   -h, --help   print the usage line and exit
 *
 * Any other argument that starts with `-` is an unknown option, a lone `-`
 * included: standard input is not supported.
 *
 * Rules see each file's path relative to the current directory (with `/`
 * separators, like the extension's workspace-relative paths), so folder-based
 * conventions such as `scripts/` or `bin/` apply. Files outside the current
 * directory are identified by their base name only.
 *
 * Exit code: 0 = clean (or --help), 1 = issues found (with --fix / --write:
 * found before fixing), 2 = usage error (including an unsupported --lang id)
 * or a file that could not be read or written.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { defaultOptions, fixText, resolveLanguage, scanText, vscodeLanguageIdFromFileName } from '../src/core';

export const EXIT_CLEAN = 0;
export const EXIT_ISSUES = 1;
export const EXIT_ERROR = 2;

const USAGE = 'usage: slop-scan <files…> [--json] [--fix] [--write] [--all-fixes] [--lang <id>]';

interface CliArgs {
  files: string[];
  json: boolean;
  fix: boolean;
  write: boolean;
  allFixes: boolean;
  help: boolean;
  lang?: string;
}

/** Where the CLI reads from and writes to; tests substitute their own. */
export interface CliIo {
  cwd: string;
  stdout(text: string): void;
  stderr(text: string): void;
}

const processIo: CliIo = {
  cwd: process.cwd(),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

/**
 * Parses the command line, or returns an error message for a malformed one.
 * `-h` / `--help` anywhere wins over everything else. Any other argument that
 * starts with `-` and is not an option above is an error, a lone `-` too: the
 * CLI reads only files, not standard input.
 */
function parseArgs(argv: readonly string[]): CliArgs | string {
  const args: CliArgs = { files: [], json: false, fix: false, write: false, allFixes: false, help: false };
  if (argv.some((a) => a === '-h' || a === '--help')) {
    return { ...args, help: true };
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') {
      args.json = true;
    } else if (a === '--fix') {
      args.fix = true;
    } else if (a === '--write') {
      args.write = true;
    } else if (a === '--all-fixes') {
      args.allFixes = true;
    } else if (a === '--lang') {
      const lang = argv[++i];
      if (lang === undefined || lang.startsWith('-')) {
        return '--lang needs a VS Code language id';
      }
      if (!resolveLanguage(lang)) {
        return `unsupported language id ${lang}`;
      }
      args.lang = lang;
    } else if (a === '-') {
      return 'reading standard input (-) is not supported';
    } else if (a.startsWith('-')) {
      return `unknown option ${a}`;
    } else {
      args.files.push(a);
    }
  }
  return args.files.length === 0 ? 'no files given' : args;
}

/**
 * The file name the rules see: relative to `cwd` with `/` separators, the way
 * the extension passes workspace-relative paths, or only the base name for a
 * file outside `cwd` (so a checkout under e.g. `~/examples/` is not exempted
 * wholesale by folder-based rules).
 */
export function analysisFileName(file: string, cwd: string): string {
  const relative = path.relative(cwd, path.resolve(cwd, file));
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return path.basename(file);
  }
  return relative.split(path.sep).join('/');
}

/** `ENOENT: no such file or directory` without the repeated `, open '<path>'`. */
function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/, \w+ '[^']*'$/, '');
}

/** Runs the CLI and returns its exit code. */
export function runCli(argv: readonly string[], io: CliIo = processIo): number {
  const args = parseArgs(argv);
  if (typeof args === 'string') {
    io.stderr(`slop-scan: ${args}\n${USAGE}\n`);
    return EXIT_ERROR;
  }
  if (args.help) {
    io.stdout(`${USAGE}\n`);
    return EXIT_CLEAN;
  }
  const options = defaultOptions();
  const report: unknown[] = [];
  let total = 0;
  let failed = false;
  for (const file of args.files) {
    const languageId = args.lang ?? vscodeLanguageIdFromFileName(file);
    if (!languageId) {
      io.stderr(`skipping ${file}: unsupported file type\n`);
      continue;
    }
    const fullPath = path.resolve(io.cwd, file);
    let text: string;
    try {
      text = fs.readFileSync(fullPath, 'utf8');
    } catch (error) {
      io.stderr(`slop-scan: cannot read ${file}: ${describeError(error)}\n`);
      failed = true;
      continue;
    }
    const result = scanText(text, languageId, options, analysisFileName(file, io.cwd));
    if (!result) {
      continue;
    }
    total += result.issues.length;
    const fixable = result.issues.filter((i) => i.fix && (args.allFixes || i.fix.safety === 'safe'));
    if (args.fix || args.write) {
      const { text: fixed, plan } = fixText(text, fixable);
      if (args.write) {
        try {
          fs.writeFileSync(fullPath, fixed, 'utf8');
        } catch (error) {
          io.stderr(`slop-scan: cannot write ${file}: ${describeError(error)}\n`);
          failed = true;
          continue;
        }
        io.stderr(`${file}: applied ${plan.applied.length} fix(es), skipped ${plan.skipped.length}\n`);
      } else {
        io.stdout(fixed);
      }
      continue;
    }
    if (args.json) {
      report.push({
        file,
        languageId,
        score: result.score,
        errors: result.errors,
        issues: result.issues.map((i) => ({
          rule: i.ruleId,
          severity: i.severity,
          line: i.range.start.line + 1,
          column: i.range.start.character + 1,
          message: i.message,
          snippet: i.snippet,
          fix: i.fix ? { title: i.fix.title, safety: i.fix.safety } : undefined,
        })),
      });
      continue;
    }
    io.stdout(`\n${file}  —  Slop Score ${result.score.score}/100 (${result.score.grade}), ${result.issues.length} issue(s)\n`);
    for (const e of result.errors) {
      io.stdout(`  ! rule ${e.ruleId} crashed: ${e.message}\n`);
    }
    for (const i of result.issues) {
      const fix = i.fix ? ` [fix: ${i.fix.safety}]` : '';
      io.stdout(`  ${i.range.start.line + 1}:${i.range.start.character + 1}  ${i.severity.padEnd(11)} ${i.ruleId.padEnd(20)} ${i.message}${fix}\n`);
    }
  }
  if (args.json) {
    io.stdout(JSON.stringify(report, null, 2) + '\n');
  }
  if (failed) {
    return EXIT_ERROR;
  }
  return total > 0 ? EXIT_ISSUES : EXIT_CLEAN;
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
