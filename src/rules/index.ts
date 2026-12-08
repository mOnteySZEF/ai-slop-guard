import type { Rule } from '../core/types';
import { aiArtifactCommentRule } from './aiArtifactComment';
import { commentedOutCodeRule } from './commentedOutCode';
import { debugStatementRule } from './debugStatement';
import { emptyCatchRule } from './emptyCatch';
import { obviousCommentRule } from './obviousComment';
import { unusedImportRule } from './unusedImport';
import { unusedVariableRule } from './unusedVariable';
import { vagueTodoRule } from './vagueTodo';

/** Every rule, in reporting order. */
export const ALL_RULES: readonly Rule[] = [
  aiArtifactCommentRule,
  obviousCommentRule,
  commentedOutCodeRule,
  debugStatementRule,
  emptyCatchRule,
  vagueTodoRule,
  unusedImportRule,
  unusedVariableRule,
];
