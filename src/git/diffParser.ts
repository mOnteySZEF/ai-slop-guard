/**
 * Parser for the output of
 * `git diff --unified=0 --no-color --no-ext-diff -M --src-prefix=a/ --dst-prefix=b/ <base> --`.
 *
 * It extracts what "Scan Git Changes" needs: every text file that still exists in the
 * new tree and the lines that were added or modified in it. Hunk bodies are consumed by
 * their line counts, so content such as a removed Lua comment `-- a/x` (shown as
 * `--- a/x`) is never mistaken for a file header.
 */
import type { LineRange } from '../core/types';

export type FileDiffStatus = 'added' | 'modified' | 'renamed';

/** A text file present in the new tree whose content or name changed. */
export interface FileDiff {
  /** Path in the new tree, relative to the repository root, `/`-separated. */
  path: string;
  /** Path before the rename; only set for `renamed`. */
  oldPath?: string;
  status: FileDiffStatus;
  /**
   * Added or modified lines of the new file: 0-based, inclusive, sorted and merged.
   * Empty when lines were only deleted, or for a pure rename or a new empty file.
   */
  ranges: LineRange[];
}

const DEV_NULL = '/dev/null';
const GIT_HEADER = 'diff --git ';
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Symbolic links and submodules: their diff shows a link target or commit id, not the file's text. */
const NON_TEXT_MODES: ReadonlySet<string> = new Set(['120000', '160000']);

const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  '\\': 0x5c,
};

interface FileEntry {
  headerPath?: string;
  oldPath?: string;
  newPath?: string;
  added: boolean;
  deleted: boolean;
  /** Binary file, symbolic link or submodule. */
  nonText: boolean;
  hasHunks: boolean;
  ranges: LineRange[];
}

interface Hunk {
  /** 0-based line in the new file that the next `+` or context line occupies. */
  nextLine: number;
  oldRemaining: number;
  newRemaining: number;
}

type HeaderHandler = (entry: FileEntry, value: string) => void;

const HEADER_HANDLERS: ReadonlyArray<readonly [prefix: string, handle: HeaderHandler]> = [
  ['--- ', applyOldPathLine],
  ['+++ ', applyNewPathLine],
  ['rename from ', (entry, value) => {
    entry.oldPath = parsePathField(value) ?? entry.oldPath;
  }],
  ['rename to ', (entry, value) => {
    entry.newPath = parsePathField(value) ?? entry.newPath;
  }],
  ['new file mode ', (entry, value) => {
    entry.added = true;
    applyMode(entry, value);
  }],
  ['deleted file mode ', (entry) => {
    entry.deleted = true;
  }],
  ['new mode ', applyMode],
  ['index ', (entry, value) => applyMode(entry, value.slice(value.lastIndexOf(' ') + 1))],
  ['Binary files ', markNonText],
  ['GIT binary patch', markNonText],
];

/**
 * Parses unified diff text produced by git into the changed files of the new tree.
 * Deleted files, binary files, symbolic links, submodules and mode-only changes are omitted.
 * Accepts `\n` and `\r\n` line endings.
 */
export function parseUnifiedDiff(diffText: string): FileDiff[] {
  const diffs: FileDiff[] = [];
  let entry: FileEntry | undefined;
  let hunk: Hunk | undefined;
  for (const rawLine of diffText.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (entry && hunk && consumeHunkLine(entry, hunk, line)) {
      continue;
    }
    hunk = undefined;
    if (line.startsWith(GIT_HEADER)) {
      collect(diffs, entry);
      entry = createEntry(parseGitHeaderPath(line.slice(GIT_HEADER.length)));
    } else if (entry) {
      hunk = applyHeaderLine(entry, line);
    }
  }
  collect(diffs, entry);
  return diffs;
}

function createEntry(headerPath: string | undefined): FileEntry {
  return { headerPath, added: false, deleted: false, nonText: false, hasHunks: false, ranges: [] };
}

function collect(diffs: FileDiff[], entry: FileEntry | undefined): void {
  const diff = entry && toFileDiff(entry);
  if (diff) {
    diffs.push(diff);
  }
}

function toFileDiff(entry: FileEntry): FileDiff | undefined {
  const path = entry.newPath ?? entry.headerPath;
  if (entry.deleted || entry.nonText || !path) {
    return undefined;
  }
  const ranges = mergeRanges(entry.ranges);
  if (entry.added) {
    return { path, status: 'added', ranges };
  }
  if (entry.oldPath !== undefined && entry.oldPath !== path) {
    return { path, oldPath: entry.oldPath, status: 'renamed', ranges };
  }
  return entry.hasHunks ? { path, status: 'modified', ranges } : undefined;
}

/** Returns the hunk that starts on `line`, if it is a hunk header. */
function applyHeaderLine(entry: FileEntry, line: string): Hunk | undefined {
  if (line.startsWith('@@ ')) {
    return startHunk(entry, line);
  }
  const handler = HEADER_HANDLERS.find(([prefix]) => line.startsWith(prefix));
  handler?.[1](entry, line.slice(handler[0].length));
  return undefined;
}

function startHunk(entry: FileEntry, line: string): Hunk | undefined {
  const match = HUNK_HEADER.exec(line);
  if (!match) {
    return undefined;
  }
  entry.hasHunks = true;
  return {
    nextLine: Math.max(Number(match[2]) - 1, 0),
    oldRemaining: hunkCount(match[1]),
    newRemaining: hunkCount(match[3]),
  };
}

/** An omitted count in a hunk header means one line. */
function hunkCount(value: string | undefined): number {
  return value === undefined ? 1 : Number(value);
}

/** Returns false once the hunk is complete and `line` belongs to the headers. */
function consumeHunkLine(entry: FileEntry, hunk: Hunk, line: string): boolean {
  if (line.startsWith('\\')) {
    return true;
  }
  const marker = line.charAt(0);
  if (marker === '+' && hunk.newRemaining > 0) {
    addLine(entry.ranges, hunk.nextLine);
    hunk.nextLine++;
    hunk.newRemaining--;
    return true;
  }
  if (marker === '-' && hunk.oldRemaining > 0) {
    hunk.oldRemaining--;
    return true;
  }
  if ((marker === ' ' || line === '') && hunk.oldRemaining > 0 && hunk.newRemaining > 0) {
    hunk.nextLine++;
    hunk.oldRemaining--;
    hunk.newRemaining--;
    return true;
  }
  return false;
}

function addLine(ranges: LineRange[], line: number): void {
  const last = ranges[ranges.length - 1];
  if (last && line >= last.start && line <= last.end + 1) {
    last.end = Math.max(last.end, line);
  } else {
    ranges.push({ start: line, end: line });
  }
}

function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  const merged: LineRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end + 1) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function applyOldPathLine(entry: FileEntry, value: string): void {
  const name = parsePathField(value);
  if (name === DEV_NULL) {
    entry.added = true;
  } else if (name !== undefined) {
    entry.oldPath = stripPrefix(name, 'a/');
  }
}

function applyNewPathLine(entry: FileEntry, value: string): void {
  const name = parsePathField(value);
  if (name === DEV_NULL) {
    entry.deleted = true;
  } else if (name !== undefined) {
    entry.newPath = stripPrefix(name, 'b/');
  }
}

function markNonText(entry: FileEntry): void {
  entry.nonText = true;
}

function applyMode(entry: FileEntry, mode: string): void {
  if (NON_TEXT_MODES.has(mode.trim())) {
    entry.nonText = true;
  }
}

function stripPrefix(name: string, prefix: string): string {
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/**
 * Reads a file name from a `---`, `+++` or `rename` line. Unquoted names cannot contain
 * tabs (git quotes those), so anything after a tab is git's trailing marker for names
 * with spaces.
 */
function parsePathField(field: string): string | undefined {
  if (field.startsWith('"')) {
    return readQuoted(field, 0)?.value;
  }
  const tab = field.indexOf('\t');
  return tab === -1 ? field : field.slice(0, tab);
}

/**
 * New-side path from the `diff --git a/<old> b/<new>` line, used when no `+++` or
 * `rename to` line follows (new empty files, mode changes, pure renames of binaries).
 * Unquoted names are ambiguous when they contain spaces, so they are only accepted
 * when both sides are identical.
 */
function parseGitHeaderPath(names: string): string | undefined {
  if (names.startsWith('"')) {
    const oldName = readQuoted(names, 0);
    const newName = oldName && parsePathField(names.slice(oldName.end + 1));
    return newName ? stripPrefix(newName, 'b/') : undefined;
  }
  const middle = (names.length - 1) / 2;
  const isSymmetric =
    Number.isInteger(middle) && names.charAt(middle) === ' ' && names.slice(2, middle) === names.slice(middle + 3);
  return isSymmetric ? names.slice(middle + 3) : undefined;
}

/**
 * Decodes a C-style quoted name starting at `text[start] === '"'`. Octal escapes are raw
 * bytes of the UTF-8 encoded name, so the bytes are collected and decoded together.
 */
function readQuoted(text: string, start: number): { value: string; end: number } | undefined {
  const bytes: number[] = [];
  let index = start + 1;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '"') {
      return { value: Buffer.from(bytes).toString('utf8'), end: index + 1 };
    }
    if (char !== '\\') {
      const codePoint = String.fromCodePoint(text.codePointAt(index) ?? 0);
      bytes.push(...Buffer.from(codePoint, 'utf8'));
      index += codePoint.length;
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(text.slice(index + 1, index + 4))?.[0];
    const escaped = octal === undefined ? C_ESCAPES[text.charAt(index + 1)] : parseInt(octal, 8) & 0xff;
    if (escaped === undefined) {
      return undefined;
    }
    bytes.push(escaped);
    index += 1 + (octal?.length ?? 1);
  }
  return undefined;
}
