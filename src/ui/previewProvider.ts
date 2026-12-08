/**
 * Virtual documents (`ai-slop-guard-preview:` scheme) holding the proposed
 * text of a fix preview, shown on the right side of a before/after diff.
 */
import * as vscode from 'vscode';
import { applyEdits, type OffsetEdit, type SourceFile } from '../core';
import { PREVIEW_SCHEME } from '../services/config';

/** Fixes proposed for one document, waiting for the user to apply or discard them. */
export interface PendingPreview {
  /** Unique per preview; stale "Apply" buttons of older previews carry a different token. */
  readonly token: string;
  readonly previewUri: vscode.Uri;
  readonly uri: vscode.Uri;
  /** Document version the edits were planned against. */
  readonly version: number;
  /** The scanned original; its text must still match the document when applying. */
  readonly file: SourceFile;
  readonly edits: readonly OffsetEdit[];
  readonly issueIds: readonly string[];
  readonly skippedCount: number;
  readonly proposedText: string;
}

/** What a caller supplies to open a preview; the provider adds token, URI and proposed text. */
export type PreviewRequest = Omit<PendingPreview, 'token' | 'previewUri' | 'proposedText'>;

/** Holds at most one pending preview at a time. */
export class PreviewContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
  private pending: PendingPreview | undefined;
  private counter = 0;

  readonly onDidChange = this.changeEmitter.event;

  get current(): PendingPreview | undefined {
    return this.pending;
  }

  /** Registers a new preview, replacing any previous one. The preview URI keeps the original path so the diff gets the right language mode. */
  open(request: PreviewRequest): PendingPreview {
    const token = `${Date.now().toString(36)}-${++this.counter}`;
    const previewUri = vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: request.uri.path, query: token });
    this.pending = { ...request, token, previewUri, proposedText: applyEdits(request.file.text, request.edits) };
    this.changeEmitter.fire(previewUri);
    return this.pending;
  }

  clear(): void {
    this.pending = undefined;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const pending = this.pending;
    return pending && uri.toString() === pending.previewUri.toString() ? pending.proposedText : '';
  }

  dispose(): void {
    this.pending = undefined;
    this.changeEmitter.dispose();
  }
}
