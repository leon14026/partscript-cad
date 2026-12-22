import { strainMatrix } from './brick.ts';
import type { Level } from './level.ts';
import type { Grid } from './voxel.ts';

const g = 1 / Math.sqrt(3);

/** Visit the stress at the eight integration points of a brick: xx, yy, zz, yz, zx, xy, MPa, as solid plastic would have it. The array is used again. */
export function pointStresses({ corners, material: d }: Level, { h }: Grid, u: Float64Array) {
  const slopes = Array.from({ length: 8 }, (_, q) => strainMatrix(h, q & 1 ? g : -g, q & 2 ? g : -g, q & 4 ? g : -g));
  const strain = new Float64Array(6), stress = new Float64Array(6);
  return (cell: number, point: number) => {
    strain.fill(0);
    for (let n = 0; n < 8; n++) {
      const node = corners[cell * 8 + n] * 3;
      for (let a = 0; a < 3; a++) for (let i = 0; i < 6; i++) strain[i] += slopes[point][i * 24 + n * 3 + a] * u[node + a];
    }
    for (let i = 0; i < 6; i++) {
      stress[i] = 0;
      for (let j = 0; j < 6; j++) stress[i] += d[i * 6 + j] * strain[j];
    }
    return stress;
  };
}

/**
 * The stress at every node, six numbers each: carried out from the integration points of each brick to its corners, and averaged over the
 * bricks that meet there, by how much plastic each holds. `plastic` has that for each brick.
 */
export function nodeStresses(level: Level, grid: Grid, u: Float64Array, plastic: (cell: number) => number): Float64Array {
  const at = pointStresses(level, grid, u), sum = new Float64Array(level.nodes * 6), weights = new Float64Array(level.nodes);
  const near = (1 + Math.sqrt(3)) / 2, far = (1 - Math.sqrt(3)) / 2;
  const share = (point: number, corner: number) => [1, 2, 4].reduce((product, bit) => product * ((point & bit) === (corner & bit) ? near : far), 1);
  const carry = Float64Array.from({ length: 64 }, (_, i) => share(i >> 3, i & 7));
  for (let cell = 0; cell < level.cellAt.length; cell++) {
    // A sliver, or a brick of infill, counts only where there is nothing better.
    const weight = Math.max(1e-6, plastic(cell));
    for (let q = 0; q < 8; q++) weights[level.corners[cell * 8 + q]] += weight;
    for (let point = 0; point < 8; point++) {
      const stress = at(cell, point);
      for (let q = 0; q < 8; q++) {
        const node = level.corners[cell * 8 + q] * 6, w = weight * carry[point * 8 + q];
        for (let i = 0; i < 6; i++) sum[node + i] += w * stress[i];
      }
    }
  }
  for (let node = 0; node < level.nodes; node++) for (let i = 0; i < 6; i++) sum[node * 6 + i] /= weights[node];
  return sum;
}
