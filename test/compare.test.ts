import assert from 'node:assert/strict';
import test from 'node:test';
import { candidates, judge, rank, type Outcome } from '../src/fea/compare.ts';
import { box } from '../src/fea/fixtures.ts';
import { solveStudy } from '../src/fea/solve.ts';
import { newPrint, newStudy, studyJob, studyKey, type Study } from '../src/fea/study.ts';

const goal = { most: 1, within: 0.25 };
const made = (movement: number, grams: number): Outcome => ({ movement, grams, overAir: 0 });

test('a limit inside the uncertainty gives no answer', () => {
  // 0.8 mm may be 1.0, and 1.33 mm may be 0.9975.
  assert.deepEqual([0.8, 0.81, 1.33, 1.34].map((movement) => judge(made(movement, 1), goal)), ['meets', 'unsure', 'unsure', 'misses']);
});

test('the lightest that meets the goal comes first, ties share a place, and what has no answer comes last', () => {
  const rows = rank([
    { name: 'too soft', outcome: made(2, 5) },
    { name: 'failed', reason: 'Use a smaller brick size.' },
    { name: 'heavy', outcome: made(0.4, 14) },
    { name: 'doubtful', outcome: made(1, 9) },
    { name: 'tie', outcome: made(0.5, 10.05) },
    { name: 'light', outcome: made(0.7, 10) },
  ], goal);
  // 10.05 g is 0.5% more than 10 g, 14 g is more than that.
  assert.deepEqual(rows.map(({ name, place, verdict }) => [name, place, verdict]), [
    ['light', 1, 'meets'], ['tie', 1, 'meets'], ['heavy', 3, 'meets'], ['doubtful', null, 'unsure'], ['too soft', null, 'misses'], ['failed', null, 'none'],
  ]);
  // Nothing that meets the goal is an answer too.
  assert.ok(rank([{ name: 'too soft', outcome: made(2, 5) }], goal).every(({ place }) => place === null));
});

test('the settings to compare change one thing at a time and leave the study alone', () => {
  const print = { ...newPrint(), solve: true }, before = structuredClone(print);
  const list = candidates(print);
  assert.deepEqual(list.map(({ name }) => name), ['As it is', 'One more wall', 'One more solid layer', 'Infill 25%', 'On its −X side', 'On its −Y side']);
  assert.deepEqual([list[1].print.profile.walls, list[2].print.profile.top, list[2].print.profile.bottom, list[3].print.profile.infill], [3, 5, 5, 0.25]);
  assert.deepEqual([list[4].print.down, list[5].print.down], [[-1, 0, 0], [0, -1, 0]]);
  assert.deepEqual(print, before);
  // A stiffness given by hand is for the infill it was given for.
  assert.match(candidates({ ...print, core: 0.1 })[3].excluded!, /for 15%, so there is none for 25%/);
  assert.equal(candidates({ ...print, profile: { ...print.profile, infill: 1 } }).length, 5);
});

test('a wall more makes a sideways beam stiffer, and turning the print keeps the force', () => {
  const surface = box([60, 12, 12]);
  const face = (index: number) => ({ index, normal: [index ? 1 : -1, 0, 0] as [number, number, number], centre: [0, 0, 0] as [number, number, number], area: 144 });
  const study: Study = { ...newStudy(), part: 'beam', held: [{ ...face(0), hold: 'fixed' }], loaded: [face(1)], force: [0, -5, 0], print: { ...newPrint(), solve: true } };
  const list = candidates(study.print!);
  const solve = (i: number) => solveStudy({ ...studyJob({ ...study, print: list[i].print }, surface, 2), skin: false });
  const now = solve(0), wall = solve(1), turned = solve(4);
  assert.ok(wall.maxDisplacement < 0.95 * now.maxDisplacement && wall.massGrams > now.massGrams, `${wall.maxDisplacement} against ${now.maxDisplacement}`);
  assert.deepEqual([turned.applied, wall.applied], [now.applied, now.applied]);
  assert.ok(Math.abs(turned.reactions[0][1] - 5) < 1e-3 && turned.overAir === 0);
  assert.notEqual(studyKey({ ...study, print: list[1].print }), studyKey(study));
});
