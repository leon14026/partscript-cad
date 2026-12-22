import assert from 'node:assert/strict';
import test from 'node:test';
import type { Vec3 } from '../src/engine/protocol.ts';
import { benchmarkMaterial, box, ring } from '../src/fea/fixtures.ts';
import { enderV3KE, layFlat, upright, wallThickness, type Rotation } from '../src/fea/layers.ts';
import { autoMagnify, momentLines } from '../src/fea/plot.ts';
import { solveStudy } from '../src/fea/solve.ts';
import { newStudy, readStudy, studyJob, studyKey, studyProblem } from '../src/fea/study.ts';
import { turnRange } from '../src/fea/twist.ts';
import type { StudyJob, Surface } from '../src/fea/types.ts';

/** Moments and the angle of twist (docs/PLAN.md, F76). */

const near = (value: number, expected: number, part: number, what: string) =>
  assert.ok(Math.abs(value - expected) <= part * Math.abs(expected), `${what}: ${value}, expected ${expected} within ${100 * part}%`);
const shear = 2000 / 2.6;
/** The low face is fixed, and the high one is turned. */
const twist = (surface: Surface, [low, high]: [number, number], cell: number, moment: Vec3, extra: Partial<StudyJob> = {}) => solveStudy({
  surface, material: benchmarkMaterial, cell, supports: [{ faces: [low], axes: [true, true, true] }], loads: [{ faces: [high], force: [0, 0, 0], moment }], ...extra,
});

test('a tube twists by TL / GJ, and the moment is held at the other end', () => {
  // J = π/2 (10⁴ - 7.5⁴) = 10,738 mm⁴, so 1 N·m turns 40 mm of it by 1000 × 40 / (769.2 × 10,738) = 0.004843 rad, 0.28°.
  const result = twist(ring(7.5, 10, 40), [2, 3], 1.5, [0, 0, 1000]);
  near(result.turns[0][2], 0.004843, 0.005, 'turn');
  assert.ok(Math.hypot(result.turns[0][0], result.turns[0][1]) < 1e-6 && Math.hypot(...result.loadedFaces[0]) < 1e-6, 'it only turns');
  assert.ok(Math.hypot(...result.applied) === 0 && Math.hypot(...result.reactions[0]) < 1e-6 && result.momentImbalance < 1e-6, 'no force, and a moment that balances');
  // The rim moves by the angle times the radius, and the moment does its work on the angle.
  near(result.maxDisplacement, 0.04843, 0.02, 'rim');
  near(1000 * result.turns[0][2], 2 * result.strainEnergy, 1e-6, 'work');
});

test('a moment on a round wall is the same moment', () => {
  // Held by the hole and turned by the outside: u = M / (4πGh) (1/a² - 1/b²) r, so the angle is 1e5 / (4π × 769.2 × 10) × (1/64 - 1/400) = 0.013577.
  const result = twist(ring(8, 20, 10), [0, 1], 1, [0, 0, 1e5]);
  near(result.turns[0][2], 0.013577, 0.05, 'turn');
});

test('a flat bar twists by the formula for a rectangle', () => {
  // J = a b³ (1/3 - 0.21 b/a (1 - b⁴/12a⁴)) = 20 × 512 × (0.33333 - 0.084 × 0.99787) = 2,555 mm⁴. The fixed end cannot warp, so 40 mm in the middle is taken.
  const turn = (length: number) => twist(box([length, 20, 8]), [0, 1], 1.34, [1000, 0, 0]).turns[0][0];
  near(turn(80) - turn(40), (1000 * 40) / (shear * 2555), 0.015, 'turn');
});

test('a moment across a beam bends it', () => {
  // ML / EI = 1000 × 100 / (2000 × 833.3) = 0.06 rad, and ML² / 2EI = 3 mm. Turning about +Y takes +X down.
  const beam = (moment: Vec3, force: Vec3 = [0, 0, 0]) => twist(box([100, 10, 10]), [0, 1], 2, [0, 0, 0], { loads: [{ faces: [1], force, moment }] });
  const { turns: [turn], loadedFaces: [moved] } = beam([0, 1000, 0]);
  near(turn[1], 0.06, 0.03, 'turn');
  near(moved[2], -3, 0.03, 'end');
  // 10 N at the end bends it by 10 × 100³ / 3EI = 2 mm more, and the two add up.
  const both = beam([0, 1000, 0], [0, 0, -10]).loadedFaces[0][2], force = beam([0, 0, 0], [0, 0, -10]).loadedFaces[0][2];
  near(both, moved[2] + force, 1e-6, 'sum');
});

const printed = (rotation: Rotation, core = 0.06) => ({ print: { rotation, profile: enderV3KE, core } });

test('a printed tube twists as its walls and its core together', () => {
  const [a, b, w, core] = [4, 14, wallThickness(enderV3KE), 0.06];
  const inner = [a + w, b - w].map((r) => r ** 4), whole = b ** 4 - a ** 4;
  const share = (whole - (1 - core) * (inner[1] - inner[0])) / whole;
  const solid = (1000 * 30) / (shear * (Math.PI / 2) * whole);
  const result = twist(ring(a, b, 30), [2, 3], 1, [0, 0, 1000], printed(upright, core));
  // The solid layers at both ends are stiffer, and only 1.6 of the 30 mm.
  const [low, high] = [solid / share * (28.4 / 30) + solid * (1.6 / 30), solid / share];
  assert.ok(result.turns[0][2] > 0.96 * low && result.turns[0][2] < 1.02 * high, `${result.turns[0][2]}, expected ${low} to ${high}`);
  assert.ok(result.shearShare! > 0.97, `share ${result.shearShare}`);
});

test('the share of shear is about 1 in a twist and about 0 in a pull or a bend, whichever way the print lies', () => {
  const bar = box([60, 10, 10]);
  for (const rotation of [upright, layFlat([0, 0, -1], 45), layFlat([-1, 0, 0])]) {
    const share = (load: { force: Vec3; moment?: Vec3 }) => twist(bar, [0, 1], 2, [0, 0, 0], { loads: [{ faces: [1], ...load }], ...printed(rotation, 1) }).shearShare!;
    const [turned, pulled, bent] = [share({ force: [0, 0, 0], moment: [1000, 0, 0] }), share({ force: [10, 0, 0] }), share({ force: [0, 0, 0], moment: [0, 1000, 0] })];
    assert.ok(turned > 0.95 && pulled < 0.05 && bent < 0.05, `${turned}, ${pulled}, ${bent}`);
  }
});

test('the range of an angle goes with the part of it that is shear', () => {
  // 1 / 1.05 = 0.952 and 1 / 0.8 = 1.25.
  turnRange(10, 1).forEach((v, i) => near(v, [9.5238, 12.5][i], 1e-4, 'twist'));
  turnRange(10, 0.4).forEach((v, i) => near(v, [9.8095, 11][i], 1e-4, 'part'));
  assert.deepEqual(turnRange(10, 0), [10, 10]);
});

test('a study keeps its moment in N·m and gives the solver N·mm', () => {
  const face = { index: 3, normal: [0, 0, 1] as Vec3, centre: [0, 0, 5] as Vec3, area: 10 };
  const study = { ...newStudy(), part: 'a', held: [{ ...face, index: 1, hold: 'fixed' as const }], loaded: [face], force: [0, 0, 0] as Vec3 };
  assert.match(studyProblem(study)!, /a force or a moment that is not zero/);
  const turned = { ...study, moment: [0, 0, 1.5] as Vec3 };
  assert.equal(studyProblem(turned), undefined);
  assert.deepEqual(studyJob(turned, box([1, 1, 1]), 1).loads, [{ faces: [3], force: [0, 0, 0], moment: [0, 0, 1500] }]);
  assert.deepEqual(readStudy(JSON.parse(JSON.stringify(turned))), turned);
  assert.notEqual(studyKey(turned), studyKey(study));
  // A study from before there were moments, and one with a broken moment, have none.
  for (const moment of [undefined, [0, 0, 0], [1, 'x', 0]]) assert.equal('moment' in readStudy({ ...study, moment })!, false);
});

test('the arrow of a moment goes round by the right hand, off the end of the shaft', () => {
  const lines = momentLines([{ index: 0, normal: [0, 0, 1], centre: [1, 2, 30], area: 5 }], [0, 0, 2], 4);
  for (let i = 0; i < 20; i++) {
    const [ax, ay, az, bx, by] = lines.slice(i * 6);
    near(Math.hypot(ax - 1, ay - 2), 4, 1e-9, 'radius');
    near(az, 32, 1e-9, 'height');
    assert.ok((ax - 1) * (by - 2) - (ay - 2) * (bx - 1) > 0, 'anticlockwise from above');
  }
  assert.deepEqual(momentLines([], [0, 0, 2], 4), []);
  // A turn of 0.1326 rad may be drawn 3.77 times, so 2, where the movement alone would give 10.
  assert.deepEqual([autoMagnify(100, 0.66), autoMagnify(100, 0.66, 0.1326)], [10, 2]);
});
