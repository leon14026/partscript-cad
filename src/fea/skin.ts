import type { Level } from './level.ts';
import type { Skin, Surface } from './types.ts';
import { fitGrid, surfaceBounds, surfacePieces, type Grid } from './voxel.ts';

/** The picture has at most about this many pieces along the longest side of the part. */
const piecesAlong = 70;

/** The movement of the part, or any `out.length` numbers a node, at a point given in bricks from the grid's origin. A point in an empty brick reads the nearest one with material. */
export function movementAt(grid: Grid, level: Level, cellOf: Int32Array, u: Float64Array, x: number, y: number, z: number, out: Float64Array) {
  const [nx, ny, nz] = grid.n;
  const i = Math.min(nx - 1, Math.max(0, Math.floor(x))), j = Math.min(ny - 1, Math.max(0, Math.floor(y))), k = Math.min(nz - 1, Math.max(0, Math.floor(z)));
  let cell = cellOf[i + nx * (j + ny * k)];
  for (let reach = 1; cell < 0 && reach <= Math.max(nx, ny, nz); reach++) {
    let nearest = Infinity;
    for (let c = Math.max(0, k - reach); c <= Math.min(nz - 1, k + reach); c++) for (let b = Math.max(0, j - reach); b <= Math.min(ny - 1, j + reach); b++) for (let a = Math.max(0, i - reach); a <= Math.min(nx - 1, i + reach); a++) {
      const found = cellOf[a + nx * (b + ny * c)];
      const distance = Math.hypot(a + 0.5 - x, b + 0.5 - y, c + 0.5 - z);
      if (found >= 0 && distance < nearest) {
        nearest = distance;
        cell = found;
      }
    }
  }
  const brick = level.cellAt[cell];
  const lx = Math.min(1, Math.max(0, x - (brick % nx))), ly = Math.min(1, Math.max(0, y - (Math.floor(brick / nx) % ny))), lz = Math.min(1, Math.max(0, z - Math.floor(brick / (nx * ny))));
  out.fill(0);
  for (let q = 0; q < 8; q++) {
    const node = level.corners[cell * 8 + q] * out.length;
    const w = (q & 1 ? lx : 1 - lx) * (q & 2 ? ly : 1 - ly) * (q & 4 ? lz : 1 - lz);
    for (let a = 0; a < out.length; a++) out[a] += w * u[node + a];
  }
  return cell;
}

/** The most any point of the surface moves, mm. The corners of the bricks round a curve lie outside the part, and in a twist they move more than it does. */
export function largestMovement(surface: Surface, grid: Grid, level: Level, cellOf: Int32Array, u: Float64Array) {
  const move = new Float64Array(3);
  let most = 0;
  for (const { corners } of surfacePieces(surface, () => true, grid)) for (const [x, y, z] of corners) {
    movementAt(grid, level, cellOf, u, x, y, z, move);
    most = Math.max(most, Math.hypot(move[0], move[1], move[2]));
  }
  return most;
}

/** Cut the surface into pieces small enough to show how it bends: a flat side of a box is only two triangles. */
export function movedSkin(surface: Surface, grid: Grid, level: Level, cellOf: Int32Array, u: Float64Array, stresses: Float64Array): Skin {
  const bounds = surfaceBounds(surface);
  const longest = Math.max(...bounds.max.map((v, k) => v - bounds.min[k]));
  const cut = fitGrid(bounds, Math.max(...grid.h, longest / piecesAlong));
  const positions: number[] = [], displacement: number[] = [], stress: number[] = [], faceOf: number[] = [];
  const move = new Float64Array(3), tensor = new Float64Array(6);
  for (const { corners, face } of surfacePieces(surface, () => true, cut)) {
    const points = corners.map((p) => p.map((v, k) => cut.origin[k] + v * cut.h[k]));
    const moves = points.map((p) => {
      const [x, y, z] = p.map((v, k) => (v - grid.origin[k]) / grid.h[k]);
      movementAt(grid, level, cellOf, u, x, y, z, move);
      movementAt(grid, level, cellOf, stresses, x, y, z, tensor);
      return { move: [...move], stress: [...tensor] };
    });
    for (let i = 1; i + 1 < points.length; i++) {
      for (const q of [0, i, i + 1]) {
        positions.push(...points[q]);
        displacement.push(...moves[q].move);
        stress.push(...moves[q].stress);
      }
      faceOf.push(face);
    }
  }
  return { positions: Float32Array.from(positions), displacement: Float32Array.from(displacement), stress: Float32Array.from(stress), faceOf: Uint32Array.from(faceOf) };
}
