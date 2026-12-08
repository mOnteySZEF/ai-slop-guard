/**
 * Shared set-up for the VS Code-layer unit tests: a fresh vscode mock with one
 * workspace folder (`/w`), helpers to open documents and to wait for debounced work.
 *
 *   beforeEach(resetWorkspace);
 *   const document = openEditor('src/a.ts', 'console.log(1);\n');
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { MockTextDocument, mock, resetVscodeMock } from '../mocks/vscode';

/** Root of the single mock workspace folder. */
export const WORKSPACE = vscode.Uri.file('/w');

interface Manifest {
  contributes: { configuration: { properties: Record<string, { default?: unknown }> } };
}

/** The extension manifest, for its setting defaults, commands and menus. */
export const MANIFEST = JSON.parse(readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as Manifest;

/** Resets the mock and opens the `/w` workspace folder (trusted, default settings). */
export function resetWorkspace(): void {
  resetVscodeMock();
  mock.state.workspaceFolders = [{ uri: WORKSPACE as never, name: 'w', index: 0 }];
  for (const [key, schema] of Object.entries(MANIFEST.contributes.configuration.properties)) {
    mock.state.defaultConfig.set(key, schema.default);
  }
}

/** URI of a file in the workspace folder. */
export function fileUri(relativePath: string): vscode.Uri {
  return vscode.Uri.joinPath(WORKSPACE, relativePath);
}

/** Language id from the file extension, for the handful of languages the tests use. */
function languageOf(relativePath: string): string {
  const extension = relativePath.slice(relativePath.lastIndexOf('.') + 1);
  const ids: Record<string, string> = { ts: 'typescript', tsx: 'typescriptreact', js: 'javascript', py: 'python', html: 'html', md: 'markdown' };
  return ids[extension] ?? 'plaintext';
}

/** Opens a document without showing it. */
export function openDocument(relativePath: string, text: string, languageId = languageOf(relativePath)): MockTextDocument {
  return mock.openDocument(fileUri(relativePath) as never, text, languageId);
}

/** Opens a document and makes it the active editor. */
export function openEditor(relativePath: string, text: string, languageId = languageOf(relativePath)): MockTextDocument {
  const document = openDocument(relativePath, text, languageId);
  mock.showDocument(document);
  return document;
}

/** The mock document typed as the VS Code API object the extension receives. */
export function asDocument(document: MockTextDocument): vscode.TextDocument {
  return document as unknown as vscode.TextDocument;
}

/** Edits a document like a user would: replaces `search` (first occurrence) with `replacement`. */
export function typeInto(document: MockTextDocument, search: string, replacement: string): void {
  const offset = document.getText().indexOf(search);
  if (offset < 0) {
    throw new Error(`"${search}" not found`);
  }
  const range = new vscode.Range(document.positionAt(offset) as never, document.positionAt(offset + search.length) as never);
  mock.type(document, range as never, replacement);
}

/** Resolves after `ms` milliseconds (debounced scans use real timers). */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A log channel that records its lines in the mock. */
export function createLog(): vscode.LogOutputChannel {
  return vscode.window.createOutputChannel('AI Slop Guard (test)', { log: true });
}

/** Texts of the notifications shown so far. */
export function messages(): string[] {
  return mock.state.messages.map((message) => message.text);
}
