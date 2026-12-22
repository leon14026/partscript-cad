import type { Vec3 } from '../engine/protocol.ts';
import { region, type PrintedLayers, type Rotation } from './layers.ts';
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

/**
 * How many times to enlarge a movement so that it shows as about a twelfth of the part: 1, 2 or 5 times a power of ten. A turn, radians, is
 * drawn as at most half a radian: every point goes on in a straight line, so a shaft that is drawn turned further looks thicker than it is.
 */
export function autoMagnify(diagonal: number, movement: number, turn = 0) {
  if (!(movement > 0)) return 1;
  const wanted = Math.min(diagonal / 12 / movement, turn > 0 ? 0.5 / turn : Infinity);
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
  /** The first corner of the triangle, and how much each of its three corners counts here. */
  corner: number;
  weights: Vec3;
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
  return { at: blend(skin.positions), movement: blend(skin.displacement), corner: t / 3, weights: [1 - u - v, u, v] };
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

/**
 * The arrow of a moment: most of a circle round the axis of the moment, the way it turns by the right hand. It stands off the faces by half
 * its radius, or it would lie in the end of a shaft and not show.
 */
export function momentLines(faces: FaceRef[], moment: Vec3, radius: number, moved: Vec3 = [0, 0, 0]) {
  const size = norm(moment);
  if (!(size > 0) || !faces.length) return [];
  const area = faces.reduce((sum, face) => sum + face.area, 0);
  const middle = (of: (face: FaceRef) => Vec3) => [0, 1, 2].map((k) => faces.reduce((sum, face) => sum + of(face)[k] * face.area, 0) / area) as Vec3;
  const centre = along(middle((face) => face.centre), [moved, 1], [middle((face) => (face.shape ? [0, 0, 0] : face.normal)), radius / 2]);
  const axis = moment.map((v) => v / size) as Vec3, [u, v] = across(axis);
  const at = (degrees: number, r = radius, lift = 0) => along(centre, [u, r * Math.cos((degrees * Math.PI) / 180)], [v, r * Math.sin((degrees * Math.PI) / 180)], [axis, lift]);
  const lines: number[] = [];
  for (let a = 0; a < 300; a += 15) lines.push(...at(a), ...at(a + 15));
  for (const [r, lift] of [[0.8, 0], [1.2, 0], [1, 0.2], [1, -0.2]]) lines.push(...at(300), ...at(275, radius * r, radius * lift));
  return lines;
}

/** What fills a layer: walls, solid layers and infill. */
export const layerColors = { wall: '#d95926', skin: '#3987e5', core: '#1fa38a' };
const bodyColor = '#56646f';
const rgbOf = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

/** A point of the printer's coordinates in the part's own. */
const back = (r: Rotation, x: number, y: number, z: number): Vec3 => [0, 1, 2].map((k) => r[0][k] * x + r[1][k] * y + r[2][k] * z) as Vec3;

/**
 * A part printed up to a layer: the surface below it in grey, and the layer on top in the colours of what fills it. Nine numbers a triangle,
 * in the part's own coordinates.
 */
export function layerPicture(mesh: { positions: ArrayLike<number>; indices: ArrayLike<number> }, layers: PrintedLayers, rotation: Rotation, at: number) {
  const top = layers.low + (at + 1) * layers.layer, up = rotation[2];
  const positions: number[] = [], colors: number[] = [];
  const grey = rgbOf(bodyColor);
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const corners = [0, 1, 2].map((q) => [0, 1, 2].map((k) => mesh.positions[mesh.indices[t + q] * 3 + k]));
    const [a, b, c] = corners;
    const u = [0, 1, 2].map((k) => b[k] - a[k]), v = [0, 1, 2].map((k) => c[k] - a[k]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const shade = 0.8 + 0.2 * ((-0.3 * n[0] - 0.45 * n[1] + 0.84 * n[2]) / (norm(n) || 1));
    // Keep what is under the top of the layer.
    const over = (p: number[]) => p[0] * up[0] + p[1] * up[1] + p[2] * up[2] - top;
    const kept: number[][] = [];
    corners.forEach((p, i) => {
      const next = corners[(i + 1) % 3], here = over(p), there = over(next);
      if (here <= 0) kept.push(p);
      if (here < 0 !== there < 0 && here !== 0 && there !== 0) kept.push(p.map((value, k) => value + (here / (here - there)) * (next[k] - value)));
    });
    for (let i = 1; i + 1 < kept.length; i++) for (const p of [kept[0], kept[i], kept[i + 1]]) {
      positions.push(...p);
      colors.push(...grey.map((value) => value * shade));
    }
  }
  const fills = { [region.wall]: rgbOf(layerColors.wall), [region.skin]: rgbOf(layerColors.skin), [region.core]: rgbOf(layerColors.core) } as Record<number, number[]>;
  // A hair above the grey body, so that the two do not flicker.
  const z = top + 0.02 * layers.layer;
  // Neighbouring rows end at different places, which leaves hairline cracks unless they overlap a little.
  const lap = 0.05 * layers.pixel;
  for (let i = layers.starts[at] * 4; i < layers.starts[at + 1] * 4; i += 4) {
    const [kind, row, from, to] = layers.runs.subarray(i, i + 4);
    const x0 = layers.origin[0] + from * layers.pixel, x1 = layers.origin[0] + to * layers.pixel, y0 = layers.origin[1] + row * layers.pixel - lap, y1 = y0 + layers.pixel + 2 * lap;
    const [p, q, r, s] = [back(rotation, x0, y0, z), back(rotation, x1, y0, z), back(rotation, x1, y1, z), back(rotation, x0, y1, z)];
    positions.push(...p, ...q, ...r, ...p, ...r, ...s);
    for (let k = 0; k < 6; k++) colors.push(...fills[kind]);
  }
  return { positions: Float32Array.from(positions), colors: Float32Array.from(colors) };
}

/** The bed under a part, with an arrow along the printer's X and one straight up. */
export function bedLines(positions: ArrayLike<number>, rotation: Rotation) {
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; k++) {
    const v = rotation[k][0] * positions[i] + rotation[k][1] * positions[i + 1] + rotation[k][2] * positions[i + 2];
    low[k] = Math.min(low[k], v);
    high[k] = Math.max(high[k], v);
  }
  const size = Math.hypot(high[0] - low[0], high[1] - low[1], high[2] - low[2]), edge = size / 12, tip = size / 40;
  const [x0, x1, y0, y1, z] = [low[0] - edge, high[0] + edge, low[1] - edge, high[1] + edge, low[2]];
  const line = (...points: number[][]) => points.slice(1).flatMap((p, i) => [points[i], p]).flatMap(([a, b, c]) => back(rotation, a, b, c));
  return [
    ...line([x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z], [x0, y0, z]),
    ...line([x1 - 2 * tip, y0 + tip, z], [x1, y0, z], [x1 - 2 * tip, y0 - tip, z]),
    ...line([x0, y0, z], [x0, y0, z + size / 5]), ...line([x0 - tip, y0, z + size / 5 - 2 * tip], [x0, y0, z + size / 5], [x0 + tip, y0, z + size / 5 - 2 * tip]),
  ];
}
