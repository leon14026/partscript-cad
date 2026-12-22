import { CadError, type Vec3 } from '../engine/protocol.ts';
import { checkFaces, checkHeld, faceAverage, isFaceSupport, nodePosition, supportNodes, supportPlanes } from './boundary.ts';
import { isotropic, strainMatrix } from './brick.ts';
import { plasticStress } from './damage.ts';
import { buildLevel, dot, freeTimes, hold, stiffnessTimes, type Level } from './level.ts';
import { jacobi, multigrid, type Preconditioner } from './multigrid.ts';
import { leastCore, printedFilling } from './mix.ts';
import { nodeStresses } from './stress.ts';
import { shearShare } from './twist.ts';
import { largestMovement, movedSkin, movementAt } from './skin.ts';
import { clock, defaultLimits, type Clock, type FeaProgress, type Material, type Probe, type StudyJob, type StudyResult } from './types.ts';
import { checkSurface, fillGrid, fitGrid, joinedGroups, surfaceBounds, thinShare, type Grid } from './voxel.ts';

/** The solution stops when |f - K u| is this small a part of |f|, and is refused if a fresh check finds it above `acceptedResidual`. */
export const tolerance = 1e-8;
const acceptedResidual = 1e-6;
/** The reactions must balance the load to this part of it. */
export const acceptedImbalance = 1e-3;

/**
 * Bytes of typed arrays for a grid. `cells` is the number of bricks in the box, `active` those with material and `partial` those partly full.
 * It is asked twice: before the box is allocated, with what the volume alone says, and before the solver's own arrays are.
 * test/fea.test.ts compares it with a count of what is allocated.
 */
export function estimateBytes(cells: number, active: number, partial = 0) {
  const nodes = active * 1.15;
  const finest = cells * (4 + 4 + 4 + 4) + active * (4 + 32 + 4) + partial * 64 + nodes * (4 + 3 * 1 + 3 * 8);
  // Conjugate gradients keep six vectors and the smoother three. The coarser grids add about a seventh of it all, more for a thin part.
  const vectors = nodes * 3 * 8 * 9;
  return Math.round((finest + vectors) * 1.25 + 8e6);
}

const megabytes = (bytes: number) => Math.ceil(bytes / 1024 / 1024).toLocaleString('en-US');

function checkBudget(bytes: number, limit: number, cell: number) {
  if (bytes <= limit) return;
  const larger = cell * Math.cbrt(bytes / limit) * 1.05;
  throw new CadError(`Bricks of ${Number(cell.toPrecision(3))} mm would need about ${megabytes(bytes)} MB, and the limit is ${megabytes(limit)} MB. Use bricks of ${Number(larger.toPrecision(2))} mm or larger.`);
}

function checkInput({ material, cell, loads, supports, print, probes }: StudyJob) {
  const { young, poisson, density } = material;
  if (!(young > 0) || !Number.isFinite(young)) throw new CadError("Young's modulus must be a positive number of MPa. PLA is about 2,000 to 3,500.");
  if (!(poisson > -1 && poisson < 0.5)) throw new CadError("Poisson's ratio must be above -1 and below 0.5. Most plastics are near 0.35.");
  // Full integration makes these bricks far too stiff when the material can hardly change volume.
  if (poisson > 0.45) throw new CadError("Poisson's ratio above 0.45 needs a different kind of element. Rubber-like materials such as TPU are not supported.");
  if (!(density > 0) || !Number.isFinite(density)) throw new CadError('The density must be a positive number of g/cm³. PLA is about 1.24.');
  if (!(cell > 0) || !Number.isFinite(cell)) throw new CadError('The brick size must be a positive number of mm.');
  const given = loads.map(({ force, moment }) => [...force, ...(moment ?? [])]);
  if (!given.length || given.some((load) => load.some((v) => !Number.isFinite(v))) || !given.some((load) => Math.hypot(...load) > 0)) {
    throw new CadError('Give a force or a moment that is not zero.');
  }
  if (print && !(print.core > 0 && print.core <= 1)) throw new CadError('The stiffness of the infill must be above 0 and at most 100% of the solid plastic.');
  // The stress at a point of a mixed brick is neither that of the plastic nor that of the core.
  if (print && probes?.length) throw new Error('Stress is not worked out for a printed part.');
  if (!supports.length) throw new CadError('Fix at least one face, or the part would fly away.');
}

interface Iterations {
  iterations: number;
}

/** Preconditioned conjugate gradients on the free degrees of freedom. Leaves the answer in x, or throws. */
export function conjugateGradients(level: Level, f: Float64Array, x: Float64Array, precondition: Preconditioner, tick: Clock, report: (iteration: number, residual: number) => void, patience: number): Iterations {
  const size = f.length;
  const r = f.slice(), z = new Float64Array(size), p = new Float64Array(size), q = new Float64Array(size);
  const start = Math.sqrt(dot(f, f));
  x.fill(0);
  let rz = 0;
  let mark = 1, markAt = 0;
  for (let iteration = 1; ; iteration++) {
    tick();
    precondition(r, z);
    const next = dot(r, z);
    if (!(next > 0) || !Number.isFinite(next)) throw new CadError('The solver lost its way on this part, so there is no result. Try another brick size.');
    const beta = iteration === 1 ? 0 : next / rz;
    rz = next;
    for (let i = 0; i < size; i++) p[i] = z[i] + beta * p[i];
    freeTimes(level, p, q);
    const curvature = dot(p, q);
    if (!(curvature > 0) || !Number.isFinite(curvature)) throw new CadError('The solver lost its way on this part, so there is no result. Try another brick size.');
    const alpha = rz / curvature;
    for (let i = 0; i < size; i++) {
      x[i] += alpha * p[i];
      r[i] -= alpha * q[i];
    }
    const residual = Math.sqrt(dot(r, r)) / start;
    report(iteration, residual);
    if (residual <= tolerance) return { iterations: iteration };
    if (residual < mark / 2) {
      mark = residual;
      markAt = iteration;
    } else if (iteration - markAt > patience) {
      throw new CadError(`The solver stopped getting closer after ${iteration} steps, so there is no result. Try another brick size, or fix a larger face.`);
    }
  }
}

function massOf(volume: number, { density }: Material) {
  return (volume * density) / 1000;
}

const levelBytes = (level: Level) => [level.cellAt, level.corners, level.partOf, level.parts, level.lattice, level.nodeAt, level.blocks, level.held, level.inverse].reduce((sum, a) => sum + a.byteLength, 0);

function readProbe(at: Vec3, grid: Grid, level: Level, cellOf: Int32Array, material: Float64Array, u: Float64Array): Probe {
  const p = at.map((v, k) => (v - grid.origin[k]) / grid.h[k]);
  const move = new Float64Array(3);
  const cell = movementAt(grid, level, cellOf, u, p[0], p[1], p[2], move);
  const displacement: Vec3 = [move[0], move[1], move[2]];
  const strain = new Float64Array(6);
  const b = strainMatrix(grid.h, 0, 0, 0);
  for (let q = 0; q < 8; q++) {
    const node = level.corners[cell * 8 + q] * 3;
    for (let a = 0; a < 3; a++) for (let i = 0; i < 6; i++) strain[i] += b[i * 24 + q * 3 + a] * u[node + a];
  }
  const stress = [0, 1, 2, 3, 4, 5].map((i) => strain.reduce((sum, e, j) => sum + material[i * 6 + j] * e, 0)) as Probe['stress'];
  return { displacement, stress };
}

/** Solve one linear static study. Synchronous: a page runs it in fea.worker.ts and cancels by ending the worker. */
export function solveStudy(job: StudyJob, progress: (p: FeaProgress) => void = () => {}): StudyResult {
  const began = performance.now();
  const limits = { ...defaultLimits, ...job.limits };
  const tick = clock(limits.timeMs);
  const { surface, supports, loads } = job;
  checkInput(job);
  for (const support of supports) if (isFaceSupport(support)) checkFaces(surface, 'fixed', support.faces);
  for (const load of loads) checkFaces(surface, 'loaded', load.faces);

  progress({ stage: 'mesh' });
  const surfaceVolume = checkSurface(surface);
  const bounds = surfaceBounds(surface);
  const grid = fitGrid(bounds, job.cell, job.shift, supportPlanes(surface, supports));
  const cells = grid.n[0] * grid.n[1] * grid.n[2];
  // The least this grid can need, before the box itself is allocated. The full figure follows once the fill is known.
  const share = Math.min(1, surfaceVolume / (cells * grid.h[0] * grid.h[1] * grid.h[2]));
  checkBudget(estimateBytes(cells, cells * share), limits.memoryBytes, job.cell);
  const filling = fillGrid(surface, grid, tick);
  const { fill } = filling;
  const groups = joinedGroups(fill, grid.n);
  if (groups === 0) throw new CadError('The part is thinner than the bricks can show. Use a smaller brick size.');
  if (groups > 1) throw new CadError(`At this brick size the part falls into ${groups} pieces, because a wall is too thin for the bricks to join. Use a smaller brick size.`);
  let active = 0, filled = 0;
  for (let i = 0; i < fill.length; i++) if (fill[i] > 0) {
    active++;
    filled += fill[i];
  }
  const cellVolume = filled * grid.h[0] * grid.h[1] * grid.h[2];
  if (Math.abs(cellVolume - surfaceVolume) > 0.02 * surfaceVolume) {
    throw new CadError(`The bricks hold ${((100 * cellVolume) / surfaceVolume).toFixed(1)}% of the part's volume. Use a smaller brick size.`);
  }
  // Every brick of a print can hold a mixture.
  const estimatedBytes = estimateBytes(cells, active, job.print ? active : filling.parts.length / 8);
  checkBudget(estimatedBytes, limits.memoryBytes, job.cell);
  const printed = job.print && printedFilling(filling, surface, job.print.rotation, job.print.profile, Math.max(leastCore, job.print.core), grid, tick);
  const meshed = performance.now();

  progress({ stage: 'setup' });
  const material = isotropic(job.material);
  const level = buildLevel(printed?.filling ?? filling, grid.n, grid.h, material);
  const cellOf = new Int32Array(cells).fill(-1);
  level.cellAt.forEach((brick, c) => { cellOf[brick] = c; });

  const held = new Uint8Array(level.nodes * 3);
  /** Which support holds each degree of freedom: the first one named, so no reaction is counted twice. */
  const holder = new Int16Array(level.nodes * 3).fill(-1);
  let supportGap = 0;
  supports.forEach((support, s) => {
    const { nodes, gap } = supportNodes(support, surface, grid, level, cellOf);
    supportGap = Math.max(supportGap, gap);
    for (const node of nodes) for (let a = 0; a < 3; a++) {
      if (!support.axes[a] || held[node * 3 + a]) continue;
      held[node * 3 + a] = 1;
      holder[node * 3 + a] = s;
    }
  });
  checkHeld(grid, level, held);
  hold(level, held);

  const force = new Float64Array(level.nodes * 3);
  const carried = loads.map((load) => faceAverage(surface, load.faces, grid, level, cellOf));
  const applied: Vec3 = [0, 0, 0];
  loads.forEach(({ force: total, moment }, l) => {
    for (const [node, w] of carried[l].average) for (let a = 0; a < 3; a++) force[node * 3 + a] += w * total[a];
    if (moment && Math.hypot(...moment) > 0) for (const [node, push] of carried[l].spread(moment)) for (let a = 0; a < 3; a++) force[node * 3 + a] += push[a];
    for (let a = 0; a < 3; a++) applied[a] += total[a];
  });
  const free = force.map((v, i) => (held[i] ? 0 : v));
  if (dot(free, free) <= 1e-18 * dot(force, force)) throw new CadError('The load acts only on nodes that are fixed, so nothing would move. Load a face that is not fixed.');
  let freedoms = 0;
  for (let i = 0; i < held.length; i++) if (!held[i]) freedoms++;

  let precondition = jacobi(level), levels = [level];
  if (job.preconditioner !== 'jacobi') ({ apply: precondition, levels } = multigrid(level, material, tick));
  const ready = performance.now();

  progress({ stage: 'solve', iteration: 0, residual: 1 });
  const u = new Float64Array(level.nodes * 3);
  let shown = performance.now();
  const { iterations } = conjugateGradients(level, free, u, precondition, tick, (iteration, residual) => {
    if (performance.now() - shown < 100) return;
    shown = performance.now();
    progress({ stage: 'solve', iteration, residual });
  }, job.preconditioner === 'jacobi' ? 1_000 : 60);
  const solved = performance.now();

  progress({ stage: 'check' });
  const internal = new Float64Array(level.nodes * 3);
  stiffnessTimes(level, u, internal);
  let missed = 0, given = 0;
  for (let i = 0; i < free.length; i++) if (!held[i]) {
    missed += (free[i] - internal[i]) ** 2;
    given += free[i] ** 2;
  }
  const residual = Math.sqrt(missed / given);
  if (!(residual <= acceptedResidual)) throw new CadError('The answer did not pass its own check, so it is not shown. Try another brick size.');

  // What holds the part: the force each held degree of freedom adds to the load to keep still.
  const reactions = supports.map((): Vec3 => [0, 0, 0]);
  const sum: Vec3 = [0, 0, 0], moment: Vec3 = [0, 0, 0];
  const middle = bounds.min.map((v, k) => (v + bounds.max[k]) / 2);
  const add = (node: number, a: number, value: number) => {
    sum[a] += value;
    const p = nodePosition(grid, level.lattice[node]);
    const b = (a + 1) % 3, c = (a + 2) % 3;
    // A force along a at arm (b, c) turns about b by +c and about c by -b.
    moment[b] += (p[c] - middle[c]) * value;
    moment[c] -= (p[b] - middle[b]) * value;
  };
  for (let node = 0; node < level.nodes; node++) {
    for (let a = 0; a < 3; a++) {
      const i = node * 3 + a;
      if (force[i]) add(node, a, force[i]);
      if (!held[i]) continue;
      const reaction = internal[i] - force[i];
      reactions[holder[i]][a] += reaction;
      add(node, a, reaction);
    }
  }
  const diagonal = Math.hypot(...bounds.min.map((v, k) => bounds.max[k] - v));
  const size = Math.max(...loads.map(({ force: total, moment = [0, 0, 0] }) => Math.hypot(...total, Math.hypot(...moment) / diagonal)));
  const forceImbalance = Math.hypot(...sum) / size, momentImbalance = Math.hypot(...moment) / (size * diagonal);
  if (!(forceImbalance < acceptedImbalance && momentImbalance < acceptedImbalance)) {
    throw new CadError('The reactions do not balance the load, so the answer is not shown. Try another brick size.');
  }

  const loadedFaces = carried.map(({ average }) => {
    const mean: Vec3 = [0, 0, 0];
    for (const [node, w] of average) for (let a = 0; a < 3; a++) mean[a] += w * u[node * 3 + a];
    return mean;
  });
  const probes = (job.probes ?? []).map((at) => readProbe(at, grid, level, cellOf, material, u));
  const plastic = (cell: number) => {
    let sum = 0;
    if (printed) for (let q = 0; q < 8; q++) sum += printed.shares[cell * 8 + q];
    else if (level.partOf[cell] < 0) return 1;
    else for (let q = 0; q < 8; q++) sum += level.parts[level.partOf[cell] * 8 + q];
    return sum;
  };
  let stress, shear;
  if (printed) {
    shear = shearShare(level, grid, u, printed.shares, job.print!.rotation, job.material.poisson);
    const fixtures = new Uint8Array(level.nodes);
    for (let i = 0; i < held.length; i++) if (held[i] || force[i]) fixtures[Math.floor(i / 3)] = 1;
    stress = plasticStress(level, grid, u, printed.shares, job.print!.rotation, fixtures);
  }
  const allocatedBytes = levels.reduce((total, l, i) => total + levelBytes(l) + (l.nodes * 24 * (i ? 5 : 3)), 0) + fill.byteLength + filling.partOf.byteLength + cellOf.byteLength + force.byteLength * 6 + internal.byteLength + held.byteLength * 3;
  const done = performance.now();
  return {
    grid: { cells: grid.n, size: grid.h, origin: grid.origin },
    activeCells: active, nodes: level.nodes, freedoms,
    lattice: level.lattice, displacement: Float32Array.from(u),
    surfaceVolume, cellVolume, massGrams: massOf(printed?.plan.plastic ?? surfaceVolume, job.material),
    loadedFaces, turns: carried.map(({ turn }) => turn(u)), maxDisplacement: largestMovement(surface, grid, level, cellOf, u), strainEnergy: dot(u, internal) / 2,
    applied, reactions, forceImbalance, momentImbalance, probes, thinShare: thinShare(fill, grid.n), supportGap,
    ...(stress && { stress, shearShare: shear, overAir: printed!.plan.unsupported }),
    ...(job.skin ? { skin: movedSkin(surface, grid, level, cellOf, u, nodeStresses(level, grid, u, plastic)) } : {}),
    iterations, residual, levels: levels.length, estimatedBytes, allocatedBytes,
    milliseconds: { mesh: meshed - began, setup: ready - meshed, solve: solved - ready, total: done - began },
  };
}
