import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { ScanService } from '../../../src/services/scanService';
import { IssuesTreeProvider, isIssueNode, type IssueNode, type TreeNode } from '../../../src/ui/issuesTreeProvider';
import { mock, type MarkdownString, type MockTreeView } from '../mocks/vscode';
import { createLog, openEditor, resetWorkspace, sleep, typeInto } from './harness';

/** Safe fixes: unused import, console.log. Review fix: unused variable. No fix: empty catch. */
const TEXT = [
  "import { unused } from './a';",
  'export function f(x: number) {',
  '  console.log(x);',
  '  try { g(); } catch {}',
  '  const cached = compute(x);',
  '  return x;',
  '}',
  '',
].join('\n');

describe('ui: issues tree', () => {
  let scans: ScanService;
  let tree: IssuesTreeProvider;
  let view: MockTreeView;

  beforeEach(() => {
    resetWorkspace();
    mock.setConfig('aiSlopGuard.debounceMs', 50);
    scans = new ScanService(createLog());
    tree = new IssuesTreeProvider(scans, createLog());
    view = mock.state.treeViews[0];
    scans.start();
  });

  afterEach(() => {
    tree.dispose();
    scans.dispose();
  });

  function issues(): IssueNode[] {
    const walk = (node: TreeNode): TreeNode[] => [node, ...tree.getChildren(node).flatMap(walk)];
    return tree.getChildren().flatMap(walk).filter(isIssueNode);
  }

  function issueOf(ruleId: string): IssueNode {
    const node = issues().find((candidate) => candidate.issue.ruleId === ruleId);
    assert.ok(node, `no ${ruleId} issue in the tree`);
    return node;
  }

  function checkbox(node: TreeNode): vscode.TreeItemCheckboxState | undefined {
    const state = tree.getTreeItem(node).checkboxState;
    return typeof state === 'object' ? state.state : state;
  }

  function click(node: TreeNode, state: vscode.TreeItemCheckboxState): void {
    view.checkboxEmitter.fire({ items: [[node, state]] });
  }

  it('manages checkbox state itself and groups issues by category', () => {
    openEditor('a.ts', TEXT);
    assert.equal(view.options.manageCheckboxStateManually, true);
    assert.deepEqual(
      tree.getChildren().map((node) => node.kind === 'category' && node.category),
      ['debug', 'deadCode'],
    );
    assert.match(view.message ?? '', /^Slop Score \d+\/100 \([A-F]\) · 4 issues · a\.ts$/);
    assert.equal(view.badge?.value, 4);
  });

  it('pre-selects only safe fixes and offers no checkbox without a fix', () => {
    openEditor('a.ts', TEXT);
    const selected = issues().filter((node) => checkbox(node) === vscode.TreeItemCheckboxState.Checked).map((node) => node.issue.ruleId);
    assert.deepEqual(selected.sort(), ['debug-statement', 'unused-import']);
    assert.equal(checkbox(issueOf('unused-variable')), vscode.TreeItemCheckboxState.Unchecked);
    assert.equal(checkbox(issueOf('empty-catch')), undefined);
    assert.equal(mock.state.contexts.get('aiSlopGuard.hasSelection'), true);
  });

  it('keeps a deselected issue deselected across rescans and edits elsewhere', async () => {
    const document = openEditor('a.ts', TEXT);
    click(issueOf('debug-statement'), vscode.TreeItemCheckboxState.Unchecked);
    typeInto(document, 'return x;', 'return x + 1;');
    await sleep(80);
    assert.equal(scans.activeEntry()?.version, document.version);
    assert.equal(checkbox(issueOf('debug-statement')), vscode.TreeItemCheckboxState.Unchecked);
    assert.equal(checkbox(issueOf('unused-import')), vscode.TreeItemCheckboxState.Checked);
  });

  it('toggles every fixable child through a category checkbox', () => {
    openEditor('a.ts', TEXT);
    const deadCode = tree.getChildren().find((node) => node.kind === 'category' && node.category === 'deadCode');
    assert.ok(deadCode);
    assert.equal(checkbox(deadCode), vscode.TreeItemCheckboxState.Unchecked, 'the review fix is not pre-selected');
    click(deadCode, vscode.TreeItemCheckboxState.Checked);
    assert.equal(checkbox(issueOf('unused-variable')), vscode.TreeItemCheckboxState.Checked);
    assert.equal(checkbox(deadCode), vscode.TreeItemCheckboxState.Checked);
    click(deadCode, vscode.TreeItemCheckboxState.Unchecked);
    assert.equal(checkbox(issueOf('unused-import')), vscode.TreeItemCheckboxState.Unchecked);
    assert.equal(checkbox(issueOf('unused-variable')), vscode.TreeItemCheckboxState.Unchecked);
    click(issueOf('debug-statement'), vscode.TreeItemCheckboxState.Unchecked);
    assert.equal(mock.state.contexts.get('aiSlopGuard.hasSelection'), false);
    tree.setAllSelected(true);
    assert.equal(tree.selectedInScope()[0].issueIds.size, 3, 'select all ticks review fixes too');
  });

  it('forgets selections of issues that disappear and auto-selects them again when new', async () => {
    const document = openEditor('a.ts', TEXT);
    click(issueOf('debug-statement'), vscode.TreeItemCheckboxState.Unchecked);
    typeInto(document, '  console.log(x);\n', '');
    await sleep(80);
    assert.ok(!tree.selectedKeys().some((key) => key.includes('debug-statement')));
    typeInto(document, '  return x;', '  console.log(x);\n  return x;');
    await sleep(80);
    assert.equal(checkbox(issueOf('debug-statement')), vscode.TreeItemCheckboxState.Checked);
  });

  it('does not pre-select anything when autoSelectSafe is off', () => {
    mock.setConfig('aiSlopGuard.fix.autoSelectSafe', false);
    openEditor('a.ts', TEXT);
    assert.deepEqual(tree.selectedKeys(), []);
  });

  it('describes issues with line, fix safety, a go-to command and a lazy tooltip', () => {
    const document = openEditor('a.ts', TEXT);
    const node = issueOf('unused-variable');
    const item = tree.getTreeItem(node);
    assert.equal(item.description, 'Ln 5 · review');
    assert.equal(item.contextValue, 'issue.fixable');
    assert.deepEqual(item.command?.arguments, [document.uri.toString(), node.issue.id]);
    assert.equal(tree.getTreeItem(issueOf('empty-catch')).contextValue, 'issue.unfixable');
    assert.equal(item.tooltip, undefined);
    const tooltip = tree.resolveTreeItem(item, node).tooltip as unknown as MarkdownString;
    assert.ok(tooltip.value.includes('slop-guard-ignore-next-line unused-variable'));
    assert.equal(tree.getParent(node)?.kind, 'category');
  });

  it('shows a clean message and no badge for a clean file', () => {
    openEditor('clean.ts', 'export const x = 1;\n');
    assert.equal(view.message, 'Clean ✓ Slop Score 100/100 · clean.ts');
    assert.equal(view.badge, undefined);
    assert.deepEqual(tree.getChildren(), []);
  });

  // Regression: for an unsupported or excluded active file the empty tree fell
  // back to the welcome text "No AI slop found", which reads like a clean result.
  it('explains why the active file is not analysed', () => {
    openEditor('README.md', '# TODO\n');
    assert.equal(view.message, 'AI Slop Guard does not analyse "markdown" documents (setting "aiSlopGuard.languages").');
    openEditor('dist/bundle.ts', 'console.log(1);\n');
    assert.equal(view.message, 'bundle.ts matches a pattern in "aiSlopGuard.exclude".');
  });

  it('releases its view and listeners on dispose', () => {
    tree.dispose();
    assert.equal(view.disposed, true);
    assert.equal(view.checkboxEmitter.listenerCount, 0);
  });
});
