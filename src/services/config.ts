/**
 * Typed access to the `aiSlopGuard.*` settings plus the identifiers the
 * manifest (package.json) defines: command ids, context keys, the view id and
 * the preview URI scheme.
 */
import * as vscode from 'vscode';
import {
  DEFAULT_CONSOLE_METHODS,
  DEFAULT_TODO_REFERENCE_PATTERN,
  RULE_IDS,
  RULE_META,
  SUPPORTED_VSCODE_LANGUAGE_IDS,
  defaultOptions,
  type RuleId,
  type ScanOptions,
  type SeveritySetting,
} from '../core';

/** Prefix of every setting key. */
export const CONFIG_SECTION = 'aiSlopGuard';
/** The sidebar tree view. */
export const VIEW_ID = 'aiSlopGuard.issues';
/** URI scheme of the virtual "after" documents in fix previews. */
export const PREVIEW_SCHEME = 'ai-slop-guard-preview';
/** `Diagnostic.source` of everything this extension reports. */
export const DIAGNOSTIC_SOURCE = 'AI Slop Guard';

/** Every command contributed in package.json. */
export const COMMANDS = {
  scanCurrentFile: 'aiSlopGuard.scanCurrentFile',
  scanGitChanges: 'aiSlopGuard.scanGitChanges',
  safeAutoFix: 'aiSlopGuard.safeAutoFix',
  fixAllInFile: 'aiSlopGuard.fixAllInFile',
  refresh: 'aiSlopGuard.refresh',
  selectAll: 'aiSlopGuard.selectAll',
  deselectAll: 'aiSlopGuard.deselectAll',
  fixIssue: 'aiSlopGuard.fixIssue',
  ignoreIssue: 'aiSlopGuard.ignoreIssue',
  openIssue: 'aiSlopGuard.openIssue',
  applyPreview: 'aiSlopGuard.applyPreview',
  discardPreview: 'aiSlopGuard.discardPreview',
  showScoreDetails: 'aiSlopGuard.showScoreDetails',
} as const;

/** `when`-clause context keys used by the manifest. */
export const CONTEXT_KEYS = {
  hasSelection: 'aiSlopGuard.hasSelection',
  previewActive: 'aiSlopGuard.previewActive',
  scope: 'aiSlopGuard.scope',
} as const;

/** `aiSlopGuard.scanTrigger`: when documents are rescanned automatically. */
export type ScanTrigger = 'onType' | 'onSave' | 'manual';
/** `aiSlopGuard.git.scope`: report findings on changed lines only, or anywhere in changed files. */
export type GitScope = 'changedLines' | 'changedFiles';
/** `aiSlopGuard.fix.previewMode`: how fixes are confirmed before they are applied. */
export type PreviewMode = 'diff' | 'refactorPreview' | 'none';

/** `aiSlopGuard.git.*` settings. */
export interface GitConfig {
  scope: GitScope;
  baseRef: string;
  includeUntracked: boolean;
  /** Resolved git executable: own setting (trusted workspaces only), then `git.path`, then `git`. */
  gitPath: string;
}

/** `aiSlopGuard.fix.*` settings. */
export interface FixConfig {
  previewMode: PreviewMode;
  autoSelectSafe: boolean;
}

/** Snapshot of all extension settings, validated and defaulted. */
export interface SlopGuardConfig {
  enable: boolean;
  scanTrigger: ScanTrigger;
  debounceMs: number;
  languages: string[];
  exclude: string[];
  maxFileSizeKB: number;
  scanOptions: ScanOptions;
  diagnosticsEnabled: boolean;
  statusBarEnabled: boolean;
  git: GitConfig;
  fix: FixConfig;
}

const SEVERITY_SETTINGS: readonly SeveritySetting[] = ['off', 'hint', 'information', 'warning', 'error'];

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function stringArray(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) {
    return [...fallback];
  }
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function finiteNumber(value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function readSeverities(config: vscode.WorkspaceConfiguration): Partial<Record<RuleId, SeveritySetting>> {
  const severities: Partial<Record<RuleId, SeveritySetting>> = {};
  for (const id of RULE_IDS) {
    const meta = RULE_META[id];
    severities[id] = oneOf(config.get(`rules.${meta.settingKey}`), SEVERITY_SETTINGS, meta.defaultSeverity);
  }
  return severities;
}

/**
 * A setting that only user settings may define in Restricted Mode. Used for
 * regular expressions, which a repository could otherwise craft to make the
 * scanner backtrack catastrophically and freeze the extension host.
 */
function userControlled(config: vscode.WorkspaceConfiguration, key: string): unknown {
  return vscode.workspace.isTrusted ? config.get(key) : config.inspect(key)?.globalValue;
}

function stringSetting(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function readScanOptions(config: vscode.WorkspaceConfiguration): ScanOptions {
  const defaults = defaultOptions();
  return {
    severities: readSeverities(config),
    consoleMethods: stringArray(config.get('debug.consoleMethods'), DEFAULT_CONSOLE_METHODS),
    flagPrint: config.get<boolean>('debug.flagPrint', defaults.flagPrint),
    todoRequireReference: config.get<boolean>('todo.requireReference', defaults.todoRequireReference),
    todoReferencePattern: stringSetting(userControlled(config, 'todo.referencePattern'), DEFAULT_TODO_REFERENCE_PATTERN),
    customPhrases: stringArray(userControlled(config, 'comments.customPhrases'), defaults.customPhrases),
    checkDocComments: config.get<boolean>('comments.checkDocComments', defaults.checkDocComments),
    unusedIgnorePattern: stringSetting(userControlled(config, 'unused.ignorePattern'), defaults.unusedIgnorePattern),
  };
}

function builtInGitPath(): string | undefined {
  const value = vscode.workspace.getConfiguration('git').get<unknown>('path');
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim() ? first.trim() : undefined;
}

/**
 * A workspace could point `aiSlopGuard.git.gitPath` at an arbitrary
 * executable, so the setting is only honoured in trusted workspaces.
 */
function resolveGitPath(config: vscode.WorkspaceConfiguration): string {
  const own = stringSetting(config.get('git.gitPath'), '').trim();
  if (own && vscode.workspace.isTrusted) {
    return own;
  }
  return builtInGitPath() ?? 'git';
}

/** Reads and validates all settings (optionally for a specific resource). */
export function readConfig(resource?: vscode.Uri): SlopGuardConfig {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION, resource);
  return {
    enable: config.get<boolean>('enable', true),
    scanTrigger: oneOf<ScanTrigger>(config.get('scanTrigger'), ['onType', 'onSave', 'manual'], 'onType'),
    debounceMs: finiteNumber(config.get('debounceMs'), 400, 50, 5000),
    languages: stringArray(config.get('languages'), SUPPORTED_VSCODE_LANGUAGE_IDS),
    exclude: stringArray(config.get('exclude'), []),
    maxFileSizeKB: finiteNumber(config.get('maxFileSizeKB'), 512, 1),
    scanOptions: readScanOptions(config),
    diagnosticsEnabled: config.get<boolean>('diagnostics.enabled', true),
    statusBarEnabled: config.get<boolean>('statusBar.enabled', true),
    git: {
      scope: oneOf<GitScope>(config.get('git.scope'), ['changedLines', 'changedFiles'], 'changedLines'),
      baseRef: stringSetting(config.get('git.baseRef'), 'HEAD').trim() || 'HEAD',
      includeUntracked: config.get<boolean>('git.includeUntracked', true),
      gitPath: resolveGitPath(config),
    },
    fix: {
      previewMode: oneOf<PreviewMode>(config.get('fix.previewMode'), ['diff', 'refactorPreview', 'none'], 'diff'),
      autoSelectSafe: config.get<boolean>('fix.autoSelectSafe', true),
    },
  };
}
