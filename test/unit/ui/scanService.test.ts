import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { GitService, type GitChange } from '../../../src/git/gitService';
import { ScanService, isDocumentScheme, mergeLineRanges, shiftLineRanges } from '../../../src/services/scanService';
import { mock } from '../mocks/vscode';
import { asDocument, createLog, fileUri, messages, openDocument, openEditor, resetWorkspace, sleep, typeInto } from './harness';

const SLOPPY = 'export function f(x: number) {\n  console.log(x);\n  return x;\n}\n';

interface GitStub {
  /** Resolves the pending `getChanges` call(s). */
  release(changes: GitChange[]): void;
  calls: number;
  restore(): void;
}

/** Replaces the git process calls with a stub whose answer the test releases. */
function stubGit(): GitStub {
  const prototype = GitService.prototype as unknown as Record<string, unknown>;
  const original = { findRepoRoot: prototype.findRepoRoot, getChanges: prototype.getChanges };
  const waiting: Array<(changes: GitChange[]) => void> = [];
  const stub: GitStub = {
    calls: 0,
    release: (changes) => waiting.splice(0).forEach((resolve) => resolve(changes)),
    restore: () => Object.assign(prototype, original),
  };
  prototype.findRepoRoot = async () => {
    stub.calls++;
    return '/w';
  };
  prototype.getChanges = () => new Promise<GitChange[]>((resolve) => waiting.push(resolve));
  return stub;
}

function change(relativePath: string, ranges: GitChange['ranges']): GitChange {
  return { absolutePath: `/w/${relativePath}`, relativePath, status: 'modified', ranges };
}

describe('ui: scan service', () => {
  let scans: ScanService;
  let git: GitStub | undefined;

  beforeEach(() => {
    resetWorkspace();
    mock.setConfig('aiSlopGuard.debounceMs', 50);
  });

  afterEach(() => {
    scans?.dispose();
    git?.restore();
    git = undefined;
  });

  function start(): ScanService {
    scans = new ScanService(createLog());
    scans.start();
    return scans;
  }

  describe('eligibility', () => {
    it('analyses files and untitled documents, but not notebook cells, output or our previews', () => {
      assert.equal(isDocumentScheme('file'), true);
      assert.equal(isDocumentScheme('untitled'), true);
      assert.equal(isDocumentScheme('vscode-vfs'), true);
      assert.equal(isDocumentScheme('vscode-notebook-cell'), false);
      assert.equal(isDocumentScheme('output'), false);
      assert.equal(isDocumentScheme('git'), false);
      assert.equal(isDocumentScheme('ai-slop-guard-preview'), false);
    });

    it('reports the first reason a document is skipped', () => {
      mock.setConfig('aiSlopGuard.maxFileSizeKB', 1);
      start();
      const big = openDocument('big.ts', `export const x = '${'a'.repeat(2000)}';\n`);
      const dist = openDocument('dist/out.ts', SLOPPY);
      const markdown = openDocument('README.md', '# x\n');
      const cell = mock.openDocument(vscode.Uri.parse('vscode-notebook-cell:/w/n.ipynb#cell1') as never, SLOPPY, 'typescript');
      assert.equal(scans.eligibility(asDocument(big)), 'tooLarge');
      assert.equal(scans.eligibility(asDocument(dist)), 'excluded');
      assert.equal(scans.eligibility(asDocument(markdown)), 'language');
      assert.equal(scans.eligibility(asDocument(cell)), 'scheme');
      assert.match(scans.ineligibilityMessage(asDocument(big)) ?? '', /big\.ts is larger than 1 KB/);
    });

    it('scans untitled documents', () => {
      start();
      const untitled = mock.openDocument(vscode.Uri.parse('untitled:Untitled-1') as never, SLOPPY, 'typescript');
      mock.showDocument(untitled);
      assert.deepEqual(scans.activeEntry()?.result.issues.map((issue) => issue.ruleId), ['debug-statement']);
    });

    // Regression: every request for the fix-all source action on an ineligible
    // document (notebook cell, git: base) refreshed the tree, status bar and diagnostics.
    it('does not notify listeners when an ineligible document is (not) scanned', () => {
      start();
      const cell = mock.openDocument(vscode.Uri.parse('vscode-notebook-cell:/w/n.ipynb#cell1') as never, SLOPPY, 'typescript');
      let changes = 0;
      const subscription = scans.onDidChangeResults(() => changes++);
      assert.equal(scans.getFreshEntry(asDocument(cell)), undefined);
      subscription.dispose();
      assert.equal(changes, 0);
    });
  });

  describe('triggers', () => {
    it('scans the active editor and rescans after typing (debounced)', async () => {
      start();
      const document = openEditor('a.ts', SLOPPY);
      assert.equal(scans.activeEntry()?.result.issues.length, 1);
      typeInto(document, '  console.log(x);\n', '');
      assert.equal(scans.activeEntry()?.version, 1, 'not rescanned before the debounce delay');
      await sleep(80);
      assert.equal(scans.activeEntry()?.version, document.version);
      assert.equal(scans.activeEntry()?.result.issues.length, 0);
    });

    it('drops a pending scan when the document is closed', async () => {
      start();
      const document = openEditor('a.ts', SLOPPY);
      typeInto(document, 'return x;', 'return x + 1;');
      mock.closeDocument(document);
      await sleep(80);
      assert.equal(scans.getEntry(document.uri as never), undefined);
      assert.deepEqual(mock.state.outputChannels[0].lines.filter((line) => line.startsWith('[error]')), []);
    });

    it('waits for a save with the onSave trigger and does nothing with manual', async () => {
      mock.setConfig('aiSlopGuard.scanTrigger', 'onSave');
      start();
      const document = openEditor('a.ts', 'export const a = 1;\n');
      typeInto(document, 'export const a = 1;', 'export const a = 1;\nconsole.log(a);');
      await sleep(80);
      assert.equal(scans.activeEntry()?.result.issues.length, 0);
      mock.events.onDidSaveTextDocument.fire(document);
      assert.equal(scans.activeEntry()?.result.issues.length, 1);

      mock.setConfig('aiSlopGuard.scanTrigger', 'manual');
      await sleep(0);
      const other = openEditor('b.ts', SLOPPY);
      assert.equal(scans.getEntry(other.uri as never), undefined);
      await scans.scanCurrentFile();
      assert.equal(scans.getEntry(other.uri as never)?.result.issues.length, 1);
    });

    it('rescans with new settings and forgets everything when disabled', async () => {
      start();
      const document = openEditor('a.ts', SLOPPY);
      mock.setConfig('aiSlopGuard.rules.debugStatement', 'off');
      await sleep(0);
      assert.equal(scans.activeEntry()?.result.issues.length, 0);
      mock.setConfig('aiSlopGuard.enable', false);
      await sleep(0);
      assert.equal(scans.getEntry(document.uri as never), undefined);
      assert.equal(scans.allEntries().length, 0);
    });
  });

  describe('git scope', () => {
    it('only reports changed lines and switches the scope', async () => {
      git = stubGit();
      start();
      openEditor('a.ts', SLOPPY + 'console.log(2);\n');
      mock.state.disk.set(fileUri('b.ts').toString(), [SLOPPY, 'typescript']);
      const scan = scans.scanGitChanges(true);
      await sleep(0);
      git.release([change('a.ts', [{ start: 4, end: 4 }]), change('b.ts', 'all'), change('notes.md', 'all')]);
      await scan;
      assert.equal(scans.scope, 'git');
      assert.equal(mock.state.contexts.get('aiSlopGuard.scope'), 'git');
      const lines = scans.scopeEntries().map((entry) => [entry.uri.path, entry.result.issues.map((issue) => issue.range.start.line)]);
      assert.deepEqual(lines, [['/w/a.ts', [4]], ['/w/b.ts', [1]]]);
    });

    it('is disabled in Restricted Mode', async () => {
      git = stubGit();
      mock.state.isTrusted = false;
      start();
      await scans.scanGitChanges(true);
      assert.equal(git.calls, 0);
      assert.equal(scans.scope, 'file');
      assert.match(messages().join('\n'), /Restricted Mode/);
    });

    // Regression: a git scan started from file scope ignored a later "Scan
    // Current File" and switched the sidebar to git scope when it finished.
    it('lets a later "Scan Current File" win over a git scan still running', async () => {
      git = stubGit();
      start();
      openEditor('a.ts', SLOPPY);
      const scan = scans.scanGitChanges(true);
      await sleep(0);
      await scans.scanCurrentFile();
      git.release([change('a.ts', 'all')]);
      await scan;
      assert.equal(scans.scope, 'file');
    });

    it('keeps changed-line ranges aligned while typing', () => {
      assert.deepEqual(mergeLineRanges([{ start: 5, end: 6 }, { start: 1, end: 2 }, { start: 3, end: 3 }]), [{ start: 1, end: 3 }, { start: 5, end: 6 }]);
      const edit = (startLine: number, endLine: number, text: string) => ({ range: { start: { line: startLine }, end: { line: endLine } }, text });
      assert.deepEqual(shiftLineRanges([{ start: 10, end: 12 }], edit(2, 2, 'x\n')), [{ start: 2, end: 3 }, { start: 11, end: 13 }]);
      assert.deepEqual(shiftLineRanges([{ start: 10, end: 12 }], edit(2, 4, '')), [{ start: 2, end: 2 }, { start: 8, end: 10 }]);
      assert.deepEqual(shiftLineRanges([{ start: 3, end: 5 }], edit(4, 4, 'a\r\nb\r\nc')), [{ start: 3, end: 7 }]);
    });
  });

  it('releases every listener and timer on dispose', async () => {
    const before = mock.listenerCount();
    start();
    const document = openEditor('a.ts', SLOPPY);
    typeInto(document, 'return x;', 'return 2 * x;');
    scans.dispose();
    assert.equal(mock.listenerCount(), before);
    await sleep(80);
    assert.equal(scans.activeEntry()?.version, 1, 'the debounced scan must not run after dispose');
  });
});
