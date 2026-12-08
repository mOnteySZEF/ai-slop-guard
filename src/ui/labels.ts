/**
 * Translated display names and icons for rules, categories, severities and
 * fix safety levels, shared by the tree, status bar, diagnostics and code actions.
 */
import * as vscode from 'vscode';
import { CATEGORY_TITLES, RULE_META, type Category, type FixSafety, type RuleId, type Severity } from '../core';

/** Localised rule title, e.g. "Unused import". */
export function ruleTitle(ruleId: RuleId): string {
  return vscode.l10n.t(RULE_META[ruleId].title);
}

/** Localised category title, e.g. "Dead Code". */
export function categoryTitle(category: Category): string {
  return vscode.l10n.t(CATEGORY_TITLES[category]);
}

const CATEGORY_ICONS: Readonly<Record<Category, string>> = {
  comments: 'comment-discussion',
  debug: 'debug',
  deadCode: 'trash',
};

/** Codicon id of a category, usable as `$(id)` in labels and Markdown. */
export function categoryIconId(category: Category): string {
  return CATEGORY_ICONS[category];
}

/** Sidebar icon of a category. */
export function categoryIcon(category: Category): vscode.ThemeIcon {
  return new vscode.ThemeIcon(CATEGORY_ICONS[category]);
}

/** Localised severity name, matching the Problems panel wording. */
export function severityLabel(severity: Severity): string {
  switch (severity) {
    case 'error':
      return vscode.l10n.t('Error');
    case 'warning':
      return vscode.l10n.t('Warning');
    case 'information':
      return vscode.l10n.t('Information');
    case 'hint':
      return vscode.l10n.t('Hint');
  }
}

const SEVERITY_ICONS: Readonly<Record<Severity, { icon: string; color: string }>> = {
  error: { icon: 'error', color: 'problemsErrorIcon.foreground' },
  warning: { icon: 'warning', color: 'problemsWarningIcon.foreground' },
  information: { icon: 'info', color: 'problemsInfoIcon.foreground' },
  hint: { icon: 'lightbulb', color: 'editorLightBulb.foreground' },
};

/** Problems-panel style icon for a severity. */
export function severityIcon(severity: Severity): vscode.ThemeIcon {
  const { icon, color } = SEVERITY_ICONS[severity];
  return new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
}

/** Short marker shown next to fixable issues: "safe fix" or "review". */
export function safetyLabel(safety: FixSafety): string {
  return safety === 'safe' ? vscode.l10n.t('safe fix') : vscode.l10n.t('review');
}

/** "1 issue" / "7 issues". */
export function issueCountLabel(count: number): string {
  return count === 1 ? vscode.l10n.t('1 issue') : vscode.l10n.t('{0} issues', count);
}

/** "1 fix" / "3 fixes". */
export function fixCountLabel(count: number): string {
  return count === 1 ? vscode.l10n.t('1 fix') : vscode.l10n.t('{0} fixes', count);
}

/** "1 file" / "4 files". */
export function fileCountLabel(count: number): string {
  return count === 1 ? vscode.l10n.t('1 file') : vscode.l10n.t('{0} files', count);
}

/** Base name of a document URI (e.g. "utils.ts", "Untitled-1") for messages and labels. */
export function displayName(uri: vscode.Uri): string {
  const segments = uri.path.split('/');
  return segments[segments.length - 1] || uri.toString(true);
}
