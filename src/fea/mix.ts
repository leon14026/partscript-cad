import type { Clock, Surface } from './types.ts';
import { coreBrick, type Filling, type Grid } from './voxel.ts';
import { region, sliceLayers, turned, type LayerPlan, type PrintProfile, type Rotation, type Slice } from './layers.ts';

/**
 * What each brick of the solver holds of a printed part (docs/PLAN.md, Phase 19). A brick of 1 mm is thicker than a skin of 0.8, so it gets
 * shares and not one material. The bricks lie along the part, the layers along the printer.
 */
export interface Mix {
  /** Shares of the plastic part of a brick, together one, or all zero where the part is not. The core counts with its air. */
  wall: Float32Array;
  skin: Float32Array;
  core: Float32Array;
  /**
   * Which way the lines of walls and skins run in the layer: the averages of cos 2a, sin 2a, cos 4a and sin 4a, with a the angle from the
   * printer's x. Stiffness turned about the layer normal depends on the angle through these four alone, so an average over a corner, or over
   * crossed skins, loses nothing. All zero is every direction alike. Four numbers a brick.
   */
  lines: Float32Array;
}

/**
 * The grid with every brick cut in eight, one piece for each point the solver integrates a brick at. Use it for `mixBricks`: one mixture for a
 * whole brick smears a skin inwards, which cost an 8 mm beam of 2 mm bricks a fifth of its bending stiffness.
 */
export const eighths = ({ n, h, origin }: Grid): Grid => ({ n: n.map((v) => 2 * v) as Grid['n'], h: h.map((v) => v / 2) as Grid['h'], origin });

/** Solid layers run at 45 degrees to the printer's x, each square to the one below. */
const raster = (layer: number) => (layer % 2 ? 135 : 45) * (Math.PI / 180);

/** A core softer than this counts as this: with no stiffness at all the solver has nothing to work with. */
export const leastCore = 1e-3;

/** Visit every square of every layer that has material, with the brick its middle lies in. */
function eachSquare(surface: Surface, rotation: Rotation, profile: PrintProfile, { n, h, origin }: Grid, check: Clock, visit: (brick: number, kind: number, layer: number, square: number, slice: Slice) => void): LayerPlan {
  let low = Infinity;
  const p = surface.positions, up = rotation[2];
  for (let i = 0; i < p.length; i += 3) low = Math.min(low, up[0] * p[i] + up[1] * p[i + 1] + up[2] * p[i + 2]);
  return sliceLayers(turned(surface, rotation), profile, check, (slice, layer) => {
    const { z, regions, columns, pixel, origin: corner } = slice;
    for (let s = 0; s < regions.length; s++) {
      if (!regions[s]) continue;
      const x = corner[0] + ((s % columns) + 0.5) * pixel, y = corner[1] + (Math.floor(s / columns) + 0.5) * pixel;
      let brick = 0;
      for (let k = 2; k >= 0; k--) {
        const at = Math.floor((rotation[0][k] * x + rotation[1][k] * y + up[k] * (z + low) - origin[k]) / h[k]);
        brick = brick * n[k] + Math.min(n[k] - 1, Math.max(0, at));
      }
      visit(brick, regions[s], layer, s, slice);
    }
  });
}

/**
 * The bricks of a part with its core made softer: every integration point keeps its material times the average stiffness round it, walls and
 * skins counting whole and the core as `core`. One stiffness for all the plastic, whichever way its lines run, until there are measurements
 * that can tell the directions apart. Also gives what a slicer would make of the part, and `shares`: the mm³ of wall and skin at each of the
 * eight points of every brick that has material.
 */
export function printedFilling(filling: Filling, surface: Surface, rotation: Rotation, profile: PrintProfile, core: number, grid: Grid, check: Clock): { filling: Filling; plan: LayerPlan; shares: Float32Array } {
  const { fill, parts, partOf } = filling, [nx, ny] = grid.n;
  const slot = new Int32Array(fill.length).fill(-1);
  let count = 0;
  for (let b = 0; b < fill.length; b++) if (fill[b] > 0) slot[b] = count++;
  const solid = new Uint32Array(count * 8), all = new Uint32Array(count * 8);
  const fine = eighths(grid), row = fine.n[0], column = fine.n[1];
  const plan = eachSquare(surface, rotation, profile, fine, check, (piece, kind) => {
    const i = piece % row, rest = Math.floor(piece / row), j = rest % column, k = Math.floor(rest / column);
    const at = slot[(i >> 1) + nx * ((j >> 1) + ny * (k >> 1))];
    if (at < 0) return;
    const point = at * 8 + (i & 1) + 2 * (j & 1) + 4 * (k & 1);
    all[point]++;
    if (kind !== region.core) solid[point]++;
  });
  const soft = new Float64Array(count * 8), softOf = new Int32Array(fill.length).fill(-1);
  const shares = new Float32Array(count * 8), volume = grid.h[0] * grid.h[1] * grid.h[2];
  let kept = 0;
  for (let b = 0; b < fill.length; b++) {
    if (slot[b] < 0) continue;
    const full = partOf[b] < 0;
    let whole = full, hollow = full;
    for (let g = 0; g < 8; g++) {
      const point = slot[b] * 8 + g;
      // A sliver with no square in it is at the surface, so it is wall.
      const share = all[point] ? solid[point] / all[point] : 1;
      if (share < 1) whole = false;
      if (share > 0) hollow = false;
      const weight = full ? 0.125 : parts[partOf[b] * 8 + g];
      soft[kept * 8 + g] = weight * (share + (1 - share) * core);
      shares[point] = volume * weight * share;
    }
    if (hollow) softOf[b] = coreBrick;
    else if (!whole) softOf[b] = kept++;
  }
  return { filling: { fill, partOf: softOf, parts: soft.slice(0, kept * 8), core }, plan, shares };
}

/** `fill` is the share of each brick inside the part, as `fillGrid` gives it. */
export function mixBricks(surface: Surface, rotation: Rotation, profile: PrintProfile, grid: Grid, fill: ArrayLike<number>, check: Clock): Mix {
  const { n } = grid, size = n[0] * n[1] * n[2];
  const mix: Mix = { wall: new Float32Array(size), skin: new Float32Array(size), core: new Float32Array(size), lines: new Float32Array(size * 4) };
  eachSquare(surface, rotation, profile, grid, check, (brick, kind, layer, s, { distance, columns, pixel }) => {
    if (kind === region.core) {
      mix.core[brick]++;
      return;
    }
    if (kind === region.skin) {
      mix.skin[brick]++;
      const a = raster(layer);
      mix.lines[brick * 4] += Math.cos(2 * a);
      mix.lines[brick * 4 + 1] += Math.sin(2 * a);
      mix.lines[brick * 4 + 2] += Math.cos(4 * a);
      mix.lines[brick * 4 + 3] += Math.sin(4 * a);
      return;
    }
    mix.wall[brick]++;
    // A wall runs square to the way the distance grows. Twice that angle has cos (y² - x²) and sin -2xy.
    const gx = distance[s + 1] - distance[s - 1], gy = distance[s + columns] - distance[s - columns], g = gx * gx + gy * gy;
    // On a ridge, where two walls meet, there is no one direction.
    if (g < pixel * pixel) return;
    const c2 = (gy * gy - gx * gx) / g, s2 = (-2 * gx * gy) / g;
    mix.lines[brick * 4] += c2;
    mix.lines[brick * 4 + 1] += s2;
    mix.lines[brick * 4 + 2] += c2 * c2 - s2 * s2;
    mix.lines[brick * 4 + 3] += 2 * c2 * s2;
  });
  for (let b = 0; b < size; b++) {
    const lines = mix.wall[b] + mix.skin[b], all = lines + mix.core[b];
    for (let q = 0; q < 4; q++) mix.lines[b * 4 + q] = lines ? mix.lines[b * 4 + q] / lines : 0;
    // A sliver between two squares is at the surface, so it is wall.
    mix.wall[b] = !(fill[b] > 0) ? 0 : all ? mix.wall[b] / all : 1;
    mix.skin[b] = fill[b] > 0 && all ? mix.skin[b] / all : 0;
    mix.core[b] = fill[b] > 0 && all ? mix.core[b] / all : 0;
    if (!(fill[b] > 0)) mix.lines.fill(0, b * 4, b * 4 + 4);
  }
  return mix;
}
