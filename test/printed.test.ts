import assert from 'node:assert/strict';
import test from 'node:test';
import type { CadError } from '../src/engine/protocol.ts';
import { box } from '../src/fea/fixtures.ts';
import { enderV3KE, layFlat, sliceLayers, upright, wallThickness, type Rotation } from '../src/fea/layers.ts';
import { solveStudy } from '../src/fea/solve.ts';
import type { StudyJob } from '../src/fea/types.ts';

const near = (value: number, expected: number, part: number, what: string) =>
  assert.ok(Math.abs(value - expected) <= part * Math.abs(expected), `${what}: ${value}, expected ${expected} within ${100 * part}%`);
const w = wallThickness(enderV3KE);
/** A beam 150 x 20 x 8 mm, fixed at one end, 1 N down at the other. */
const beam = (print?: StudyJob['print'], cell = 2) => solveStudy({
  surface: box([150, 20, 8]), material: { young: 2000, poisson: 0.3, density: 1.24 }, cell,
  supports: [{ faces: [0], axes: [true, true, true] }], loads: [{ faces: [1], force: [0, 0, -1] }], print,
});
const down = (result: ReturnType<typeof beam>) => -result.loadedFaces[0][2];
const as = (core: number, rotation: Rotation = upright) => ({ rotation, profile: enderV3KE, core });

test('a printed beam bends as its walls and skins say, by hand', () => {
  // F L³ / (3 E I), and F L / (5/6 G A) for shear, which the walls carry. I is that of the outline less what the core lacks.
  const hand = (core: number, coreWide: number, coreHigh: number) => {
    const inertia = (20 * 8 ** 3 - (1 - core) * coreWide * coreHigh ** 3) / 12, area = 20 * 8 - (1 - core) * coreWide * 8;
    return 150 ** 3 / (3 * 2000 * inertia) + 150 / ((5 / 6) * (2000 / 2.6) * area);
  };
  // Lying flat: four skins of 0.2 mm above and below, and two lines of wall at the sides.
  const flat = beam(as(0.0225));
  near(hand(0.0225, 20 - 2 * w, 6.4), 1.238, 1e-3, 'by hand');
  near(down(flat), 1.238, 0.03, 'lying flat');
  near(down(beam(as(0.2))), hand(0.2, 20 - 2 * w, 6.4), 0.04, 'a stiffer core');
  // Standing on its end it has walls all round, a little thinner than the skins were.
  const standing = beam(as(0.0225, layFlat([-1, 0, 0])));
  near(down(standing), hand(0.0225, 20 - 2 * w, 8 - 2 * w), 0.05, 'standing');
  // It weighs what the slicer feeds, and the force it is held with is the whole one.
  const { plastic } = sliceLayers(box([150, 20, 8]), enderV3KE, () => {});
  near(flat.massGrams, (plastic * 1.24) / 1000, 1e-6, 'mass');
  near(flat.reactions[0][2], 1, 1e-6, 'reaction');
});

test('a printed beam against CalculiX, with the borders of shell and core exact', () => {
  // scripts/fea_printed_reference.py. The pull ends on the soft core, which dents between the walls, and that needs smaller bricks.
  const cases = [
    { force: [0, 0, -1], rotation: upright, reference: 1.18526, within: 0.03 },
    { force: [0, 1, 0], rotation: upright, reference: 0.260235, within: 0.02 },
    { force: [0, 0, -1], rotation: layFlat([-1, 0, 0]), reference: 1.19926, within: 0.02 },
    { force: [100, 0, 0], rotation: upright, reference: 0.157116, within: 0.04 },
  ] as const;
  for (const { force, rotation, reference, within } of cases) {
    const { loadedFaces: [moved] } = solveStudy({
      surface: box([150, 20, 8]), material: { young: 2000, poisson: 0.3, density: 1.24 }, cell: 2,
      supports: [{ faces: [0], axes: [true, true, true] }], loads: [{ faces: [1], force: [...force] }], print: as(0.06, rotation),
    });
    near(moved.reduce((sum, v, k) => sum + v * force[k], 0) / Math.hypot(...force), reference, within, `force ${force}`);
  }
});

test('a core as stiff as the plastic is the solid part', () => near(down(beam(as(1))), down(beam()), 1e-6, 'solid'));

test('an infill stiffness that is none is refused', () => {
  for (const core of [0, 1.5, Number.NaN]) assert.throws(() => beam(as(core)), (error: CadError) => /stiffness of the infill/.test(error.message));
});
