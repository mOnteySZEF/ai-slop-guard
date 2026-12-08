/**
 * Entry point: wires the scan engine to VS Code – sidebar, status bar,
 * diagnostics, quick fixes, fix previews and commands.
 */
import * as vscode from 'vscode';
import { setTranslator } from './core';
import { COMMANDS, CONTEXT_KEYS, PREVIEW_SCHEME, VIEW_ID } from './services/config';
import { FixService } from './services/fixService';
import { ScanService, reportError, type ScanEntry, type ScanScope } from './services/scanService';
import { CODE_ACTION_SELECTOR, SlopCodeActionProvider } from './ui/codeActions';
import { DiagnosticsPublisher } from './ui/diagnostics';
import { IssuesTreeProvider, isIssueNode } from './ui/issuesTreeProvider';
import { PreviewContentProvider } from './ui/previewProvider';
import { StatusBarController } from './ui/statusBar';

/** Returned from `activate`; used by the integration tests. */
export interface SlopGuardApi {
  getResult(uri: vscode.Uri): ScanEntry | undefined;
  scanDocument(document: vscode.TextDocument): Promise<ScanEntry | undefined>;
  getScope(): ScanScope;
  /** Selection keys (`<uri>::<issueId>`) of the issues ticked in the sidebar. */
  getSelectedIssueIds(): string[];
}

type CommandId = (typeof COMMANDS)[keyof typeof COMMANDS];
type CommandHandler = (...args: unknown[]) => unknown;

interface IssueTarget {
  uri: string;
  issueId: string;
}

/** Tree inline actions pass the clicked node; code and the `openIssue` command pass `(uri, issueId)`. */
function issueTarget(args: readonly unknown[]): IssueTarget | undefined {
  const [first, second] = args;
  if (isIssueNode(first)) {
    return { uri: first.entry.uri.toString(), issueId: first.issue.id };
  }
  if (typeof first === 'string' && typeof second === 'string') {
    return { uri: first, issueId: second };
  }
  return undefined;
}

function registerCommands(log: vscode.LogOutputChannel, handlers: Readonly<Record<CommandId, CommandHandler>>): vscode.Disposable[] {
  return Object.entries(handlers).map(([id, handler]) =>
    vscode.commands.registerCommand(id, async (...args: unknown[]) => {
      try {
        await handler(...args);
      } catch (error) {
        reportError(log, `Command ${id}`, error, true);
      }
    }),
  );
}

function withIssue(action: (uri: string, issueId: string) => Promise<void>): CommandHandler {
  return (...args) => {
    const target = issueTarget(args);
    return target ? action(target.uri, target.issueId) : undefined;
  };
}

/** Creates the services and UI; everything is disposed through `context.subscriptions`. */
export function activate(context: vscode.ExtensionContext): SlopGuardApi {
  setTranslator((message, ...args) => vscode.l10n.t(message, ...args));
  const log = vscode.window.createOutputChannel('AI Slop Guard', { log: true });
  const scans = new ScanService(log);
  const preview = new PreviewContentProvider();
  const tree = new IssuesTreeProvider(scans, log);
  const fixes = new FixService(scans, tree, preview, log);

  context.subscriptions.push(
    { dispose: () => setTranslator(undefined) },
    log,
    scans,
    preview,
    tree,
    fixes,
    new DiagnosticsPublisher(scans, log),
    new StatusBarController(scans, log),
    vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, preview),
    vscode.languages.registerCodeActionsProvider(CODE_ACTION_SELECTOR, new SlopCodeActionProvider(scans, log), SlopCodeActionProvider.metadata),
    ...registerCommands(log, {
      [COMMANDS.scanCurrentFile]: () => scans.scanCurrentFile(),
      [COMMANDS.scanGitChanges]: () => scans.scanGitChanges(true),
      [COMMANDS.refresh]: () => scans.refresh(),
      [COMMANDS.safeAutoFix]: () => fixes.safeAutoFix(),
      [COMMANDS.fixAllInFile]: (resource) => fixes.fixAllInFile(resource instanceof vscode.Uri ? resource : undefined),
      [COMMANDS.selectAll]: () => tree.setAllSelected(true),
      [COMMANDS.deselectAll]: () => tree.setAllSelected(false),
      [COMMANDS.fixIssue]: withIssue((uri, issueId) => fixes.fixIssue(uri, issueId)),
      [COMMANDS.ignoreIssue]: withIssue((uri, issueId) => fixes.ignoreIssue(uri, issueId)),
      [COMMANDS.openIssue]: withIssue((uri, issueId) => fixes.openIssue(uri, issueId)),
      [COMMANDS.applyPreview]: () => fixes.applyPreview(),
      [COMMANDS.discardPreview]: () => fixes.discardPreview(),
      [COMMANDS.showScoreDetails]: async () => {
        await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
        await tree.revealTop();
      },
    }),
  );

  void vscode.commands.executeCommand('setContext', CONTEXT_KEYS.previewActive, false);
  scans.start();

  return {
    getResult: (uri) => scans.getEntry(uri),
    scanDocument: async (document) => scans.scanDocument(document),
    getScope: () => scans.scope,
    getSelectedIssueIds: () => tree.selectedKeys(),
  };
}

/** Nothing to do: every resource is released through `context.subscriptions`. */
export function deactivate(): void {}
