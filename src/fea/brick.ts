import type { Vec3 } from '../engine/protocol.ts';
import type { Material } from './types.ts';

/** Stress from strain, 6 x 6, row by row, in the order xx, yy, zz, yz, zx, xy with engineering shear. */
export function isotropic({ young, poisson }: Material): Float64Array {
  const lambda = (young * poisson) / ((1 + poisson) * (1 - 2 * poisson));
  const shear = young / (2 * (1 + poisson));
  const d = new Float64Array(36);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) d[i * 6 + j] = lambda;
    d[i * 7] += 2 * shear;
    d[(i + 3) * 7] = shear;
  }
  return d;
}

/**
 * Strain from the 24 movements of a brick at a point (each coordinate -1 to 1): 6 x 24.
 * Corner number: bit 0 is +x, bit 1 is +y, bit 2 is +z.
 */
export function strainMatrix([hx, hy, hz]: Vec3, x: number, y: number, z: number): Float64Array {
  const b = new Float64Array(6 * 24);
  for (let n = 0; n < 8; n++) {
    const sx = n & 1 ? 1 : -1, sy = n & 2 ? 1 : -1, sz = n & 4 ? 1 : -1;
    const dx = (sx * (1 + sy * y) * (1 + sz * z)) / (4 * hx);
    const dy = (sy * (1 + sx * x) * (1 + sz * z)) / (4 * hy);
    const dz = (sz * (1 + sx * x) * (1 + sy * y)) / (4 * hz);
    const c = n * 3;
    b[c] = dx;
    b[24 + c + 1] = dy;
    b[48 + c + 2] = dz;
    b[72 + c + 1] = dz; b[72 + c + 2] = dy;
    b[96 + c] = dz; b[96 + c + 2] = dx;
    b[120 + c] = dy; b[120 + c + 1] = dx;
  }
  return b;
}

/** Stiffness of a full eight-node brick with 2 x 2 x 2 integration points, 24 x 24. */
export function brickStiffness(d: Float64Array, h: Vec3): Float64Array {
  const k = new Float64Array(24 * 24);
  const g = 1 / Math.sqrt(3);
  const weight = (h[0] * h[1] * h[2]) / 8;
  for (let q = 0; q < 8; q++) {
    const b = strainMatrix(h, q & 1 ? g : -g, q & 2 ? g : -g, q & 4 ? g : -g);
    const db = new Float64Array(6 * 24);
    for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) for (let c = 0; c < 24; c++) db[i * 24 + c] += d[i * 6 + j] * b[j * 24 + c];
    for (let r = 0; r < 24; r++) for (let c = 0; c < 24; c++) {
      let sum = 0;
      for (let i = 0; i < 6; i++) sum += b[i * 24 + r] * db[i * 24 + c];
      k[r * 24 + c] += weight * sum;
    }
  }
  return k;
}

/**
 * The same stiffness as eight 3 x 3 blocks. A brick is a mirror image of itself in three planes, and so is a material whose axes follow the
 * brick. Written in sums and differences of the corners (the signs of a Hadamard matrix H), the 24 movements then fall into eight groups of
 * three that do not affect each other: group g holds x of pattern g^1, y of pattern g^2 and z of pattern g^4. K u = H B H u with B these
 * blocks, which is about a fifth of the arithmetic of the full product. Throws for a material with other axes.
 */
export function brickBlocks(k: Float64Array): Float64Array {
  const sign = (m: number, n: number) => {
    const both = m & n;
    return ((both ^ (both >> 1) ^ (both >> 2)) & 1) ? -1 : 1;
  };
  // S[(m, a), (l, b)] = sum over corners of sign(m, n) K[(n, a), (o, b)] sign(l, o) / 64
  const blocks = new Float64Array(72);
  let largest = 0, stray = 0;
  for (let m = 0; m < 8; m++) for (let a = 0; a < 3; a++) for (let l = 0; l < 8; l++) for (let b = 0; b < 3; b++) {
    let sum = 0;
    for (let n = 0; n < 8; n++) for (let o = 0; o < 8; o++) sum += sign(m, n) * sign(l, o) * k[(n * 3 + a) * 24 + o * 3 + b];
    sum /= 64;
    const group = m ^ (1 << a);
    if (group === (l ^ (1 << b))) {
      blocks[group * 9 + a * 3 + b] = sum;
      largest = Math.max(largest, Math.abs(sum));
    } else stray = Math.max(stray, Math.abs(sum));
  }
  if (stray > 1e-9 * largest) throw new Error('This material is not symmetric about the brick axes, so the block form of the stiffness does not hold.');
  return blocks;
}

/** The diagonal of a brick's stiffness if all its material were at one integration point: 24 numbers for each of the 8 points. */
export function pointDiagonals(d: Float64Array, h: Vec3): Float64Array {
  const g = 1 / Math.sqrt(3);
  const out = new Float64Array(8 * 24);
  for (let q = 0; q < 8; q++) {
    const b = strainMatrix(h, q & 1 ? g : -g, q & 2 ? g : -g, q & 4 ? g : -g);
    for (let c = 0; c < 24; c++) for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) out[q * 24 + c] += h[0] * h[1] * h[2] * b[i * 24 + c] * d[i * 6 + j] * b[j * 24 + c];
  }
  return out;
}
