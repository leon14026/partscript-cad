import assert from 'node:assert/strict';
import test from 'node:test';
import { bandColors, bandedPlot, besideFace, highest, skinValues } from '../src/fea/contour.ts';
import { benchmarks } from '../src/fea/fixtures.ts';
import { enderV3KE, layFlat } from '../src/fea/layers.ts';
import { solveStudy } from '../src/fea/solve.ts';
import type { Skin } from '../src/fea/types.ts';

const near = (value: number, expected: number, part: number, what: string) =>
  assert.ok(Math.abs(value - expected) <= part * Math.abs(expected), `${what}: ${value}, expected ${expected} within ${100 * part}%`);
const one = (...stress: number[]): Skin => ({ positions: new Float32Array(3), displacement: new Float32Array(3), stress: Float32Array.from(stress), faceOf: new Uint32Array(1) });

test('one number from a stress, by hand', () => {
  // 100 one way is 100. Pure shear of 10 is √3 x 10 = 17.32, a pull of 10 and a pressure of 10. The same all round is nothing to von Mises.
  near(skinValues(one(100, 0, 0, 0, 0, 0), 'equivalent')[0], 100, 1e-6, 'pull');
  near(skinValues(one(0, 0, 0, 0, 0, 10), 'equivalent')[0], 17.3205, 1e-5, 'shear');
  near(skinValues(one(0, 0, 0, 0, 0, 10), 'tension')[0], 10, 1e-6, 'tension');
  near(skinValues(one(0, 0, 0, 0, 0, 10), 'compression')[0], 10, 1e-6, 'compression');
  assert.ok(skinValues(one(-50, -50, -50, 0, 0, 0), 'equivalent')[0] < 1e-6);
  assert.equal(skinValues(one(-50, -50, -50, 0, 0, 0), 'tension')[0], 0);
  near(skinValues(one(5, 0, 0, 0, 0, 0), 'open', layFlat([-1, 0, 0]))[0], 5, 1e-6, 'between the layers');
});

test('a triangle is cut where one band ends and the next begins', () => {
  // The value is x, from 0 to 9, so band k is from x = k to k + 1. The area right of x is (9 - x)² / 2.
  const { positions: p, colors } = bandedPlot(Float32Array.from([0, 0, 0, 9, 0, 0, 0, 9, 0]), Float32Array.from([0, 9, 0]), 9);
  const area = new Map<number, number>();
  for (let t = 0; t < p.length; t += 9) {
    const middle = (p[t] + p[t + 3] + p[t + 6]) / 3, k = Math.floor(middle);
    area.set(k, (area.get(k) ?? 0) + Math.abs((p[t + 3] - p[t]) * (p[t + 7] - p[t + 1]) - (p[t + 6] - p[t]) * (p[t + 4] - p[t + 1])) / 2);
    const red = parseInt(bandColors[k].slice(1, 3), 16);
    near(colors[t], red * (0.88 + 0.12 * 0.84), 1e-5, `colour of band ${k}`);
  }
  for (let k = 0; k < 9; k++) near(area.get(k)!, ((9 - k) ** 2 - (8 - k) ** 2) / 2, 1e-5, `band ${k}`);
  // Above the top of the scale everything has the last colour.
  assert.equal(bandedPlot(Float32Array.from([0, 0, 0, 9, 0, 0, 0, 9, 0]), Float32Array.from([20, 30, 40]), 9).positions.length, 9);
});

test('the surface stress of a bent beam and of a plate with a hole', () => {
  // Beam 200 x 10 x 10 mm, 1 N at the end: 6 x 1 x 100 / 1000 = 0.6 MPa on top in the middle.
  const beam = solveStudy({ ...benchmarks.beam.job, cell: 2, skin: true }).skin!, along = skinValues(beam, 'tension'), across = skinValues(beam, 'compression');
  let found = 0;
  along.forEach((value, c) => {
    const [x, , z] = beam.positions.subarray(c * 3, c * 3 + 3);
    if (Math.abs(x - 100) > 1.5 || (z > 0.01 && z < 9.99)) return;
    near(z > 5 ? value : across[c], (6 * (200 - x)) / 1000, 0.02, `at ${x}, ${z}`);
    found++;
  });
  assert.ok(found > 10);
  // The plate, pulled: 0.84 MPa at the top of the hole in CalculiX, and by Howland 2.36 x 100 / (28 x 10) = 0.843. Bricks of 1.5 mm give 12% less.
  const plate = solveStudy({ ...benchmarks['plate-pull'].job, cell: 1.5, skin: true }).skin!;
  const values = skinValues(plate, 'equivalent').map((value, c) => (plate.faceOf[Math.floor(c / 3)] === 6 ? value : 0)), peak = highest(plate, values);
  near(peak.value, 0.843, 0.15, 'hole');
  assert.ok(Math.abs(peak.at[0] - 50) < 2 && Math.abs(Math.abs(peak.at[1] - 20) - 6) < 0.3, `at ${peak.at}`);
  assert.ok(besideFace(plate, peak.at, new Set([6]), 0.1) && !besideFace(plate, peak.at, new Set([0, 1]), 5));
});

test('the surface of a print shows the stress of its walls, not of its infill', () => {
  // A bar pulled with 100 N, free to narrow. Walls and infill lengthen alike, so the walls have E x the strain anywhere away from the ends.
  const { skin, loadedFaces } = solveStudy({ ...benchmarks.bar.job, probes: undefined, cell: 2, skin: true, print: { rotation: layFlat([-1, 0, 0]), profile: enderV3KE, core: 0.06 } });
  const values = skinValues(skin!, 'open', layFlat([-1, 0, 0]));
  values.forEach((value, c) => {
    if (Math.abs(skin!.positions[c * 3] - 50) < 10 && [0, 10].includes(skin!.positions[c * 3 + 1])) near(value, 2000 * loadedFaces[0][0] / 100, 0.06, 'walls');
  });
});
