import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { activate } from '../../../src/extension';
import { MarkdownString, mock } from '../mocks/vscode';
import { openEditor, resetWorkspace } from './harness';

/** The tooltip as plain text, without the escaping `appendText` adds. */
function tooltipText(tooltip: string | MarkdownString | undefined): string {
  assert.ok(tooltip instanceof MarkdownString);
  return tooltip.value.replace(/\\(.)/g, '$1');
}

describe('ui: status bar', () => {
  let context: { subscriptions: vscode.Disposable[] };

  beforeEach(() => {
    resetWorkspace();
    context = { subscriptions: [] };
    activate(context as unknown as vscode.ExtensionContext);
  });

  afterEach(() => {
    for (const disposable of context.subscriptions.splice(0)) {
      disposable.dispose();
    }
  });

  // Regression: the tooltip said "100 means no AI slop was found", but a single
  // minor finding in a long file rounds to a score of 100 as well.
  it('does not claim that a score of 100 means no findings', () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `export const value${i} = ${i};`);
    openEditor('big.ts', ['console.log(1);', ...lines, ''].join('\n'));
    const [item] = mock.state.statusBarItems;
    assert.equal(item.text, '$(shield) Slop Score 100', 'one finding, yet the score rounds to 100');
    const text = tooltipText(item.tooltip);
    assert.match(text, /^Higher is cleaner\.$/m);
    assert.doesNotMatch(text, /100 means/);
    assert.match(text, /Slop Score 100\/100 · grade A/);
  });

  it('shows the score, the grade and the category breakdown in the tooltip', () => {
    openEditor('a.ts', 'export const answer = 42;\n');
    const [item] = mock.state.statusBarItems;
    assert.equal(item.text, '$(pass) Slop Score 100');
    const text = tooltipText(item.tooltip);
    assert.match(text, /Slop Score 100\/100 · grade A/);
    assert.match(text, /Weighted issue total: 0 across 1 non-blank lines/);
    assert.match(text, /^Higher is cleaner\.$/m);
    assert.match(text, /Click to open AI Slop Guard/);
  });
});
