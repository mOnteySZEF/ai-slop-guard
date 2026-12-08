import type { CanonicalLanguage } from './types';

export interface LanguageInfo {
  language: CanonicalLanguage;
  /** JSX/TSX syntax is allowed in the file. */
  jsx: boolean;
}

const BY_VSCODE_ID: Readonly<Record<string, LanguageInfo>> = {
  typescript: { language: 'typescript', jsx: false },
  typescriptreact: { language: 'typescript', jsx: true },
  javascript: { language: 'javascript', jsx: false },
  javascriptreact: { language: 'javascript', jsx: true },
  python: { language: 'python', jsx: false },
  csharp: { language: 'csharp', jsx: false },
  java: { language: 'java', jsx: false },
  lua: { language: 'lua', jsx: false },
  html: { language: 'html', jsx: false },
  css: { language: 'css', jsx: false },
  scss: { language: 'scss', jsx: false },
  less: { language: 'less', jsx: false },
};

const BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascriptreact',
  py: 'python',
  pyw: 'python',
  pyi: 'python',
  cs: 'csharp',
  csx: 'csharp',
  java: 'java',
  lua: 'lua',
  luau: 'lua',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
};

/** All VS Code language ids the extension supports. */
export const SUPPORTED_VSCODE_LANGUAGE_IDS: readonly string[] = Object.keys(BY_VSCODE_ID);

/** Maps a VS Code language id (e.g. `typescriptreact`) to the engine language. */
export function resolveLanguage(vscodeLanguageId: string): LanguageInfo | undefined {
  return Object.prototype.hasOwnProperty.call(BY_VSCODE_ID, vscodeLanguageId) ? BY_VSCODE_ID[vscodeLanguageId] : undefined;
}

/** Guesses the VS Code language id from a file name (used by the CLI and git scans). */
export function vscodeLanguageIdFromFileName(fileName: string): string | undefined {
  const match = /\.([A-Za-z0-9]+)$/.exec(fileName);
  const ext = match?.[1].toLowerCase();
  return ext !== undefined && Object.prototype.hasOwnProperty.call(BY_EXTENSION, ext) ? BY_EXTENSION[ext] : undefined;
}

export function isCLike(language: CanonicalLanguage): boolean {
  return language === 'typescript' || language === 'javascript' || language === 'csharp' || language === 'java';
}

export function isJsLike(language: CanonicalLanguage): boolean {
  return language === 'typescript' || language === 'javascript';
}

export function isStyleSheet(language: CanonicalLanguage): boolean {
  return language === 'css' || language === 'scss' || language === 'less';
}

/**
 * Wraps text in a single-line comment for the given language,
 * e.g. for inserting `slop-guard-ignore-next-line` suppressions.
 */
export function makeLineComment(language: CanonicalLanguage, text: string): string {
  switch (language) {
    case 'python':
      return `# ${text}`;
    case 'lua':
      return `-- ${text}`;
    case 'html':
      return `<!-- ${text} -->`;
    case 'css':
      return `/* ${text} */`;
    default:
      return `// ${text}`;
  }
}
