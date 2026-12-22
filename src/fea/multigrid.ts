import type { Vec3 } from '../engine/protocol.ts';
import { buildLevel, dot, freeTimes, hold, type Level } from './level.ts';
import type { Clock } from './types.ts';
import { coreBrick } from './voxel.ts';

/** Solves roughly for the movement that a residual asks for: z = M r, with M symmetric and positive. */
export type Preconditioner = (r: Float64Array, z: Float64Array) => void;

/** The coarsest grid is solved directly once it has this many degrees of freedom or fewer. */
const directSize = 900;
const smootherSteps = 3;
/** What each coarse node gives a fine one, by how many axes the fine one is halfway along. */
const shares = [1, 0.5, 0.5, 0.25, 0.5, 0.25, 0.25, 0.125];

export function jacobi(level: Level): Preconditioner {
  const { inverse } = level;
  return (r, z) => {
    for (let i = 0; i < r.length; i++) z[i] = inverse[i] * r[i];
  };
}

/** From each fine node to the coarse nodes around it: the first one's lattice index, and which axes it lies halfway along. */
interface Transfer {
  first: Int32Array;
  halfway: Uint8Array;
}

function coarser(fine: Level, material: Float64Array): { level: Level; transfer: Transfer } {
  const [nx, ny] = fine.n;
  const factor = fine.n.map((n) => (n > 1 ? 2 : 1)) as Vec3;
  const n = fine.n.map((count, k) => Math.ceil(count / factor[k])) as Vec3;
  const h = fine.h.map((size, k) => size * factor[k]) as Vec3;
  // Each small brick lies around one integration point of the large one and gives it its volume. Along an axis that is not halved, the
  // points keep their own. Empty bricks count as empty, so a thin wall stays thin.
  const cells = n[0] * n[1] * n[2];
  const at = new Int32Array(cells).fill(-1);
  const place = Int32Array.from(fine.cellAt, (brick) => {
    const i = brick % nx, j = Math.floor(brick / nx) % ny, k = Math.floor(brick / (nx * ny));
    return Math.floor(i / factor[0]) + n[0] * (Math.floor(j / factor[1]) + n[1] * Math.floor(k / factor[2]));
  });
  let count = 0;
  for (const cell of place) if (at[cell] < 0) at[cell] = count++;
  const parts = new Float64Array(count * 8);
  const share = 1 / (factor[0] * factor[1] * factor[2]), { core } = fine;
  fine.cellAt.forEach((brick, c) => {
    const odd = [brick % nx, Math.floor(brick / nx) % ny, Math.floor(brick / (nx * ny))];
    for (let g = 0; g < 8; g++) {
      let point = 0;
      for (let k = 0; k < 3; k++) point |= (factor[k] === 2 ? odd[k] & 1 : (g >> k) & 1) << k;
      parts[at[place[c]] * 8 + point] += share * (fine.partOf[c] === coreBrick ? 0.125 * core : fine.partOf[c] < 0 ? 0.125 : fine.parts[fine.partOf[c] * 8 + g]);
    }
  });
  const fill = new Float32Array(cells);
  for (let cell = 0; cell < cells; cell++) {
    if (at[cell] < 0) continue;
    const all = (share: number) => {
      for (let g = 0; g < 8; g++) if (Math.abs(parts[at[cell] * 8 + g] - 0.125 * share) > 1e-9 * share) return false;
      return true;
    };
    fill[cell] = 1;
    if (all(1)) at[cell] = -1;
    else if (core < 1 && all(core)) at[cell] = coreBrick;
  }
  const level = buildLevel({ fill, partOf: at, parts, core }, n, h, material);
  const first = new Int32Array(fine.nodes);
  const halfway = new Uint8Array(fine.nodes);
  const held = new Uint8Array(level.nodes * 3);
  for (let node = 0; node < fine.nodes; node++) {
    const l = fine.lattice[node];
    const at = [l % (nx + 1), Math.floor(l / (nx + 1)) % (ny + 1), Math.floor(l / ((nx + 1) * (ny + 1)))];
    let half = 0;
    for (let k = 0; k < 3; k++) {
      if (factor[k] === 2 && at[k] % 2) half |= 1 << k;
      at[k] = Math.floor(at[k] / factor[k]);
    }
    first[node] = at[0] + (n[0] + 1) * (at[1] + (n[1] + 1) * at[2]);
    halfway[node] = half;
    // A support on a fine node that is also a coarse node, or halfway between two, holds the coarse ones too.
    if (half === 0 || half === 1 || half === 2 || half === 4) {
      for (let a = 0; a < 3; a++) {
        if (!fine.held[node * 3 + a]) continue;
        const step = half === 1 ? 1 : half === 2 ? n[0] + 1 : half === 4 ? (n[0] + 1) * (n[1] + 1) : 0;
        held[level.nodeAt[first[node]] * 3 + a] = 1;
        held[level.nodeAt[first[node] + step] * 3 + a] = 1;
      }
    }
  }
  hold(level, held);
  return { level, transfer: { first, halfway } };
}

/** The largest eigenvalue of (inverse diagonal) K, by repeated products. */
function largestEigenvalue(level: Level) {
  const size = level.nodes * 3;
  let v: Float64Array = new Float64Array(size), w: Float64Array = new Float64Array(size);
  // Any start with some of every pattern in it. The same each time, so a result can be repeated.
  for (let i = 0, seed = 1; i < size; i++) {
    seed = (seed * 16807) % 2147483647;
    v[i] = level.held[i] ? 0 : seed / 2147483647 - 0.5;
  }
  let value = 1;
  for (let step = 0; step < 12; step++) {
    freeTimes(level, v, w);
    for (let i = 0; i < size; i++) w[i] *= level.inverse[i];
    value = Math.sqrt(dot(w, w) / (dot(v, v) || 1));
    const scale = 1 / (Math.sqrt(dot(w, w)) || 1);
    for (let i = 0; i < size; i++) w[i] *= scale;
    [v, w] = [w, v];
  }
  return value;
}

/** Cholesky factors of the coarsest stiffness. A direction with next to no stiffness (a support too small for this grid to see) is left out. */
function directSolver(level: Level): Preconditioner {
  const size = level.nodes * 3;
  const l = new Float64Array(size * size);
  const unit = new Float64Array(size), column = new Float64Array(size);
  for (let j = 0; j < size; j++) {
    unit[j] = level.held[j] ? 0 : 1;
    freeTimes(level, unit, column);
    unit[j] = 0;
    if (level.held[j]) column[j] = 1;
    for (let i = 0; i < size; i++) l[i * size + j] = column[i];
  }
  for (let j = 0; j < size; j++) {
    const diagonal = l[j * size + j];
    let pivot = diagonal;
    for (let k = 0; k < j; k++) pivot -= l[j * size + k] ** 2;
    const root = pivot > 1e-9 * diagonal ? Math.sqrt(pivot) : Infinity;
    l[j * size + j] = root;
    for (let i = j + 1; i < size; i++) {
      let sum = l[i * size + j];
      for (let k = 0; k < j; k++) sum -= l[i * size + k] * l[j * size + k];
      l[i * size + j] = sum / root;
    }
  }
  return (r, z) => {
    for (let i = 0; i < size; i++) {
      let sum = level.held[i] ? 0 : r[i];
      for (let k = 0; k < i; k++) sum -= l[i * size + k] * z[k];
      z[i] = sum / l[i * size + i];
    }
    for (let i = size - 1; i >= 0; i--) {
      let sum = z[i];
      for (let k = i + 1; k < size; k++) sum -= l[k * size + i] * z[k];
      z[i] = sum / l[i * size + i];
    }
  };
}

/**
 * One V-cycle over a stack of grids, each with bricks twice the size. The error that conjugate gradients removes slowly, the long bends of a
 * slender part, is short on a coarse grid and cheap to remove there, so the number of iterations hardly grows as the bricks get smaller.
 */
export function multigrid(finest: Level, material: Float64Array, tick: Clock): { apply: Preconditioner; levels: Level[] } {
  const levels = [finest];
  const transfers: Transfer[] = [];
  while (levels.at(-1)!.nodes * 3 > directSize && levels.at(-1)!.n.some((n) => n > 1)) {
    tick();
    const next = coarser(levels.at(-1)!, material);
    levels.push(next.level);
    transfers.push(next.transfer);
  }
  const last = levels.length - 1;
  const direct = directSolver(levels[last]);
  const high = levels.map((level, i) => {
    tick();
    return i < last ? 1.15 * largestEigenvalue(level) : 0;
  });
  const vectors = levels.map((level, i) => ({
    b: new Float64Array(i ? level.nodes * 3 : 0),
    x: new Float64Array(i ? level.nodes * 3 : 0),
    rest: new Float64Array(i < last ? level.nodes * 3 : 0),
    step: new Float64Array(i < last ? level.nodes * 3 : 0),
    product: new Float64Array(i < last ? level.nodes * 3 : 0),
  }));

  /** Chebyshev steps on the short-wave part of the error. `rest` holds b - K x on entry; on exit it is one product behind unless `keep`. */
  function smooth(i: number, x: Float64Array, keep: boolean) {
    const level = levels[i];
    const { rest, step, product } = vectors[i];
    const { inverse } = level;
    const top = high[i], bottom = top / 10;
    const middle = (top + bottom) / 2, reach = (top - bottom) / 2;
    let rho = reach / middle;
    for (let j = 0; j < step.length; j++) step[j] = (inverse[j] * rest[j]) / middle;
    for (let s = 1; ; s++) {
      for (let j = 0; j < x.length; j++) x[j] += step[j];
      if (s === smootherSteps && !keep) return;
      freeTimes(level, step, product);
      for (let j = 0; j < rest.length; j++) rest[j] -= product[j];
      if (s === smootherSteps) return;
      const next = 1 / ((2 * middle) / reach - rho);
      const keepStep = next * rho, take = (2 * next) / reach;
      for (let j = 0; j < step.length; j++) step[j] = keepStep * step[j] + take * inverse[j] * rest[j];
      rho = next;
    }
  }

  function cycle(i: number, b: Float64Array, x: Float64Array) {
    if (i === last) {
      direct(b, x);
      return;
    }
    const level = levels[i], below = levels[i + 1];
    const { rest, product } = vectors[i];
    rest.set(b);
    x.fill(0);
    smooth(i, x, true);

    const { first, halfway } = transfers[i];
    const { b: coarseB, x: coarseX } = vectors[i + 1];
    const rowStep = below.n[0] + 1, layerStep = rowStep * (below.n[1] + 1);
    coarseB.fill(0);
    for (let node = 0; node < level.nodes; node++) {
      const half = halfway[node];
      const share = shares[half];
      const f = node * 3;
      for (let q = 0; q < 8; q++) {
        if (q & ~half) continue;
        const c = below.nodeAt[first[node] + (q & 1) + ((q >> 1) & 1) * rowStep + (q >> 2) * layerStep] * 3;
        coarseB[c] += share * rest[f];
        coarseB[c + 1] += share * rest[f + 1];
        coarseB[c + 2] += share * rest[f + 2];
      }
    }
    for (let j = 0; j < coarseB.length; j++) if (below.held[j]) coarseB[j] = 0;
    cycle(i + 1, coarseB, coarseX);
    for (let node = 0; node < level.nodes; node++) {
      const half = halfway[node];
      const share = shares[half];
      const f = node * 3;
      for (let q = 0; q < 8; q++) {
        if (q & ~half) continue;
        const c = below.nodeAt[first[node] + (q & 1) + ((q >> 1) & 1) * rowStep + (q >> 2) * layerStep] * 3;
        x[f] += share * coarseX[c];
        x[f + 1] += share * coarseX[c + 1];
        x[f + 2] += share * coarseX[c + 2];
      }
    }
    for (let j = 0; j < x.length; j++) if (level.held[j]) x[j] = 0;
    freeTimes(level, x, product);
    for (let j = 0; j < rest.length; j++) rest[j] = b[j] - product[j];
    smooth(i, x, false);
  }
  return { apply: (r, z) => cycle(0, r, z), levels };
}
