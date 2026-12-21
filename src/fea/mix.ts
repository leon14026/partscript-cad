import type { Clock, Surface } from './types.ts';
import type { Grid } from './voxel.ts';
import { region, sliceLayers, turned, type PrintProfile, type Rotation } from './layers.ts';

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

/** `fill` is the share of each brick inside the part, as `fillGrid` gives it. */
export function mixBricks(surface: Surface, rotation: Rotation, profile: PrintProfile, grid: Grid, fill: ArrayLike<number>, check: Clock): Mix {
  const { n, h, origin } = grid, size = n[0] * n[1] * n[2];
  const mix: Mix = { wall: new Float32Array(size), skin: new Float32Array(size), core: new Float32Array(size), lines: new Float32Array(size * 4) };
  let low = Infinity;
  const p = surface.positions, up = rotation[2];
  for (let i = 0; i < p.length; i += 3) low = Math.min(low, up[0] * p[i] + up[1] * p[i + 1] + up[2] * p[i + 2]);
  sliceLayers(turned(surface, rotation), profile, check, ({ z, regions, columns, distance, pixel, origin: corner }, layer) => {
    const a = raster(layer), solid = [Math.cos(2 * a), Math.sin(2 * a), Math.cos(4 * a), Math.sin(4 * a)];
    const rows = regions.length / columns;
    for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) {
      const s = c + r * columns, kind = regions[s];
      if (!kind) continue;
      const x = corner[0] + (c + 0.5) * pixel, y = corner[1] + (r + 0.5) * pixel;
      let brick = 0;
      for (let k = 2; k >= 0; k--) {
        const at = Math.floor((rotation[0][k] * x + rotation[1][k] * y + up[k] * (z + low) - origin[k]) / h[k]);
        brick = brick * n[k] + Math.min(n[k] - 1, Math.max(0, at));
      }
      if (kind === region.core) {
        mix.core[brick]++;
        continue;
      }
      if (kind === region.skin) {
        mix.skin[brick]++;
        for (let q = 0; q < 4; q++) mix.lines[brick * 4 + q] += solid[q];
        continue;
      }
      mix.wall[brick]++;
      // A wall runs square to the way the distance grows. Twice that angle has cos (y² - x²) and sin -2xy.
      const gx = distance[s + 1] - distance[s - 1], gy = distance[s + columns] - distance[s - columns], g = gx * gx + gy * gy;
      // On a ridge, where two walls meet, there is no one direction.
      if (g < pixel * pixel) continue;
      const c2 = (gy * gy - gx * gx) / g, s2 = (-2 * gx * gy) / g;
      mix.lines[brick * 4] += c2;
      mix.lines[brick * 4 + 1] += s2;
      mix.lines[brick * 4 + 2] += c2 * c2 - s2 * s2;
      mix.lines[brick * 4 + 3] += 2 * c2 * s2;
    }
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
