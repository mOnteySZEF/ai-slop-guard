/**
 * The "AI Slop Guard → Issues" sidebar: category → (file, in git scope) →
 * issue, with checkboxes that select issues for Safe Auto-Fix.
 */
import * as vscode from 'vscode';
import { CATEGORY_ORDER, combineScores, type Category, type Issue, type SourceFile } from '../core';
import { COMMANDS, CONTEXT_KEYS, VIEW_ID } from '../services/config';
import { suppressionComment } from '../services/fixService';
import { safeHandler, type ScanEntry, type ScanService } from '../services/scanService';
import {
  categoryIcon,
  categoryTitle,
  displayName,
  fileCountLabel,
  issueCountLabel,
  ruleTitle,
  safetyLabel,
  severityIcon,
  severityLabel,
} from './labels';

/** Top-level node: one per category that has issues. */
export interface CategoryNode {
  readonly kind: 'category';
  readonly id: string;
  readonly category: Category;
  readonly children: Array<FileNode | IssueNode>;
  issueCount: number;
}

/** Groups a category's issues per file (git scope only). */
export interface FileNode {
  readonly kind: 'file';
  readonly id: string;
  readonly parent: CategoryNode;
  readonly entry: ScanEntry;
  readonly children: IssueNode[];
}

/** One finding; fixable ones carry a checkbox. */
export interface IssueNode {
  readonly kind: 'issue';
  readonly id: string;
  readonly parent: CategoryNode | FileNode;
  readonly entry: ScanEntry;
  readonly issue: Issue;
  /** Selection key, see {@link issueKey}. */
  readonly key: string;
}

/** Any element of the issues tree. */
export type TreeNode = CategoryNode | FileNode | IssueNode;

/** Issues selected for fixing in one document. */
export interface FileSelection {
  uri: vscode.Uri;
  issueIds: Set<string>;
}

/** Selection key of an issue; issue ids are stable across rescans, so selections survive edits. */
export function issueKey(uri: vscode.Uri, issueId: string): string {
  return `${uri.toString()}::${issueId}`;
}

/** Recognises the tree element VS Code passes to `view/item/context` commands. */
export function isIssueNode(value: unknown): value is IssueNode {
  return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'issue' && 'issue' in value && 'entry' in value;
}

const EXCERPT_MAX_LINES = 8;

/** Source lines of an issue (at most {@link EXCERPT_MAX_LINES}), with common indentation removed. */
function excerpt(file: SourceFile, issue: Issue): string {
  const first = issue.range.start.line;
  const last = Math.min(issue.range.end.line, first + EXCERPT_MAX_LINES - 1);
  const rows: string[] = [];
  for (let line = first; line <= last; line++) {
    rows.push(file.lineText(line));
  }
  const indents = rows.filter((row) => row.trim()).map((row) => /^[ \t]*/.exec(row)?.[0].length ?? 0);
  const common = indents.length > 0 ? Math.min(...indents) : 0;
  const body = rows.map((row) => row.slice(common)).join('\n');
  return issue.range.end.line > last ? `${body}\n…` : body;
}

function fixableIssues(node: TreeNode): IssueNode[] {
  if (node.kind === 'issue') {
    return node.issue.fix ? [node] : [];
  }
  return node.children.flatMap(fixableIssues);
}

/** Data provider and owner of the issues tree view, its checkbox selection, message and badge. */
export class IssuesTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<TreeNode | undefined>();
  private readonly view: vscode.TreeView<TreeNode>;
  private readonly disposables: vscode.Disposable[] = [];
  /** Keys of ticked issues, in any document (pruned when issues disappear). */
  private readonly selected = new Set<string>();
  /** Keys of every fixable issue seen so far, so auto-selection only applies to new issues. */
  private readonly known = new Set<string>();
  private roots: CategoryNode[] = [];
  private hasSelectionContext: boolean | undefined;

  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(
    private readonly scans: ScanService,
    log: vscode.LogOutputChannel,
  ) {
    this.view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this, manageCheckboxStateManually: true, showCollapseAll: true });
    this.disposables.push(
      this.view,
      this.changeEmitter,
      this.view.onDidChangeCheckboxState(safeHandler(log, 'checkbox change', (event: vscode.TreeCheckboxChangeEvent<TreeNode>) => this.onCheckboxChanged(event))),
      scans.onDidChangeResults(safeHandler(log, 'tree refresh', () => this.refresh())),
    );
    this.refresh();
  }

  // ------------------------------------------------------------------ TreeDataProvider

  getChildren(node?: TreeNode): TreeNode[] {
    if (!node) {
      return this.roots;
    }
    return node.kind === 'issue' ? [] : node.children;
  }

  getParent(node: TreeNode): TreeNode | undefined {
    return node.kind === 'category' ? undefined : node.parent;
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    switch (node.kind) {
      case 'category':
        return this.categoryItem(node);
      case 'file':
        return this.fileItem(node);
      case 'issue':
        return this.issueItem(node);
    }
  }

  /** Tooltips are built lazily, only for hovered issues. */
  resolveTreeItem(item: vscode.TreeItem, node: TreeNode): vscode.TreeItem {
    if (node.kind === 'issue') {
      item.tooltip = this.issueTooltip(node);
    }
    return item;
  }

  // ------------------------------------------------------------------ selection API

  /** Ticked issues of the documents currently shown, grouped per document. */
  selectedInScope(): FileSelection[] {
    const result: FileSelection[] = [];
    for (const entry of this.scans.scopeEntries()) {
      const issueIds = new Set(
        entry.result.issues.filter((issue) => issue.fix && this.selected.has(issueKey(entry.uri, issue.id))).map((issue) => issue.id),
      );
      if (issueIds.size > 0) {
        result.push({ uri: entry.uri, issueIds });
      }
    }
    return result;
  }

  /** Keys of every ticked issue (see {@link issueKey}). */
  selectedKeys(): string[] {
    return [...this.selected];
  }

  /** Ticks (or unticks) every fixable issue currently shown. */
  setAllSelected(selected: boolean): void {
    for (const node of this.roots.flatMap(fixableIssues)) {
      if (selected) {
        this.selected.add(node.key);
      } else {
        this.selected.delete(node.key);
      }
    }
    this.render();
  }

  /** Reveals the first category so the view scrolls to the top of the results. */
  async revealTop(): Promise<void> {
    const first = this.roots[0];
    if (first) {
      await this.view.reveal(first, { expand: true, select: false, focus: false });
    }
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  // ------------------------------------------------------------------ model

  private refresh(): void {
    this.syncSelection();
    this.roots = this.buildRoots(this.scans.scopeEntries());
    this.render();
  }

  private render(): void {
    this.changeEmitter.fire(undefined);
    this.view.message = this.viewMessage();
    const issueCount = this.roots.reduce((sum, root) => sum + root.issueCount, 0);
    this.view.badge = issueCount > 0 ? { value: issueCount, tooltip: issueCountLabel(issueCount) } : undefined;
    const hasSelection = this.selectedInScope().length > 0;
    if (hasSelection !== this.hasSelectionContext) {
      this.hasSelectionContext = hasSelection;
      void vscode.commands.executeCommand('setContext', CONTEXT_KEYS.hasSelection, hasSelection);
    }
  }

  /** Auto-selects new safe fixes (when enabled) and forgets issues that no longer exist. */
  private syncSelection(): void {
    const autoSelect = this.scans.config.fix.autoSelectSafe;
    const present = new Set<string>();
    for (const entry of this.scans.allEntries()) {
      for (const issue of entry.result.issues) {
        if (!issue.fix) {
          continue;
        }
        const key = issueKey(entry.uri, issue.id);
        present.add(key);
        if (!this.known.has(key)) {
          this.known.add(key);
          if (autoSelect && issue.fix.safety === 'safe') {
            this.selected.add(key);
          }
        }
      }
    }
    for (const key of this.known) {
      if (!present.has(key)) {
        this.known.delete(key);
        this.selected.delete(key);
      }
    }
  }

  private buildRoots(entries: readonly ScanEntry[]): CategoryNode[] {
    const groupByFile = this.scans.scope === 'git';
    const roots: CategoryNode[] = [];
    for (const category of CATEGORY_ORDER) {
      const root: CategoryNode = { kind: 'category', id: `category:${category}`, category, children: [], issueCount: 0 };
      for (const entry of entries) {
        const issues = entry.result.issues.filter((issue) => issue.category === category);
        if (issues.length === 0) {
          continue;
        }
        root.issueCount += issues.length;
        if (groupByFile) {
          const fileNode: FileNode = { kind: 'file', id: `file:${category}:${entry.uri.toString()}`, parent: root, entry, children: [] };
          fileNode.children.push(...issues.map((issue) => this.issueNode(fileNode, entry, issue)));
          root.children.push(fileNode);
        } else {
          root.children.push(...issues.map((issue) => this.issueNode(root, entry, issue)));
        }
      }
      if (root.issueCount > 0) {
        roots.push(root);
      }
    }
    return roots;
  }

  private issueNode(parent: CategoryNode | FileNode, entry: ScanEntry, issue: Issue): IssueNode {
    const key = issueKey(entry.uri, issue.id);
    return { kind: 'issue', id: `issue:${key}`, parent, entry, issue, key };
  }

  private onCheckboxChanged(event: vscode.TreeCheckboxChangeEvent<TreeNode>): void {
    for (const [node, state] of event.items) {
      for (const issueNode of fixableIssues(node)) {
        if (state === vscode.TreeItemCheckboxState.Checked) {
          this.selected.add(issueNode.key);
        } else {
          this.selected.delete(issueNode.key);
        }
      }
    }
    this.render();
  }

  // ------------------------------------------------------------------ presentation

  private viewMessage(): string | undefined {
    const entries = this.scans.scopeEntries();
    if (this.scans.scope === 'git') {
      const score = combineScores(entries.map((entry) => entry.result.score));
      return vscode.l10n.t('Git changes: {0} · Slop Score {1}/100', fileCountLabel(entries.length), score.score);
    }
    const entry = entries[0];
    if (!entry) {
      return this.scans.activeIneligibilityMessage();
    }
    const name = displayName(entry.uri);
    if (entry.result.fileIgnored) {
      return vscode.l10n.t('{0} is ignored by a slop-guard-ignore-file comment', name);
    }
    const { score, grade, issueCount } = entry.result.score;
    if (issueCount === 0) {
      return vscode.l10n.t('Clean ✓ Slop Score 100/100 · {0}', name);
    }
    return vscode.l10n.t('Slop Score {0}/100 ({1}) · {2} · {3}', score, grade, issueCountLabel(issueCount), name);
  }

  private parentCheckbox(node: CategoryNode | FileNode): vscode.TreeItemCheckboxState | undefined {
    const fixable = fixableIssues(node);
    if (fixable.length === 0) {
      return undefined;
    }
    return fixable.every((issueNode) => this.selected.has(issueNode.key))
      ? vscode.TreeItemCheckboxState.Checked
      : vscode.TreeItemCheckboxState.Unchecked;
  }

  private categoryItem(node: CategoryNode): vscode.TreeItem {
    const item = new vscode.TreeItem(categoryTitle(node.category), vscode.TreeItemCollapsibleState.Expanded);
    item.id = node.id;
    item.description = String(node.issueCount);
    item.iconPath = categoryIcon(node.category);
    item.contextValue = 'category';
    item.checkboxState = this.parentCheckbox(node);
    return item;
  }

  private fileItem(node: FileNode): vscode.TreeItem {
    const uri = node.entry.uri;
    const item = new vscode.TreeItem(uri, vscode.TreeItemCollapsibleState.Expanded);
    const relative = vscode.workspace.asRelativePath(uri);
    const folder = relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '';
    item.id = node.id;
    item.label = displayName(uri);
    item.description = folder ? `${folder} · ${node.children.length}` : String(node.children.length);
    item.tooltip = relative;
    item.iconPath = vscode.ThemeIcon.File;
    item.contextValue = 'file';
    item.checkboxState = this.parentCheckbox(node);
    return item;
  }

  private issueItem(node: IssueNode): vscode.TreeItem {
    const { issue, entry } = node;
    const item = new vscode.TreeItem(issue.message, vscode.TreeItemCollapsibleState.None);
    const line = vscode.l10n.t('Ln {0}', issue.range.start.line + 1);
    item.id = node.id;
    item.description = issue.fix ? `${line} · ${safetyLabel(issue.fix.safety)}` : line;
    item.iconPath = severityIcon(issue.severity);
    item.contextValue = issue.fix ? 'issue.fixable' : 'issue.unfixable';
    item.command = { command: COMMANDS.openIssue, title: vscode.l10n.t('Go to Issue'), arguments: [entry.uri.toString(), issue.id] };
    if (issue.fix) {
      item.checkboxState = this.selected.has(node.key) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    }
    return item;
  }

  private issueTooltip(node: IssueNode): vscode.MarkdownString {
    const { issue, entry } = node;
    const tooltip = new vscode.MarkdownString();
    tooltip.appendMarkdown('**').appendText(ruleTitle(issue.ruleId)).appendMarkdown('** · ').appendText(severityLabel(issue.severity));
    tooltip.appendMarkdown('\n\n').appendText(issue.message).appendMarkdown('\n');
    tooltip.appendCodeblock(excerpt(entry.file, issue), entry.languageId);
    tooltip.appendText(
      issue.fix
        ? vscode.l10n.t('Fix: {0} ({1})', issue.fix.title, safetyLabel(issue.fix.safety))
        : vscode.l10n.t('No automatic fix – review it by hand.'),
    );
    tooltip.appendMarkdown('\n\n').appendText(vscode.l10n.t('To ignore it, put this comment on the line above:')).appendMarkdown('\n');
    tooltip.appendCodeblock(suppressionComment(entry.file, issue), entry.languageId);
    return tooltip;
  }
}
