import type { Vec3 } from '../engine/protocol.ts';
import { strainMatrix } from './brick.ts';
import type { Rotation } from './layers.ts';
import type { Level } from './level.ts';
import type { Grid } from './voxel.ts';

/**
 * The frame for estimating where a print starts to get damaged (docs/PLAN.md, Phase 21). It reads the stress in the walls and solid layers and
 * sets it against limits a person gives. No limit is measured yet, so none is built in, and nothing here ever says that a part is safe.
 */

/** pull and press: the strongest tension in the layer, and the strongest compression in it or across it. open and slide: between two layers. */
export const modes = ['pull', 'press', 'open', 'slide'] as const;
export type Mode = (typeof modes)[number];

/** The most the plastic takes, MPa. Null where nobody has measured it. */
export type Limits = Record<Mode, number | null>;
export const noLimits = (): Limits => ({ pull: null, press: null, open: null, slide: null });

/** What can also give way and is not looked at. */
export const unchecked = 'the infill, thin walls that buckle, and walls that come off the infill';

export interface Spot {
  /** MPa. At least `volume` of the plastic is stressed this much or more. */
  stress: number;
  /** Where the stress is highest, mm in the part's coordinates. */
  at: Vec3;
  /** That place is within two bricks of a fixed or loaded face, where the model holds or pushes harder than a real screw or hand does. */
  atFixture: boolean;
}

export interface PlasticStress {
  /** mm³. */
  volume: number;
  spots: Record<Mode, Spot>;
}

/** The four numbers of a stress (xx, yy, zz, yz, zx, xy) in a part whose layers stack along the third row of `rotation`, MPa and never below 0. */
export function layerStress([xx, yy, zz, yz, zx, xy]: ArrayLike<number> & Iterable<number>, rotation: Rotation): Record<Mode, number> {
  const push = (v: Vec3): Vec3 => [xx * v[0] + xy * v[1] + zx * v[2], xy * v[0] + yy * v[1] + yz * v[2], zx * v[0] + yz * v[1] + zz * v[2]];
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const [x, y, up] = rotation, onX = push(x), onUp = push(up);
  const a = dot(onX, x), b = dot(push(y), y), c = dot(onX, y), across = dot(onUp, up);
  const middle = (a + b) / 2, radius = Math.hypot((a - b) / 2, c);
  return { pull: Math.max(0, middle + radius), press: Math.max(0, radius - middle, -across), open: Math.max(0, across), slide: Math.hypot(dot(onUp, x), dot(onUp, y)) };
}

/** A stress counts once this much plastic has it, mm³: a cube of 2 mm. In a sharp corner the peak grows without end as bricks shrink, and this does not. */
const spotVolume = 8;
const bins = 2000;

/**
 * `shares` has the plastic at each of the eight integration points of every brick, mm³. Points that hold only infill are left out: the average
 * stress of an infill is not the stress in its lines.
 */
export function plasticStress(level: Level, grid: Grid, u: Float64Array, shares: Float32Array, rotation: Rotation, fixtures: Uint8Array): PlasticStress {
  const g = 1 / Math.sqrt(3), d = level.material;
  const slopes = Array.from({ length: 8 }, (_, q) => strainMatrix(grid.h, q & 1 ? g : -g, q & 2 ? g : -g, q & 4 ? g : -g));
  const strain = new Float64Array(6), stress = new Float64Array(6);
  let total = 0;
  const each = (visit: (values: Record<Mode, number>, volume: number, cell: number, point: number) => void) => {
    for (let cell = 0; cell < level.cellAt.length; cell++) for (let q = 0; q < 8; q++) {
      const volume = shares[cell * 8 + q];
      if (!(volume > 0)) continue;
      strain.fill(0);
      for (let n = 0; n < 8; n++) {
        const node = level.corners[cell * 8 + n] * 3;
        for (let a = 0; a < 3; a++) for (let i = 0; i < 6; i++) strain[i] += slopes[q][i * 24 + n * 3 + a] * u[node + a];
      }
      for (let i = 0; i < 6; i++) {
        stress[i] = 0;
        for (let j = 0; j < 6; j++) stress[i] += d[i * 6 + j] * strain[j];
      }
      visit(layerStress(stress, rotation), volume, cell, q);
    }
  };
  const top = modes.map(() => ({ value: 0, cell: 0, point: 0 }));
  each((values, volume, cell, point) => {
    total += volume;
    modes.forEach((mode, m) => { if (values[mode] > top[m].value) top[m] = { value: values[mode], cell, point }; });
  });
  const histogram = new Float64Array(modes.length * bins);
  each((values, volume) => modes.forEach((mode, m) => {
    if (top[m].value > 0) histogram[m * bins + Math.min(bins - 1, Math.floor((values[mode] / top[m].value) * bins))] += volume;
  }));
  const volume = Math.min(spotVolume, total / 100);
  const spots = Object.fromEntries(modes.map((mode, m) => {
    const { value, cell, point } = top[m];
    let bin = bins, above = 0;
    while (bin > 0 && above < volume) above += histogram[m * bins + --bin];
    const brick = level.cellAt[cell], [nx, ny] = grid.n;
    const place = [brick % nx, Math.floor(brick / nx) % ny, Math.floor(brick / (nx * ny))];
    const at = place.map((v, k) => grid.origin[k] + (v + 0.5 + ((point >> k) & 1 ? g : -g) / 2) * grid.h[k]) as Vec3;
    return [mode, { stress: (value * (bin + 0.5)) / bins, at, atFixture: value > 0 && nearFixture(level, grid, place, fixtures) }];
  })) as Record<Mode, Spot>;
  return { volume, spots };
}

/** Is a node of a fixed or loaded face within two bricks? */
function nearFixture({ nodeAt }: Level, { n: [nx, ny, nz] }: Grid, [i, j, k]: number[], fixtures: Uint8Array) {
  for (let c = Math.max(0, k - 2); c <= Math.min(nz, k + 3); c++) for (let b = Math.max(0, j - 2); b <= Math.min(ny, j + 3); b++) for (let a = Math.max(0, i - 2); a <= Math.min(nx, i + 3); a++) {
    const node = nodeAt[a + (nx + 1) * (b + (ny + 1) * c)];
    if (node >= 0 && fixtures[node]) return true;
  }
  return false;
}

export interface ModeCheck {
  mode: Mode;
  stress: number;
  limit: number | null;
  /** Stress over limit, or null without a limit. */
  ratio: number | null;
  /** The total force that would bring this stress to its limit, N, if nothing else gave way first. Null when there is no telling. */
  force: number | null;
}

export interface DamageCheck {
  rows: ModeCheck[];
  /**
   * over: a stress is above a limit that was given. unknown: anything else, also when every ratio is low, because `unchecked` is never looked
   * at. There is no third answer.
   */
  verdict: 'over' | 'unknown';
  missing: Mode[];
}

/** Stress and force grow together here, so a ratio of 0.65 at 100 N is 1 at 100 / 0.65 = 153.85 N. */
export function checkDamage({ spots }: PlasticStress, limits: Limits, force: number): DamageCheck {
  const rows = modes.map((mode): ModeCheck => {
    const { stress } = spots[mode], limit = limits[mode];
    const ratio = limit !== null && limit > 0 ? stress / limit : null;
    // Under a thousandth it is the solver's rounding, or a stress of another kind of load, and dividing by it means nothing.
    return { mode, stress, limit, ratio, force: ratio !== null && ratio > 1e-3 ? force / ratio : null };
  });
  return { rows, verdict: rows.some(({ ratio }) => ratio !== null && ratio >= 1) ? 'over' : 'unknown', missing: rows.flatMap(({ mode, ratio }) => (ratio === null ? mode : [])) };
}

/** The largest change of any stress between two brick sizes, as a share, and which. Stresses under a tenth of the largest do not count. */
export function stressChange(a: PlasticStress, b: PlasticStress): { mode: Mode; change: number } {
  const most = Math.max(...modes.map((mode) => a.spots[mode].stress));
  let worst: { mode: Mode; change: number } = { mode: 'pull', change: 0 };
  for (const mode of modes) {
    const now = a.spots[mode].stress, before = b.spots[mode].stress;
    if (now < most / 10) continue;
    const change = Math.abs(now - before) / now;
    if (change > worst.change) worst = { mode, change };
  }
  return worst;
}
/** More than this between two brick sizes, and the stress depends on the bricks and not on the part. */
export const steadyWithin = 0.15;
