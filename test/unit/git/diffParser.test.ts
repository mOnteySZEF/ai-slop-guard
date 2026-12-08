import * as assert from 'node:assert/strict';
import { parseUnifiedDiff, type FileDiff } from '../../../src/git/diffParser';

/** Joins rows with `\n` and appends the final newline git always prints. */
function diff(...rows: string[]): string {
  return `${rows.join('\n')}\n`;
}

function modifiedFile(path: string, ...hunks: string[]): string {
  return diff(`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`, ...hunks);
}

describe('parseUnifiedDiff', () => {
  it('returns no files for empty output', () => {
    assert.deepEqual(parseUnifiedDiff(''), []);
  });

  it('maps hunk headers to 0-based inclusive ranges of the new file', () => {
    const text = modifiedFile(
      'src/app.ts',
      '@@ -2 +2 @@ function main() {',
      '-  old();',
      '+  changed();',
      '@@ -10,0 +11,3 @@',
      '+a',
      '+b',
      '+c',
      '@@ -20,2 +23 @@ class Foo {',
      '-x',
      '-y',
      '+z',
    );
    assert.deepEqual(parseUnifiedDiff(text), [
      {
        path: 'src/app.ts',
        status: 'modified',
        ranges: [
          { start: 1, end: 1 },
          { start: 10, end: 12 },
          { start: 22, end: 22 },
        ],
      },
    ]);
  });

  it('records no lines for pure deletions but keeps the modified file', () => {
    const text = modifiedFile('src/app.ts', '@@ -5,2 +4,0 @@', '-gone', '-gone too');
    assert.deepEqual(parseUnifiedDiff(text), [{ path: 'src/app.ts', status: 'modified', ranges: [] }]);
  });

  it('merges adjacent hunks', () => {
    const text = modifiedFile(
      'a.ts',
      '@@ -3 +3 @@',
      '-a',
      '+A',
      '@@ -4 +4,2 @@',
      '-b',
      '+B',
      '+B2',
      '@@ -9,0 +8 @@',
      '+far away',
    );
    assert.deepEqual(parseUnifiedDiff(text)[0].ranges, [
      { start: 2, end: 4 },
      { start: 7, end: 7 },
    ]);
  });

  it('counts only added lines when the diff has context lines', () => {
    const text = modifiedFile('ctx.ts', '@@ -1,4 +1,5 @@', ' keep', '-old', '+new', '+extra', ' keep', '');
    assert.deepEqual(parseUnifiedDiff(text)[0].ranges, [{ start: 1, end: 2 }]);
  });

  it('reports new files with all their lines', () => {
    const text = diff(
      'diff --git a/src/new.ts b/src/new.ts',
      'new file mode 100644',
      'index 0000000..3333333',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1,3 @@',
      '+one',
      '+two',
      '+three',
    );
    assert.deepEqual(parseUnifiedDiff(text), [{ path: 'src/new.ts', status: 'added', ranges: [{ start: 0, end: 2 }] }]);
  });

  it('reports new empty files using the diff --git header', () => {
    const text = diff(
      'diff --git a/empty.ts b/empty.ts',
      'new file mode 100644',
      'index 0000000..e69de29',
      'diff --git a/my file.ts b/my file.ts',
      'new file mode 100644',
      'index 0000000..e69de29',
      'diff --git a/x b/y.ts b/x b/y.ts',
      'new file mode 100644',
      'index 0000000..e69de29',
    );
    assert.deepEqual(parseUnifiedDiff(text), [
      { path: 'empty.ts', status: 'added', ranges: [] },
      { path: 'my file.ts', status: 'added', ranges: [] },
      { path: 'x b/y.ts', status: 'added', ranges: [] },
    ]);
  });

  it('omits deleted files and keeps parsing the files after them', () => {
    const text =
      diff(
        'diff --git a/gone.ts b/gone.ts',
        'deleted file mode 100644',
        'index 4444444..0000000',
        '--- a/gone.ts',
        '+++ /dev/null',
        '@@ -1,2 +0,0 @@',
        '-one',
        '-two',
      ) + modifiedFile('kept.ts', '@@ -1 +1 @@', '-a', '+b');
    assert.deepEqual(parseUnifiedDiff(text), [{ path: 'kept.ts', status: 'modified', ranges: [{ start: 0, end: 0 }] }]);
  });

  it('reports renamed files with their old path and changed lines', () => {
    const text = diff(
      'diff --git a/old/name.ts b/new/name.ts',
      'similarity index 87%',
      'rename from old/name.ts',
      'rename to new/name.ts',
      'index 5555555..6666666 100644',
      '--- a/old/name.ts',
      '+++ b/new/name.ts',
      '@@ -3 +3 @@',
      '-before',
      '+after',
    );
    assert.deepEqual(parseUnifiedDiff(text), [
      { path: 'new/name.ts', oldPath: 'old/name.ts', status: 'renamed', ranges: [{ start: 2, end: 2 }] },
    ]);
  });

  it('reports pure renames without ranges', () => {
    const text = diff(
      'diff --git a/a b.ts b/c d.ts',
      'similarity index 100%',
      'rename from a b.ts',
      'rename to c d.ts',
    );
    assert.deepEqual(parseUnifiedDiff(text), [{ path: 'c d.ts', oldPath: 'a b.ts', status: 'renamed', ranges: [] }]);
  });

  it('omits binary files', () => {
    const text = diff(
      'diff --git a/logo.png b/logo.png',
      'index 7777777..8888888 100644',
      'Binary files a/logo.png and b/logo.png differ',
      'diff --git a/new.png b/new.png',
      'new file mode 100644',
      'index 0000000..9999999',
      'Binary files /dev/null and b/new.png differ',
      'diff --git a/blob.bin b/blob.bin',
      'index aaaaaaa..bbbbbbb 100644',
      'GIT binary patch',
      'literal 12',
      'TcmZ?d00001',
      '',
      'literal 0',
      'HcmV?d00001',
      '',
    );
    assert.deepEqual(parseUnifiedDiff(text), []);
  });

  it('omits mode-only changes but keeps mode changes with content', () => {
    const text = diff(
      'diff --git a/run.sh b/run.sh',
      'old mode 100644',
      'new mode 100755',
      'diff --git a/tool.sh b/tool.sh',
      'old mode 100644',
      'new mode 100755',
      'index aaaaaaa..bbbbbbb',
      '--- a/tool.sh',
      '+++ b/tool.sh',
      '@@ -1 +1 @@',
      '-#!/bin/sh',
      '+#!/usr/bin/env sh',
    );
    assert.deepEqual(parseUnifiedDiff(text), [{ path: 'tool.sh', status: 'modified', ranges: [{ start: 0, end: 0 }] }]);
  });

  it('omits symbolic links and submodules', () => {
    const text = diff(
      'diff --git a/link b/link',
      'new file mode 120000',
      'index 0000000..814f4a4',
      '--- /dev/null',
      '+++ b/link',
      '@@ -0,0 +1 @@',
      '+target.ts',
      '\\ No newline at end of file',
      'diff --git a/sub b/sub',
      'index 2e0de71..3f1e2a8 160000',
      '--- a/sub',
      '+++ b/sub',
      '@@ -1 +1 @@',
      '-Subproject commit 2e0de717cf964fc30ead3bbff681cba05e9df9ac',
      '+Subproject commit 3f1e2a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f',
    );
    assert.deepEqual(parseUnifiedDiff(text), []);
  });

  it('decodes C-quoted paths with escapes and octal UTF-8 bytes', () => {
    const text = diff(
      'diff --git "a/dir/\\"weird\\" n\\303\\244me.ts" "b/dir/\\"weird\\" n\\303\\244me.ts"',
      'new file mode 100644',
      'index 0000000..814f4a4',
      '--- /dev/null',
      '+++ "b/dir/\\"weird\\" n\\303\\244me.ts"\t',
      '@@ -0,0 +1 @@',
      '+one',
      'diff --git "a/tab\\tx.ts" "b/tab\\tx.ts"',
      'index 0000000..814f4a4 100644',
      '--- "a/tab\\tx.ts"',
      '+++ "b/tab\\tx.ts"',
      '@@ -1 +1 @@',
      '-one',
      '+two',
      'diff --git "a/back\\\\slash \\360\\237\\230\\200.ts" "b/back\\\\slash \\360\\237\\230\\200.ts"',
      'new file mode 100644',
      'index 0000000..e69de29',
    );
    assert.deepEqual(
      parseUnifiedDiff(text).map((file) => file.path),
      ['dir/"weird" näme.ts', 'tab\tx.ts', 'back\\slash \u{1F600}.ts'],
    );
  });

  it('decodes quoted paths that contain raw UTF-8 (core.quotePath=false)', () => {
    const text = diff(
      'diff --git "a/\\"q\\" ä.ts" "b/\\"q\\" ä.ts"',
      'index 1111111..2222222 100644',
      '--- "a/\\"q\\" ä.ts"\t',
      '+++ "b/\\"q\\" ä.ts"\t',
      '@@ -2 +2 @@',
      '-a',
      '+b',
    );
    assert.deepEqual(parseUnifiedDiff(text), [{ path: '"q" ä.ts', status: 'modified', ranges: [{ start: 1, end: 1 }] }]);
  });

  it('decodes quoted rename lines', () => {
    const text = diff(
      'diff --git "a/old\\\\name.ts" b/new.ts',
      'similarity index 100%',
      'rename from "old\\\\name.ts"',
      'rename to new.ts',
    );
    assert.deepEqual(parseUnifiedDiff(text), [{ path: 'new.ts', oldPath: 'old\\name.ts', status: 'renamed', ranges: [] }]);
  });

  it('strips the tab git appends to names that contain spaces', () => {
    const text = diff(
      'diff --git a/dir/spaced name ä.ts b/dir/spaced name ä.ts',
      'index de98044..a7bc997 100644',
      '--- a/dir/spaced name ä.ts\t',
      '+++ b/dir/spaced name ä.ts\t',
      '@@ -3,0 +4 @@ c',
      '+d',
    );
    assert.deepEqual(parseUnifiedDiff(text), [
      { path: 'dir/spaced name ä.ts', status: 'modified', ranges: [{ start: 3, end: 3 }] },
    ]);
  });

  it('accepts CRLF line endings in the diff output', () => {
    const lf = modifiedFile('win.ts', '@@ -1 +1,2 @@', '-a', '+b', '+c', '\\ No newline at end of file');
    const crlf = lf.replace(/\n/g, '\r\n');
    assert.deepEqual(parseUnifiedDiff(crlf), parseUnifiedDiff(lf));
    assert.deepEqual(parseUnifiedDiff(crlf), [{ path: 'win.ts', status: 'modified', ranges: [{ start: 0, end: 1 }] }]);
  });

  it('counts content lines that end with a carriage return', () => {
    const text = modifiedFile('crlf.ts', '@@ -2 +2 @@', '-old\r', '+new\r', '@@ -5,0 +6 @@', '+added\r');
    assert.deepEqual(parseUnifiedDiff(text)[0].ranges, [
      { start: 1, end: 1 },
      { start: 5, end: 5 },
    ]);
  });

  it('skips "No newline at end of file" markers inside and after hunks', () => {
    const text =
      modifiedFile(
        'end.ts',
        '@@ -3 +3,2 @@',
        '-last',
        '\\ No newline at end of file',
        '+last',
        '+appended',
        '\\ No newline at end of file',
      ) + modifiedFile('next.ts', '@@ -1 +1 @@', '-a', '+b');
    assert.deepEqual(parseUnifiedDiff(text), [
      { path: 'end.ts', status: 'modified', ranges: [{ start: 2, end: 3 }] },
      { path: 'next.ts', status: 'modified', ranges: [{ start: 0, end: 0 }] },
    ]);
  });

  it('never mistakes hunk content for headers (Lua comments, nested diffs)', () => {
    const text = modifiedFile(
      'init.lua',
      '@@ -1,2 +1,2 @@',
      '--- a/config',
      '--- b/config',
      '+++ b/evil',
      '+++ /dev/null',
      '@@ -7,0 +8,2 @@',
      '+@@ -1 +1 @@',
      '+diff --git a/x b/x',
    );
    assert.deepEqual(parseUnifiedDiff(text), [
      {
        path: 'init.lua',
        status: 'modified',
        ranges: [
          { start: 0, end: 1 },
          { start: 7, end: 8 },
        ],
      },
    ]);
  });

  it('ignores lines outside file sections', () => {
    const text = `* Unmerged path conflicted.ts\n${modifiedFile('ok.ts', '@@ -1 +1 @@', '-a', '+b')}`;
    const expected: FileDiff[] = [{ path: 'ok.ts', status: 'modified', ranges: [{ start: 0, end: 0 }] }];
    assert.deepEqual(parseUnifiedDiff(text), expected);
  });
});
