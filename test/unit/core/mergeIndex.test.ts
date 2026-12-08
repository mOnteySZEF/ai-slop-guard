/**
 * planFixes never applies statement deletions that together would let the
 * statements around them merge (`a = b` … `(c)()`); MergeIndex in
 * src/core/fixEngine.ts finds the runs of adjacent deletions for that. These
 * tests check that its shortcuts keep every decision of the plain walk it
 * replaced, and that long runs plan in about linear time.
 */
import * as assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { planFixes } from '../../../src/core/fixEngine';
import { defaultOptions } from '../../../src/core/options';
import { scan } from '../../../src/core/scanner';
import type { BlockGuard, Issue, MergeGuard, OffsetEdit } from '../../../src/core/types';
import { ALL_RULES } from '../../../src/rules';
import { sourceFile } from '../helpers';

/** How often generated cases reach the less common paths of `merges`. */
interface Seen {
  severalGuards: number;
  refused: number;
  /** A guard took over a line an accepted guard held. */
  replaced: number;
  replacedAndRefused: number;
}

/**
 * MergeIndex as it was before shortcuts, copied unchanged apart from the
 * counters: every new guard walks its whole run in both directions.
 */
class ReferenceMergeIndex {
  private readonly byStart = new Map<number, MergeGuard>();
  private readonly byNext = new Map<number, MergeGuard>();

  constructor(private readonly seen: Seen = { severalGuards: 0, refused: 0, replaced: 0, replacedAndRefused: 0 }) {}

  merges(guards: readonly MergeGuard[]): boolean {
    if (guards.length === 0) {
      return false;
    }
    this.seen.severalGuards += guards.length > 1 ? 1 : 0;
    const replaces = guards.some((g) => this.byStart.has(g.startLine) || (g.nextLine >= 0 && this.byNext.has(g.nextLine)));
    this.seen.replaced += replaces ? 1 : 0;
    guards.forEach((g) => this.add(g));
    const merges = guards.some((g) => {
      let first = g;
      for (let p = this.byNext.get(first.startLine); p && p !== first && p.startLine < first.startLine; p = this.byNext.get(first.startLine)) {
        first = p;
      }
      let last = g;
      for (let n = this.byStart.get(last.nextLine); n && n !== last && n.startLine > last.startLine; n = this.byStart.get(last.nextLine)) {
        last = n;
      }
      return first.prevOpen && last.nextContinues;
    });
    if (merges) {
      this.seen.refused++;
      this.seen.replacedAndRefused += replaces ? 1 : 0;
      guards.forEach((g) => this.remove(g));
    }
    return merges;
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

interface Plan {
  edits: OffsetEdit[];
  applied: Issue[];
  skipped: Array<{ issue: Issue; reason: string }>;
}

/**
 * The planFixes loop over `index`: the same order, the same checks in the same
 * order (so guards of issues skipped for another reason are never tested), with
 * the accepted edits in a plain list.
 */
function referencePlan(issues: readonly Issue[], textLength: number, index: ReferenceMergeIndex): Plan {
  const skipped: Plan['skipped'] = [];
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
  const firstStart = (issue: Issue): number => Math.min(...(issue.fix?.edits ?? []).map((e) => e.start));
  candidates.sort((a, b) => firstStart(a) - firstStart(b));

  const accepted: OffsetEdit[] = [];
  const applied: Issue[] = [];
  const blockDeletions = new Map<number, number>();
  for (const issue of candidates) {
    const edits = issue.fix?.edits ?? [];
    let conflict = edits.some((e, i) => edits.some((o, j) => j > i && !sameEdit(e, o) && overlaps(e, o)));
    const fresh: OffsetEdit[] = [];
    if (!conflict) {
      for (const edit of edits) {
        if (fresh.some((f) => sameEdit(f, edit)) || accepted.some((a) => sameEdit(a, edit))) {
          continue;
        }
        if (accepted.some((a) => overlaps(a, edit))) {
          conflict = true;
          break;
        }
        fresh.push(edit);
      }
    }
    if (conflict || emptiesBlock(fresh, blockDeletions) || index.merges(fresh.flatMap((e) => (e.mergeGuard ? [e.mergeGuard] : [])))) {
      skipped.push({ issue, reason: 'conflict' });
      continue;
    }
    for (const edit of fresh) {
      if (edit.blockGuard) {
        blockDeletions.set(edit.blockGuard.block, (blockDeletions.get(edit.blockGuard.block) ?? 0) + 1);
      }
      accepted.push(edit);
    }
    applied.push(issue);
  }
  accepted.sort((a, b) => a.start - b.start || a.end - b.end);
  return { edits: accepted, applied, skipped };
}

/** A plan reduced to comparable data: issue ids, skip reasons and edits. */
function summary(plan: Plan): { applied: string[]; skipped: string[]; edits: string[] } {
  return {
    applied: plan.applied.map((i) => i.id),
    skipped: plan.skipped.map((s) => `${s.issue.id}:${s.reason}`),
    edits: plan.edits.map((e) => `${e.start}-${e.end}:${e.newText}`),
  };
}

function issue(id: string, edits: OffsetEdit[] | undefined): Issue {
  return {
    id,
    ruleId: 'debug-statement',
    category: 'debug',
    severity: 'warning',
    start: edits?.[0]?.start ?? 0,
    end: edits?.[0]?.end ?? 0,
    message: id,
    weight: 1,
    snippet: id,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    fix: edits ? { title: id, safety: 'safe', edits } : undefined,
  };
}

/** A small seeded generator (mulberry32), so a failing case can be replayed from its seed. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Shape {
  /** Guards fall on lines 0..lines-1. */
  lines: number;
  /** At most this many issues. */
  issues: number;
  /**
   * Draw start lines without repeats while lines last, as real deletions do,
   * so that long runs grow and no guard replaces another one.
   */
  distinct?: boolean;
}

/**
 * Random issues whose edits carry merge guards: runs of adjacent lines, gaps,
 * guards without a next line or pointing back, the same guard on several
 * edits, several guards on one line, identical and overlapping edits, block
 * guards, and edit offsets unrelated to the lines so that runs grow in any
 * order.
 */
function randomCase(random: () => number, shape: Shape): { issues: Issue[]; textLength: number } {
  const below = (n: number): number => Math.floor(random() * n);
  const chance = (p: number): boolean => random() < p;
  const slots = 4 * shape.issues + 8;
  const textLength = 10 * slots + 20;
  const guards: MergeGuard[] = [];
  const edits: OffsetEdit[] = [];
  const unused = Array.from({ length: shape.lines }, (_, line) => line);

  const newGuard = (): MergeGuard => {
    if (guards.length > 0 && chance(shape.distinct ? 0.01 : 0.08)) {
      return guards[below(guards.length)];
    }
    const startLine = shape.distinct && unused.length > 0 ? unused.splice(below(unused.length), 1)[0] : below(shape.lines);
    const roll = random();
    const nextLine =
      roll < 0.62 ? startLine + 1 : roll < 0.77 ? startLine + 2 + below(3) : roll < 0.86 ? -1 : roll < 0.95 ? below(shape.lines) : startLine;
    const guard: MergeGuard = {
      startLine,
      endLine: startLine,
      prevLine: startLine - 1,
      nextLine,
      prevOpen: chance(0.3),
      nextContinues: chance(0.3),
    };
    guards.push(guard);
    return guard;
  };

  const newEdit = (): OffsetEdit => {
    const roll = random();
    let edit: OffsetEdit;
    if (edits.length > 0 && roll < 0.08) {
      const twin = edits[below(edits.length)];
      edit = { start: twin.start, end: twin.end, newText: twin.newText };
    } else if (edits.length > 0 && roll < 0.12) {
      const other = edits[below(edits.length)];
      edit = { start: other.start + 2, end: other.start + 7, newText: '' };
    } else {
      const start = 10 * below(slots);
      edit = { start, end: chance(0.05) ? start : start + 5, newText: chance(0.1) ? 'x' : '' };
    }
    if (chance(0.85)) {
      edit.mergeGuard = newGuard();
    }
    if (chance(0.08)) {
      const blockGuard: BlockGuard = { block: below(3), statements: 1 + below(4) };
      edit.blockGuard = blockGuard;
    }
    edits.push(edit);
    return edit;
  };

  const issues: Issue[] = [];
  const count = 1 + below(shape.issues);
  for (let i = 0; i < count; i++) {
    const roll = random();
    if (roll < 0.02) {
      issues.push(issue(`i${i}`, undefined));
      continue;
    }
    const size = roll < 0.72 ? 1 : roll < 0.92 ? 2 : 3;
    const own = Array.from({ length: size }, newEdit);
    if (chance(0.02)) {
      own.push({ start: textLength - 2, end: textLength + 5, newText: '' });
    }
    issues.push(issue(`i${i}`, own));
  }
  return { issues, textLength };
}

/** Runs planFixes and the reference on the same issues and fails on the first difference. */
function assertSameDecisions(issues: readonly Issue[], textLength: number, index: ReferenceMergeIndex, label: string): void {
  const expected = summary(referencePlan(issues, textLength, index));
  const actual = summary(planFixes(issues, textLength));
  assert.deepEqual(actual, expected, label);
}

/** A run of deletions on lines 1..n, given in `lines` order; the line before it is open and the line after continues. */
function runIssues(lines: readonly number[], n: number): Issue[] {
  return lines.map((line, k) => {
    const mergeGuard: MergeGuard = {
      startLine: line,
      endLine: line,
      prevLine: line - 1,
      nextLine: line + 1,
      prevOpen: line === 1,
      nextContinues: line === n,
    };
    return issue(`line${line}`, [{ start: 10 * k, end: 10 * k + 5, newText: '', mergeGuard }]);
  });
}

/** Orders in which a run of lines 1..n can be built. */
function lineOrders(n: number, random: () => number): Array<[string, number[]]> {
  const ascending = Array.from({ length: n }, (_, i) => i + 1);
  const shuffled = [...ascending];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const middle = Math.ceil(n / 2);
  const middleOut = [middle];
  for (let d = 1; middleOut.length < n; d++) {
    for (const line of [middle - d, middle + d]) {
      if (line >= 1 && line <= n) {
        middleOut.push(line);
      }
    }
  }
  return [
    ['ascending', ascending],
    ['descending', [...ascending].reverse()],
    ['shuffled', shuffled],
    ['odd lines first', [...ascending.filter((l) => l % 2 === 1), ...ascending.filter((l) => l % 2 === 0)]],
    ['from the middle out', middleOut],
    ['both ends inwards', ascending.map((_, i) => (i % 2 === 0 ? 1 + i / 2 : n - (i - 1) / 2))],
  ];
}

describe('MergeIndex (runs of statement deletions in planFixes)', () => {
  it('makes the same decisions as the plain walk on thousands of random small cases', () => {
    const seen: Seen = { severalGuards: 0, refused: 0, replaced: 0, replacedAndRefused: 0 };
    for (let seed = 1; seed <= 4000; seed++) {
      const { issues, textLength } = randomCase(seededRandom(seed), { lines: 4 + (seed % 17), issues: 4 + (seed % 23) });
      assertSameDecisions(issues, textLength, new ReferenceMergeIndex(seen), `seed ${seed}`);
    }
    // The cases must reach the paths that differ most from one growing run.
    assert.ok(seen.refused > 500, JSON.stringify(seen));
    assert.ok(seen.replaced > 500, JSON.stringify(seen));
    assert.ok(seen.replacedAndRefused > 50, JSON.stringify(seen));
    assert.ok(seen.severalGuards > 500, JSON.stringify(seen));
  });

  it('makes the same decisions as the plain walk on random long sequences', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const { issues, textLength } = randomCase(seededRandom(100_000 + seed), { lines: 40 + seed, issues: 200 + 2 * seed });
      assertSameDecisions(issues, textLength, new ReferenceMergeIndex(), `long seed ${seed}`);
    }
  });

  it('makes the same decisions as the plain walk on long runs that grow in random order', () => {
    const seen: Seen = { severalGuards: 0, refused: 0, replaced: 0, replacedAndRefused: 0 };
    for (let seed = 1; seed <= 150; seed++) {
      const shape = { lines: 200 + 2 * seed, issues: 150 + 2 * seed, distinct: true };
      const { issues, textLength } = randomCase(seededRandom(200_000 + seed), shape);
      assertSameDecisions(issues, textLength, new ReferenceMergeIndex(seen), `distinct seed ${seed}`);
    }
    assert.ok(seen.refused > 500, JSON.stringify(seen));
    assert.ok(seen.severalGuards > 500, JSON.stringify(seen));
  });

  it('refuses the one deletion that would complete an open-to-continuing run, whatever the order', () => {
    const n = 1000;
    for (const [name, lines] of lineOrders(n, seededRandom(7))) {
      const issues = runIssues(lines, n);
      assertSameDecisions(issues, 10 * n + 10, new ReferenceMergeIndex(), name);
      assert.equal(planFixes(issues, 10 * n + 10).applied.length, n - 1, name);
    }
  });

  it('plans 32,000 adjacent console.log deletions (a 500 KB file) in well under a second', () => {
    const n = 32_000;
    const text = 'let a = 1;\n' + 'console.log(1);\n'.repeat(n);
    const rules = ALL_RULES.filter((r) => r.id === 'debug-statement');
    const issues = scan(sourceFile(text, 'javascript', 'mod'), defaultOptions(), rules).issues.filter((i) => i.fix?.safety === 'safe');
    assert.equal(issues.length, n);
    const started = performance.now();
    const plan = planFixes(issues, text.length);
    const elapsed = performance.now() - started;
    assert.equal(plan.applied.length, n);
    // Quadratic walking took about 14 s here; linear planning takes tens of milliseconds.
    assert.ok(elapsed < 1500, `planFixes took ${elapsed.toFixed(0)} ms`);
  });

  it('plans a run of 32,000 deletions quickly in any order and still refuses the closing one', () => {
    const n = 32_000;
    for (const [name, lines] of lineOrders(n, seededRandom(11))) {
      const issues = runIssues(lines, n);
      const started = performance.now();
      const plan = planFixes(issues, 10 * n + 10);
      const elapsed = performance.now() - started;
      assert.equal(plan.applied.length, n - 1, name);
      assert.ok(elapsed < 1500, `${name}: planFixes took ${elapsed.toFixed(0)} ms`);
    }
  });
});
