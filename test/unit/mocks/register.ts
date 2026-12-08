/**
 * Mocha `require` hook: resolves `import * as vscode from 'vscode'` to the
 * in-memory mock in ./vscode.ts, so the extension's VS Code layer can be
 * unit-tested in plain Node. The real API is only available inside VS Code
 * (see test/integration).
 */
import Module from 'node:module';
import * as path from 'node:path';

type Resolver = (request: string, ...rest: unknown[]) => string;

const loader = Module as unknown as { _resolveFilename: Resolver };
const original = loader._resolveFilename;
const mockPath = path.join(__dirname, 'vscode.ts');

loader._resolveFilename = function resolveVscode(this: unknown, request: string, ...rest: unknown[]): string {
  return request === 'vscode' ? mockPath : original.call(this, request, ...rest);
};
