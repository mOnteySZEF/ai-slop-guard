import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { ScanService } from '../../../src/services/scanService';
import { FIX_ALL_KIND, SlopCodeActionProvider } from '../../../src/ui/codeActions';
import { toDiagnostic } from '../../../src/ui/diagnostics';
import { mock, type WorkspaceEdit } from '../mocks/vscode';
import { asDocument, createLog, openEditor, resetWorkspace, typeInto } from './harness';

const TEXT = ['export function f(x: number) {', '  console.log(x);', '  return x;', '}', ''].join('\r\n');

describe('ui: code actions', () => {
  let scans: ScanService;
  let provider: SlopCodeActionProvider;

  beforeEach(() => {
    resetWorkspace();
    scans = new ScanService(createLog());
    scans.start();
    provider = new SlopCodeActionProvider(scans, createLog());
  });

  afterEach(() => scans.dispose());

  function request(document: vscode.TextDocument, only?: vscode.CodeActionKind, withDiagnostics = true): vscode.CodeAction[] {
    const issues = scans.getEntry(document.uri)?.result.issues ?? [];
    const diagnostics = withDiagnostics ? issues.map(toDiagnostic) : [];
    const range = new vscode.Range(0, 0, 0, 0);
    return provider.provideCodeActions(document, range, { diagnostics, only, triggerKind: 1 } as unknown as vscode.CodeActionContext);
  }

  it('offers a preferred fix and an ignore action for our diagnostics', () => {
    const document = asDocument(openEditor('a.ts', TEXT));
    const actions = request(document);
    assert.deepEqual(
      actions.map((action) => [action.title, action.kind?.value, action.isPreferred === true]),
      [
        ['Fix: Remove console.log call', 'quickfix', true],
        ['Ignore "Debug leftover" on this line', 'quickfix', false],
      ],
    );
    const edits = (actions[0].edit as unknown as WorkspaceEdit).textEdits;
    assert.deepEqual(
      edits.map(({ range }) => [range.start.line, range.start.character, range.end.line, range.end.character]),
      [[1, 0, 2, 0]],
      'the CRLF line is removed whole',
    );
  });

  // Regression: every "Ignore" action re-lexed the whole file to verify its
  // comment, so a quick-fix request over a selection with many findings in a
  // large file blocked the extension host for seconds.
  it('stays fast for many diagnostics in a large file by deferring the suppression check', () => {
    const body = Array.from({ length: 300 }, (_, i) => [`  console.log(${i});`, `  const v${i} = '${'x'.repeat(1200)}';`, `  use(v${i});`]);
    const document = asDocument(openEditor('big.js', ['export function f() {', ...body.flat(), '}', ''].join('\n'), 'javascript'));
    assert.ok(document.getText().length > 350 * 1024);
    const started = Date.now();
    const actions = request(document);
    assert.equal(actions.length, 600);
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
    const ignore = actions[1];
    assert.equal(ignore.edit, undefined);
    assert.deepEqual(ignore.command?.command, 'aiSlopGuard.ignoreIssue');
    assert.equal(ignore.command?.arguments?.[0], document.uri.toString());
  });

  it('ignores diagnostics of other sources', () => {
    const document = asDocument(openEditor('a.ts', TEXT));
    const foreign = new vscode.Diagnostic(new vscode.Range(1, 2, 1, 13), 'Unexpected console statement', vscode.DiagnosticSeverity.Warning);
    foreign.source = 'eslint';
    foreign.code = 'no-console';
    const actions = provider.provideCodeActions(document, foreign.range, { diagnostics: [foreign], only: undefined, triggerKind: 1 } as unknown as vscode.CodeActionContext);
    assert.deepEqual(actions, []);
  });

  it('offers nothing for an outdated scan', () => {
    const mockDocument = openEditor('a.ts', TEXT);
    const document = asDocument(mockDocument);
    const diagnostics = scans.getEntry(document.uri)?.result.issues.map(toDiagnostic) ?? [];
    typeInto(mockDocument, 'return x;', 'return x + 1;');
    const actions = provider.provideCodeActions(document, new vscode.Range(0, 0, 0, 0), { diagnostics, only: undefined, triggerKind: 1 } as unknown as vscode.CodeActionContext);
    assert.deepEqual(actions, []);
  });

  it('offers fix-all on save only for its own kind and in the Source Action menu', () => {
    const document = asDocument(openEditor('a.ts', TEXT));
    const fixAllTitles = (only?: vscode.CodeActionKind) => request(document, only, false).map((action) => action.title);
    assert.equal(FIX_ALL_KIND.value, 'source.fixAll.aiSlopGuard');
    assert.deepEqual(fixAllTitles(FIX_ALL_KIND), ['Fix all safe AI slop issues']);
    assert.deepEqual(fixAllTitles(vscode.CodeActionKind.Source), ['Fix all safe AI slop issues']);
    assert.deepEqual(fixAllTitles(vscode.CodeActionKind.SourceFixAll), []);
    assert.deepEqual(fixAllTitles(vscode.CodeActionKind.QuickFix), []);
    assert.deepEqual(fixAllTitles(undefined), []);
  });

  it('computes fix-all from the current text even before the debounced rescan', () => {
    const mockDocument = openEditor('a.ts', TEXT);
    typeInto(mockDocument, '  return x;', '  console.debug(x);\r\n  return x;');
    const [action] = request(asDocument(mockDocument), FIX_ALL_KIND, false);
    const edits = (action.edit as unknown as WorkspaceEdit).textEdits;
    mockDocument.applyTextEdits(edits);
    assert.equal(mockDocument.getText(), ['export function f(x: number) {', '  return x;', '}', ''].join('\r\n'));
  });

  it('does not scan documents it cannot analyse', () => {
    const cell = mock.openDocument(vscode.Uri.parse('vscode-notebook-cell:/w/n.ipynb#c1') as never, TEXT, 'typescript');
    assert.deepEqual(request(asDocument(cell), FIX_ALL_KIND, false), []);
    assert.equal(scans.allEntries().length, 0);
  });
});
