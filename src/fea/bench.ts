import { CadError } from '../engine/protocol.ts';

/** Turns a bending test into a stiffness (docs/PLAN.md, Phase 20). A beam on two supports, pushed down in the middle. */

export const gravity = 9.81;

export interface BendTest {
  /** Between the supports, and the size of the beam as measured, mm. */
  span: number;
  width: number;
  height: number;
  /** Everything that hangs on the beam, g, and the reading, mm, in the order taken. Larger readings are further down. */
  steps: { grams: number; reading: number }[];
  /** Smallest step of the indicator, mm. */
  resolution: number;
}

export interface Stiffness {
  /** N per mm of movement. */
  slope: number;
  /** Standard error of the slope as a share of it, from the scatter and the resolution together. */
  uncertainty: number;
  /** What a solid beam of one material would need to bend as far, MPa. Shear is left in, so a short beam looks softer. */
  young: number;
  /** Largest distance of a reading from the line, mm. */
  worst: number;
}

export function bendingStiffness({ span, width, height, steps, resolution }: BendTest): Stiffness {
  if (![span, width, height, resolution].every((v) => Number.isFinite(v) && v > 0)) throw new CadError('Give the span, width, height and the smallest step of the indicator, all above zero.');
  if (steps.some(({ grams, reading }) => !Number.isFinite(grams) || grams < 0 || !Number.isFinite(reading))) throw new CadError('Every step needs a weight in grams and a reading in mm.');
  const force = steps.map(({ grams }) => (grams / 1000) * gravity), moved = steps.map(({ reading }) => reading);
  if (new Set(force).size < 4) throw new CadError('Use at least four different weights.');
  const count = steps.length, mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / count;
  const f = mean(force), d = mean(moved);
  // The weights are known well and the readings are not, so the line gives movement from force.
  const across = force.reduce((sum, v) => sum + (v - f) ** 2, 0);
  const give = force.reduce((sum, v, i) => sum + (v - f) * (moved[i] - d), 0) / across;
  if (!(give > 0)) throw new CadError('The beam should move down when weight is added. Check the sign of the readings.');
  const travel = give * (Math.max(...force) - Math.min(...force));
  if (travel < 20 * resolution) throw new CadError(`The beam moved ${travel.toFixed(3)} mm, which is under twenty steps of the indicator. Use more weight or a longer span.`);
  const off = moved.map((v, i) => v - d - give * (force[i] - f));
  const scatter = off.reduce((sum, v) => sum + v * v, 0) / (count - 2) + resolution ** 2 / 12;
  return {
    slope: 1 / give,
    uncertainty: Math.sqrt(scatter / across) / give,
    young: (span ** 3 * 12) / (48 * give * width * height ** 3),
    worst: Math.max(...off.map(Math.abs)),
  };
}
