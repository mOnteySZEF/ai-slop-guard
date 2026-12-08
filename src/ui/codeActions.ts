/**
 * Quick fixes on AI Slop Guard diagnostics ("Fix: …", "Ignore … on this line")
 * and the `source.fixAll.aiSlopGuard` source action, which users can enable in
 * `editor.codeActionsOnSave`.
 */
import * as vscode from 'vscode';
import { SUPPORTED_VSCODE_LANGUAGE_IDS, planFixes, type Issue } from '../core';
import { COMMANDS } from '../services/config';
import { buildWorkspaceEdit, suppressionCandidate } from '../services/fixService';
import { isFresh, reportError, type ScanEntry, type ScanService } from '../services/scanService';
import { diagnosticMatchesIssue, diagnosticRuleId } from './diagnostics';
import { ruleTitle } from './labels';

/** `source.fixAll.aiSlopGuard` – the kind users list in `editor.codeActionsOnSave`. */
export const FIX_ALL_KIND = vscode.CodeActionKind.SourceFixAll.append('aiSlopGuard');

/** Every supported language, in any scheme (eligibility is checked per document). */
export const CODE_ACTION_SELECTOR: vscode.DocumentSelector = SUPPORTED_VSCODE_LANGUAGE_IDS.map((language) => ({ language }));

function wantsQuickFixes(only: vscode.CodeActionKind | undefined): boolean {
  return !only || only.intersects(vscode.CodeActionKind.QuickFix);
}

/**
 * The fix-all action is offered when asked for specifically or via "Source
 * Action…", but not for the generic `source.fixAll` request: users who run
 * ESLint's fix-all on save must opt in to removing slop on save explicitly.
 */
function wantsFixAll(only: vscode.CodeActionKind | undefined): boolean {
  if (!only) {
    return false;
  }
  return FIX_ALL_KIND.contains(only) || (only.contains(FIX_ALL_KIND) && !vscode.CodeActionKind.SourceFixAll.contains(only));
}

/** Offers fixes only for fresh scan results, so edits are never computed against outdated text. */
export class SlopCodeActionProvider implements vscode.CodeActionProvider {
  static readonly metadata: vscode.CodeActionProviderMetadata = {
    providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, FIX_ALL_KIND],
  };

  constructor(
    private readonly scans: ScanService,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  provideCodeActions(document: vscode.TextDocument, _range: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] {
    try {
      const actions: vscode.CodeAction[] = [];
      if (wantsQuickFixes(context.only)) {
        actions.push(...this.quickFixes(document, context.diagnostics));
      }
      const fixAll = wantsFixAll(context.only) ? this.fixAllAction(document) : undefined;
      if (fixAll) {
        actions.push(fixAll);
      }
      return actions;
    } catch (error) {
      reportError(this.log, 'Code actions', error);
      return [];
    }
  }

  private quickFixes(document: vscode.TextDocument, diagnostics: readonly vscode.Diagnostic[]): vscode.CodeAction[] {
    const ours = diagnostics.filter((diagnostic) => diagnosticRuleId(diagnostic) !== undefined);
    const entry = this.scans.getEntry(document.uri);
    if (ours.length === 0 || !entry || !isFresh(entry, document)) {
      return [];
    }
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of ours) {
      const issue = entry.result.issues.find((candidate) => diagnosticMatchesIssue(diagnostic, candidate));
      if (!issue) {
        continue;
      }
      for (const action of [this.fixAction(entry, issue, diagnostic), this.ignoreAction(entry, issue, diagnostic)]) {
        if (action) {
          actions.push(action);
        }
      }
    }
    return actions;
  }

  private fixAction(entry: ScanEntry, issue: Issue, diagnostic: vscode.Diagnostic): vscode.CodeAction | undefined {
    if (!issue.fix) {
      return undefined;
    }
    const plan = planFixes([issue], entry.file.text.length);
    if (plan.edits.length === 0) {
      return undefined;
    }
    const action = new vscode.CodeAction(vscode.l10n.t('Fix: {0}', issue.fix.title), vscode.CodeActionKind.QuickFix);
    action.edit = buildWorkspaceEdit(entry.uri, entry.file, plan.edits);
    action.diagnostics = [diagnostic];
    action.isPreferred = issue.fix.safety === 'safe';
    return action;
  }

  /**
   * Runs the ignore command instead of carrying an edit: verifying that the
   * comment would be recognised re-lexes the whole file, which is too costly
   * for every diagnostic of a request, so it only happens when chosen.
   */
  private ignoreAction(entry: ScanEntry, issue: Issue, diagnostic: vscode.Diagnostic): vscode.CodeAction | undefined {
    if (!suppressionCandidate(entry.file, issue)) {
      return undefined;
    }
    const title = vscode.l10n.t('Ignore "{0}" on this line', ruleTitle(issue.ruleId));
    const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
    action.command = { command: COMMANDS.ignoreIssue, title, arguments: [entry.uri.toString(), issue.id] };
    action.diagnostics = [diagnostic];
    return action;
  }

  private fixAllAction(document: vscode.TextDocument): vscode.CodeAction | undefined {
    const entry = this.scans.getFreshEntry(document);
    if (!entry) {
      return undefined;
    }
    const safe = entry.result.issues.filter((issue) => issue.fix?.safety === 'safe');
    const plan = planFixes(safe, entry.file.text.length);
    if (plan.edits.length === 0) {
      return undefined;
    }
    const action = new vscode.CodeAction(vscode.l10n.t('Fix all safe AI slop issues'), FIX_ALL_KIND);
    action.edit = buildWorkspaceEdit(entry.uri, entry.file, plan.edits);
    return action;
  }
}
