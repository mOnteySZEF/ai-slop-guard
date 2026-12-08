/**
 * Applies fixes and suppressions: converts engine offset edits into
 * WorkspaceEdits, runs the preview flows (before/after diff, Refactor
 * Preview, or none) and keeps results fresh afterwards.
 */
import * as vscode from 'vscode';
import { SourceFile, Suppressions, commentLineMovesDirective, editMovesPragma, isJsLike, makeLineComment, planFixes, type FixPlan, type Issue, type OffsetEdit } from '../core';
import type { IssuesTreeProvider } from '../ui/issuesTreeProvider';
import { displayName, fileCountLabel, fixCountLabel, ruleTitle } from '../ui/labels';
import type { PendingPreview, PreviewContentProvider } from '../ui/previewProvider';
import { CONTEXT_KEYS, PREVIEW_SCHEME } from './config';
import { isFresh, safeHandler, type ScanEntry, type ScanService } from './scanService';

interface FixBatch {
  document: vscode.TextDocument;
  entry: ScanEntry;
  plan: FixPlan;
}

interface IssueLookup {
  document: vscode.TextDocument;
  entry: ScanEntry;
  issue: Issue;
}

function toPosition(file: SourceFile, offset: number): vscode.Position {
  const { line, character } = file.positionAt(offset);
  return new vscode.Position(line, character);
}

/**
 * Adds one replace / insert / delete per offset edit to `target`. Offsets are
 * resolved against `file`, which must match the document's current text.
 */
export function buildWorkspaceEdit(
  uri: vscode.Uri,
  file: SourceFile,
  edits: readonly OffsetEdit[],
  target = new vscode.WorkspaceEdit(),
  metadata?: (edit: OffsetEdit) => vscode.WorkspaceEditEntryMetadata | undefined,
): vscode.WorkspaceEdit {
  for (const edit of edits) {
    const range = new vscode.Range(toPosition(file, edit.start), toPosition(file, edit.end));
    const entryMetadata = metadata?.(edit);
    if (edit.newText === '') {
      target.delete(uri, range, entryMetadata);
    } else if (edit.start === edit.end) {
      target.insert(uri, range.start, edit.newText, entryMetadata);
    } else {
      target.replace(uri, range, edit.newText, entryMetadata);
    }
  }
  return target;
}

const SUPPRESSION_DIRECTIVE = 'slop-guard-ignore-next-line';

/**
 * The `slop-guard-ignore-next-line <rule>` comment for an issue. Its syntax
 * follows the language where the comment line goes, which differs from the
 * issue's language for e.g. `<script>console.log(1)</script>` in HTML.
 */
export function suppressionComment(file: SourceFile, issue: Issue): string {
  const language = file.languageAt(file.lineStart(issue.range.start.line));
  return makeLineComment(language, `${SUPPRESSION_DIRECTIVE} ${issue.ruleId}`);
}

function startsInsideToken(file: SourceFile, offset: number): boolean {
  const token = file.stringAt(offset) ?? file.commentAt(offset);
  return token !== undefined && token.start < offset;
}

/** True when the line's code ends with `\`: a Python line continuation, or a string that goes on in the next line. */
function endsWithBackslash(file: SourceFile, line: number): boolean {
  return file.noCommentsLineText(line).trimEnd().endsWith('\\');
}

function continuesPreviousLine(file: SourceFile, line: number): boolean {
  return line > 0 && endsWithBackslash(file, line - 1);
}

/** HTML elements whose content keeps line breaks (`pre`) or is plain text (`textarea`, `title`). */
const VERBATIM_HTML_TAG = /<(\/?)(pre|textarea|title|listing|xmp|plaintext)\b/gi;

/** True when `offset` is inside one of the {@link VERBATIM_HTML_TAG} elements of an HTML region. */
function insideVerbatimHtml(file: SourceFile, offset: number): boolean {
  if (file.languageAt(offset) !== 'html') {
    return false;
  }
  const open = new Set<string>();
  for (const match of file.codeOnly.slice(0, offset).matchAll(VERBATIM_HTML_TAG)) {
    if (file.languageAt(match.index) !== 'html') {
      continue;
    }
    const tag = match[2].toLowerCase();
    if (match[1]) {
      open.delete(tag);
    } else {
      open.add(tag);
    }
  }
  return open.size > 0;
}

/**
 * True when `offset` in an HTML region is inside a tag (`<div class="a"|`),
 * where a browser reads `<!-- … -->` as attributes although the engine's
 * lexer sees a comment there.
 */
function insideHtmlTag(file: SourceFile, offset: number): boolean {
  const region = file.regionAt(offset);
  if (region?.language !== 'html') {
    return false;
  }
  const text = file.codeOnly;
  let inTag = false;
  let quote: string | undefined;
  for (let i = region.start; i < offset; i++) {
    const ch = text[i];
    if (quote !== undefined) {
      quote = ch === quote ? undefined : quote;
    } else if (inTag) {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        inTag = false;
      }
    } else if (ch === '<' && /[A-Za-z/!?]/.test(text[i + 1] ?? '')) {
      inTag = true;
    }
  }
  return inTag;
}

/**
 * A Java `\u` escape (not itself escaped by a `\`) of a character that opens
 * or closes a string, a character literal or a comment: `"`, `'`, `\`, `/`,
 * `*`, LF or CR. javac translates escapes before it reads strings and
 * comments, so `"` opens a string and `\u000a` ends a `//` comment there.
 */
const JAVA_LEXICAL_ESCAPE_RE = /(?<!\\)(?:\\\\)*\\u+00(?:22|27|5[Cc]|2[AaFf]|0[AaDd])/;

/**
 * True when a `}` in code is followed (past white space and comments) by a
 * `/` that could start a regex literal, in `[from, to)`: one that does not
 * start a comment and has another `/` after it on its line (a regex never
 * spans lines). After a block such a `/` starts a regex, after an object
 * literal it divides, and the lexer may guess wrong
 * (`if (s) {} /`/.test(s) && log(`a`): a backtick it reads as code opens a
 * template literal, and the end of the line is not where it seems). `}/>` in
 * a file that may contain JSX closes a tag (`<input value={x}/>`). Only text
 * the lexer has read right so far is relied on: the first `}` of the kind is
 * before any misreading it starts, and the rest of its line is raw text.
 */
function slashAfterBrace(file: SourceFile, from: number, to: number): boolean {
  const code = file.codeOnly;
  const text = file.noComments;
  const jsx = file.jsx || file.language === 'javascript';
  for (let brace = code.indexOf('}', from); brace >= 0 && brace < to; brace = code.indexOf('}', brace + 1)) {
    let next = brace + 1;
    while (next < to && /\s/.test(text[next])) {
      next++;
    }
    if (next >= to || text[next] !== '/' || (jsx && text[next + 1] === '>')) {
      continue;
    }
    // Each search stops at the next `/`, at the latest the one of the next `}` `/`, so they add up to one pass.
    const closing = file.text.indexOf('/', next + 1);
    if (closing >= 0 && closing < file.lineEnd(file.lineAt(next))) {
      return true;
    }
  }
  return false;
}

/**
 * True where the engine's lexer may read the text before `end` differently
 * from the language, so re-lexing cannot prove that a comment added at `end`
 * is one. Checked on the text itself, so it holds whatever the lexer reads: a
 * `/` after a `}` in JavaScript that could start a regex ({@link slashAfterBrace}), a Java
 * `\u` escape of a quote, `\`, `/`, `*` or line break ({@link JAVA_LEXICAL_ESCAPE_RE}),
 * or a `<![CDATA[` without its `]]>` in HTML, which in SVG and MathML runs to
 * the `]]>` and not to the next `>`.
 */
function lexerMayMisread(file: SourceFile, end: number): boolean {
  if (file.language === 'java') {
    return JAVA_LEXICAL_ESCAPE_RE.test(file.text.slice(0, end));
  }
  if (file.language === 'html') {
    const before = file.text.slice(0, end);
    const cdata = before.lastIndexOf('<![CDATA[');
    if (cdata >= 0 && !before.includes(']]>', cdata)) {
      return true;
    }
  }
  return isJsLike(file.languageAt(end)) && slashAfterBrace(file, file.regionAt(end)?.start ?? 0, end);
}

/** `file` re-lexed with `edit` applied. */
function relexedWith(file: SourceFile, edit: OffsetEdit): SourceFile {
  const text = file.text.slice(0, edit.start) + edit.newText + file.text.slice(edit.end);
  return new SourceFile(text, file.language, { jsx: file.jsx, fileName: file.fileName });
}

/**
 * True when the engine lexes the suppression inserted by `edit` as a comment
 * on its own line – i.e. it will be honoured. Text that ends up in JSX
 * children instead (where React would render it) fails this check.
 */
function isRecognisedSuppression(file: SourceFile, edit: OffsetEdit, line: number): boolean {
  const comment = relexedWith(file, edit).commentAt(edit.start + edit.newText.indexOf(SUPPRESSION_DIRECTIVE));
  return comment !== undefined && comment.startLine === line && comment.endLine === line;
}

/**
 * The `slop-guard-ignore-line <rule>` comment to add at the end of the issue's
 * first line where a comment line above it cannot go, or `undefined` where
 * that advice, followed literally, is not verified to work. Its syntax follows
 * the language at the end of the line (HTML after a `</script>`). Re-lexing
 * the text with `" " + comment` appended must find a comment of its own, on
 * that line only, that silences the issue: at the end of a line inside a
 * string, template literal or JSX text the text would change the program, and
 * inside an existing comment it would not start a directive. A `\`
 * continuation must stay last on its line, and in HTML the comment must not
 * go inside a tag (where a browser reads it as attributes) or a `<pre>` (where
 * the space before it renders). Nor is it given where the lexer may misread
 * the text before it ({@link lexerMayMisread}), which re-lexing cannot catch.
 * Costs a pass over the whole text, so call it only when the advice is shown.
 */
export function lineSuppressionComment(file: SourceFile, issue: Issue): string | undefined {
  const line = issue.range.start.line;
  const end = file.lineEnd(line);
  if (endsWithBackslash(file, line) || insideHtmlTag(file, end) || insideVerbatimHtml(file, end) || lexerMayMisread(file, end)) {
    return undefined;
  }
  const comment = makeLineComment(file.languageAt(end), `slop-guard-ignore-line ${issue.ruleId}`);
  const edited = relexedWith(file, { start: end, end, newText: ` ${comment}` });
  const start = end + 1;
  const lexed = edited.commentAt(start);
  const ownComment =
    lexed !== undefined && lexed.start === start && lexed.end === start + comment.length && lexed.startLine === line && lexed.endLine === line;
  return ownComment && new Suppressions(edited).isSuppressed(issue.ruleId, line) ? comment : undefined;
}

/**
 * The suppression insertion for an issue, after the cheap checks only: the
 * comment goes on its own line above the issue's first line, with the same
 * indentation. Returns `undefined` where a new line could change the program
 * or page – inside a multi-line string or comment, after a `\` line
 * continuation, on JSX lines where a `//` comment would render as text,
 * inside `<pre>` / `<textarea>`, and right below a next-line directive of
 * another tool (`// eslint-disable-next-line`), which would then apply to the
 * new comment instead. Use {@link suppressionEdit} before applying it.
 */
export function suppressionCandidate(file: SourceFile, issue: Issue): OffsetEdit | undefined {
  const line = issue.range.start.line;
  const lineStart = file.lineStart(line);
  if (startsInsideToken(file, lineStart) || continuesPreviousLine(file, line) || insideVerbatimHtml(file, lineStart)) {
    return undefined;
  }
  const indent = file.indentOf(line);
  const code = file.lineText(line).trimStart();
  let comment = suppressionComment(file, issue);
  if (file.jsx) {
    if (code.startsWith('{/*')) {
      comment = `{/* ${SUPPRESSION_DIRECTIVE} ${issue.ruleId} */}`;
    } else if (code.startsWith('<') || code.startsWith('{')) {
      return undefined;
    }
  }
  if (commentLineMovesDirective(file, line, comment.startsWith('//'))) {
    return undefined;
  }
  const edit = { start: lineStart, end: lineStart, newText: `${indent}${comment}${file.eol}` };
  return editMovesPragma(file, edit) ? undefined : edit;
}

/**
 * The edit that inserts a `slop-guard-ignore-next-line` comment for `issue`:
 * {@link suppressionCandidate}, verified by re-lexing the file (so it costs a
 * pass over the whole text) – `undefined` where the comment would not be
 * recognised, e.g. inside JSX children of a `.js` file.
 */
export function suppressionEdit(file: SourceFile, issue: Issue): OffsetEdit | undefined {
  const edit = suppressionCandidate(file, issue);
  return edit && isRecognisedSuppression(file, edit, issue.range.start.line) ? edit : undefined;
}

function editKey(edit: OffsetEdit): string {
  return `${edit.start}:${edit.end}:${edit.newText}`;
}

/** Refactor Preview metadata: every edit is labelled with the rule and message of the issue it fixes. */
function confirmationMetadata(plan: FixPlan): (edit: OffsetEdit) => vscode.WorkspaceEditEntryMetadata {
  const owners = new Map<string, Issue>();
  for (const issue of plan.applied) {
    for (const edit of issue.fix?.edits ?? []) {
      if (!owners.has(editKey(edit))) {
        owners.set(editKey(edit), issue);
      }
    }
  }
  return (edit) => {
    const owner = owners.get(editKey(edit));
    return {
      needsConfirmation: true,
      label: owner ? ruleTitle(owner.ruleId) : vscode.l10n.t('AI Slop Guard fix'),
      description: owner?.message,
    };
  };
}

function conflictCount(plan: FixPlan): number {
  return plan.skipped.filter((skip) => skip.reason === 'conflict').length;
}

function isPreviewTab(tab: vscode.Tab, previewUri: vscode.Uri): boolean {
  return tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === previewUri.toString();
}

function previewTabs(previewUri: vscode.Uri): vscode.Tab[] {
  return vscode.window.tabGroups.all.flatMap((group) => group.tabs.filter((tab) => isPreviewTab(tab, previewUri)));
}

/** Diff tabs of previews from an earlier session, which VS Code restores after a reload without their pending fixes. */
function orphanedPreviewTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.filter((tab) => tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.scheme === PREVIEW_SCHEME),
  );
}

function showSummary(appliedCount: number, skippedCount: number, uris: readonly vscode.Uri[]): void {
  let message: string;
  if (skippedCount > 0) {
    message = vscode.l10n.t('{0} fixes applied, {1} skipped because they overlap other changes – run the fix again.', appliedCount, skippedCount);
  } else if (uris.length === 1) {
    message = vscode.l10n.t('Applied {0} to {1}.', fixCountLabel(appliedCount), displayName(uris[0]));
  } else {
    message = vscode.l10n.t('Applied {0} in {1}.', fixCountLabel(appliedCount), fileCountLabel(uris.length));
  }
  void vscode.window.showInformationMessage(message);
}

function showCouldNotApply(): void {
  void vscode.window.showWarningMessage(vscode.l10n.t('The fixes could not be applied because a file changed in the meantime. Run the fix again.'));
}

/** Implements the fix, ignore and preview commands. */
export class FixService implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly scans: ScanService,
    private readonly tree: IssuesTreeProvider,
    private readonly preview: PreviewContentProvider,
    private readonly log: vscode.LogOutputChannel,
  ) {
    this.disposables.push(
      vscode.window.tabGroups.onDidChangeTabs(safeHandler(log, 'preview tab change', (event: vscode.TabChangeEvent) => this.onTabsChanged(event))),
    );
    const orphaned = orphanedPreviewTabs();
    if (orphaned.length > 0) {
      safeHandler(log, 'closing restored previews', () => vscode.window.tabGroups.close(orphaned, true))();
    }
  }

  /** Command: fix the issues ticked in the sidebar, after a preview. */
  async safeAutoFix(): Promise<void> {
    const selection = this.tree.selectedInScope();
    if (selection.length === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Tick the issues you want to fix in the AI Slop Guard view, then run Safe Auto-Fix again.'),
      );
      return;
    }
    // Open every document first: planning must not be interleaved with awaits,
    // or a file edited meanwhile would receive edits computed for its old text.
    const documents = await Promise.all(selection.map(({ uri }) => vscode.workspace.openTextDocument(uri)));
    const batches = selection
      .map(({ issueIds }, index) => this.planBatch(documents[index], (issue) => issueIds.has(issue.id)))
      .filter((batch): batch is FixBatch => batch !== undefined);
    await this.applyWithPreview(batches);
  }

  /** Command: apply every `safe` fix in the given (or active) document, after a preview. */
  async fixAllInFile(uri: vscode.Uri | undefined): Promise<void> {
    const target = uri ?? this.scans.activeUri;
    if (!target) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a file to scan it with AI Slop Guard.'));
      return;
    }
    const batch = await this.prepareBatch(target, (issue) => issue.fix?.safety === 'safe');
    if (!batch) {
      return;
    }
    if (batch.plan.applied.length === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t('No safe fixes available in {0}.', displayName(target)));
      return;
    }
    await this.applyWithPreview([batch]);
  }

  /** Command: apply a single issue's fix immediately. */
  async fixIssue(uri: string, issueId: string): Promise<void> {
    const found = await this.findIssue(uri, issueId);
    if (!found) {
      return;
    }
    const { document, entry, issue } = found;
    if (!issue.fix) {
      void vscode.window.showInformationMessage(vscode.l10n.t('"{0}" has no automatic fix.', ruleTitle(issue.ruleId)));
      return;
    }
    const plan = planFixes([issue], entry.file.text.length);
    if (plan.edits.length === 0) {
      void vscode.window.showWarningMessage(vscode.l10n.t('This fix cannot be applied to the current text.'));
      return;
    }
    const applied = await vscode.workspace.applyEdit(buildWorkspaceEdit(document.uri, entry.file, plan.edits));
    await this.scans.rescan([document.uri]);
    if (!applied) {
      showCouldNotApply();
    }
  }

  /** Command: add a `slop-guard-ignore-next-line` comment above the issue. */
  async ignoreIssue(uri: string, issueId: string): Promise<void> {
    const found = await this.findIssue(uri, issueId);
    if (!found) {
      return;
    }
    const { document, entry, issue } = found;
    const edit = suppressionEdit(entry.file, issue);
    if (!edit) {
      const line = issue.range.start.line;
      const comment = suppressionComment(entry.file, issue);
      // The end of the line is only suggested where that advice, followed literally, is verified to work.
      const sameLine = commentLineMovesDirective(entry.file, line, comment.startsWith('//')) ? lineSuppressionComment(entry.file, issue) : undefined;
      void vscode.window.showWarningMessage(
        sameLine !== undefined
          ? vscode.l10n.t(
              'A comment line above line {0} would take the place of the line that the next-line directive of another tool applies to. Add "{1}" at the end of the line instead.',
              line + 1,
              sameLine,
            )
          : vscode.l10n.t('A suppression comment cannot be inserted safely above line {0}. Add "{1}" manually.', line + 1, comment),
      );
      return;
    }
    const applied = await vscode.workspace.applyEdit(buildWorkspaceEdit(document.uri, entry.file, [edit]));
    await this.scans.rescan([document.uri]);
    if (!applied) {
      showCouldNotApply();
    }
  }

  /** Command: reveal an issue in its editor (rescanning first when the file changed since the scan). */
  async openIssue(uri: string, issueId: string): Promise<void> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
    const issue = this.scans.getFreshEntry(document)?.result.issues.find((candidate) => candidate.id === issueId);
    const start = issue ? new vscode.Position(issue.range.start.line, issue.range.start.character) : undefined;
    const end = issue ? new vscode.Position(issue.range.end.line, issue.range.end.character) : undefined;
    await vscode.window.showTextDocument(document, {
      preview: true,
      selection: start && end ? new vscode.Selection(start, end) : undefined,
    });
  }

  /** Command / prompt button: apply the pending diff preview. A `token` restricts this to one specific preview. */
  async applyPreview(token?: string): Promise<void> {
    const pending = this.preview.current;
    if (!pending || (token !== undefined && token !== pending.token)) {
      if (token === undefined) {
        void vscode.window.showInformationMessage(vscode.l10n.t('There is no AI Slop Guard preview to apply.'));
      }
      return;
    }
    const document = await vscode.workspace.openTextDocument(pending.uri);
    await this.closePreview();
    if (document.version !== pending.version || document.getText() !== pending.file.text) {
      await this.scans.rescan([pending.uri]);
      void vscode.window.showWarningMessage(
        vscode.l10n.t('{0} changed after the preview was created. Run the fix again.', displayName(pending.uri)),
      );
      return;
    }
    const applied = await vscode.workspace.applyEdit(buildWorkspaceEdit(pending.uri, pending.file, pending.edits));
    await this.scans.rescan([pending.uri]);
    if (applied) {
      showSummary(pending.issueIds.length, pending.skippedCount, [pending.uri]);
    } else {
      showCouldNotApply();
    }
  }

  /** Command / prompt button: close the pending diff preview without applying it. */
  async discardPreview(token?: string): Promise<void> {
    const pending = this.preview.current;
    if (pending && (token === undefined || token === pending.token)) {
      await this.closePreview();
    }
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  // ------------------------------------------------------------------ internals

  /** Looks an issue up in a fresh scan; ids are stable, so this survives edits elsewhere in the file. */
  private async findIssue(uri: string, issueId: string): Promise<IssueLookup | undefined> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
    const entry = this.scans.getFreshEntry(document);
    const issue = entry?.result.issues.find((candidate) => candidate.id === issueId);
    if (!entry || !issue) {
      void vscode.window.showInformationMessage(vscode.l10n.t('This issue no longer exists – the file has been rescanned.'));
      return undefined;
    }
    return { document, entry, issue };
  }

  /** Opens the document and plans the fixes of the matching issues against a fresh scan of it. */
  private async prepareBatch(uri: vscode.Uri, include: (issue: Issue) => boolean): Promise<FixBatch | undefined> {
    return this.planBatch(await vscode.workspace.openTextDocument(uri), include);
  }

  /** Plans the fixes of the matching issues against a fresh scan of the document. */
  private planBatch(document: vscode.TextDocument, include: (issue: Issue) => boolean): FixBatch | undefined {
    const entry = this.scans.getFreshEntry(document);
    if (!entry) {
      const reason = this.scans.ineligibilityMessage(document);
      if (reason) {
        void vscode.window.showInformationMessage(reason);
      }
      return undefined;
    }
    const issues = entry.result.issues.filter((issue) => issue.fix !== undefined && include(issue));
    return { document, entry, plan: planFixes(issues, entry.file.text.length) };
  }

  private async applyWithPreview(batches: readonly FixBatch[]): Promise<void> {
    const actionable = batches.filter((batch) => batch.plan.edits.length > 0);
    if (actionable.length === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Nothing to fix: none of the selected issues has an applicable fix.'));
      return;
    }
    const mode = this.scans.config.fix.previewMode;
    if (mode === 'none') {
      await this.applyBatches(actionable, false);
    } else if (mode === 'diff' && actionable.length === 1) {
      await this.openDiffPreview(actionable[0]);
    } else {
      await this.applyBatches(actionable, true);
    }
  }

  /** Applies all batches as one WorkspaceEdit; with `confirm`, through VS Code's Refactor Preview. */
  private async applyBatches(batches: readonly FixBatch[], confirm: boolean): Promise<void> {
    if (batches.some(({ document, entry }) => !isFresh(entry, document))) {
      await this.scans.rescan(batches.map((batch) => batch.document.uri));
      showCouldNotApply();
      return;
    }
    const edit = new vscode.WorkspaceEdit();
    for (const { document, entry, plan } of batches) {
      buildWorkspaceEdit(document.uri, entry.file, plan.edits, edit, confirm ? confirmationMetadata(plan) : undefined);
    }
    const applied = confirm ? await vscode.workspace.applyEdit(edit, { isRefactoring: true }) : await vscode.workspace.applyEdit(edit);
    const uris = batches.map((batch) => batch.document.uri);
    await this.scans.rescan(uris);
    if (applied) {
      const appliedCount = batches.reduce((sum, batch) => sum + batch.plan.applied.length, 0);
      const skippedCount = batches.reduce((sum, batch) => sum + conflictCount(batch.plan), 0);
      showSummary(appliedCount, skippedCount, uris);
    } else if (!confirm) {
      showCouldNotApply();
    }
  }

  private async openDiffPreview(batch: FixBatch): Promise<void> {
    await this.closePreview();
    const pending = this.preview.open({
      uri: batch.document.uri,
      version: batch.entry.version,
      file: batch.entry.file,
      edits: batch.plan.edits,
      issueIds: batch.plan.applied.map((issue) => issue.id),
      skippedCount: conflictCount(batch.plan),
    });
    const name = displayName(pending.uri);
    const title = vscode.l10n.t('{0}: AI Slop Guard fixes (before ↔ after)', name);
    await vscode.commands.executeCommand('vscode.diff', pending.uri, pending.previewUri, title, { preview: true });
    await vscode.commands.executeCommand('setContext', CONTEXT_KEYS.previewActive, true);
    this.promptForPreview(pending, name);
  }

  /** Non-modal so the diff stays usable; the editor title buttons do the same as these. */
  private promptForPreview(pending: PendingPreview, name: string): void {
    const apply = vscode.l10n.t('Apply');
    const discard = vscode.l10n.t('Discard');
    const question = vscode.l10n.t('Apply {0} to {1}?', fixCountLabel(pending.issueIds.length), name);
    void vscode.window.showInformationMessage(question, apply, discard).then(
      safeHandler(this.log, 'preview prompt', (choice: string | undefined) => {
        if (choice === apply) {
          return this.applyPreview(pending.token);
        }
        return choice === discard ? this.discardPreview(pending.token) : undefined;
      }),
    );
  }

  private async closePreview(): Promise<void> {
    const pending = this.preview.current;
    if (!pending) {
      return;
    }
    this.preview.clear();
    await vscode.commands.executeCommand('setContext', CONTEXT_KEYS.previewActive, false);
    const tabs = previewTabs(pending.previewUri);
    if (tabs.length > 0) {
      await vscode.window.tabGroups.close(tabs, true);
    }
  }

  /** Closing the diff tab by hand discards the preview. */
  private async onTabsChanged(event: vscode.TabChangeEvent): Promise<void> {
    const pending = this.preview.current;
    const closedPreview = pending !== undefined && event.closed.some((tab) => isPreviewTab(tab, pending.previewUri));
    if (!pending || !closedPreview || previewTabs(pending.previewUri).length > 0) {
      return;
    }
    this.preview.clear();
    await vscode.commands.executeCommand('setContext', CONTEXT_KEYS.previewActive, false);
  }
}
