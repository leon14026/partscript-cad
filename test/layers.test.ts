import assert from 'node:assert/strict';
import test from 'node:test';
import type { CadError } from '../src/engine/protocol.ts';
import { box, plateWithHole } from '../src/fea/fixtures.ts';
import { bedLines, layerPicture } from '../src/fea/plot.ts';
import { exampleProfile, layFlat, printLayers, region, sliceLayers, spacing, turned, upright, wallThickness, enderV3KE, type LayerPlan, type PrintProfile, type Rotation } from '../src/fea/layers.ts';
import type { Surface } from '../src/fea/types.ts';

const near = (value: number, expected: number, part: number, what: string) =>
  assert.ok(Math.abs(value - expected) <= part * Math.abs(expected), `${what}: ${value}, expected ${expected} within ${100 * part}%`);
const free = () => {};
const w = wallThickness(exampleProfile);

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
  // Lines of skins and core run a quarter of a line into the walls and turn along them, so a band of 0.457 mm is laid twice.
  const edge = spacing(exampleProfile) + 0.25 * 0.4, ring = inner - (40 - 2 * w - 2 * edge) * (30 - 2 * w - 2 * edge);
  near(edge, 0.4571, 1e-3, 'the band');
  near(plan.plastic, 24000 - 0.85 * inner * 18.2 + ring * (1.8 + 0.15 * 18.2), 2e-3, 'plastic');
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
  near(wallThickness(enderV3KE), 0.7842, 1e-3, 'two walls of the Ender-3 V3 KE');
  refuse({ layer: 0.38, outer: 0.35 }, /wider than the layer/);
  refuse({ walls: 1.5 }, /whole numbers/);
  refuse({ infill: 15 }, /0 to 100%/);
});

test('a side laid on the bed looks down, and the turn is about the vertical', () => {
  assert.deepEqual(layFlat([0, 0, -1]), upright);
  const round = (r: Rotation) => r.map((row) => row.map((v) => Math.round(v * 1e9) / 1e9 + 0));
  assert.deepEqual(round(layFlat([0, 0, -1], 90)), [[0, -1, 0], [1, 0, 0], [0, 0, 1]]);
  // On its -X side the part stands along its own x.
  assert.deepEqual(layFlat([-1, 0, 0])[2], [1, 0, 0]);
  for (const down of [[1, 2, 3], [0, 0, 1], [-1, 0, 0]] as const) {
    const r = layFlat([...down], 30), size = Math.hypot(...down);
    r.forEach((row, i) => r.forEach((other, j) => assert.ok(Math.abs(row.reduce((sum, v, k) => sum + v * other[k], 0) - (i === j ? 1 : 0)) < 1e-12)));
    down.forEach((v, k) => assert.ok(Math.abs(r[2][k] + v / size) < 1e-12));
    // Right handed, so nothing is mirrored.
    assert.ok(r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1]) - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0]) + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]) > 0.999);
  }
});

test('a layer is drawn on the part in its own coordinates', () => {
  // 40 x 30 x 20 standing on its -X side: 200 layers along x. After layer 50 it is printed to x = 10.
  const block = box([40, 30, 20]), rotation = layFlat([-1, 0, 0]);
  const layers = printLayers(block, rotation, exampleProfile, free);
  assert.equal(layers.layers, 200);
  assert.equal(layers.starts.length, 201);
  const { positions, colors } = layerPicture(block, layers, rotation, 49);
  assert.equal(positions.length, colors.length);
  const high = [0, 1, 2].map((k) => Math.max(...Array.from(positions).filter((_, i) => i % 3 === k)));
  assert.ok(Math.abs(high[0] - 10.004) < 1e-3, `${high}`);
  // The squares of the layer reach over the edge by less than one of them.
  assert.ok(high[1] >= 30 && high[1] < 30.15 && high[2] >= 20 && high[2] < 20.15, `${high}`);
  // What lies on the layer is as large as the layer.
  let area = 0;
  for (let i = 0; i < positions.length; i += 9) {
    if (![0, 3, 6].every((k) => positions[i + k] > 10.003)) continue;
    const [a, b] = [3, 6].map((q) => [1, 2].map((k) => positions[i + q + k] - positions[i + k]));
    area += Math.abs(a[0] * b[1] - a[1] * b[0]) / 2;
  }
  // Rows overlap by a tenth.
  near(area / 1.1, 600, 0.02, 'the layer');
  const bed = bedLines(block.positions, rotation).filter((_, i) => i % 3 === 0);
  assert.ok(Math.abs(Math.min(...bed)) < 1e-9 && Math.max(...bed) > 5);
});
