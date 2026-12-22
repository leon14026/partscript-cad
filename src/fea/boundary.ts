import { CadError, type Vec3 } from '../engine/protocol.ts';
import type { Level } from './level.ts';
import type { Support, Surface } from './types.ts';
import { cross, minus, surfacePieces, type Grid, type Point } from './voxel.ts';

/** A piece of a face, with the position in level.cellAt of the brick that carries it. */
interface Patch {
  corners: Point[];
  cell: number;
  normal: Point;
}

/** The pieces of some faces, each with a brick that has material. */
export function* facePatches(surface: Surface, faces: number[], grid: Grid, cellOf: Int32Array): Generator<Patch> {
  const wanted = new Set(faces);
  const { n } = grid;
  for (const { corners, at, normal } of surfacePieces(surface, (face) => wanted.has(face), grid)) {
    let cell = cellOf[at[0] + n[0] * (at[1] + n[1] * at[2])];
    if (cell < 0) {
      // The brick here was too empty to keep. Use the nearest one that was kept.
      const middle = [0, 1, 2].map((k) => corners.reduce((sum, p) => sum + p[k], 0) / corners.length);
      let nearest = Infinity;
      for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const [i, j, k] = [at[0] + dx, at[1] + dy, at[2] + dz];
        if (i < 0 || j < 0 || k < 0 || i >= n[0] || j >= n[1] || k >= n[2]) continue;
        const other = cellOf[i + n[0] * (j + n[1] * k)];
        const distance = Math.hypot(i + 0.5 - middle[0], j + 0.5 - middle[1], k + 0.5 - middle[2]);
        if (other >= 0 && distance < nearest) {
          nearest = distance;
          cell = other;
        }
      }
    }
    if (cell >= 0) yield { corners, cell, normal };
  }
}

/** The eight corner weights of a brick at a point. Outside the brick they go on in straight lines, which still keeps a force and its moment. */
function weights(grid: Grid, brick: number, p: Point) {
  const [nx, ny] = grid.n;
  const x = p[0] - (brick % nx), y = p[1] - (Math.floor(brick / nx) % ny), z = p[2] - Math.floor(brick / (nx * ny));
  return Array.from({ length: 8 }, (_, q) => (q & 1 ? x : 1 - x) * (q & 2 ? y : 1 - y) * (q & 4 ? z : 1 - z));
}

/** a in the matrix equation m a = b, for a symmetric 3 x 3. */
function solveSmall(m: number[][], b: number[]): Vec3 {
  const [p, q, r] = [cross(m[1] as Point, m[2] as Point), cross(m[2] as Point, m[0] as Point), cross(m[0] as Point, m[1] as Point)];
  const all = m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2];
  return [0, 1, 2].map((k) => (p[k] * b[0] + q[k] * b[1] + r[k] * b[2]) / all) as Vec3;
}

/**
 * Weights that average a value over the area of some faces: sum of weight * node value. They add up to 1 and give the centroid of the
 * faces, so a force times these weights has the right total and the right moment on any grid.
 *
 * `spread` turns a moment about the centroid into forces that grow with the distance from it, as in a twisted shaft, and hands them out by
 * node. They add up to no force. The faces are free to bend. `turn` is how far the faces turn as a whole: the best fit, and what the moment
 * does its work on.
 */
export function faceAverage(surface: Surface, faces: number[], grid: Grid, level: Level, cellOf: Int32Array) {
  const average = new Map<number, number>();
  /** For each node, its weight times the place of what it carries. */
  const places = new Map<number, Vec3>();
  const square = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], centre: Vec3 = [0, 0, 0];
  let total = 0;
  for (const { corners, cell } of facePatches(surface, faces, grid, cellOf)) {
    for (let i = 1; i + 1 < corners.length; i++) {
      const tri = [corners[0], corners[i], corners[i + 1]];
      const u = minus(tri[1], tri[0]).map((v, k) => v * grid.h[k]) as Point, v = minus(tri[2], tri[0]).map((w, k) => w * grid.h[k]) as Point;
      const area = Math.hypot(...cross(u, v)) / 2;
      total += area;
      // The midpoints of the sides integrate a quadratic exactly.
      for (let q = 0; q < 3; q++) {
        const a = tri[q], b = tri[(q + 1) % 3], p: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
        const at = p.map((v, k) => grid.origin[k] + v * grid.h[k]);
        for (let i = 0; i < 3; i++) {
          centre[i] += (at[i] * area) / 3;
          for (let j = 0; j < 3; j++) square[i][j] += (at[i] * at[j] * area) / 3;
        }
        weights(grid, level.cellAt[cell], p).forEach((w, corner) => {
          const node = level.corners[cell * 8 + corner], share = (w * area) / 3;
          average.set(node, (average.get(node) ?? 0) + share);
          const place = places.get(node) ?? [0, 0, 0];
          for (let k = 0; k < 3; k++) place[k] += share * at[k];
          places.set(node, place);
        });
      }
    }
  }
  for (let k = 0; k < 3; k++) centre[k] /= total;
  const arms = [...places].map(([node, place]) => [node, place.map((v, k) => v / total - (average.get(node)! / total) * centre[k])] as [number, Vec3]);
  for (const [node, w] of average) average.set(node, w / total);
  const second = square.map((row, i) => row.map((v, j) => v / total - centre[i] * centre[j]));
  const trace = second[0][0] + second[1][1] + second[2][2];
  const inertia = second.map((row, i) => row.map((v, j) => (i === j ? trace : 0) - v));
  const spread = (moment: Vec3): [number, Vec3][] => {
    const rate = solveSmall(inertia, moment);
    return arms.map(([node, arm]) => [node, cross(rate, arm)]);
  };
  const turn = (u: Float64Array) => {
    const sum: Vec3 = [0, 0, 0];
    for (const [node, arm] of arms) cross(arm, [u[node * 3], u[node * 3 + 1], u[node * 3 + 2]]).forEach((v, k) => { sum[k] += v; });
    return solveSmall(inertia, sum);
  };
  return { average, area: total, centre, spread, turn };
}

export function nodePosition(grid: Grid, lattice: number): Vec3 {
  const row = grid.n[0] + 1, column = grid.n[1] + 1;
  return [
    grid.origin[0] + (lattice % row) * grid.h[0],
    grid.origin[1] + (Math.floor(lattice / row) % column) * grid.h[1],
    grid.origin[2] + Math.floor(lattice / (row * column)) * grid.h[2],
  ];
}

/** The nodes a support holds: for a face, the layer of nodes nearest to it, and how far from the face the farthest of them is, mm. */
export function supportNodes(support: Support, surface: Surface, grid: Grid, level: Level, cellOf: Int32Array): { nodes: Set<number>; gap: number } {
  const nodes = new Set<number>();
  if ('point' in support) {
    let nearest = Infinity, found = -1;
    for (let node = 0; node < level.nodes; node++) {
      const p = nodePosition(grid, level.lattice[node]);
      const distance = Math.hypot(p[0] - support.point[0], p[1] - support.point[1], p[2] - support.point[2]);
      if (distance < nearest) {
        nearest = distance;
        found = node;
      }
    }
    return { nodes: nodes.add(found), gap: 0 };
  }
  let gap = 0;
  const [nx, ny] = grid.n;
  const patches = [...facePatches(surface, support.faces, grid, cellOf)];
  // Round a hole the bricks are steps. Holding every node up to half a brick inside the material makes the hole larger than it is, by up to
  // 16% too little movement round a hole of 10 mm in bricks of 2. Half as far in, the error goes both ways (docs/PLAN.md, F68).
  const bent = patches.some(({ normal }) => normal.reduce((sum, v, k) => sum + v * patches[0].normal[k], 0) < 1 - 1e-6);
  const inward = bent ? 0.5 : 0.999;
  for (const { corners, cell, normal } of patches) {
    const brick = level.cellAt[cell];
    const at = [brick % nx, Math.floor(brick / nx) % ny, Math.floor(brick / (nx * ny))];
    const half = (Math.abs(normal[0]) * grid.h[0] + Math.abs(normal[1]) * grid.h[1] + Math.abs(normal[2]) * grid.h[2]) / 2;
    for (let q = 0; q < 8; q++) {
      let out = 0;
      for (let k = 0; k < 3; k++) out += (at[k] + ((q >> k) & 1) - corners[0][k]) * grid.h[k] * normal[k];
      if (out <= -half * inward || out > half * 1.001) continue;
      nodes.add(level.corners[cell * 8 + q]);
      gap = Math.max(gap, Math.abs(out));
    }
  }
  if (!nodes.size) throw new CadError('The fixed face is too small for bricks of this size. Use a smaller brick size, or fix a larger face.');
  return { nodes, gap };
}

/** Where the fixed faces that are square to an axis lie on it, for fitGrid. */
export function supportPlanes(surface: Surface, supports: Support[]) {
  const planes: number[][] = [[], [], []];
  for (const support of supports) {
    if (!isFaceSupport(support)) continue;
    for (const face of support.faces) {
      const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
      surface.faceOf.forEach((of, t) => {
        if (of !== face) return;
        for (let i = 0; i < 9; i++) {
          const v = surface.positions[surface.indices[t * 3 + Math.floor(i / 3)] * 3 + (i % 3)];
          low[i % 3] = Math.min(low[i % 3], v);
          high[i % 3] = Math.max(high[i % 3], v);
        }
      });
      for (let k = 0; k < 3; k++) if (high[k] - low[k] < 1e-4) planes[k].push((high[k] + low[k]) / 2);
    }
  }
  return planes;
}

/** Eigenvalues and vectors of a small symmetric matrix, by Jacobi rotations. */
export function eigen(matrix: number[][]) {
  const n = matrix.length;
  const a = matrix.map((row) => [...row]);
  const v = a.map((_, i) => a.map((__, j) => Number(i === j)));
  for (let sweep = 0; sweep < 40; sweep++) {
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      if (Math.abs(a[p][q]) < 1e-300) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) [a[k][p], a[k][q]] = [c * a[k][p] - s * a[k][q], s * a[k][p] + c * a[k][q]];
      for (let k = 0; k < n; k++) [a[p][k], a[q][k]] = [c * a[p][k] - s * a[q][k], s * a[p][k] + c * a[q][k]];
      for (let k = 0; k < n; k++) [v[k][p], v[k][q]] = [c * v[k][p] - s * v[k][q], s * v[k][p] + c * v[k][q]];
    }
  }
  return a.map((row, i) => ({ value: row[i], vector: v.map((r) => r[i]) }));
}

/** Refuse supports that let the part move or turn as a whole: the six rigid motions must all be felt by a held degree of freedom. */
export function checkHeld(grid: Grid, level: Level, held: Uint8Array) {
  const middle = [0, 1, 2].map((k) => grid.origin[k] + (grid.n[k] * grid.h[k]) / 2);
  const reach = Math.hypot(...grid.n.map((n, k) => n * grid.h[k])) / 2;
  const gram = Array.from({ length: 6 }, () => new Array<number>(6).fill(0));
  for (let node = 0; node < level.nodes; node++) {
    if (!held[node * 3] && !held[node * 3 + 1] && !held[node * 3 + 2]) continue;
    const [x, y, z] = nodePosition(grid, level.lattice[node]).map((v, k) => (v - middle[k]) / reach);
    const rows = [[1, 0, 0, 0, z, -y], [0, 1, 0, -z, 0, x], [0, 0, 1, y, -x, 0]];
    for (let a = 0; a < 3; a++) {
      if (!held[node * 3 + a]) continue;
      for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) gram[i][j] += rows[a][i] * rows[a][j];
    }
  }
  const modes = eigen(gram).sort((a, b) => a.value - b.value);
  if (modes[0].value > 1e-8 * modes[5].value) return;
  const { vector } = modes[0];
  const strongest = vector.reduce((best, v, i) => (Math.abs(v) > Math.abs(vector[best]) ? i : best), 0);
  const motion = strongest < 3 ? `slide along ${'xyz'[strongest]}` : `turn about ${'xyz'[strongest - 3]}`;
  throw new CadError(`The supports do not hold the part: it can still ${motion}. Fix another face, or fix this one in every direction.`);
}

export function checkFaces(surface: Surface, what: string, faces: number[]) {
  const known = new Set(surface.faceOf);
  if (!faces.length || faces.some((face) => !known.has(face))) throw new CadError(`The ${what} face is not on this part. Pick it again.`);
}

export const isFaceSupport = (support: Support): support is Extract<Support, { faces: number[] }> => 'faces' in support;
