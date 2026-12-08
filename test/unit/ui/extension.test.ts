import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { activate, type SlopGuardApi } from '../../../src/extension';
import { VIEW_ID } from '../../../src/services/config';
import { isIssueNode, type IssuesTreeProvider, type TreeNode } from '../../../src/ui/issuesTreeProvider';
import { TabInputTextDiff, mock } from '../mocks/vscode';
import { MANIFEST, messages, openEditor, resetWorkspace } from './harness';

interface MenuEntry {
  command: string;
  when?: string;
}

interface FullManifest {
  contributes: {
    commands: Array<{ command: string }>;
    menus: Record<string, MenuEntry[]>;
  };
}

const manifest = MANIFEST as unknown as FullManifest;
const SLOPPY = ["import { unused } from './a';", 'export function f(x: number) {', '  console.log(x);', '  return x;', '}', ''].join('\n');

function run(command: string, ...args: unknown[]): Thenable<unknown> {
  return vscode.commands.executeCommand(command, ...args);
}

describe('ui: extension activation', () => {
  let context: { subscriptions: vscode.Disposable[] };
  let api: SlopGuardApi;
  let baseline: number;

  beforeEach(() => {
    resetWorkspace();
    baseline = mock.listenerCount();
    context = { subscriptions: [] };
    api = activate(context as unknown as vscode.ExtensionContext);
  });

  afterEach(() => {
    for (const disposable of context.subscriptions.splice(0)) {
      disposable.dispose();
    }
  });

  function tree(): IssuesTreeProvider {
    return mock.state.treeViews[0].options.treeDataProvider as IssuesTreeProvider;
  }

  function issueNodes(): TreeNode[] {
    const walk = (node: TreeNode): TreeNode[] => [node, ...tree().getChildren(node).flatMap(walk)];
    return tree().getChildren().flatMap(walk).filter(isIssueNode);
  }

  it('registers every contributed command', () => {
    const missing = manifest.contributes.commands.map((entry) => entry.command).filter((id) => !mock.state.commands.has(id));
    assert.deepEqual(missing, []);
  });

  it('initialises every context key the manifest’s when clauses use', () => {
    const keys = new Set<string>();
    for (const entries of Object.values(manifest.contributes.menus)) {
      for (const entry of entries) {
        for (const match of (entry.when ?? '').matchAll(/\baiSlopGuard\.\w+/g)) {
          if (match[0] !== VIEW_ID) {
            keys.add(match[0]);
          }
        }
      }
    }
    assert.ok(keys.size > 0);
    for (const key of keys) {
      assert.ok(mock.state.contexts.has(key), `context key ${key} is never set`);
    }
  });

  it('uses the tree item context values the item menus expect', () => {
    openEditor('a.ts', SLOPPY);
    const values = new Set(issueNodes().map((node) => tree().getTreeItem(node).contextValue));
    for (const entry of manifest.contributes.menus['view/item/context']) {
      const expected = /viewItem == ([\w.]+)/.exec(entry.when ?? '')?.[1];
      assert.ok(expected === undefined || values.has(expected), `${entry.command}: no tree item has context value ${expected}`);
    }
  });

  it('accepts a tree node, (uri, id) or no argument for issue commands', async () => {
    mock.setConfig('aiSlopGuard.fix.previewMode', 'none');
    const document = openEditor('a.ts', SLOPPY);
    await run('aiSlopGuard.fixIssue');
    assert.equal(document.version, 1);
    const node = issueNodes().find((candidate) => isIssueNode(candidate) && candidate.issue.ruleId === 'debug-statement');
    assert.ok(node);
    await run('aiSlopGuard.fixIssue', node);
    assert.ok(!document.getText().includes('console.log'));
    const unused = api.getResult(document.uri as never)?.result.issues.find((issue) => issue.ruleId === 'unused-import');
    assert.ok(unused);
    await run('aiSlopGuard.ignoreIssue', document.uri.toString(), unused.id);
    assert.ok(document.getText().startsWith('// slop-guard-ignore-next-line unused-import\n'));
    assert.deepEqual(mock.state.messages.filter((message) => message.level === 'error'), []);
  });

  it('applies a preview from the editor title button, which passes the preview URI', async () => {
    const document = openEditor('a.ts', SLOPPY);
    await run('aiSlopGuard.fixAllInFile', document.uri);
    assert.equal(mock.state.contexts.get('aiSlopGuard.previewActive'), true);
    const tab = mock.state.tabGroups[0].tabs[0];
    assert.ok(tab.input instanceof TabInputTextDiff);
    await run('aiSlopGuard.applyPreview', tab.input.modified);
    assert.ok(!document.getText().includes('console.log'));
  });

  it('shows the active file’s score in the status bar and publishes diagnostics', () => {
    const document = openEditor('a.ts', SLOPPY);
    const [item] = mock.state.statusBarItems;
    assert.equal(item.visible, true);
    assert.match(item.text, /^\$\(shield\) Slop Score \d+$/);
    assert.equal(item.command, 'aiSlopGuard.showScoreDetails');
    const [collection] = mock.state.diagnosticCollections;
    assert.equal(collection.get(document.uri as never)?.length, 2);

    mock.setConfig('aiSlopGuard.diagnostics.enabled', false);
    mock.setConfig('aiSlopGuard.statusBar.enabled', false);
    return new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      assert.equal(collection.entries.size, 0);
      assert.equal(item.visible, false);
    });
  });

  it('drops diagnostics and the status bar score when the document is closed', () => {
    const document = openEditor('a.ts', SLOPPY);
    mock.closeDocument(document);
    assert.equal(mock.state.diagnosticCollections[0].entries.size, 0);
    assert.equal(mock.state.statusBarItems[0].visible, false);
  });

  it('reveals the results when the status bar item is clicked', async () => {
    openEditor('a.ts', SLOPPY);
    await run('aiSlopGuard.showScoreDetails');
    assert.ok(mock.state.executed.some((call) => call.id === `${VIEW_ID}.focus`));
    assert.equal(mock.state.treeViews[0].revealed.length, 1);
  });

  // Regression: after a window reload VS Code restores the diff tab of a
  // preview, which then showed the whole file as deleted with dead Apply buttons.
  it('closes preview tabs restored from an earlier session', () => {
    for (const disposable of context.subscriptions.splice(0)) {
      disposable.dispose();
    }
    const original = vscode.Uri.file('/w/a.ts');
    const restored = { input: new TabInputTextDiff(original as never, original.with({ scheme: 'ai-slop-guard-preview', query: 'old' }) as never), label: 'a.ts' };
    const unrelated = { input: new TabInputTextDiff(original as never, original as never), label: 'a.ts ↔ a.ts' };
    mock.state.tabGroups[0].tabs.push(restored, unrelated);
    activate(context as unknown as vscode.ExtensionContext);
    assert.deepEqual(mock.state.tabGroups[0].tabs, [unrelated]);
  });

  it('releases every listener, command and UI element on deactivation', () => {
    openEditor('a.ts', SLOPPY);
    for (const disposable of context.subscriptions.splice(0)) {
      disposable.dispose();
    }
    assert.equal(mock.listenerCount(), baseline + 0, 'event listeners leaked');
    assert.equal(mock.state.commands.size, 0);
    assert.equal(mock.state.treeViews[0].disposed, true);
    assert.equal(mock.state.statusBarItems[0].disposed, true);
    assert.equal(mock.state.diagnosticCollections[0].disposed, true);
    assert.equal(mock.state.codeActionProviders.length, 0);
    assert.equal(mock.state.contentProviders.size, 0);
    assert.deepEqual(messages().filter((text) => text.startsWith('AI Slop Guard:')), []);
  });
});
