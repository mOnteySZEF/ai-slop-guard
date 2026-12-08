import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { SourceFile, applyEdits, defaultOptions, planFixes, scan } from '../../../src/core';
import { FixService, buildWorkspaceEdit } from '../../../src/services/fixService';
import { ScanService } from '../../../src/services/scanService';
import type { FileSelection, IssuesTreeProvider } from '../../../src/ui/issuesTreeProvider';
import { PreviewContentProvider } from '../../../src/ui/previewProvider';
import { MockTextDocument, TabInputTextDiff, mock, type WorkspaceEdit } from '../mocks/vscode';
import { asDocument, createLog, fileUri, messages, openDocument, openEditor, resetWorkspace, typeInto } from './harness';

const SLOPPY = ["import { unused } from './a';", 'export function f(x: number) {', '  console.log(x);', '  return x;', '}', ''].join('\n');
const FIXED = ['export function f(x: number) {', '  return x;', '}', ''].join('\n');

/** The edits a WorkspaceEdit recorded, as `kind line:char-line:char text`. */
function describeEdit(edit: vscode.WorkspaceEdit): string[] {
  return (edit as unknown as WorkspaceEdit).textEdits.map(
    ({ kind, range, newText }) => `${kind} ${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character} ${JSON.stringify(newText)}`,
  );
}

describe('ui: workspace edits from engine offsets', () => {
  beforeEach(resetWorkspace);

  it('maps offsets to positions and picks insert / delete / replace', () => {
    const file = new SourceFile('a\r\nbc\r\nd', 'typescript');
    const edit = buildWorkspaceEdit(fileUri('a.ts'), file, [
      { start: 0, end: 0, newText: 'x' },
      { start: 3, end: 7, newText: '' },
      { start: 7, end: 8, newText: 'D' },
    ]);
    assert.deepEqual(describeEdit(edit), ['insert 0:0-0:0 "x"', 'delete 1:0-2:0 ""', 'replace 2:0-2:1 "D"']);
  });

  it('applies to CRLF documents exactly like the engine applies to the text', () => {
    for (const [text, language, languageId] of [
      [SLOPPY.replace(/\n/g, '\r\n'), 'typescript', 'typescript'],
      ['import os\r\n\r\ndef f(x):\r\n    breakpoint()\r\n    return x\r\n', 'python', 'python'],
      ['<p>\r\n<script>\r\n  console.log(1);\r\n</script>\r\n</p>\r\n', 'html', 'html'],
    ] as const) {
      const file = new SourceFile(text, language);
      const plan = planFixes(scan(file, defaultOptions()).issues, text.length);
      assert.ok(plan.edits.length > 0, `${language}: expected fixes`);
      const document = new MockTextDocument(fileUri('x') as never, text, languageId);
      document.applyTextEdits((buildWorkspaceEdit(document.uri as never, file, plan.edits) as unknown as WorkspaceEdit).textEdits);
      assert.equal(document.getText(), applyEdits(text, plan.edits), language);
    }
  });
});

describe('ui: fix service', () => {
  let scans: ScanService;
  let preview: PreviewContentProvider;
  let fixes: FixService;
  let selection: FileSelection[];

  beforeEach(() => {
    resetWorkspace();
    selection = [];
    scans = new ScanService(createLog());
    preview = new PreviewContentProvider();
    const tree = { selectedInScope: () => selection } as unknown as IssuesTreeProvider;
    fixes = new FixService(scans, tree, preview, createLog());
    scans.start();
  });

  afterEach(() => {
    fixes.dispose();
    preview.dispose();
    scans.dispose();
  });

  function select(document: MockTextDocument, ...ruleIds: string[]): void {
    const entry = scans.getFreshEntry(asDocument(document));
    assert.ok(entry);
    const issueIds = new Set(entry.result.issues.filter((issue) => ruleIds.includes(issue.ruleId)).map((issue) => issue.id));
    selection.push({ uri: entry.uri, issueIds });
  }

  function previewTabs(): number {
    return mock.state.tabGroups.flatMap((group) => group.tabs).filter((tab) => tab.input instanceof TabInputTextDiff).length;
  }

  describe('diff preview', () => {
    it('shows the proposed text and applies it only when confirmed', async () => {
      const document = openEditor('a.ts', SLOPPY);
      await fixes.fixAllInFile(undefined);
      assert.equal(document.getText(), SLOPPY, 'nothing is applied before confirmation');
      assert.equal(mock.state.contexts.get('aiSlopGuard.previewActive'), true);
      const pending = preview.current;
      assert.ok(pending);
      assert.equal(pending.previewUri.scheme, 'ai-slop-guard-preview');
      assert.equal(preview.provideTextDocumentContent(pending.previewUri), FIXED);
      assert.equal(previewTabs(), 1);

      await fixes.applyPreview();
      assert.equal(document.getText(), FIXED);
      assert.equal(mock.state.contexts.get('aiSlopGuard.previewActive'), false);
      assert.equal(previewTabs(), 0);
      assert.equal(scans.activeEntry()?.result.issues.length, 0);
      assert.match(messages().at(-1) ?? '', /^Applied 2 fixes to a\.ts\.$/);
    });

    it('refuses to apply after the document was edited', async () => {
      const document = openEditor('a.ts', SLOPPY);
      await fixes.fixAllInFile(undefined);
      typeInto(document, 'return x;', 'return x * 2;');
      await fixes.applyPreview();
      assert.equal(document.getText(), SLOPPY.replace('return x;', 'return x * 2;'));
      assert.match(messages().at(-1) ?? '', /a\.ts changed after the preview was created/);
      assert.equal(preview.current, undefined);
    });

    it('discards the preview when its tab is closed and ignores stale Apply buttons', async () => {
      const document = openEditor('a.ts', SLOPPY);
      await fixes.fixAllInFile(undefined);
      const first = preview.current?.token;
      await vscode.window.tabGroups.close(mock.state.tabGroups[0].tabs as never);
      assert.equal(preview.current, undefined);
      assert.equal(mock.state.contexts.get('aiSlopGuard.previewActive'), false);

      await fixes.fixAllInFile(undefined);
      await fixes.applyPreview(first);
      assert.equal(document.getText(), SLOPPY, 'an older preview’s button must not apply the new one');
      assert.ok(preview.current);
      await fixes.discardPreview();
      assert.equal(document.getText(), SLOPPY);
      assert.equal(previewTabs(), 0);
    });

    it('applies through the Apply button of the prompt', async () => {
      mock.state.respond = (message) => (message.items.includes('Apply') ? 'Apply' : undefined);
      const document = openEditor('a.ts', SLOPPY);
      await fixes.fixAllInFile(undefined);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(document.getText(), FIXED);
    });
  });

  it('applies directly without a preview and keeps CRLF line breaks', async () => {
    mock.setConfig('aiSlopGuard.fix.previewMode', 'none');
    const document = openEditor('a.ts', SLOPPY.replace(/\n/g, '\r\n'));
    await fixes.fixAllInFile(document.uri as never);
    assert.equal(document.getText(), FIXED.replace(/\n/g, '\r\n'));
  });

  it('asks for confirmation through Refactor Preview and stays quiet when cancelled', async () => {
    mock.setConfig('aiSlopGuard.fix.previewMode', 'refactorPreview');
    mock.state.acceptRefactorPreview = false;
    const document = openEditor('a.ts', SLOPPY);
    select(document, 'debug-statement');
    await fixes.safeAutoFix();
    const [call] = mock.state.appliedEdits;
    assert.equal(call.options?.isRefactoring, true);
    assert.deepEqual(
      call.edit.textEdits.map((edit) => [edit.metadata?.needsConfirmation, edit.metadata?.label]),
      [[true, 'Debug leftover']],
    );
    assert.equal(document.getText(), SLOPPY);
    assert.deepEqual(messages(), []);
  });

  it('fixes the ticked issues of several files in one edit', async () => {
    mock.setConfig('aiSlopGuard.fix.previewMode', 'none');
    const a = openEditor('a.ts', SLOPPY);
    const b = openDocument('b.ts', SLOPPY);
    select(a, 'debug-statement');
    select(b, 'unused-import');
    await fixes.safeAutoFix();
    assert.equal(a.getText(), SLOPPY.replace('  console.log(x);\n', ''));
    assert.equal(b.getText(), SLOPPY.replace("import { unused } from './a';\n", ''));
    assert.match(messages().at(-1) ?? '', /^Applied 2 fixes in 2 files\.$/);
  });

  // Regression: plans were computed before awaiting the next file, so typing in
  // an earlier file meanwhile made the edit hit stale offsets and mangle code.
  it('never applies fixes planned against text that changed while other files were opened', async () => {
    mock.setConfig('aiSlopGuard.fix.previewMode', 'none');
    const a = openEditor('a.ts', SLOPPY);
    mock.state.disk.set(fileUri('b.ts').toString(), [SLOPPY, 'typescript']);
    select(a, 'unused-import');
    const b = await vscode.workspace.openTextDocument(fileUri('b.ts'));
    select(b as unknown as MockTextDocument, 'unused-import');
    mock.closeDocument(b as unknown as MockTextDocument);
    mock.state.whileLoading = () => typeInto(a, 'import', 'export const z = 0;\nimport');
    await fixes.safeAutoFix();
    assert.ok(a.getText().startsWith('export const z = 0;\nexport function f'), a.getText());
    assert.ok(!a.getText().includes("import { unused }"), 'the fix is applied to the current text');
  });

  it('fixes and ignores single issues by (uri, id)', async () => {
    const document = openEditor('a.ts', SLOPPY);
    const entry = scans.getFreshEntry(asDocument(document));
    const debug = entry?.result.issues.find((issue) => issue.ruleId === 'debug-statement');
    const unused = entry?.result.issues.find((issue) => issue.ruleId === 'unused-import');
    assert.ok(debug && unused);
    await fixes.ignoreIssue(document.uri.toString(), debug.id);
    assert.ok(document.getText().includes('  // slop-guard-ignore-next-line debug-statement\n  console.log(x);'));
    await fixes.fixIssue(document.uri.toString(), unused.id);
    assert.ok(!document.getText().includes('import'));
    assert.deepEqual(scans.activeEntry()?.result.issues, []);
    await fixes.fixIssue(document.uri.toString(), unused.id);
    assert.match(messages().at(-1) ?? '', /no longer exists/);
  });

  it('explains why a suppression cannot be inserted', async () => {
    const document = openEditor('a.js', 'export const A = ({ x }) => (\n  <div>\n    {console.log(x)}\n  </div>\n);\n');
    const issue = scans.getFreshEntry(asDocument(document))?.result.issues.find((candidate) => candidate.ruleId === 'debug-statement');
    assert.ok(issue);
    await fixes.ignoreIssue(document.uri.toString(), issue.id);
    assert.equal(document.version, 1);
    assert.match(messages().at(-1) ?? '', /cannot be inserted safely above line 3/);
  });

  /** Runs "Ignore This Issue" on the first `ruleId` issue of a new document and returns the warning it showed. */
  async function ignoreWarning(path: string, text: string, ruleId = 'debug-statement'): Promise<string> {
    const document = openEditor(path, text);
    const issue = scans.getFreshEntry(asDocument(document))?.result.issues.find((candidate) => candidate.ruleId === ruleId);
    assert.ok(issue, `expected a ${ruleId} issue`);
    await fixes.ignoreIssue(document.uri.toString(), issue.id);
    assert.equal(document.version, 1, 'nothing is inserted');
    return messages().at(-1) ?? '';
  }

  it('suggests a same-line suppression right below a next-line directive of another tool', async () => {
    const warning = await ignoreWarning('b.js', 'export function f() {\n  // eslint-disable-next-line no-undef\n  console.log(missing);\n}\n');
    assert.match(warning, /above line 3 .*next-line directive.*"\/\/ slop-guard-ignore-line debug-statement" at the end of the line/);
  });

  // Regression: the end-of-line advice was given wherever a directive would
  // move, although the end of the line can be inside a template literal, after
  // a `\` continuation or inside another comment, where following it literally
  // changes the program or leaves the issue reported.
  it('falls back to the generic advice where a comment at the end of the line would not work', async () => {
    const cases: Array<[string, string]> = [
      ['template.js', 'export function greet(name) {\n  // eslint-disable-next-line prefer-template\n  console.log(`Hello ${name},\nwelcome`);\n}\n'],
      ['backslash.py', 'def f(x):\n    # pylint: disable-next=no-member\n    print(x.y, \\\n          x.z)\n'],
      ['trailing.js', 'export function f() {\n  // eslint-disable-next-line no-undef\n  console.log(missing); // see #12\n}\n'],
    ];
    for (const [path, text] of cases) {
      const warning = await ignoreWarning(path, text);
      assert.match(warning, /^A suppression comment cannot be inserted safely above line 3\. Add ".*slop-guard-ignore-next-line debug-statement" manually\.$/, path);
    }
  });

  it('suggests the comment syntax of the end of the line after </script>', async () => {
    const page = ['<body>', '<script>', '  // eslint-disable-next-line no-undef', '  console.log(appState)</script>', '<p>Hello</p>', '</body>', ''].join('\n');
    const warning = await ignoreWarning('page.html', page);
    assert.match(warning, /above line 4 .*Add "<!-- slop-guard-ignore-line debug-statement -->" at the end of the line instead\.$/);
    const markup = ['<body>', '<script>', '  // eslint-disable-next-line no-undef', '  console.log(appState)</script><div', '  class="a">Hello</div>', '</body>', ''].join('\n');
    assert.match(await ignoreWarning('tag.html', markup), /cannot be inserted safely above line 4/);
  });
});
