import assert from 'node:assert/strict';
import test from 'node:test';
import type { Vec3 } from '../src/engine/protocol.ts';
import { checkDamage, layerStress, noLimits, stressChange, type Mode, type PlasticStress } from '../src/fea/damage.ts';
import { benchmarkMaterial, box } from '../src/fea/fixtures.ts';
import { enderV3KE, layFlat, upright, type Rotation } from '../src/fea/layers.ts';
import { solveStudy } from '../src/fea/solve.ts';

const near = (value: number, expected: number, part: number, what: string) =>
  assert.ok(Math.abs(value - expected) <= part * Math.abs(expected), `${what}: ${value}, expected ${expected} within ${100 * part}%`);
const standing = layFlat([-1, 0, 0]);
const same = (found: Record<Mode, number>, [pull, press, open, slide]: number[]) => {
  for (const [mode, want] of Object.entries({ pull, press, open, slide })) assert.ok(Math.abs(found[mode as Mode] - want) < 1e-9, `${mode}: ${found[mode as Mode]}, expected ${want}`);
};

test('tension, compression and shear go to the layer or between layers by the way it is printed', () => {
  // 5 MPa along x: in the layers when it lies flat, across them when it stands on its end.
  same(layerStress([5, 0, 0, 0, 0, 0], upright), [5, 0, 0, 0]);
  same(layerStress([5, 0, 0, 0, 0, 0], standing), [0, 0, 5, 0]);
  same(layerStress([-5, 0, 0, 0, 0, 0], upright), [0, 5, 0, 0]);
  same(layerStress([-5, 0, 0, 0, 0, 0], standing), [0, 5, 0, 0]);
  // Pure shear in the layer is as much pull one way as pressure the other. Out of it, the layers slide.
  same(layerStress([0, 0, 0, 0, 0, 3], upright), [3, 3, 0, 0]);
  same(layerStress([0, 0, 0, 0, 3, 0], upright), [0, 0, 0, 3]);
  // At 45 degrees a pull of 5 is 2.5 square to the layer, 2.5 along it and 2.5 sliding.
  same(layerStress([5, 0, 0, 0, 0, 0], layFlat([-1, 0, -1])), [2.5, 0, 2.5, 2.5]);
});

test('a printed bar in tension has force over area in it, along the layers or across them', () => {
  // With a core as stiff as the plastic the stress is the same all through: 100 N on 10 x 10 mm.
  const bar = (rotation: Rotation, force: number) => solveStudy({
    surface: box([100, 10, 10]), material: benchmarkMaterial, cell: 2,
    supports: [{ faces: [0], axes: [true, false, false] }, { point: [0, 0, 0], axes: [false, true, true] }, { point: [0, 10, 0], axes: [false, false, true] }],
    loads: [{ faces: [1], force: [force, 0, 0] }], print: { rotation, profile: enderV3KE, core: 1 },
  }).stress!;
  const flat = bar(upright, 100).spots, upended = bar(standing, 100).spots, pressed = bar(standing, -300).spots;
  near(flat.pull.stress, 1, 1e-3, 'flat, pull');
  near(upended.open.stress, 1, 1e-3, 'standing, open');
  near(pressed.press.stress, 3, 1e-3, 'standing, press');
  for (const spot of [flat.open, flat.slide, flat.press, upended.pull, upended.slide, pressed.open]) assert.ok(spot.stress < 1e-3, `should be nothing: ${spot.stress}`);
});

const beam = (cell: number, force: Vec3 = [0, 0, -10]) => solveStudy({
  surface: box([100, 10, 10]), material: { ...benchmarkMaterial, poisson: 0 }, cell,
  supports: [{ faces: [0], axes: [true, true, true] }], loads: [{ faces: [1], force }], print: { rotation: upright, profile: { ...enderV3KE, walls: 40 }, core: 0.06 },
}).stress!;

test('a bent beam of solid walls has the stress of beam theory, and says that it is at the fixed face', () => {
  // The most is 6 F L / (b h²) = 6 x 10 x 100 / 1000 = 6 MPa on one line. More than t of it has b L (h / 2) (1 - t + t ln t) = 5000 (...) mm³,
  // which is 8 mm³ at t = 0.943: 5.66 MPa.
  const t = 0.943;
  near(5000 * (1 - t + t * Math.log(t)), 8, 0.05, 'by hand');
  const { volume, spots } = beam(1);
  assert.equal(volume, 8);
  near(spots.pull.stress, 5.66, 0.04, 'pull');
  near(spots.press.stress, 5.66, 0.04, 'press');
  assert.ok(spots.pull.at[0] < 2 && spots.pull.at[2] > 9 && spots.press.at[2] < 1, `pull ${spots.pull.at}, press ${spots.press.at}`);
  assert.ok(spots.pull.atFixture);
  // Twice the force, twice the stress.
  near(beam(2, [0, 0, -20]).spots.pull.stress, 2 * beam(2).spots.pull.stress, 1e-3, 'twice');
});

const made = (pull: number, press = 0, open = 0, slide = 0): PlasticStress => ({
  volume: 8, spots: Object.fromEntries(Object.entries({ pull, press, open, slide }).map(([mode, stress]) => [mode, { stress, at: [0, 0, 0], atFixture: false }])) as PlasticStress['spots'],
});

test('a limit gives the force that reaches it, and never a pass', () => {
  // 26 of 40 MPa is 0.65 at 100 N, so 1 at 153.85 N.
  const one = checkDamage(made(26), { ...noLimits(), pull: 40 }, 100);
  near(one.rows[0].force!, 153.846, 1e-5, 'force');
  assert.deepEqual([one.verdict, one.missing], ['unknown', ['press', 'open', 'slide']]);
  // Nothing measured, nothing said. All measured and low, still not a pass: the infill is not looked at.
  assert.deepEqual(checkDamage(made(26), noLimits(), 100).rows.map(({ ratio, force }) => [ratio, force]), Array(4).fill([null, null]));
  const all = { pull: 40, press: 60, open: 20, slide: 20 };
  assert.equal(checkDamage(made(1, 1, 1, 1), all, 100).verdict, 'unknown');
  assert.equal(checkDamage(made(1, 1, 21, 1), all, 100).verdict, 'over');
  // A stress of nothing is not scaled up.
  assert.equal(checkDamage(made(26), all, 100).rows[2].force, null);
});

test('a stress that depends on the bricks is told apart', () => {
  const { mode, change } = stressChange(made(10, 8, 0.5), made(9, 10, 0.1));
  // 8 against 10 is 25%. The 0.5 is under a tenth of the largest and does not count.
  assert.equal(mode, 'press');
  near(change, 0.25, 1e-9, 'change');
});
