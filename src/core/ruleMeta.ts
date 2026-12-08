import type { Category, RuleId, RuleMeta } from './types';

/** Static metadata for every rule – usable without loading rule logic (UI, docs, settings). */
export const RULE_META: Readonly<Record<RuleId, RuleMeta>> = {
  'ai-artifact-comment': {
    id: 'ai-artifact-comment',
    category: 'comments',
    defaultSeverity: 'warning',
    weight: 3,
    title: 'AI artifact comment',
    settingKey: 'aiArtifactComment',
  },
  'obvious-comment': {
    id: 'obvious-comment',
    category: 'comments',
    defaultSeverity: 'information',
    weight: 1,
    title: 'Obvious comment',
    settingKey: 'obviousComment',
  },
  'commented-out-code': {
    id: 'commented-out-code',
    category: 'deadCode',
    defaultSeverity: 'information',
    weight: 2,
    title: 'Commented-out code',
    settingKey: 'commentedOutCode',
  },
  'debug-statement': {
    id: 'debug-statement',
    category: 'debug',
    defaultSeverity: 'warning',
    weight: 2,
    title: 'Debug leftover',
    settingKey: 'debugStatement',
  },
  'empty-catch': {
    id: 'empty-catch',
    category: 'debug',
    defaultSeverity: 'warning',
    weight: 3,
    title: 'Empty catch block',
    settingKey: 'emptyCatch',
  },
  'vague-todo': {
    id: 'vague-todo',
    category: 'debug',
    defaultSeverity: 'information',
    weight: 1,
    title: 'TODO without context',
    settingKey: 'vagueTodo',
  },
  'unused-import': {
    id: 'unused-import',
    category: 'deadCode',
    defaultSeverity: 'information',
    weight: 1,
    title: 'Unused import',
    settingKey: 'unusedImport',
  },
  'unused-variable': {
    id: 'unused-variable',
    category: 'deadCode',
    defaultSeverity: 'information',
    weight: 1.5,
    title: 'Unused variable',
    settingKey: 'unusedVariable',
  },
};

export const RULE_IDS: readonly RuleId[] = Object.keys(RULE_META) as RuleId[];

export const CATEGORY_ORDER: readonly Category[] = ['comments', 'debug', 'deadCode'];

/** English category titles (the UI translates them). */
export const CATEGORY_TITLES: Readonly<Record<Category, string>> = {
  comments: 'Comments',
  debug: 'Debug Leftovers',
  deadCode: 'Dead Code',
};

export function isRuleId(value: string): value is RuleId {
  return Object.prototype.hasOwnProperty.call(RULE_META, value);
}
