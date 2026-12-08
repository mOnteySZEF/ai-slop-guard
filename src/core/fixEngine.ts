/**
 * Combines the fixes of many issues into one conflict-free edit list.
 *
 * - Identical edits from different issues (e.g. two unused imports that both
 *   delete the same statement) are merged.
 * - An issue whose edits overlap an already accepted edit is skipped entirely
 *   (never partially applied); the caller can rescan and fix it in a second pass.
 * - Likewise an issue whose statement deletion would, together with accepted
 *   ones, leave a Python block without statements (see `OffsetEdit.blockGuard`)
 *   or let the statements around a run of deletions merge (JavaScript ASI, Lua;
 *   see `OffsetEdit.mergeGuard`).
 */
import type { Issue, MergeGuard, OffsetEdit } from './types';

export type SkipReason = 'no-fix' | 'conflict' | 'invalid';

export interface SkippedFix {
  issue: Issue;
  reason: SkipReason;
}

export interface FixPlan {
  /** Sorted, non-overlapping edits. */
  edits: OffsetEdit[];
  applied: Issue[];
  skipped: SkippedFix[];
}

function sameEdit(a: OffsetEdit, b: OffsetEdit): boolean {
  return a.start === b.start && a.end === b.end && a.newText === b.newText;
}

function overlaps(a: OffsetEdit, b: OffsetEdit): boolean {
  const aEmpty = a.start === a.end;
  const bEmpty = b.start === b.end;
  if (aEmpty && bEmpty) {
    return a.start === b.start;
  }
  if (aEmpty) {
    return b.start < a.start && a.start < b.end;
  }
  if (bEmpty) {
    return a.start < b.start && b.start < a.end;
  }
  return a.start < b.end && b.start < a.end;
}

/**
 * True when adding `fresh` to the already accepted statement deletions
 * (`deletions`, counted per block) would delete every statement of a Python
 * block – each fix alone keeps the block valid, together they would not.
 */
function emptiesBlock(fresh: readonly OffsetEdit[], deletions: ReadonlyMap<number, number>): boolean {
  const added = new Map<number, number>();
  for (const edit of fresh) {
    const guard = edit.blockGuard;
    if (!guard) {
      continue;
    }
    const total = (deletions.get(guard.block) ?? 0) + (added.get(guard.block) ?? 0) + 1;
    if (total >= guard.statements) {
      return true;
    }
    added.set(guard.block, (added.get(guard.block) ?? 0) + 1);
  }
  return false;
}

/**
 * Follows `step` from line `from` until it leads nowhere, taking the shortcuts
 * in `jumps`, and returns the last deletion it stepped over (undefined when it
 * did not move). Each step goes on from the start line of the deletion reached.
 * Every line passed then jumps straight there (path compression, as in
 * union-find), so a later walk over the same stretch takes a single step.
 */
function follow(from: number, jumps: Map<number, MergeGuard>, step: (line: number) => MergeGuard | undefined): MergeGuard | undefined {
  const passed: number[] = [];
  let reached: MergeGuard | undefined;
  for (let line = from; ; ) {
    const next = jumps.get(line) ?? step(line);
    if (!next) {
      break;
    }
    passed.push(line);
    reached = next;
    line = next.startLine;
  }
  if (reached) {
    for (const line of passed) {
      jumps.set(line, reached);
    }
  }
  return reached;
}

/**
 * The links of the guards one `MergeIndex.merges` call tests, kept apart from
 * the accepted ones so that a refusal leaves those (and their shortcuts) as
 * they were.
 */
class TestedLinks {
  readonly byStart = new Map<number, MergeGuard>();
  readonly byNext = new Map<number, MergeGuard>();
  /** Shortcuts over tested and accepted links alike; true for this call only. */
  readonly backJump = new Map<number, MergeGuard>();
  readonly forwardJump = new Map<number, MergeGuard>();

  constructor(guards: readonly MergeGuard[]) {
    for (const g of guards) {
      this.byStart.set(g.startLine, g);
      if (g.nextLine >= 0) {
        this.byNext.set(g.nextLine, g);
      }
    }
  }
}

/**
 * Accepted statement deletions in JavaScript/TypeScript and Lua, linked by
 * adjacency: deletions whose code lines follow each other form a run, and the
 * run as a whole must not join a previous line that is still open to a next
 * line that would continue it (`a = b` … `(c)()`), which each deletion alone
 * already avoids.
 *
 * A run is found by walking its links: back from a line over the deletion
 * whose next code line it is (`byNext`), forward from a deletion to the one
 * starting on its next code line (`byStart`). Walking the whole run again for
 * every new deletion makes long runs quadratic, so walks leave shortcuts: a
 * line points at a deletion further along the same walk. Accepting deletions
 * on lines no accepted one holds only adds links where walks used to stop, so
 * every shortcut stays true; replacing or removing an accepted link could cut
 * a walk short anywhere, so that drops them all.
 */
class MergeIndex {
  private readonly byStart = new Map<number, MergeGuard>();
  private readonly byNext = new Map<number, MergeGuard>();
  /** Shortcuts back: from a line to a deletion that the walk back from it steps over. */
  private readonly backJump = new Map<number, MergeGuard>();
  /** Shortcuts forward: from the start line of an accepted deletion to one further along its run. */
  private readonly forwardJump = new Map<number, MergeGuard>();

  /** True when adding `guards` would let some run of deletions merge its neighbours. */
  merges(guards: readonly MergeGuard[]): boolean {
    if (guards.length === 0) {
      return false;
    }
    if (guards.some((g) => this.byStart.has(g.startLine) || (g.nextLine >= 0 && this.byNext.has(g.nextLine)))) {
      return this.mergesReplacing(guards);
    }
    // No tested guard holds a line an accepted one holds, so looking a line up
    // in the tested links first and then in the accepted ones sees exactly the
    // links that adding the guards would make, and adding them only adds links.
    const tested = new TestedLinks(guards);
    const merges = guards.some((g) => this.mergesAround(g, tested));
    if (!merges) {
      guards.forEach((g) => this.add(g));
    }
    return merges;
  }

  /**
   * `merges` for guards that take over a line an accepted guard holds, which
   * deletions of different statements never do (their edits would overlap).
   * The guards replace the accepted links in place, and a refusal removes them
   * without restoring the replaced ones. Either can cut a walk anywhere, so the
   * shortcuts are dropped (later walks build them again).
   */
  private mergesReplacing(guards: readonly MergeGuard[]): boolean {
    this.dropShortcuts();
    guards.forEach((g) => this.add(g));
    // The guards are linked among the accepted ones already; nothing is tested apart.
    const tested = new TestedLinks([]);
    const merges = guards.some((g) => this.mergesAround(g, tested));
    if (merges) {
      guards.forEach((g) => this.remove(g));
      this.dropShortcuts();
    }
    return merges;
  }

  /** True when the run through `g` starts after an open line and ends before a continuing one. */
  private mergesAround(g: MergeGuard, tested: TestedLinks): boolean {
    return this.firstOf(g, tested).prevOpen && this.lastOf(g, tested).nextContinues;
  }

  /** The first deletion of the run through `g`: where the walk back from its start line ends. */
  private firstOf(g: MergeGuard, tested: TestedLinks): MergeGuard {
    return follow(g.startLine, tested.backJump, (line) => this.stepBack(line, tested)) ?? g;
  }

  /** The last deletion of the run through `g`: where the walk forward from it ends. */
  private lastOf(g: MergeGuard, tested: TestedLinks): MergeGuard {
    const next = g.nextLine > g.startLine ? (tested.byStart.get(g.nextLine) ?? this.byStart.get(g.nextLine)) : undefined;
    return next ? (follow(next.startLine, tested.forwardJump, (line) => this.stepForward(line, tested)) ?? next) : g;
  }

  /** Back from `line`: over the tested deletion whose next line it is, else as far as accepted links lead. */
  private stepBack(line: number, tested: TestedLinks): MergeGuard | undefined {
    const own = tested.byNext.get(line);
    if (own) {
      return own.startLine < line ? own : undefined;
    }
    return follow(line, this.backJump, (at) => {
      const prev = this.byNext.get(at);
      return prev && prev.startLine < at ? prev : undefined;
    });
  }

  /** Forward from the deletion starting on `line`: as far as accepted links lead, else to the deletion on its next line. */
  private stepForward(line: number, tested: TestedLinks): MergeGuard | undefined {
    const own = tested.byStart.get(line);
    const at = own ?? this.byStart.get(line);
    if (!at) {
      return undefined; // not reached: walks forward only go to lines that hold a deletion
    }
    if (!own) {
      const last = follow(line, this.forwardJump, (from) => this.acceptedNext(from));
      if (last) {
        return last;
      }
    }
    return at.nextLine > line ? (tested.byStart.get(at.nextLine) ?? this.byStart.get(at.nextLine)) : undefined;
  }

  /** The accepted deletion starting on the next line of the accepted one starting on `line`. */
  private acceptedNext(line: number): MergeGuard | undefined {
    const at = this.byStart.get(line);
    return at && at.nextLine > line ? this.byStart.get(at.nextLine) : undefined;
  }

  /** Forgets all shortcuts, for when an accepted link was replaced or removed. */
  private dropShortcuts(): void {
    this.backJump.clear();
    this.forwardJump.clear();
  }

  private add(g: MergeGuard): void {
    this.byStart.set(g.startLine, g);
    if (g.nextLine >= 0) {
      this.byNext.set(g.nextLine, g);
    }
  }

  private remove(g: MergeGuard): void {
    if (this.byStart.get(g.startLine) === g) {
      this.byStart.delete(g.startLine);
    }
    if (this.byNext.get(g.nextLine) === g) {
      this.byNext.delete(g.nextLine);
    }
  }
}

function compareEdits(a: OffsetEdit, b: OffsetEdit): number {
  return a.start - b.start || a.end - b.end;
}

/**
 * Accepted edits kept sorted by position. They never overlap one another, so
 * their ends grow with their starts and a lookup only needs the neighbours of
 * the position found by binary search.
 */
class EditIndex {
  readonly edits: OffsetEdit[] = [];

  /** Index of the first edit that does not sort before `edit`. */
  private lowerBound(edit: OffsetEdit): number {
    let lo = 0;
    let hi = this.edits.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareEdits(this.edits[mid], edit) < 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  /** 'same' when an identical edit is accepted, 'overlap' when one overlaps it, else 'free'. */
  check(edit: OffsetEdit): 'same' | 'overlap' | 'free' {
    // An edit identical to an accepted one overlaps no other accepted edit, so
    // the first overlap found settles the answer.
    const idx = this.lowerBound({ start: edit.start, end: -Infinity, newText: '' });
    for (let i = idx; i < this.edits.length && this.edits[i].start <= edit.end; i++) {
      if (sameEdit(this.edits[i], edit)) {
        return 'same';
      }
      if (overlaps(this.edits[i], edit)) {
        return 'overlap';
      }
    }
    for (let i = idx - 1; i >= 0 && this.edits[i].end >= edit.start; i--) {
      if (overlaps(this.edits[i], edit)) {
        return 'overlap';
      }
    }
    return 'free';
  }

  add(edit: OffsetEdit): void {
    const last = this.edits[this.edits.length - 1];
    if (!last || compareEdits(last, edit) <= 0) {
      this.edits.push(edit);
    } else {
      this.edits.splice(this.lowerBound(edit), 0, edit);
    }
  }
}

/**
 * Picks a conflict-free subset of the issues' fixes. Issues are considered in
 * order of their first edit; an issue is skipped (`conflict`) when one of its
 * edits overlaps an accepted edit or when, together with the accepted edits,
 * it would delete every statement of a Python block.
 */
export function planFixes(issues: readonly Issue[], textLength: number): FixPlan {
  const skipped: SkippedFix[] = [];
  const candidates: Issue[] = [];
  for (const issue of issues) {
    if (!issue.fix || issue.fix.edits.length === 0) {
      skipped.push({ issue, reason: 'no-fix' });
      continue;
    }
    const valid = issue.fix.edits.every((e) => e.start >= 0 && e.end <= textLength && e.start <= e.end);
    if (!valid) {
      skipped.push({ issue, reason: 'invalid' });
      continue;
    }
    candidates.push(issue);
  }

  const firstStart = (issue: Issue): number => Math.min(...issue.fix!.edits.map((e) => e.start));
  candidates.sort((a, b) => firstStart(a) - firstStart(b));

  const accepted = new EditIndex();
  const merges = new MergeIndex();
  const applied: Issue[] = [];
  const blockDeletions = new Map<number, number>();
  for (const issue of candidates) {
    const edits = issue.fix!.edits;
    // Edits within one fix must not overlap each other either.
    let conflict = edits.some((e, i) => edits.some((o, j) => j > i && !sameEdit(e, o) && overlaps(e, o)));
    const fresh: OffsetEdit[] = [];
    if (!conflict) {
      for (const edit of edits) {
        if (fresh.some((f) => sameEdit(f, edit))) {
          continue;
        }
        const state = accepted.check(edit);
        if (state === 'same') {
          continue;
        }
        if (state === 'overlap') {
          conflict = true;
          break;
        }
        fresh.push(edit);
      }
    }
    if (conflict || emptiesBlock(fresh, blockDeletions) || merges.merges(fresh.flatMap((e) => (e.mergeGuard ? [e.mergeGuard] : [])))) {
      skipped.push({ issue, reason: 'conflict' });
      continue;
    }
    for (const edit of fresh) {
      if (edit.blockGuard) {
        blockDeletions.set(edit.blockGuard.block, (blockDeletions.get(edit.blockGuard.block) ?? 0) + 1);
      }
      accepted.add(edit);
    }
    applied.push(issue);
  }

  return { edits: accepted.edits, applied, skipped };
}

/** Applies sorted, non-overlapping edits to `text`. */
export function applyEdits(text: string, edits: readonly OffsetEdit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start < cursor) {
      throw new Error(`Overlapping edits at offset ${edit.start}`);
    }
    parts.push(text.slice(cursor, edit.start), edit.newText);
    cursor = edit.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/** Convenience: plans and applies the fixes of `issues` to `text`. */
export function fixText(text: string, issues: readonly Issue[]): { text: string; plan: FixPlan } {
  const plan = planFixes(issues, text.length);
  return { text: applyEdits(text, plan.edits), plan };
}
