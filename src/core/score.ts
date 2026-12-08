import type { Category, Issue, Severity, SlopScore } from './types';
import type { SourceFile } from './source';

const SEVERITY_FACTOR: Readonly<Record<Severity, number>> = {
  error: 2,
  warning: 1.5,
  information: 1,
  hint: 0.5,
};

/** Small files are measured as if they had at least this many lines, so one leftover doesn't tank the score. */
const MIN_LINES = 50;
/** Weighted issues per 100 lines at which the score drops to ~37 (1/e). */
const DECAY = 20;

export function gradeFor(score: number): SlopScore['grade'] {
  if (score >= 90) {
    return 'A';
  }
  if (score >= 80) {
    return 'B';
  }
  if (score >= 70) {
    return 'C';
  }
  if (score >= 55) {
    return 'D';
  }
  if (score >= 40) {
    return 'E';
  }
  return 'F';
}

/**
 * Cleanliness score 0–100 (100 = no slop). Each issue contributes
 * `weight × severity factor`; the total is normalised per 100 non-blank lines
 * and mapped through an exponential decay so the score never goes negative.
 */
export function computeScore(file: SourceFile, issues: readonly Issue[]): SlopScore {
  let nonBlankLines = 0;
  for (let l = 0; l < file.lineCount; l++) {
    if (!file.isBlankLine(l)) {
      nonBlankLines++;
    }
  }
  const byCategory: Record<Category, number> = { comments: 0, debug: 0, deadCode: 0 };
  let weightedTotal = 0;
  for (const issue of issues) {
    byCategory[issue.category]++;
    weightedTotal += issue.weight * SEVERITY_FACTOR[issue.severity];
  }
  const density = (weightedTotal * 100) / Math.max(nonBlankLines, MIN_LINES);
  const score = Math.max(0, Math.min(100, Math.round(100 * Math.exp(-density / DECAY))));
  return {
    score,
    grade: gradeFor(score),
    issueCount: issues.length,
    weightedTotal: Math.round(weightedTotal * 100) / 100,
    nonBlankLines,
    byCategory,
  };
}

/** Combines per-file scores, weighting each file by its size. */
export function combineScores(scores: readonly SlopScore[]): SlopScore {
  const byCategory: Record<Category, number> = { comments: 0, debug: 0, deadCode: 0 };
  let lines = 0;
  let weighted = 0;
  let issueCount = 0;
  for (const s of scores) {
    lines += s.nonBlankLines;
    weighted += s.weightedTotal;
    issueCount += s.issueCount;
    byCategory.comments += s.byCategory.comments;
    byCategory.debug += s.byCategory.debug;
    byCategory.deadCode += s.byCategory.deadCode;
  }
  const density = (weighted * 100) / Math.max(lines, MIN_LINES);
  const score = Math.max(0, Math.min(100, Math.round(100 * Math.exp(-density / DECAY))));
  return { score, grade: gradeFor(score), issueCount, weightedTotal: Math.round(weighted * 100) / 100, nonBlankLines: lines, byCategory };
}
