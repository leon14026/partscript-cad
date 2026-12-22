import type { Rotation } from './layers.ts';
import type { Level } from './level.ts';
import { pointStresses } from './stress.ts';
import type { Grid } from './voxel.ts';

/**
 * How sure an angle of twist is (docs/PLAN.md, F76). The solver takes the shear stiffness of the plastic from its stiffness in a pull,
 * G = E / 2(1 + ν). Printed ABS, polycarbonate and PLA without fibres were measured at about 0.8 to 1.05 times that. Nobody has measured the
 * filaments of the owner yet.
 */
export const shearRange = { low: 0.8, high: 1.05 };

/** The stress in a print as three numbers of its layers: in the layer, between layers, and the energy of all of it. */
function split([xx, yy, zz, yz, zx, xy]: ArrayLike<number> & Iterable<number>, [x, y, up]: Rotation, poisson: number) {
  const push = (v: readonly number[]) => [xx * v[0] + xy * v[1] + zx * v[2], xy * v[0] + yy * v[1] + yz * v[2], zx * v[0] + yz * v[1] + zz * v[2]];
  const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const onX = push(x), onUp = push(up), trace = xx + yy + zz;
  // Two pulls of opposite sign are a shear seen from 45°. This number is the same from every side: 0 for one pull, and the shear squared for a pure shear.
  const inside = Math.max(0, dot(onX, y) ** 2 - dot(onX, x) * dot(push(y), y));
  const between = dot(onUp, x) ** 2 + dot(onUp, y) ** 2;
  const all = (1 + poisson) * (xx * xx + yy * yy + zz * zz + 2 * (yz * yz + zx * zx + xy * xy)) - poisson * trace * trace;
  return { shear: 2 * (1 + poisson) * (inside + between), all };
}

/** The share of the energy in the walls and solid layers that is in shear: 0 for a pull, 1 for a twist. `shares` as in plasticStress. */
export function shearShare(level: Level, grid: Grid, u: Float64Array, shares: Float32Array, rotation: Rotation, poisson: number) {
  const at = pointStresses(level, grid, u);
  let shear = 0, all = 0;
  for (let cell = 0; cell < level.cellAt.length; cell++) for (let q = 0; q < 8; q++) {
    const volume = shares[cell * 8 + q];
    if (!(volume > 0)) continue;
    const part = split(at(cell, q), rotation, poisson);
    shear += volume * part.shear;
    all += volume * part.all;
  }
  return all > 0 ? Math.min(1, shear / all) : 0;
}

/**
 * The least and the most that an angle could be if only the shear stiffness is off. The part of the angle that comes from shear goes with
 * 1 / G. This is right for the angle about a moment that acts alone. With a force as well, give a share of 1, which can only widen it.
 */
export const turnRange = (angle: number, share: number): [number, number] => [angle * (1 + share * (1 / shearRange.high - 1)), angle * (1 + share * (1 / shearRange.low - 1))];
