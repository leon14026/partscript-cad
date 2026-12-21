import assert from 'node:assert/strict';
import test from 'node:test';
import type { CadError } from '../src/engine/protocol.ts';
import { box, plateWithHole } from '../src/fea/fixtures.ts';
import { exampleProfile, region, sliceLayers, spacing, turned, upright, type LayerPlan, type PrintProfile, type Rotation } from '../src/fea/layers.ts';
import type { Surface } from '../src/fea/types.ts';

const near = (value: number, expected: number, part: number, what: string) =>
  assert.ok(Math.abs(value - expected) <= part * Math.abs(expected), `${what}: ${value}, expected ${expected} within ${100 * part}%`);
const free = () => {};
const w = 3 * spacing(exampleProfile);

/** What fills a point of a layer, x and y in mm. */
function looker(surface: Surface, profile: PrintProfile = exampleProfile) {
  const kept: Uint8Array[] = [];
  const plan = sliceLayers(surface, profile, free, ({ regions }) => kept.push(regions));
  const at = (x: number, y: number, z: number) =>
    kept[Math.floor(z / profile.layer)][Math.floor((x - plan.origin[0]) / plan.pixel) + plan.columns * Math.floor((y - plan.origin[1]) / plan.pixel)];
  return { plan, at };
}
const total = ({ volume }: LayerPlan) => volume.wall + volume.skin + volume.core;

/** A step: 40 x 30, 10 high, and 20 high where x is under 20. */
const step: Surface = (() => {
  const outline = [[0, 0], [40, 0], [40, 10], [20, 10], [20, 20], [0, 20]], positions: number[] = [], indices: number[] = [];
  for (const y of [0, 30]) for (const [x, z] of outline) positions.push(x, y, z);
  for (const [a, b, c] of [[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 5]]) indices.push(a, b, c, 6 + a, 6 + c, 6 + b);
  for (let i = 0; i < 6; i++) {
    const j = (i + 1) % 6;
    indices.push(j, i, 6 + i, j, 6 + i, 6 + j);
  }
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(indices), faceOf: new Uint32Array(indices.length / 3) };
})();

test('a box has walls, four layers under, five over and a core, by hand', () => {
  const { plan, at } = looker(box([40, 30, 20]));
  assert.equal(plan.layers, 100);
  // 0.4 mm lines at 0.2 mm lie 0.357 mm apart.
  near(w, 1.0712, 1e-4, 'three walls');
  const inner = (40 - 2 * w) * (30 - 2 * w);
  near(plan.volume.wall, (1200 - inner) * 20, 2e-3, 'walls');
  near(plan.volume.skin, inner * 9 * 0.2, 2e-3, 'skins');
  near(plan.volume.core, inner * 91 * 0.2, 2e-3, 'core');
  near(total(plan), 24000, 1e-6, 'the whole');
  near(plan.plastic, 24000 - 0.85 * inner * 18.2, 2e-3, 'plastic');
  assert.equal(plan.unsupported, 0);
  assert.deepEqual([0.5, 1.5].map((x) => at(x, 15, 10)), [region.wall, region.core]);
  assert.deepEqual([0.7, 0.9, 18.9, 19.1].map((z) => at(20, 15, z)), [region.skin, region.core, region.core, region.skin]);
  assert.equal(at(-0.05, 15, 10), region.outside);
});

test('a rib thinner than its walls is solid, and says that its lines do not fit', () => {
  const { plan } = looker(box([40, 2, 20]));
  near(plan.volume.wall, 1600, 1e-3, 'walls');
  assert.ok(plan.volume.skin + plan.volume.core < 1e-6);
  assert.ok(plan.narrow > 0.9, `${plan.narrow}`);
  assert.ok(looker(box([40, 30, 20])).plan.narrow < 0.05);
  // 3 mm leaves a strip of 0.86 x 37.9 = 32 mm² in the middle: under 70 mm² it is filled.
  assert.equal(looker(box([40, 3, 20])).at(20, 1.5, 10), region.skin);
  assert.equal(looker(box([40, 3, 20]), { ...exampleProfile, solidBelow: 0 }).at(20, 1.5, 10), region.core);
});

test('walls go round a hole, and a step has a skin under its ledge', () => {
  const plate = looker(plateWithHole([60, 40, 6], [30, 20], 6));
  near(total(plate.plan), 6 * (2400 - Math.PI * 36), 1e-3, 'the plate');
  assert.deepEqual([29, 36.5, 37.5].map((x) => plate.at(x, 20, 3)), [region.outside, region.wall, region.core]);
  const { at } = looker(step);
  assert.deepEqual([8.9, 9.1, 9.9].map((z) => at(30, 15, z)), [region.core, region.skin, region.skin]);
  assert.deepEqual([9.1, 11, 19.1].map((z) => at(10, 15, z)), [region.core, region.core, region.skin]);
});

test('turning the build turns the layers, and a ledge in the air is reported', () => {
  const block = box([40, 30, 20]);
  const side: Rotation = [[0, 1, 0], [0, 0, 1], [1, 0, 0]];
  assert.equal(looker(turned(block, side)).plan.layers, 200);
  assert.deepEqual(turned(block, upright).positions, block.positions);
  // The step upside down: 20 x 30 mm hang in the air, less the line width that the layer below carries.
  const over: Rotation = [[1, 0, 0], [0, -1, 0], [0, 0, -1]];
  near(looker(turned(step, over)).plan.unsupported, 19.6 * 30, 0.02, 'over air');
});

test('numbers that are not a print are refused', () => {
  const refuse = (profile: Partial<PrintProfile>, message: RegExp) =>
    assert.throws(() => sliceLayers(box([10, 10, 10]), { ...exampleProfile, ...profile }, free), (error: CadError) => message.test(error.message));
  refuse({ layer: 0 }, /layer height/);
  refuse({ layer: 0.5 }, /wider than the layer/);
  refuse({ walls: 1.5 }, /whole numbers/);
  refuse({ infill: 15 }, /0 to 100%/);
});
