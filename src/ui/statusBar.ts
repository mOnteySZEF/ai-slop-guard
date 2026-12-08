/**
 * Status bar item showing the Slop Score of the active document.
 */
import * as vscode from 'vscode';
import { CATEGORY_ORDER } from '../core';
import { COMMANDS } from '../services/config';
import { safeHandler, type ScanEntry, type ScanService } from '../services/scanService';
import { categoryIconId, categoryTitle, displayName } from './labels';

function backgroundFor(score: number): vscode.ThemeColor | undefined {
  if (score < 55) {
    return new vscode.ThemeColor('statusBarItem.errorBackground');
  }
  return score < 80 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
}

function tooltipFor(entry: ScanEntry): vscode.MarkdownString {
  const score = entry.result.score;
  const tooltip = new vscode.MarkdownString(undefined, true);
  tooltip.appendMarkdown('**AI Slop Guard** · ').appendText(displayName(entry.uri)).appendMarkdown('\n\n');
  tooltip.appendText(vscode.l10n.t('Slop Score {0}/100 · grade {1}', score.score, score.grade)).appendMarkdown('\n\n');
  for (const category of CATEGORY_ORDER) {
    tooltip.appendMarkdown(`$(${categoryIconId(category)}) `).appendText(`${categoryTitle(category)}: ${score.byCategory[category]}`).appendMarkdown('  \n');
  }
  tooltip.appendMarkdown('\n').appendText(vscode.l10n.t('Weighted issue total: {0} across {1} non-blank lines', score.weightedTotal, score.nonBlankLines));
  tooltip.appendMarkdown('\n\n').appendText(vscode.l10n.t('Higher is cleaner.'));
  tooltip.appendMarkdown('\n\n_').appendText(vscode.l10n.t('Click to open AI Slop Guard')).appendMarkdown('_');
  return tooltip;
}

/** Shows the active document's score; hidden for unsupported or unscanned documents. */
export class StatusBarController implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('aiSlopGuard.score', vscode.StatusBarAlignment.Right, 100);
  private readonly subscription: vscode.Disposable;

  constructor(
    private readonly scans: ScanService,
    log: vscode.LogOutputChannel,
  ) {
    this.item.name = 'AI Slop Guard';
    this.item.command = COMMANDS.showScoreDetails;
    this.subscription = scans.onDidChangeResults(safeHandler(log, 'status bar update', () => this.update()));
    this.update();
  }

  dispose(): void {
    this.subscription.dispose();
    this.item.dispose();
  }

  private update(): void {
    const entry = this.scans.config.statusBarEnabled ? this.scans.activeEntry() : undefined;
    if (!entry) {
      this.item.hide();
      return;
    }
    const { score, issueCount } = entry.result.score;
    const label = vscode.l10n.t('Slop Score {0}', score);
    this.item.text = issueCount === 0 ? `$(pass) ${label}` : `$(shield) ${label}`;
    this.item.backgroundColor = backgroundFor(score);
    this.item.tooltip = tooltipFor(entry);
    this.item.show();
  }
}
