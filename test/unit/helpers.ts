/**
 * Shared helpers for rule unit tests.
 *
 *   const issues = run(myRule, code, 'typescript');
 *   const fixed = fixAll(code, issues);           // applies every fix (safe + review)
 */
import { defaultOptions } from '../../src/core/options';
import { applyEdits, planFixes } from '../../src/core/fixEngine';
import { scan } from '../../src/core/scanner';
import { SourceFile } from '../../src/core/source';
import type { Issue, Rule, ScanOptions } from '../../src/core/types';

/** Creates a SourceFile from a VS Code language id (e.g. 'typescriptreact'). */
export function sourceFile(code: string, vscodeLanguageId: string, fileName?: string): SourceFile {
  const file = SourceFile.fromVscodeLanguage(code, vscodeLanguageId, fileName);
  if (!file) {
    throw new Error(`Unsupported language id ${vscodeLanguageId}`);
  }
  return file;
}

/** Runs only `rule` (through the real scanner, so suppressions/severity apply) and returns its issues. */
export function run(rule: Rule, code: string, vscodeLanguageId: string, options: Partial<ScanOptions> = {}, fileName?: string): Issue[] {
  const file = sourceFile(code, vscodeLanguageId, fileName);
  return scan(file, { ...defaultOptions(), ...options }, [rule]).issues;
}

/** Applies the fixes of the given issues (optionally only `safe` ones) and returns the new text. */
export function fixAll(code: string, issues: readonly Issue[], onlySafe = false): string {
  const selected = issues.filter((i) => i.fix && (!onlySafe || i.fix.safety === 'safe'));
  return applyEdits(code, planFixes(selected, code.length).edits);
}

/** 1-based line numbers of the issues – convenient for assertions. */
export function lines(issues: readonly Issue[]): number[] {
  return issues.map((i) => i.range.start.line + 1);
}

/** Joins lines with `\n` – keeps multi-line fixtures readable. */
export function code(...rows: string[]): string {
  return rows.join('\n');
}
