/**
 * Owns all scan results. Decides which documents are analysed and when
 * (typing, saving, editor switches, configuration changes), runs the engine,
 * and runs "git changes" scans that only report findings on changed lines.
 */
import * as vscode from 'vscode';
import { SourceFile, resolveLanguage, scan, vscodeLanguageIdFromFileName, type LineRange, type ScanResult } from '../core';
import { GitError, GitService, type GitChange } from '../git/gitService';
import { CONFIG_SECTION, CONTEXT_KEYS, PREVIEW_SCHEME, readConfig, type SlopGuardConfig } from './config';

/** What the sidebar shows: the active document, or every file changed since the git base ref. */
export type ScanScope = 'file' | 'git';

/** The analysis of one document at one version. */
export interface ScanEntry {
  uri: vscode.Uri;
  version: number;
  languageId: string;
  file: SourceFile;
  result: ScanResult;
  /** Changed-line filter used for this scan (git scope only). */
  lineRanges?: LineRange[];
}

/** Whether a document is analysed, or the first reason it is not. */
export type Eligibility = 'ok' | 'disabled' | 'scheme' | 'language' | 'excluded' | 'tooLarge';

const IGNORED_SCHEMES: ReadonlySet<string> = new Set(['output', 'git', 'debug', 'vscode', 'comment', 'walkThroughSnippet', PREVIEW_SCHEME]);
const REMOTE_FILE_SCHEMES: ReadonlySet<string> = new Set(['vscode-vfs', 'vscode-remote']);
const GIT_REFRESH_DELAY_MS = 500;

/** Message of an `Error`, or the stringified value for anything else that was thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Logs an error; with `notify`, also shows a short error notification. */
export function reportError(log: vscode.LogOutputChannel, context: string, error: unknown, notify = false): void {
  log.error(`${context}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  if (notify) {
    void vscode.window.showErrorMessage(vscode.l10n.t('AI Slop Guard: {0}', errorMessage(error)));
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/** Wraps an event handler so that neither sync exceptions nor rejected promises escape into VS Code. */
export function safeHandler<A extends unknown[]>(
  log: vscode.LogOutputChannel,
  context: string,
  handler: (...args: A) => unknown,
): (...args: A) => void {
  return (...args: A) => {
    try {
      const result = handler(...args);
      if (isThenable(result)) {
        result.then(undefined, (error: unknown) => reportError(log, context, error));
      }
    } catch (error) {
      reportError(log, context, error);
    }
  };
}

/** True for schemes of real, user-editable documents (not output, diff bases, notebooks cells, our preview …). */
export function isDocumentScheme(scheme: string): boolean {
  if (IGNORED_SCHEMES.has(scheme)) {
    return false;
  }
  return !scheme.startsWith('vscode-') || REMOTE_FILE_SCHEMES.has(scheme);
}

/** True when `entry` was computed from exactly the current content of `document`. */
export function isFresh(entry: ScanEntry, document: vscode.TextDocument): boolean {
  return entry.version === document.version && entry.languageId === document.languageId && entry.file.text === document.getText();
}

function documentLength(document: vscode.TextDocument): number {
  return document.offsetAt(document.lineAt(document.lineCount - 1).range.end);
}

function baseName(uri: vscode.Uri): string {
  return uri.path.slice(uri.path.lastIndexOf('/') + 1);
}

/**
 * The name rules see: workspace-relative (so folder conventions like `bin/` or
 * `examples/` are recognised) but never absolute, so a project stored under
 * e.g. `~/samples/` is not exempted wholesale. Files outside the workspace
 * fall back to their base name.
 */
function analysisFileName(uri: vscode.Uri): string {
  const relative = vscode.workspace.asRelativePath(uri, false);
  if (relative === uri.fsPath || relative === uri.path || /^[A-Za-z]:[\\/]|^[\\/]/.test(relative)) {
    return baseName(uri);
  }
  return relative.replace(/\\/g, '/');
}

function countLineBreaks(text: string): number {
  return text.match(/\r\n|\r|\n/g)?.length ?? 0;
}

/** Sorts ranges and merges overlapping or adjacent ones. */
export function mergeLineRanges(ranges: readonly LineRange[]): LineRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: LineRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end + 1) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/** The part of a content change {@link shiftLineRanges} needs (structurally a `TextDocumentContentChangeEvent`). */
export interface LineEdit {
  range: { start: { line: number }; end: { line: number } };
  text: string;
}

/**
 * Keeps git changed-line ranges aligned with the document while the user
 * types: ranges below the edit move by the line delta and the edited lines
 * themselves count as changed.
 */
export function shiftLineRanges(ranges: readonly LineRange[], edit: LineEdit): LineRange[] {
  const first = edit.range.start.line;
  const last = edit.range.end.line;
  const insertedLast = first + countLineBreaks(edit.text);
  const delta = insertedLast - last;
  const shifted: LineRange[] = [{ start: first, end: insertedLast }];
  for (const range of ranges) {
    if (range.end < first) {
      shifted.push(range);
    } else if (range.start > last) {
      shifted.push({ start: range.start + delta, end: range.end + delta });
    } else {
      shifted.push({ start: Math.min(range.start, first), end: Math.max(range.end + delta, insertedLast) });
    }
  }
  return mergeLineRanges(shifted);
}

interface GitScanOutcome {
  /** Changed files → changed line ranges (`undefined` = report the whole file). */
  files: Map<string, LineRange[] | undefined>;
  documents: vscode.TextDocument[];
}

/**
 * Single source of truth for scan results; the tree, status bar, diagnostics,
 * code actions and fix flows all read from it and listen to {@link onDidChangeResults}.
 */
export class ScanService implements vscode.Disposable {
  private readonly entries = new Map<string, ScanEntry>();
  private readonly gitFiles = new Map<string, LineRange[] | undefined>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [this.changeEmitter];
  private settings: SlopGuardConfig = readConfig();
  private currentScope: ScanScope = 'file';
  private currentUri: vscode.Uri | undefined;
  private gitRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private gitScanGeneration = 0;

  /** Fires after results, the scope, the active document or the configuration changed. */
  readonly onDidChangeResults = this.changeEmitter.event;

  constructor(private readonly log: vscode.LogOutputChannel) {}

  get config(): SlopGuardConfig {
    return this.settings;
  }

  get scope(): ScanScope {
    return this.currentScope;
  }

  /** The document the "current file" scope refers to: the last focused real document editor. */
  get activeUri(): vscode.Uri | undefined {
    return this.currentUri;
  }

  /** Subscribes to editor and workspace events and performs the initial scan. */
  start(): void {
    const handle = <A extends unknown[]>(context: string, handler: (...args: A) => unknown): ((...args: A) => void) =>
      safeHandler(this.log, context, handler);
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(handle('active editor change', (editor: vscode.TextEditor | undefined) => this.onActiveEditorChanged(editor))),
      vscode.window.onDidChangeVisibleTextEditors(handle('visible editors change', (editors: readonly vscode.TextEditor[]) => this.onVisibleEditorsChanged(editors))),
      vscode.workspace.onDidOpenTextDocument(handle('document open', (document: vscode.TextDocument) => this.onDocumentOpened(document))),
      vscode.workspace.onDidChangeTextDocument(handle('document change', (event: vscode.TextDocumentChangeEvent) => this.onDocumentChanged(event))),
      vscode.workspace.onDidSaveTextDocument(handle('document save', (document: vscode.TextDocument) => this.onDocumentSaved(document))),
      vscode.workspace.onDidCloseTextDocument(handle('document close', (document: vscode.TextDocument) => this.onDocumentClosed(document))),
      vscode.workspace.onDidChangeConfiguration(handle('configuration change', (event: vscode.ConfigurationChangeEvent) => this.onConfigurationChanged(event))),
      vscode.workspace.onDidGrantWorkspaceTrust(handle('workspace trust', () => this.applySettings())),
    );
    void vscode.commands.executeCommand('setContext', CONTEXT_KEYS.scope, this.currentScope);
    this.trackEditor(vscode.window.activeTextEditor);
    if (this.settings.scanTrigger !== 'manual') {
      this.scanVisibleEditors();
    }
    this.emit();
  }

  // ------------------------------------------------------------------ queries

  /** Cached entry of a document (possibly stale – see {@link getFreshEntry}). */
  getEntry(uri: vscode.Uri | string): ScanEntry | undefined {
    return this.entries.get(typeof uri === 'string' ? uri : uri.toString());
  }

  /** Entry of {@link activeUri}, if it has been scanned. */
  activeEntry(): ScanEntry | undefined {
    return this.currentUri ? this.entries.get(this.currentUri.toString()) : undefined;
  }

  /** Every cached entry (both scopes) – the diagnostics source. */
  allEntries(): ScanEntry[] {
    return [...this.entries.values()];
  }

  /** Entries shown in the sidebar: the active document, or every changed file in git scope. */
  scopeEntries(): ScanEntry[] {
    if (this.currentScope === 'file') {
      const entry = this.activeEntry();
      return entry ? [entry] : [];
    }
    return [...this.gitFiles.keys()]
      .map((key) => this.entries.get(key))
      .filter((entry): entry is ScanEntry => entry !== undefined)
      .sort((a, b) => a.uri.path.localeCompare(b.uri.path));
  }

  /** Applies `aiSlopGuard.enable`, `languages`, `exclude` and `maxFileSizeKB`, and skips non-document schemes. */
  eligibility(document: vscode.TextDocument): Eligibility {
    const settings = this.settings;
    if (!settings.enable) {
      return 'disabled';
    }
    if (!isDocumentScheme(document.uri.scheme)) {
      return 'scheme';
    }
    if (!settings.languages.includes(document.languageId) || !resolveLanguage(document.languageId)) {
      return 'language';
    }
    if (settings.exclude.some((pattern) => vscode.languages.match({ pattern }, document) > 0)) {
      return 'excluded';
    }
    if (documentLength(document) > settings.maxFileSizeKB * 1024) {
      return 'tooLarge';
    }
    return 'ok';
  }

  /** Why `document` is not analysed, or `undefined` when it is. */
  ineligibilityMessage(document: vscode.TextDocument): string | undefined {
    const name = baseName(document.uri);
    switch (this.eligibility(document)) {
      case 'ok':
        return undefined;
      case 'disabled':
        return vscode.l10n.t('AI Slop Guard is disabled (setting "aiSlopGuard.enable").');
      case 'scheme':
        return vscode.l10n.t('AI Slop Guard only analyses files and untitled documents.');
      case 'language':
        return vscode.l10n.t('AI Slop Guard does not analyse "{0}" documents (setting "aiSlopGuard.languages").', document.languageId);
      case 'excluded':
        return vscode.l10n.t('{0} matches a pattern in "aiSlopGuard.exclude".', name);
      case 'tooLarge':
        return vscode.l10n.t('{0} is larger than {1} KB (setting "aiSlopGuard.maxFileSizeKB").', name, this.settings.maxFileSizeKB);
    }
  }

  /** Why the document of the "current file" scope is not analysed, or `undefined` when it is (or there is none). */
  activeIneligibilityMessage(): string | undefined {
    const document = this.currentUri ? this.findOpenDocument(this.currentUri.toString()) : undefined;
    return document ? this.ineligibilityMessage(document) : undefined;
  }

  // ------------------------------------------------------------------ scanning

  /** Scans `document` now and stores the result; `undefined` when it is not eligible. */
  scanDocument(document: vscode.TextDocument): ScanEntry | undefined {
    const before = this.entries.get(document.uri.toString());
    const entry = this.scanInto(document, true);
    if (entry !== before) {
      this.emit();
    }
    return entry;
  }

  /** The entry for `document`'s current content, rescanning first when the cached one is stale. */
  getFreshEntry(document: vscode.TextDocument): ScanEntry | undefined {
    const existing = this.entries.get(document.uri.toString());
    if (existing && isFresh(existing, document)) {
      return existing;
    }
    return this.scanDocument(document);
  }

  /** Re-analyses documents after they were edited (e.g. by a fix). */
  async rescan(uris: readonly vscode.Uri[]): Promise<void> {
    for (const uri of uris) {
      const document = this.findOpenDocument(uri.toString()) ?? (await vscode.workspace.openTextDocument(uri));
      this.scanInto(document, false);
    }
    this.emit();
  }

  /** Command: switch to file scope and scan the active document. */
  async scanCurrentFile(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    this.trackEditor(editor);
    const document = this.currentUri ? this.findOpenDocument(this.currentUri.toString()) : undefined;
    await this.setScope('file');
    if (!document) {
      this.emit();
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a file to scan it with AI Slop Guard.'));
      return;
    }
    if (!this.scanDocument(document)) {
      this.emit();
      const reason = this.ineligibilityMessage(document);
      if (reason) {
        void vscode.window.showInformationMessage(reason);
      }
    }
  }

  /** Command: rescan the current scope. */
  async refresh(): Promise<void> {
    if (this.currentScope === 'git') {
      await this.scanGitChanges(true);
      return;
    }
    const current = this.currentUri ? this.findOpenDocument(this.currentUri.toString()) : undefined;
    const documents = new Set(vscode.window.visibleTextEditors.map((editor) => editor.document));
    if (current) {
      documents.add(current);
    }
    for (const document of documents) {
      this.scanInto(document, true);
    }
    this.emit();
  }

  /**
   * Scans every supported file changed since the configured base ref and
   * switches to git scope. `interactive` scans show a cancellable progress
   * notification and report problems; background refreshes stay quiet.
   */
  async scanGitChanges(interactive = true): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      // git honours repository-local config (filters, fsmonitor hooks); never run it on untrusted code.
      if (interactive) {
        void vscode.window.showWarningMessage(vscode.l10n.t('Scanning git changes is disabled in Restricted Mode. Trust this workspace to enable it.'));
      }
      return;
    }
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === 'file');
    if (folders.length === 0) {
      if (interactive) {
        void vscode.window.showInformationMessage(vscode.l10n.t('Scanning git changes needs a workspace folder on disk. Open a local folder or repository first.'));
      }
      return;
    }
    if (!this.settings.enable) {
      if (interactive) {
        void vscode.window.showInformationMessage(vscode.l10n.t('AI Slop Guard is disabled (setting "aiSlopGuard.enable").'));
      }
      return;
    }
    const generation = ++this.gitScanGeneration;
    const outcome = await vscode.window.withProgress(
      {
        location: interactive ? vscode.ProgressLocation.Notification : vscode.ProgressLocation.Window,
        title: vscode.l10n.t('AI Slop Guard: scanning git changes'),
        cancellable: interactive,
      },
      (progress, token) => this.collectGitResults(folders, interactive, progress, token),
    );
    if (!outcome || generation !== this.gitScanGeneration) {
      return;
    }
    await this.applyGitResults(outcome);
    if (interactive && outcome.files.size === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('No changed files to analyse (compared with {0}).', this.settings.git.baseRef),
      );
    }
  }

  dispose(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    if (this.gitRefreshTimer) {
      clearTimeout(this.gitRefreshTimer);
    }
    this.gitScanGeneration++;
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  // ------------------------------------------------------------------ engine

  private emit(): void {
    this.changeEmitter.fire();
  }

  private lineRangesFor(key: string): LineRange[] | undefined {
    return this.currentScope === 'git' ? this.gitFiles.get(key) : undefined;
  }

  /**
   * Scans without notifying listeners. Unless `force` is set, a fresh cached
   * entry is reused. Ineligible documents lose their entry.
   */
  private scanInto(document: vscode.TextDocument, force: boolean): ScanEntry | undefined {
    const key = document.uri.toString();
    const language = this.eligibility(document) === 'ok' ? resolveLanguage(document.languageId) : undefined;
    if (!language) {
      this.entries.delete(key);
      return undefined;
    }
    const existing = this.entries.get(key);
    if (!force && existing && isFresh(existing, document)) {
      return existing;
    }
    const file = new SourceFile(document.getText(), language.language, { jsx: language.jsx, fileName: analysisFileName(document.uri) });
    const lineRanges = this.lineRangesFor(key);
    const result = scan(file, lineRanges ? { ...this.settings.scanOptions, lineRanges } : this.settings.scanOptions);
    for (const error of result.errors) {
      this.log.warn(`Rule "${error.ruleId}" failed on ${document.uri.toString(true)}: ${error.message}`);
    }
    const entry: ScanEntry = { uri: document.uri, version: document.version, languageId: document.languageId, file, result, lineRanges };
    this.entries.set(key, entry);
    return entry;
  }

  /** Rescans a document when its cached entry is missing or stale; returns whether anything changed. */
  private scanIfStale(document: vscode.TextDocument): boolean {
    const before = this.entries.get(document.uri.toString());
    return this.scanInto(document, false) !== before;
  }

  private scanVisibleEditors(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      this.scanIfStale(editor.document);
    }
  }

  // ------------------------------------------------------------------ editor events

  /** Follows the focused editor, ignoring non-document editors such as the Output panel. */
  private trackEditor(editor: vscode.TextEditor | undefined): boolean {
    if (!editor || !isDocumentScheme(editor.document.uri.scheme)) {
      return false;
    }
    this.currentUri = editor.document.uri;
    return true;
  }

  private isVisible(document: vscode.TextDocument): boolean {
    return vscode.window.visibleTextEditors.some((editor) => editor.document === document);
  }

  private findOpenDocument(key: string): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find((document) => document.uri.toString() === key);
  }

  private onActiveEditorChanged(editor: vscode.TextEditor | undefined): void {
    if (this.trackEditor(editor) && editor && this.settings.scanTrigger !== 'manual') {
      this.scanIfStale(editor.document);
    }
    this.emit();
  }

  private onVisibleEditorsChanged(editors: readonly vscode.TextEditor[]): void {
    const currentKey = this.currentUri?.toString();
    const currentVisible = editors.some((editor) => editor.document.uri.toString() === currentKey);
    if (!currentVisible && !this.trackEditor(vscode.window.activeTextEditor)) {
      this.currentUri = undefined;
    }
    if (this.settings.scanTrigger !== 'manual') {
      this.scanVisibleEditors();
    }
    this.emit();
  }

  /**
   * A reopened document may have changed on disk while keeping its version
   * number, and a language mode change reopens the document under a new id.
   */
  private onDocumentOpened(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const isCurrent = this.settings.scanTrigger !== 'manual' && key === this.currentUri?.toString();
    if ((this.entries.has(key) || isCurrent) && this.scanIfStale(document)) {
      this.emit();
    }
  }

  private onDocumentChanged(event: vscode.TextDocumentChangeEvent): void {
    const { document, contentChanges } = event;
    if (contentChanges.length === 0 || !isDocumentScheme(document.uri.scheme)) {
      return;
    }
    const key = document.uri.toString();
    this.shiftGitRanges(key, contentChanges);
    if (this.settings.scanTrigger !== 'onType') {
      return;
    }
    const inGitResult = this.currentScope === 'git' && this.gitFiles.has(key);
    if (this.isVisible(document) || inGitResult) {
      this.scheduleScan(document);
    }
  }

  private shiftGitRanges(key: string, changes: readonly vscode.TextDocumentContentChangeEvent[]): void {
    const ranges = this.lineRangesFor(key);
    if (ranges) {
      this.gitFiles.set(key, changes.reduce<LineRange[]>(shiftLineRanges, ranges));
    }
  }

  private scheduleScan(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    clearTimeout(this.timers.get(key));
    const timer = setTimeout(
      safeHandler(this.log, 'debounced scan', () => {
        this.timers.delete(key);
        if (!document.isClosed && this.scanIfStale(document)) {
          this.emit();
        }
      }),
      this.settings.debounceMs,
    );
    this.timers.set(key, timer);
  }

  private onDocumentSaved(document: vscode.TextDocument): void {
    if (this.settings.scanTrigger === 'manual') {
      return;
    }
    if (this.scanIfStale(document)) {
      this.emit();
    }
    if (this.currentScope === 'git' && document.uri.scheme === 'file' && this.eligibility(document) === 'ok') {
      this.scheduleGitRefresh();
    }
  }

  private scheduleGitRefresh(): void {
    clearTimeout(this.gitRefreshTimer);
    this.gitRefreshTimer = setTimeout(
      safeHandler(this.log, 'git refresh', () => {
        this.gitRefreshTimer = undefined;
        return this.currentScope === 'git' ? this.scanGitChanges(false) : undefined;
      }),
      GIT_REFRESH_DELAY_MS,
    );
  }

  private onDocumentClosed(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (this.currentScope === 'git' && this.gitFiles.has(key)) {
      return;
    }
    if (this.entries.delete(key)) {
      this.emit();
    }
  }

  // ------------------------------------------------------------------ configuration

  private async onConfigurationChanged(event: vscode.ConfigurationChangeEvent): Promise<void> {
    if (event.affectsConfiguration(CONFIG_SECTION) || event.affectsConfiguration('git.path')) {
      await this.applySettings();
    }
  }

  /** Settings (or workspace trust, which gates the git path) changed: rescan with the new options. */
  private async applySettings(): Promise<void> {
    await this.reloadConfig();
    if (this.currentScope === 'git') {
      await this.scanGitChanges(false);
    }
  }

  /** Re-reads settings and re-evaluates every cached entry (eligibility may have changed too). */
  private async reloadConfig(): Promise<void> {
    this.settings = readConfig();
    if (!this.settings.enable) {
      for (const timer of this.timers.values()) {
        clearTimeout(timer);
      }
      this.timers.clear();
    }
    for (const entry of [...this.entries.values()]) {
      const key = entry.uri.toString();
      const document = this.findOpenDocument(key) ?? (await this.tryOpen(entry.uri));
      if (document) {
        this.scanInto(document, true);
      } else {
        this.entries.delete(key);
      }
    }
    if (this.settings.scanTrigger !== 'manual') {
      this.scanVisibleEditors();
    }
    this.emit();
  }

  private async tryOpen(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
    try {
      return await vscode.workspace.openTextDocument(uri);
    } catch (error) {
      this.log.warn(`Could not reopen ${uri.toString(true)}: ${errorMessage(error)}`);
      return undefined;
    }
  }

  // ------------------------------------------------------------------ git scope

  /** Switching to file scope also cancels a git scan still running, so the later request wins. */
  private async setScope(scope: ScanScope): Promise<void> {
    const changed = scope !== this.currentScope;
    this.currentScope = scope;
    if (scope === 'file') {
      this.leaveGitScope();
    }
    if (changed) {
      await vscode.commands.executeCommand('setContext', CONTEXT_KEYS.scope, scope);
    }
  }

  /** Git results are rescanned in full when still visible and dropped otherwise; pending git scans are abandoned. */
  private leaveGitScope(): void {
    const keys = [...this.gitFiles.keys()];
    this.gitFiles.clear();
    this.gitScanGeneration++;
    clearTimeout(this.gitRefreshTimer);
    this.gitRefreshTimer = undefined;
    for (const key of keys) {
      const document = this.findOpenDocument(key);
      if (document && this.isVisible(document)) {
        this.scanInto(document, true);
      } else {
        this.entries.delete(key);
      }
    }
  }

  private async collectGitResults(
    folders: readonly vscode.WorkspaceFolder[],
    interactive: boolean,
    progress: vscode.Progress<{ message?: string; increment?: number }>,
    token: vscode.CancellationToken,
  ): Promise<GitScanOutcome | undefined> {
    const changes = await this.collectGitChanges(folders, interactive);
    if (!changes) {
      return undefined;
    }
    const candidates = changes.filter((change) => vscodeLanguageIdFromFileName(change.absolutePath) !== undefined);
    const outcome: GitScanOutcome = { files: new Map(), documents: [] };
    for (const [index, change] of candidates.entries()) {
      if (token.isCancellationRequested) {
        this.log.info('Git scan cancelled.');
        return undefined;
      }
      progress.report({
        message: vscode.l10n.t('{0} of {1} files', index + 1, candidates.length),
        increment: 100 / candidates.length,
      });
      try {
        const document = await this.openChangedFile(change);
        if (document) {
          outcome.files.set(document.uri.toString(), this.changedLinesOf(change, document));
          outcome.documents.push(document);
        }
      } catch (error) {
        reportError(this.log, `Git scan of ${change.relativePath}`, error);
      }
    }
    this.log.info(`Git scan: ${outcome.documents.length} of ${changes.length} changed files analysed.`);
    return outcome;
  }

  /**
   * Line filter for a changed file, or `undefined` to report the whole file:
   * for untracked files, in `changedFiles` mode, and for unsaved documents,
   * whose lines no longer match the diff git computed from the file on disk.
   */
  private changedLinesOf(change: GitChange, document: vscode.TextDocument): LineRange[] | undefined {
    if (this.settings.git.scope === 'changedFiles' || change.ranges === 'all') {
      return undefined;
    }
    if (document.isDirty) {
      this.log.info(`Git scan: ${change.relativePath} has unsaved changes, reporting the whole file.`);
      return undefined;
    }
    return mergeLineRanges(change.ranges);
  }

  /** Changes of every repository in the workspace; `undefined` when none could be read. */
  private async collectGitChanges(folders: readonly vscode.WorkspaceFolder[], interactive: boolean): Promise<GitChange[] | undefined> {
    const git = new GitService(this.settings.git.gitPath);
    const options = { baseRef: this.settings.git.baseRef, includeUntracked: this.settings.git.includeUntracked };
    const roots = new Set<string>();
    const changes = new Map<string, GitChange>();
    let failures = 0;
    try {
      for (const folder of folders) {
        const root = await git.findRepoRoot(folder.uri.fsPath);
        if (root) {
          roots.add(root);
        }
      }
    } catch (error) {
      this.reportGitError(error, interactive);
      return undefined;
    }
    if (roots.size === 0) {
      if (interactive) {
        void vscode.window.showInformationMessage(vscode.l10n.t('No git repository found in the workspace. Check that git is installed and the folder is a repository.'));
      }
      return undefined;
    }
    for (const root of roots) {
      try {
        for (const change of await git.getChanges(root, options)) {
          changes.set(vscode.Uri.file(change.absolutePath).toString(), change);
        }
      } catch (error) {
        failures++;
        this.reportGitError(error, interactive);
      }
    }
    return failures === roots.size ? undefined : [...changes.values()];
  }

  private reportGitError(error: unknown, interactive: boolean): void {
    if (!(error instanceof GitError)) {
      reportError(this.log, 'Git scan', error, interactive);
      return;
    }
    this.log.warn(`Git: ${error.message}`);
    if (interactive) {
      void vscode.window.showWarningMessage(vscode.l10n.t('AI Slop Guard could not read git changes: {0}', error.message));
    }
  }

  /** Opens a changed file if it is eligible; checks the size on disk first to avoid loading huge files. */
  private async openChangedFile(change: GitChange): Promise<vscode.TextDocument | undefined> {
    const uri = vscode.Uri.file(change.absolutePath);
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.size > this.settings.maxFileSizeKB * 1024) {
      return undefined;
    }
    const document = await vscode.workspace.openTextDocument(uri);
    return this.eligibility(document) === 'ok' ? document : undefined;
  }

  private async applyGitResults(outcome: GitScanOutcome): Promise<void> {
    const previous = [...this.gitFiles.keys()];
    this.gitFiles.clear();
    for (const [key, ranges] of outcome.files) {
      this.gitFiles.set(key, ranges);
    }
    if (this.currentScope !== 'git') {
      this.currentScope = 'git';
      await vscode.commands.executeCommand('setContext', CONTEXT_KEYS.scope, 'git');
    }
    for (const document of outcome.documents) {
      this.scanInto(document, true);
    }
    for (const key of previous) {
      if (this.gitFiles.has(key)) {
        continue;
      }
      const document = this.findOpenDocument(key);
      if (document && this.isVisible(document)) {
        this.scanInto(document, true);
      } else {
        this.entries.delete(key);
      }
    }
    this.emit();
  }
}
