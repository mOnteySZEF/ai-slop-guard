/**
 * Word-level usage index for "is this name referenced anywhere?" questions.
 *
 * The index is built once per file in linear time, so checking hundreds of
 * imports never rescans the text. It is deliberately conservative: string
 * contents count as usage (`__all__ = ["name"]`, `getattr(m, "name")`), and so
 * do doc comments (`{@link Name}`, `@see Name`) and Python `# type:` comments.
 */
import type { CommentInfo, SourceFile } from '../core/source';

/** Half-open offset range `[start, end)`. */
export interface Span {
  start: number;
  end: number;
}

/**
 * Characters that make up one word. Matches the word boundary used by
 * `SourceFile.wordOccurrences`, extended with combining marks and joiners so
 * that identifiers in scripts such as Devanagari stay a single word.
 */
export const WORD_CHAR_CLASS = '[\\p{L}\\p{N}\\p{M}_$\\u200c\\u200d]';

const WORD_RE = new RegExp(`${WORD_CHAR_CLASS}+`, 'gu');
const PYTHON_TYPE_COMMENT_RE = /^\s*type\s*:/;

function annotatesTypes(comment: CommentInfo): boolean {
  if (comment.isDoc) {
    return true;
  }
  return comment.language === 'python' && PYTHON_TYPE_COMMENT_RE.test(comment.content);
}

function addWords(target: Set<string>, text: string): void {
  for (const match of text.matchAll(WORD_RE)) {
    target.add(match[0]);
  }
}

/** Set of names that occur in a file outside a list of excluded spans. */
export class IdentifierUsage {
  private readonly words = new Set<string>();

  /**
   * @param excluded Sorted, non-overlapping spans whose words are ignored,
   *                 typically the import statements being analysed.
   */
  constructor(file: SourceFile, excluded: readonly Span[]) {
    this.indexCode(file.noComments, excluded);
    for (const comment of file.comments) {
      if (annotatesTypes(comment)) {
        addWords(this.words, file.text.slice(comment.contentStart, comment.contentEnd));
      }
    }
  }

  /** True when `name` occurs as a whole word in code, strings or type-bearing comments. */
  isUsed(name: string): boolean {
    return this.words.has(name);
  }

  private indexCode(code: string, excluded: readonly Span[]): void {
    let next = 0;
    for (const match of code.matchAll(WORD_RE)) {
      const offset = match.index;
      while (next < excluded.length && excluded[next].end <= offset) {
        next++;
      }
      if (next < excluded.length && excluded[next].start <= offset) {
        continue;
      }
      this.words.add(match[0]);
    }
  }
}
