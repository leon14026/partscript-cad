import type { Vec3 } from '../engine/protocol.ts';
import { brickBlocks, brickStiffness, pointDiagonals } from './brick.ts';
import { coreBrick, type Filling } from './voxel.ts';

/** Bricks, their nodes and their stiffness on one grid. Multigrid keeps one for each grid it uses. */
export interface Level {
  n: Vec3;
  h: Vec3;
  /** Lattice index of each brick with material: i + nx * (j + ny * k). */
  cellAt: Int32Array;
  /** The eight nodes of each brick. */
  corners: Int32Array;
  /** For each brick, its place in `parts` when it is partly full, -1 when it is full, or `coreBrick`. */
  partOf: Int32Array;
  /** Stiffness of a core brick as a share of a full one. */
  core: number;
  /** The share of a brick's volume at each of its eight integration points (1/8 each in a full brick). */
  parts: Float64Array;
  material: Float64Array;
  nodes: number;
  /** Lattice index of each node, and back (-1 where there is no node). */
  lattice: Int32Array<ArrayBuffer>;
  nodeAt: Int32Array;
  blocks: Float64Array;
  /** 1 for a degree of freedom that a support holds. */
  held: Uint8Array;
  /** One over the diagonal of the stiffness, 0 where held. */
  inverse: Float64Array;
}

export function buildLevel({ fill: fullFill, partOf: fullPartOf, parts, core = 1 }: Filling, n: Vec3, h: Vec3, material: Float64Array): Level {
  const [nx, ny, nz] = n;
  let count = 0;
  for (let at = 0; at < fullFill.length; at++) if (fullFill[at] > 0) count++;
  const cellAt = new Int32Array(count);
  const partOf = new Int32Array(count);
  const corners = new Int32Array(count * 8);
  const nodeAt = new Int32Array((nx + 1) * (ny + 1) * (nz + 1)).fill(-1);
  const rowStep = nx + 1, layerStep = (nx + 1) * (ny + 1);
  const cornerLattice = (cell: number, corner: number) => {
    const i = cell % nx, j = Math.floor(cell / nx) % ny, k = Math.floor(cell / (nx * ny));
    return i + (corner & 1) + rowStep * (j + ((corner >> 1) & 1)) + layerStep * (k + (corner >> 2));
  };
  for (let at = 0, c = 0; at < fullFill.length; at++) {
    if (!(fullFill[at] > 0)) continue;
    cellAt[c] = at;
    partOf[c++] = fullPartOf[at];
    for (let q = 0; q < 8; q++) nodeAt[cornerLattice(at, q)] = 0;
  }
  // Number the nodes in lattice order, so neighbours are close in memory.
  let nodes = 0;
  for (let l = 0; l < nodeAt.length; l++) if (nodeAt[l] === 0) nodeAt[l] = nodes++;
  const lattice = new Int32Array(nodes);
  for (let l = 0; l < nodeAt.length; l++) if (nodeAt[l] >= 0) lattice[nodeAt[l]] = l;
  for (let c = 0; c < count; c++) for (let q = 0; q < 8; q++) corners[c * 8 + q] = nodeAt[cornerLattice(cellAt[c], q)];

  const stiffness = brickStiffness(material, h);
  const inverse = new Float64Array(nodes * 3);
  const atPoint = pointDiagonals(material, h);
  for (let c = 0; c < count; c++) for (let q = 0; q < 8; q++) for (let a = 0; a < 3; a++) {
    const i = q * 3 + a;
    let sum = 0;
    if (partOf[c] < 0) sum = stiffness[i * 25] * (partOf[c] === coreBrick ? core : 1);
    else for (let g = 0; g < 8; g++) sum += parts[partOf[c] * 8 + g] * atPoint[g * 24 + i];
    inverse[corners[c * 8 + q] * 3 + a] += sum;
  }
  for (let i = 0; i < inverse.length; i++) inverse[i] = 1 / inverse[i];
  return { n, h, cellAt, corners, partOf, core, parts, material, nodes, lattice, nodeAt, blocks: brickBlocks(stiffness), held: new Uint8Array(nodes * 3), inverse };
}

/** Mark the held degrees of freedom. Call it once, after the level is built. */
export function hold(level: Level, held: Uint8Array) {
  level.held.set(held);
  for (let i = 0; i < held.length; i++) if (held[i]) level.inverse[i] = 0;
}

/**
 * The middle step of the product for a partly full brick, point by point. It takes the 24 sums and differences of the corners' movements
 * (pattern m of axis a at a * 8 + m) and replaces them with those of the forces. The slope of a movement along one axis does not change along
 * that axis, so it takes four values for the eight points, and those come from four patterns by sums and differences again.
 */
function pointProduct({ parts, material: d, h }: Level) {
  const r = 1 / Math.sqrt(3), rr = 1 / 3;
  const volume = h[0] * h[1] * h[2];
  const scale = [-1 / (4 * h[0]), -1 / (4 * h[1]), -1 / (4 * h[2])];
  // For the slope along each axis: the pattern of that axis alone, then with the two others, then with both.
  const patterns = [[1, 3, 5, 7], [2, 3, 6, 7], [4, 5, 6, 7]];
  const slope = new Float64Array(36), stress = new Float64Array(36);
  const [xx, xy, xz, yy, yz, zz, gyz, gzx, gxy] = [d[0], d[1], d[2], d[7], d[8], d[14], d[21], d[28], d[35]].map((v) => v * volume);
  return (t: Float64Array, start: number) => {
    for (let a = 0, o = 0; a < 3; a++) for (let k = 0; k < 3; k++, o += 4) {
      const [p, q, s, both] = patterns[k];
      const f = scale[k], at = a * 8;
      const c0 = f * t[at + p], c1 = f * r * t[at + q], c2 = f * r * t[at + s], c3 = f * rr * t[at + both];
      const e0 = c0 + c1, e1 = c0 - c1, e2 = c2 + c3, e3 = c2 - c3;
      slope[o] = e0 + e2; slope[o + 1] = e1 + e3; slope[o + 2] = e0 - e2; slope[o + 3] = e1 - e3;
    }
    stress.fill(0);
    for (let g = 0; g < 8; g++) {
      const w = parts[start + g];
      if (w === 0) continue;
      const i = g >> 1, j = 4 + (g & 1) + 2 * (g >> 2), k = 8 + (g & 3);
      const ex = slope[i], ey = slope[12 + j], ez = slope[24 + k];
      const syz = w * gyz * (slope[12 + k] + slope[24 + j]), szx = w * gzx * (slope[k] + slope[24 + i]), sxy = w * gxy * (slope[j] + slope[12 + i]);
      stress[i] += w * (xx * ex + xy * ey + xz * ez); stress[j] += sxy; stress[k] += szx;
      stress[12 + i] += sxy; stress[12 + j] += w * (xy * ex + yy * ey + yz * ez); stress[12 + k] += syz;
      stress[24 + i] += szx; stress[24 + j] += syz; stress[24 + k] += w * (xz * ex + yz * ey + zz * ez);
    }
    t.fill(0);
    for (let a = 0, o = 0; a < 3; a++) for (let k = 0; k < 3; k++, o += 4) {
      const [p, q, s, both] = patterns[k];
      const f = scale[k], at = a * 8;
      const e0 = stress[o] + stress[o + 1], e1 = stress[o] - stress[o + 1], e2 = stress[o + 2] + stress[o + 3], e3 = stress[o + 2] - stress[o + 3];
      t[at + p] += f * (e0 + e2); t[at + q] += f * r * (e1 + e3); t[at + s] += f * r * (e0 - e2); t[at + both] += f * rr * (e1 - e3);
    }
  };
}

/** out = K u over all degrees of freedom, brick by brick, with no matrix stored. */
export function stiffnessTimes(level: Level, u: Float64Array, out: Float64Array) {
  const { corners, partOf, blocks: full, core } = level;
  const soft = full.map((v) => v * core);
  const t = new Float64Array(24);
  const partlyFull = pointProduct(level);
  out.fill(0);
  for (let c = 0, e = 0; c < partOf.length; c++, e += 8) {
    const n0 = corners[e] * 3, n1 = corners[e + 1] * 3, n2 = corners[e + 2] * 3, n3 = corners[e + 3] * 3;
    const n4 = corners[e + 4] * 3, n5 = corners[e + 5] * 3, n6 = corners[e + 6] * 3, n7 = corners[e + 7] * 3;
    for (let a = 0, s = 0; a < 3; a++, s += 8) {
      const u0 = u[n0 + a], u1 = u[n1 + a], u2 = u[n2 + a], u3 = u[n3 + a], u4 = u[n4 + a], u5 = u[n5 + a], u6 = u[n6 + a], u7 = u[n7 + a];
      const a0 = u0 + u1, a1 = u0 - u1, a2 = u2 + u3, a3 = u2 - u3, a4 = u4 + u5, a5 = u4 - u5, a6 = u6 + u7, a7 = u6 - u7;
      const b0 = a0 + a2, b1 = a1 + a3, b2 = a0 - a2, b3 = a1 - a3, b4 = a4 + a6, b5 = a5 + a7, b6 = a4 - a6, b7 = a5 - a7;
      t[s] = b0 + b4; t[s + 1] = b1 + b5; t[s + 2] = b2 + b6; t[s + 3] = b3 + b7;
      t[s + 4] = b0 - b4; t[s + 5] = b1 - b5; t[s + 6] = b2 - b6; t[s + 7] = b3 - b7;
    }
    if (partOf[c] >= 0) partlyFull(t, partOf[c] * 8);
    else for (let g = 0, k = 0, B = partOf[c] === coreBrick ? soft : full; g < 8; g++, k += 9) {
      const x = g ^ 1, y = 8 + (g ^ 2), z = 16 + (g ^ 4);
      const p = t[x], q = t[y], r = t[z];
      t[x] = B[k] * p + B[k + 1] * q + B[k + 2] * r;
      t[y] = B[k + 3] * p + B[k + 4] * q + B[k + 5] * r;
      t[z] = B[k + 6] * p + B[k + 7] * q + B[k + 8] * r;
    }
    for (let a = 0, s = 0; a < 3; a++, s += 8) {
      const u0 = t[s], u1 = t[s + 1], u2 = t[s + 2], u3 = t[s + 3], u4 = t[s + 4], u5 = t[s + 5], u6 = t[s + 6], u7 = t[s + 7];
      const a0 = u0 + u1, a1 = u0 - u1, a2 = u2 + u3, a3 = u2 - u3, a4 = u4 + u5, a5 = u4 - u5, a6 = u6 + u7, a7 = u6 - u7;
      const b0 = a0 + a2, b1 = a1 + a3, b2 = a0 - a2, b3 = a1 - a3, b4 = a4 + a6, b5 = a5 + a7, b6 = a4 - a6, b7 = a5 - a7;
      out[n0 + a] += b0 + b4; out[n1 + a] += b1 + b5; out[n2 + a] += b2 + b6; out[n3 + a] += b3 + b7;
      out[n4 + a] += b0 - b4; out[n5 + a] += b1 - b5; out[n6 + a] += b2 - b6; out[n7 + a] += b3 - b7;
    }
  }
}

/** The same product on the free degrees of freedom: u must be 0 where held, and out is made 0 there. */
export function freeTimes(level: Level, u: Float64Array, out: Float64Array) {
  stiffnessTimes(level, u, out);
  const { held } = level;
  for (let i = 0; i < held.length; i++) if (held[i]) out[i] = 0;
}

export function dot(a: Float64Array, b: Float64Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
