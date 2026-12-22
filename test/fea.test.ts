import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { OcctKernel } from 'occt-wasm';
import { analysisSurface, previewSolid } from '../src/engine/solid.ts';
import { isotropic } from '../src/fea/brick.ts';
import { FeaClient, type FeaWorker } from '../src/fea/client.ts';
import { benchmarkMaterial, benchmarks, box, endFaces, plateWithHole, type Benchmark, ring } from '../src/fea/fixtures.ts';
import { buildLevel, stiffnessTimes, type Level } from '../src/fea/level.ts';
import { solveStudy } from '../src/fea/solve.ts';
import type { StudyJob, StudyResult, Surface } from '../src/fea/types.ts';
import { fillGrid, fitGrid, surfaceBounds, surfaceVolume, type Grid } from '../src/fea/voxel.ts';
import type { Vec3 } from '../src/engine/protocol.ts';

const kernel = await OcctKernel.init();
after(() => kernel.releaseAll());

const near = (value: number, expected: number, part: number, what: string) =>
  assert.ok(Math.abs(value - expected) <= part * Math.abs(expected), `${what}: ${value}, expected ${expected} within ${100 * part}%`);
const free = () => {};
const steel = isotropic(benchmarkMaterial);

function levelOf(surface: Surface, cell: number, shift?: Vec3) {
  const grid = fitGrid(surfaceBounds(surface), cell, shift);
  return { grid, level: buildLevel(fillGrid(surface, grid, free), grid.n, grid.h, steel) };
}

/** The movement of every node as a function of where it is. */
function field(level: Level, grid: Grid, move: (x: number, y: number, z: number) => number[]) {
  const u = new Float64Array(level.nodes * 3);
  level.lattice.forEach((l, node) => {
    const i = l % (grid.n[0] + 1), j = Math.floor(l / (grid.n[0] + 1)) % (grid.n[1] + 1), k = Math.floor(l / ((grid.n[0] + 1) * (grid.n[1] + 1)));
    u.set(move(grid.origin[0] + i * grid.h[0], grid.origin[1] + j * grid.h[1], grid.origin[2] + k * grid.h[2]), node * 3);
  });
  return u;
}

const solve = (name: Benchmark, cell: number, extra: Partial<StudyJob> = {}) => solveStudy({ ...benchmarks[name].job, cell, ...extra });
const moved = (name: Benchmark, result: StudyResult) => result.loadedFaces[0][benchmarks[name].axis];

/** Two surfaces as one. */
function together(a: Surface, b: Surface, shift: Vec3): Surface {
  const count = a.positions.length / 3;
  return {
    positions: Float64Array.from([...a.positions, ...[...b.positions].map((v, i) => v + shift[i % 3])]),
    indices: Uint32Array.from([...a.indices, ...[...b.indices].map((i) => i + count)]),
    faceOf: Uint32Array.from([...a.faceOf, ...[...b.faceOf].map((f) => f + 10)]),
  };
}

test('a rigid movement makes no force, also in bricks that are partly full', () => {
  const surface = plateWithHole([30, 20, 5], [12, 9], 4);
  const { level, grid } = levelOf(surface, 2.5, [0.3, 0.6, 0.2]);
  assert.ok(level.parts.length > 0 && level.partOf.some((p) => p < 0), 'the plate has both kinds of brick');
  const out = new Float64Array(level.nodes * 3);
  for (const move of [() => [1, 0, 0], () => [0, 1, 0], () => [0, 0, 1], (_x: number, y: number, z: number) => [0, -z, y], (x: number, _y: number, z: number) => [z, 0, -x], (x: number, y: number) => [-y, x, 0]]) {
    stiffnessTimes(level, field(level, grid, move), out);
    assert.ok(Math.max(...out.map(Math.abs)) < 1e-7, `largest force ${Math.max(...out.map(Math.abs))} N`);
  }
});

test('a constant strain leaves the inside in balance and gives the stress worked out by hand', () => {
  const { level, grid } = levelOf(box([8, 6, 4]), 2);
  const u = field(level, grid, (x, y, z) => [0.001 * x + 0.002 * y, 0.0005 * y, -0.001 * z + 0.0004 * x]);
  const out = new Float64Array(level.nodes * 3);
  stiffnessTimes(level, u, out);
  let inside = 0;
  level.lattice.forEach((l, node) => {
    const at = [l % 5, Math.floor(l / 5) % 4, Math.floor(l / 20)];
    if (at.some((v, k) => v === 0 || v === grid.n[k])) return;
    inside++;
    for (let a = 0; a < 3; a++) assert.ok(Math.abs(out[node * 3 + a]) < 1e-9);
  });
  assert.equal(inside, 3 * 2 * 1);
  // lambda = 2000 * 0.3 / (1.3 * 0.4) = 1153.846, 2 G = 1538.462, trace of the strain 0.0005: xx = 0.576923 + 1.538462 MPa on 24 mm².
  // The end x = 8 also carries xy = 769.231 * 0.002 = 1.538462 MPa along y.
  const end = [0, 0, 0];
  level.lattice.forEach((l, node) => { if (l % 5 === 4) for (let a = 0; a < 3; a++) end[a] += out[node * 3 + a]; });
  near(end[0], 24 * 2.115385, 1e-6, 'pull on the end');
  near(end[1], 24 * 1.538462, 1e-6, 'shear on the end');
});

test('the point by point product equals the block product for a full brick', () => {
  const full = { fill: new Float32Array([1]), partOf: new Int32Array([-1]), parts: new Float64Array(0) };
  const points = { fill: new Float32Array([1]), partOf: new Int32Array([0]), parts: new Float64Array(8).fill(1 / 8) };
  const [a, b] = [full, points].map((filling) => buildLevel(filling, [1, 1, 1], [1, 2, 0.7], steel));
  const u = Float64Array.from({ length: 24 }, (_, i) => Math.sin(i * i + 1));
  const x = new Float64Array(24), y = new Float64Array(24);
  stiffnessTimes(a, u, x);
  stiffnessTimes(b, u, y);
  const largest = Math.max(...x.map(Math.abs));
  x.forEach((v, i) => assert.ok(Math.abs(v - y[i]) < 1e-12 * largest));
  a.inverse.forEach((v, i) => near(b.inverse[i], v, 1e-12, 'diagonal'));
});

test('bricks hold the exact volume of the part wherever the grid falls', () => {
  // 10 x 10 x 10 on 5 mm bricks moved by 0.3, 0.5 and 0.2 of a brick: 3 x 3 x 3 bricks, and the corner one is 0.7 x 0.5 x 0.8 full.
  const cube = box([10, 10, 10]);
  const grid = fitGrid(surfaceBounds(cube), 5, [0.3, 0.5, 0.2]);
  const { fill, partOf, parts } = fillGrid(cube, grid, free);
  assert.deepEqual(grid.n, [3, 3, 3]);
  near(fill[0], 0.7 * 0.5 * 0.8, 1e-6, 'first brick');
  near(fill[13], 1, 1e-6, 'middle brick');
  near(fill.reduce((sum, v) => sum + v, 0) * 125, 1000, 1e-6, 'volume');
  // The material of the first brick lies between 0.3 and 1 along x, so its centre is at 0.65.
  const [low, high] = [0.5 - Math.sqrt(1 / 12), 0.5 + Math.sqrt(1 / 12)];
  let centre = 0;
  for (let g = 0; g < 8; g++) centre += parts[partOf[0] * 8 + g] * (g & 1 ? high : low);
  near(centre / fill[0], 0.65, 1e-6, 'centre of the first brick');

  const plate = plateWithHole([100, 40, 10], [50, 20], 6);
  near(surfaceVolume(plate), 40_000 - Math.PI * 36 * 10, 1e-4, 'plate volume');
  for (const shift of [[0, 0, 0], [0.37, 0.81, 0.13]] as Vec3[]) {
    const g = fitGrid(surfaceBounds(plate), 2, shift);
    const sum = fillGrid(plate, g, free).fill.reduce((total, v) => total + v, 0) * g.h[0] * g.h[1] * g.h[2];
    near(sum, surfaceVolume(plate), 3e-4, `volume of the plate in bricks moved by ${shift}`);
  }
});

test('the 100 mm bar of the plan: 1 MPa and 0.05 mm', () => {
  const result = solve('bar', 2.5);
  near(moved('bar', result), 0.05, 1e-6, 'elongation');
  near(result.probes[0].stress[0], 1, 1e-6, 'stress along the bar');
  for (const other of result.probes[0].stress.slice(1)) assert.ok(Math.abs(other) < 1e-6);
  near(result.reactions[0][0], -100, 1e-6, 'reaction');
  assert.ok(result.forceImbalance < 1e-3 && result.momentImbalance < 1e-3);
  // Half of 100 N times 0.05 mm.
  near(result.strainEnergy, 2.5, 1e-6, 'strain energy');
  // 10,000 mm³ at 1.24 g/cm³.
  near(result.massGrams, 12.4, 1e-6, 'mass');
});

test('beam and plate come within 5% of the reference with four bricks through the thickness, and closer with more', () => {
  for (const name of ['beam', 'plate-pull', 'plate-bend'] as const) {
    const { reference } = benchmarks[name];
    let last = Infinity;
    for (const cell of [2.5, 2, 1.25]) {
      const result = solve(name, cell);
      const error = Math.abs(moved(name, result) / reference - 1);
      assert.ok(error < 0.05, `${name} at ${cell} mm is off by ${(100 * error).toFixed(2)}%`);
      assert.ok(error < last, `${name} at ${cell} mm is off by ${error}, and was off by ${last} on larger bricks`);
      last = error;
      assert.ok(result.iterations < 25, `${name} took ${result.iterations} steps`);
      assert.ok(result.residual < 1e-6 && result.forceImbalance < 1e-3 && result.momentImbalance < 1e-3);
      // One force: the energy is half of it times how far it moves.
      near(result.strainEnergy, (Math.hypot(...result.applied) * Math.abs(moved(name, result))) / 2, 1e-5, 'energy');
    }
  }
  // PL³/(3EI) = 1 * 200³ / (3 * 2000 * 10⁴/12) = 1.6 mm. Shear and the clamp change it by a few parts in a thousand at this length.
  near(moved('beam', solve('beam', 1.25)), -1.6, 0.015, 'beam formula');
});

test('with five bricks through the thickness, the answer stays within 5% wherever the grid falls', () => {
  for (const name of ['beam', 'plate-bend'] as const) {
    // A brick 20% full on one side is the worst case found in steps of a tenth of a brick (-3.3% and -3.6%).
    for (const shift of [[0, 0, 0], [0, 0, 0.5], [0, 0.4, 0.2]] as Vec3[]) near(moved(name, solve(name, 2, { shift })), benchmarks[name].reference, 0.04, `${name} moved by ${shift}`);
  }
});

test('both preconditioners give the same answer, and twice the load moves twice as far', () => {
  const fast = solve('plate-bend', 2.5), slow = solve('plate-bend', 2.5, { preconditioner: 'jacobi' });
  near(moved('plate-bend', fast), moved('plate-bend', slow), 1e-6, 'preconditioner');
  assert.ok(fast.iterations * 5 < slow.iterations);
  const double = solve('plate-bend', 2.5, { loads: [{ faces: [1], force: [0, 0, -20] }] });
  near(moved('plate-bend', double), 2 * moved('plate-bend', fast), 1e-6, 'load');
});

test('a round loaded face keeps the total force and its moment', () => {
  // 30 N down on the wall of the hole, 50 mm from the fixed end: the reaction is 30 N up and the solver checks the 1,500 N·mm itself.
  const result = solve('plate-bend', 2.5, { loads: [{ faces: [6], force: [0, 0, -30] }] });
  near(result.reactions[0][2], 30, 1e-6, 'reaction');
  assert.ok(result.momentImbalance < 1e-6, `moment out by ${result.momentImbalance}`);
});

test('the memory estimate covers what is allocated', () => {
  for (const [name, cell] of [['plate-bend', 1.25], ['beam', 1.25]] as const) {
    const { estimatedBytes, allocatedBytes } = solve(name, cell);
    assert.ok(estimatedBytes >= allocatedBytes, `${name}: estimated ${estimatedBytes}, allocated ${allocatedBytes}`);
    assert.ok(estimatedBytes - 8e6 < 1.6 * allocatedBytes, `${name}: estimated ${estimatedBytes}, allocated ${allocatedBytes}`);
  }
});

test('a study that cannot be trusted is refused with what to change', () => {
  const { job } = benchmarks['plate-bend'];
  const refuse = (change: Partial<StudyJob>, message: RegExp) => assert.throws(() => solveStudy({ ...job, cell: 5, ...change }), { name: 'CadError', message });
  refuse({ supports: [] }, /Fix at least one face/);
  refuse({ supports: [{ faces: [0], axes: [true, false, false] }] }, /can still (slide along [yz]|turn about x)/);
  refuse({ supports: [{ point: [0, 0, 0], axes: [true, true, true] }] }, /can still turn about/);
  refuse({ supports: [{ faces: [99], axes: [true, true, true] }] }, /fixed face is not on this part/);
  refuse({ loads: [{ faces: [], force: [1, 0, 0] }] }, /loaded face is not on this part/);
  refuse({ loads: [{ faces: [1], force: [0, 0, 0] }] }, /force or a moment that is not zero/);
  refuse({ loads: [{ faces: [0], force: [0, 0, -10] }] }, /only on nodes that are fixed/);
  refuse({ material: { ...benchmarkMaterial, young: NaN } }, /Young's modulus/);
  refuse({ material: { ...benchmarkMaterial, poisson: 0.49 } }, /Rubber-like/);
  refuse({ cell: 0 }, /brick size must be a positive/);
  refuse({ limits: { timeMs: -1 } }, /was stopped, so there is no result/);
  // Two cubes 0.1 mm apart: one brick bridges the gap, so only the surface can tell.
  const pair = together(box([10, 10, 10]), box([10, 10, 10]), [10.1, 0, 0]);
  refuse({ surface: pair, loads: [{ faces: [11], force: [1, 0, 0] }] }, /2 separate bodies/);
  const open = box([10, 10, 10]);
  refuse({ surface: { ...open, indices: open.indices.slice(6), faceOf: open.faceOf.slice(2) }, supports: [{ faces: [2], axes: [true, true, true] }] }, /not closed \(4 open edges\)/);
});

test('a cavity is not a second body, and it is left empty', () => {
  // A 10 mm cube with a 4 mm one, turned inside out, in the middle.
  const inner = box([4, 4, 4]);
  inner.indices.reverse();
  const hollow = together(box([10, 10, 10]), inner, [3, 3, 3]);
  const result = solveStudy({ surface: hollow, material: benchmarkMaterial, cell: 1, supports: [{ faces: [0], axes: [true, true, true] }], loads: [{ faces: [1], force: [10, 0, 0] }] });
  near(result.cellVolume, 1000 - 64, 1e-6, 'volume');
  assert.equal(result.activeCells, 1000 - 64);
});

test('a grid that would not fit is refused before it is made, and the size it offers does fit', () => {
  const started = performance.now();
  let message = '';
  try {
    solve('plate-bend', 0.1);
  } catch (error) {
    message = (error as Error).message;
  }
  // 40 million bricks.
  assert.match(message, /^Bricks of 0\.1 mm would need about [\d,]+ MB, and the limit is 512 MB\. Use bricks of [\d.]+ mm or larger\.$/);
  assert.ok(performance.now() - started < 1_000);
  const offered = Number(/Use bricks of ([\d.]+) mm/.exec(message)![1]);
  assert.ok(offered > 0.2 && offered < 0.6, `offered ${offered}`);
});

/** A worker that answers only when told to. */
class QuietWorker implements FeaWorker {
  onmessage: FeaWorker['onmessage'] = null;
  onerror: FeaWorker['onerror'] = null;
  ended = false;
  postMessage() {}
  terminate() { this.ended = true; }
  answer(message: string) { this.onmessage?.({ data: { kind: 'error', message } } as MessageEvent); }
}

test('the client ends the worker on cancel, on time and on a failure, and is ready again after each', async () => {
  const workers: QuietWorker[] = [];
  const client = new FeaClient(() => workers[workers.push(new QuietWorker()) - 1]);
  const job = { ...benchmarks.bar.job, cell: 5 };

  const first = client.solve(job);
  await assert.rejects(client.solve(job), /already running/);
  client.cancel();
  await assert.rejects(first, /cancelled/);
  assert.ok(workers[0].ended && !client.busy);

  const second = client.solve(job);
  workers[0].answer('a late reply of the first');
  assert.ok(client.busy, 'a late reply does not end the second study');
  workers[1].answer('Too thin.');
  await assert.rejects(second, /Too thin/);
  assert.ok(workers[1].ended && !client.busy);

  await assert.rejects(client.solve({ ...job, limits: { timeMs: -1_990 } }), /took too long/);
  assert.ok(workers[2].ended && !client.busy);
});

test('the surface of an exact part is closed, close to the solid, and numbered like the preview', () => {
  const hole = kernel.translate(kernel.makeCylinder(6, 10), 50, 20, 0);
  const cut = kernel.cut(kernel.makeBox(100, 40, 10), hole);
  const shape = kernel.fromBREPBinary(kernel.toBREPBinary(kernel.getSubShapes(cut, 'solid')[0]));
  const before = previewSolid(kernel, shape);
  const surface = analysisSurface(kernel, shape);
  near(surfaceVolume(surface), 40_000 - Math.PI * 36 * 10, 3e-4, 'volume');
  const areas = (positions: ArrayLike<number>, indices: Uint32Array, faceOf: Uint32Array) => {
    const out = new Float64Array(7);
    faceOf.forEach((face, t) => {
      const [a, b, c] = [0, 1, 2].map((q) => [0, 1, 2].map((k) => positions[indices[t * 3 + q] * 3 + k]));
      const u = b.map((v, k) => v - a[k]), w = c.map((v, k) => v - a[k]);
      out[face] += Math.hypot(u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]) / 2;
    });
    return out;
  };
  const [shown, analysed] = [areas(before.positions, before.indices, before.faceOf), areas(surface.positions, surface.indices, surface.faceOf)];
  shown.forEach((area, face) => near(analysed[face], area, 5e-3, `face ${face}`));

  const { low, high } = endFaces(surface);
  const result = solveStudy({ surface, material: benchmarkMaterial, cell: 2.5, supports: [{ faces: low, axes: [true, true, true] }], loads: [{ faces: high, force: [0, 0, -10] }] });
  near(result.loadedFaces[0][2], moved('plate-bend', solve('plate-bend', 2.5)), 1e-3, 'the same plate from the kernel');
});

test('a hole that is held and a round outside that is loaded: a ring, by formula', () => {
  // Hole a = 5, outside b = 15, t = 10 mm, F = 100 N sideways spread evenly over the outside. With no Poisson effect plane stress is exact:
  // u = F / (16 pi G t) (6 ln(b/a) + 2 (b² - a²)² / (3a⁴ + b⁴)) = 100 / (16 pi 1000 10) (6.592 + 1.524) = 0.001615 mm, from Muskhelishvili's
  // potentials with kappa = 3.
  const a = 5, b = 15, expected = (100 / (16 * Math.PI * 1000 * 10)) * (6 * Math.log(b / a) + (2 * (b * b - a * a) ** 2) / (3 * a ** 4 + b ** 4));
  assert.ok(Math.abs(expected - 0.0016145) < 1e-6);
  const solve = (cell: number, at: number) => solveStudy({
    surface: ring(a, b, 10), material: { young: 2000, poisson: 0, density: 1 }, cell, shift: [at, at, 0],
    supports: [{ faces: [0], axes: [true, true, true] }], loads: [{ faces: [1], force: [100, 0, 0] }],
  });
  for (const [cell, within] of [[1.5, 0.08], [1, 0.07], [0.7, 0.02]]) for (const at of [0, 0.3, 0.5]) {
    const share = solve(cell, at).loadedFaces[0][0] / expected;
    assert.ok(Math.abs(share - 1) < within, `bricks of ${cell} mm moved by ${at}: ${share}`);
  }
});
