/**
 * End-to-end tests running inside VS Code against test/fixtures/workspace
 * (see .vscode-test.mjs). Every test leaves the fixtures unchanged on disk.
 */
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SlopGuardApi } from '../../src/extension';

const EXTENSION_ID = 'mOntey.ai-slop-guard';
const DIAGNOSTIC_SOURCE = 'AI Slop Guard';

interface Manifest {
  contributes: { commands: Array<{ command: string }> };
}

function getExtension(): vscode.Extension<SlopGuardApi> {
  const extension = vscode.extensions.getExtension<SlopGuardApi>(EXTENSION_ID);
  assert.ok(extension, `${EXTENSION_ID} is not installed in the test instance`);
  return extension;
}

function fixtureUri(name: string): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'the fixture workspace is not open');
  return vscode.Uri.joinPath(folder.uri, name);
}

function reportedRules(uri: vscode.Uri): string[] {
  return vscode.languages
    .getDiagnostics(uri)
    .filter((diagnostic) => diagnostic.source === DIAGNOSTIC_SOURCE)
    .map((diagnostic) => (typeof diagnostic.code === 'object' ? String(diagnostic.code.value) : String(diagnostic.code)));
}

async function openFixture(name: string): Promise<vscode.TextDocument> {
  const document = await vscode.workspace.openTextDocument(fixtureUri(name));
  await vscode.window.showTextDocument(document);
  return document;
}

async function revertActiveEditor(): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.files.revert');
}

/** Runs `action` with `aiSlopGuard.fix.previewMode` temporarily set to `mode`. */
async function withPreviewMode(mode: string, action: () => Thenable<unknown>): Promise<void> {
  const config = vscode.workspace.getConfiguration('aiSlopGuard');
  const previous = config.inspect<string>('fix.previewMode')?.workspaceValue;
  await config.update('fix.previewMode', mode, vscode.ConfigurationTarget.Workspace);
  try {
    await action();
  } finally {
    await config.update('fix.previewMode', previous, vscode.ConfigurationTarget.Workspace);
  }
}

/** Open diff tabs showing an AI Slop Guard fix preview. */
function previewTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.scheme === 'ai-slop-guard-preview');
}

/** Deletes a temporary git directory; git marks its object files read-only, which Windows refuses to delete. */
function removeTemporary(folder: string): void {
  try {
    for (const entry of fs.readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
      fs.chmodSync(path.join(folder, entry), 0o777);
    }
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Best effort: the folder is in the system temp directory.
  }
}

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

suite('AI Slop Guard', () => {
  let api: SlopGuardApi;

  suiteSetup(async () => {
    api = await getExtension().activate();
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('registers every contributed command', async () => {
    const manifest = getExtension().packageJSON as Manifest;
    const registered = new Set(await vscode.commands.getCommands(true));
    const missing = manifest.contributes.commands.map((entry) => entry.command).filter((id) => !registered.has(id));
    assert.deepEqual(missing, []);
  });

  test('reports debug leftovers and unused imports as diagnostics', async () => {
    const document = await openFixture('sample.ts');
    await vscode.commands.executeCommand('aiSlopGuard.scanCurrentFile');

    const rules = reportedRules(document.uri);
    assert.ok(rules.includes('debug-statement'), `expected a debug-statement diagnostic, got ${rules.join(', ')}`);
    assert.ok(rules.includes('unused-import'), `expected an unused-import diagnostic, got ${rules.join(', ')}`);
    assert.equal(api.getScope(), 'file');
    assert.equal(api.getResult(document.uri)?.version, document.version);
    assert.ok(
      api.getSelectedIssueIds().some((key) => key.startsWith(`${document.uri.toString()}::`)),
      'safe fixes should be pre-selected in the sidebar',
    );
  });

  test('fixAllInFile removes the console.log call', async () => {
    const document = await openFixture('sample.ts');
    try {
      await withPreviewMode('none', () => vscode.commands.executeCommand('aiSlopGuard.fixAllInFile', document.uri));
      const text = document.getText();
      assert.ok(!text.includes('console.log('), 'the console.log call should have been removed');
      assert.ok(text.includes('return full;'), 'surrounding code must be kept');
    } finally {
      await revertActiveEditor();
    }
  });

  test('fixes map onto CRLF documents exactly', async () => {
    const content = ['export function f(x: number) {', '  console.log(x);', '  debugger;', '  return x;', '}', ''].join('\r\n');
    const document = await vscode.workspace.openTextDocument({ language: 'typescript', content });
    await vscode.window.showTextDocument(document);
    assert.equal(document.eol, vscode.EndOfLine.CRLF);
    await withPreviewMode('none', () => vscode.commands.executeCommand('aiSlopGuard.fixAllInFile', document.uri));
    assert.equal(document.getText(), ['export function f(x: number) {', '  return x;', '}', ''].join('\r\n'));
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  test('the diff preview applies nothing until confirmed', async () => {
    const document = await openFixture('sample.ts');
    const original = document.getText();
    try {
      await vscode.commands.executeCommand('aiSlopGuard.fixAllInFile', document.uri);
      assert.equal(document.getText(), original, 'the preview must not change the file');
      assert.equal(previewTabs().length, 1, 'a before/after diff should be open');
      await vscode.commands.executeCommand('aiSlopGuard.applyPreview');
      assert.equal(previewTabs().length, 0);
      assert.ok(!document.getText().includes('console.log('), 'applying the preview removes the console.log call');
    } finally {
      await vscode.commands.executeCommand('aiSlopGuard.discardPreview');
      await openFixture('sample.ts');
      await revertActiveEditor();
    }
  });

  test('scanGitChanges reports only the changed lines', async function () {
    if (!hasGit()) {
      this.skip();
    }
    const root = fixtureUri('').fsPath;
    const changed = path.join(root, 'changed.ts');
    // Only a `.git` file goes into the fixture; the repository data lives in the temp folder.
    const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slop-guard-git-'));
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'ignore' });
    };
    try {
      git('init', '-q', `--separate-git-dir=${gitDir}`);
      fs.writeFileSync(changed, 'export function f(x: number) {\n  console.log("old");\n  return x;\n}\n');
      git('add', 'changed.ts');
      git('commit', '-q', '-m', 'base');
      fs.writeFileSync(changed, 'export function f(x: number) {\n  console.log("old");\n  console.log("new");\n  return x;\n}\n');
      await vscode.commands.executeCommand('aiSlopGuard.scanGitChanges');
      assert.equal(api.getScope(), 'git');
      const lines = api.getResult(vscode.Uri.file(changed))?.result.issues.map((issue) => issue.range.start.line);
      assert.deepEqual(lines, [2], 'only the added console.log is on a changed line');
    } finally {
      await vscode.commands.executeCommand('aiSlopGuard.scanCurrentFile');
      fs.rmSync(path.join(root, '.git'), { force: true });
      fs.rmSync(changed, { force: true });
      removeTemporary(gitDir);
    }
    assert.equal(api.getScope(), 'file');
  });

  test('ignoreIssue inserts a suppression comment that silences the finding', async () => {
    const document = await openFixture('sample.ts');
    const entry = await api.scanDocument(document);
    const issue = entry?.result.issues.find((candidate) => candidate.ruleId === 'debug-statement' && candidate.key === 'console.log');
    assert.ok(issue, 'the fixture should contain a console.log finding');
    try {
      await vscode.commands.executeCommand('aiSlopGuard.ignoreIssue', document.uri.toString(), issue.id);
      assert.ok(document.getText().includes('// slop-guard-ignore-next-line debug-statement'));
      const remaining = api.getResult(document.uri)?.result.issues.filter((candidate) => candidate.key === 'console.log') ?? [];
      assert.deepEqual(remaining, []);
    } finally {
      await revertActiveEditor();
    }
  });
});
