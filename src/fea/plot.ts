import type { Vec3 } from '../engine/protocol.ts';
import type { FaceRef } from './study.ts';
import type { Skin } from './types.ts';

/** What the preview draws of a study (docs/PLAN.md, Phase 18), as plain numbers, so both the WebGL and the software view use it. */

/** Dark is still, light has moved the most: one hue, so the order reads without the scale. */
export const ramp = ['#1757ac', '#1b64be', '#2370cd', '#257de0', '#338ced', '#519ced', '#6aabf1', '#84b9f3', '#9dc8f7', '#b6d5f8', '#cce3fd'];
const rampColors = ramp.map((hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)));
export const studyColors = { held: '#3d9a35', loaded: '#d95fd0' };

const norm = (v: ArrayLike<number>, at = 0) => Math.hypot(v[at], v[at + 1], v[at + 2]);

export function rampColor(share: number) {
  const at = Math.min(1, Math.max(0, share)) * (ramp.length - 1);
  const low = Math.min(ramp.length - 2, Math.floor(at));
  return [0, 1, 2].map((k) => rampColors[low][k] + (at - low) * (rampColors[low + 1][k] - rampColors[low][k]));
}

/** How many times to enlarge a movement so that it shows as about a twelfth of the part: 1, 2 or 5 times a power of ten. */
export function autoMagnify(diagonal: number, movement: number) {
  if (!(movement > 0)) return 1;
  const wanted = diagonal / 12 / movement;
  const power = 10 ** Math.floor(Math.log10(wanted));
  const nice = (wanted / power >= 5 ? 5 : wanted / power >= 2 ? 2 : 1) * power;
  return Math.max(1, Number(nice.toPrecision(1)));
}

export function movedPositions({ positions, displacement }: Skin, magnify: number) {
  return Float32Array.from(positions, (v, i) => v + magnify * displacement[i]);
}

/** Red, green and blue of each corner, 0 to 255: how far it moves on the scale, a little darker on sides that face away from above. */
export function skinColors({ positions: p, displacement }: Skin, most: number) {
  const colors = new Float32Array(p.length);
  for (let t = 0; t < p.length; t += 9) {
    const u = [0, 1, 2].map((k) => p[t + 3 + k] - p[t + k]), v = [0, 1, 2].map((k) => p[t + 6 + k] - p[t + k]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const shade = 0.88 + 0.12 * ((-0.3 * n[0] - 0.45 * n[1] + 0.84 * n[2]) / (norm(n) || 1));
    for (let q = t; q < t + 9; q += 3) {
      const color = rampColor(most > 0 ? norm(displacement, q) / most : 0);
      for (let k = 0; k < 3; k++) colors[q + k] = color[k] * shade;
    }
  }
  return colors;
}

export interface SkinHit {
  /** Where on the part, mm, before it moved. */
  at: Vec3;
  movement: Vec3;
}

/** The nearest point of the drawn, enlarged surface on a ray, or undefined when the ray misses it. */
export function probeSkin(skin: Skin, magnify: number, origin: Vec3, dir: Vec3): SkinHit | undefined {
  const p = movedPositions(skin, magnify);
  let best = Infinity, found: { t: number; u: number; v: number } | undefined;
  for (let t = 0; t < p.length; t += 9) {
    const ax = p[t], ay = p[t + 1], az = p[t + 2];
    const e1 = [p[t + 3] - ax, p[t + 4] - ay, p[t + 5] - az], e2 = [p[t + 6] - ax, p[t + 7] - ay, p[t + 8] - az];
    const h = [dir[1] * e2[2] - dir[2] * e2[1], dir[2] * e2[0] - dir[0] * e2[2], dir[0] * e2[1] - dir[1] * e2[0]];
    const det = e1[0] * h[0] + e1[1] * h[1] + e1[2] * h[2];
    if (Math.abs(det) < 1e-12) continue;
    const s = [origin[0] - ax, origin[1] - ay, origin[2] - az];
    const u = (s[0] * h[0] + s[1] * h[1] + s[2] * h[2]) / det;
    if (u < -1e-6 || u > 1 + 1e-6) continue;
    const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
    const v = (dir[0] * q[0] + dir[1] * q[1] + dir[2] * q[2]) / det;
    if (v < -1e-6 || u + v > 1 + 1e-6) continue;
    const distance = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / det;
    if (distance < best) {
      best = distance;
      found = { t, u, v };
    }
  }
  if (!found) return undefined;
  const { t, u, v } = found;
  const blend = (values: Float32Array) => [0, 1, 2].map((k) => (1 - u - v) * values[t + k] + u * values[t + 3 + k] + v * values[t + 6 + k]) as Vec3;
  return { at: blend(skin.positions), movement: blend(skin.displacement) };
}

/** Two directions square to `n` and to each other. */
function across(n: Vec3): [Vec3, Vec3] {
  const other = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const a = [n[1] * other[2] - n[2] * other[1], n[2] * other[0] - n[0] * other[2], n[0] * other[1] - n[1] * other[0]];
  const u = a.map((v) => v / norm(a)) as Vec3;
  return [u, [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]]];
}

const along = (from: Vec3, ...steps: [Vec3, number][]): Vec3 => [0, 1, 2].map((k) => steps.reduce((sum, [dir, by]) => sum + dir[k] * by, from[k])) as Vec3;

/** The mark of a fixed face: a small pyramid whose tip touches the middle of it. Six numbers a line. */
export function fixtureLines({ centre, normal }: FaceRef, size: number) {
  const [u, v] = across(normal);
  const base = [[1, 1], [1, -1], [-1, -1], [-1, 1]].map(([a, b]) => along(centre, [normal, size], [u, a * size / 2], [v, b * size / 2]));
  return base.flatMap((corner, i) => [...centre, ...corner, ...corner, ...base[(i + 1) % 4]]);
}

/** The arrow of a load on a face. It points at the face when the force pushes, and away from it when the force pulls. */
export function forceLines({ centre, normal }: FaceRef, force: Vec3, length: number, moved: Vec3 = [0, 0, 0]) {
  const size = norm(force);
  if (!(size > 0)) return [];
  const dir = force.map((v) => v / size) as Vec3;
  const pulls = dir[0] * normal[0] + dir[1] * normal[1] + dir[2] * normal[2] > 0.01;
  const here = along(centre, [moved, 1]);
  const tail = pulls ? here : along(here, [dir, -length]), tip = pulls ? along(here, [dir, length]) : here;
  const [u, v] = across(dir);
  const barbs = [u, v].flatMap((side) => [1, -1].map((sign) => along(tip, [dir, -length / 4], [side, sign * length / 9])));
  return [...tail, ...tip, ...barbs.flatMap((barb) => [...tip, ...barb])];
}
