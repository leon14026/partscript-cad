import assert from 'node:assert/strict';
import test from 'node:test';
import type { Vec3 } from '../src/engine/protocol.ts';
import { box, plateWithHole } from '../src/fea/fixtures.ts';
import { enderV3KE, layFlat, upright, wallThickness, type Rotation } from '../src/fea/layers.ts';
import { eighths, mixBricks } from '../src/fea/mix.ts';
import type { Surface } from '../src/fea/types.ts';
import { fillGrid, fitGrid, surfaceBounds } from '../src/fea/voxel.ts';

const near = (value: number, expected: number, within: number, what: string) =>
  assert.ok(Math.abs(value - expected) <= within, `${what}: ${value}, expected ${expected} within ${within}`);
const free = () => {};

function mixed(surface: Surface, cell: number, rotation: Rotation = upright, shift: Vec3 = [0, 0, 0]) {
  const grid = fitGrid(surfaceBounds(surface), cell, shift);
  const { fill } = fillGrid(surface, grid, free);
  const mix = mixBricks(surface, rotation, enderV3KE, grid, fill, free);
  const at = (x: number, y: number, z: number) => [x, y, z].map((v, k) => Math.floor((v - grid.origin[k]) / grid.h[k])).reduceRight((sum, v, k) => sum * grid.n[k] + v, 0);
  return { grid, fill, mix, at, lines: (b: number) => [...mix.lines.subarray(b * 4, b * 4 + 4)] };
}

test('the shares of a brick are together one, and have the volumes of the walls and skins', () => {
  for (const surface of [box([40, 30, 20]), plateWithHole([60, 40, 6], [30, 20], 6)]) {
    const { fill, mix } = mixed(surface, 1);
    for (let b = 0; b < fill.length; b++) near(mix.wall[b] + mix.skin[b] + mix.core[b], fill[b] > 0 ? 1 : 0, 1e-6, 'the sum');
  }
  const { fill, mix, at } = mixed(box([40, 30, 20]), 1);
  const w = wallThickness(enderV3KE), sum = (part: Float32Array) => part.reduce((total, share, b) => total + share * fill[b], 0);
  const inner = (40 - 2 * w) * (30 - 2 * w);
  near(sum(mix.wall), (1200 - inner) * 20, 60, 'walls, mm³');
  near(sum(mix.skin), inner * 1.6, 30, 'skins, mm³');
  // 0.784 of the brick at the side is wall, and 0.8 of the one at the bottom is skin.
  near(mix.wall[at(0.5, 15.5, 10.5)], w, 0.06, 'a side brick');
  near(mix.skin[at(20.5, 15.5, 0.5)], 0.8, 1e-6, 'a bottom brick');
  assert.equal(mix.core[at(20.5, 15.5, 10.5)], 1);
});

test('walls run along the sides and round a hole, and skins cross', () => {
  const { at, lines } = mixed(box([40, 30, 20]), 1);
  const check = (found: number[], expected: number[], what: string) => found.forEach((v, q) => near(v, expected[q], 0.03, `${what}, ${q}`));
  check(lines(at(20.5, 0.5, 10.5)), [1, 0, 1, 0], 'along x');
  check(lines(at(0.5, 15.5, 10.5)), [-1, 0, 1, 0], 'along y');
  // Four layers, two at 45 and two at 135 degrees.
  check(lines(at(20.5, 15.5, 0.5)), [0, 0, -1, 0], 'crossed skins');
  // Right of a hole the wall runs along y, and at 45 degrees round it along 135.
  const plate = mixed(plateWithHole([60, 40, 6], [30, 20], 6), 0.5);
  const lone = (angle: number) => plate.lines(plate.at(30 + 6.4 * Math.cos(angle), 20 + 6.4 * Math.sin(angle), 3.1));
  near(lone(0)[0], -1, 0.05, 'beside the hole');
  near(lone(Math.PI / 4)[1], -1, 0.05, 'at 45 degrees');
});

test('turning the build moves the skins to other bricks of the same part', () => {
  const { mix, at } = mixed(box([40, 30, 20]), 1, layFlat([-1, 0, 0]));
  near(mix.skin[at(0.5, 15.5, 10.5)], 0.8, 1e-6, 'the side on the bed');
  assert.equal(mix.skin[at(20.5, 15.5, 0.5)], 0);
  near(mix.wall[at(20.5, 15.5, 0.5)], wallThickness(enderV3KE), 0.06, 'the bottom is a wall now');
});

test('the bending stiffness by hand stays when the grid moves', () => {
  // A 60 x 20 x 8 mm beam with a core a twentieth as stiff: E I over E of the plastic, about the middle of its height.
  const beam = box([60, 20, 8]), core = 0.05, w = wallThickness(enderV3KE);
  const expected = (20 * 8 ** 3 - (1 - core) * (20 - 2 * w) * (8 - 1.6) ** 3) / 12;
  for (const cell of [1, 2]) for (const shift of [0, 0.25, 0.5, 0.75]) {
    const grid = fitGrid(surfaceBounds(beam), cell, [shift, shift, shift]), fine = eighths(grid);
    const { fill } = fillGrid(beam, fine, free);
    const mix = mixBricks(beam, upright, enderV3KE, fine, fill, free);
    const [nx, ny, nz] = fine.n, i = nx >> 1;
    let stiffness = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) {
      // The solver takes the strain at its integration points, h / (2 √3) from the middle of the brick.
      const b = i + nx * (j + ny * k), middle = grid.origin[2] + ((k >> 1) + 0.5) * grid.h[2] - 4;
      const z = middle + ((k % 2 ? 1 : -1) * grid.h[2]) / (2 * Math.sqrt(3));
      stiffness += fill[b] * (mix.wall[b] + mix.skin[b] + core * mix.core[b]) * fine.h[1] * fine.h[2] * z * z;
    }
    // A skin of 0.8 mm is thinner than an eighth of the larger bricks, which shows when the grid does not start at the face.
    near(stiffness / expected, 1, cell === 1 ? 0.035 : 0.09, `bricks of ${cell} mm moved by ${shift}`);
  }
});
