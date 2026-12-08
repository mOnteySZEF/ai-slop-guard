/** Public surface of the VS Code–independent analysis engine. */
export * from './types';
export { SourceFile, type CommentInfo, type CommentGroup, type SourceFileOptions } from './source';
export { scan, scanText } from './scanner';
export { planFixes, applyEdits, fixText, type FixPlan, type SkippedFix, type SkipReason } from './fixEngine';
export { commentLineMovesDirective } from './fixes';
export { Suppressions } from './suppressions';
export { editMovesPragma } from './promotion';
export { computeScore, combineScores, gradeFor } from './score';
export { defaultOptions, effectiveSeverity, safeRegExp, DEFAULT_CONSOLE_METHODS, DEFAULT_TODO_REFERENCE_PATTERN } from './options';
export { RULE_META, RULE_IDS, CATEGORY_ORDER, CATEGORY_TITLES, isRuleId } from './ruleMeta';
export {
  resolveLanguage,
  vscodeLanguageIdFromFileName,
  SUPPORTED_VSCODE_LANGUAGE_IDS,
  makeLineComment,
  isCLike,
  isJsLike,
  isStyleSheet,
} from './languages';
export { setTranslator, t, formatMessage, type Translator } from './i18n';
