import type { Vec3 } from '../engine/protocol.ts';
import { eigen } from './boundary.ts';
import { layerStress, type Mode } from './damage.ts';
import type { Rotation } from './layers.ts';
import type { Skin } from './types.ts';

/** Stress in bands of colour on the surface, the way analysis programs draw it (docs/PLAN.md, Phase 21). */

/** equivalent: von Mises, the size of a stress whatever its direction. tension and compression: the strongest pull and pressure in any direction. */
export type Quantity = 'equivalent' | 'tension' | 'compression' | Mode;

/** Low to high, in the order that such programs use. */
export const bandColors = ['#2743c4', '#2b7fe0', '#2bb3dd', '#22b699', '#4cbf4b', '#a4cf3d', '#f0d23c', '#f0923a', '#dd3a32'];

/** One number for each corner of the skin, MPa, never below 0. The modes of a print need its rotation. */
export function skinValues({ stress }: Skin, quantity: Quantity, rotation?: Rotation): Float32Array {
  const values = new Float32Array(stress.length / 6);
  for (let c = 0; c < values.length; c++) {
    const s = stress.subarray(c * 6, c * 6 + 6), [xx, yy, zz, yz, zx, xy] = s;
    if (quantity === 'equivalent') values[c] = Math.sqrt(((xx - yy) ** 2 + (yy - zz) ** 2 + (zz - xx) ** 2) / 2 + 3 * (yz * yz + zx * zx + xy * xy));
    else if (quantity === 'tension' || quantity === 'compression') {
      const main = eigen([[xx, xy, zx], [xy, yy, yz], [zx, yz, zz]]).map(({ value }) => value);
      values[c] = Math.max(0, quantity === 'tension' ? Math.max(...main) : -Math.min(...main));
    } else values[c] = layerStress(s, rotation!)[quantity];
  }
  return values;
}

/** The corner with the largest value. */
export function highest(skin: Skin, values: Float32Array) {
  let corner = 0;
  for (let c = 1; c < values.length; c++) if (values[c] > values[corner]) corner = c;
  return { value: values[corner], corner, at: [...skin.positions.subarray(corner * 3, corner * 3 + 3)] as Vec3 };
}

/** Does a point lie on one of these faces, or within `reach` mm of a corner of them? */
export function besideFace({ positions, faceOf }: Skin, at: Vec3, faces: Set<number>, reach: number) {
  for (let t = 0; t < faceOf.length; t++) if (faces.has(faceOf[t])) for (let q = t * 9; q < t * 9 + 9; q += 3) {
    if (Math.hypot(positions[q] - at[0], positions[q + 1] - at[1], positions[q + 2] - at[2]) <= reach) return true;
  }
  return false;
}

/**
 * Cut every triangle along the borders between the bands, so that each piece has one colour and the borders are sharp. The bands are equal
 * parts of 0 to `top`, and the last one also takes everything above. Nine numbers a triangle.
 */
export function bandedPlot(positions: Float32Array, values: Float32Array, top: number) {
  const out: number[] = [], colors: number[] = [], count = bandColors.length;
  const rgb = bandColors.map((hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)));
  type Corner = [number, number, number, number];
  /** The part of a flat shape where the value is on one side of a level. */
  const clip = (shape: Corner[], level: number, above: boolean) => shape.flatMap((p, i) => {
    const next = shape[(i + 1) % shape.length], here = above ? p[3] - level : level - p[3], there = above ? next[3] - level : level - next[3];
    const kept: Corner[] = here >= 0 ? [p] : [];
    if (here * there < 0) kept.push(p.map((v, k) => v + (here / (here - there)) * (next[k] - v)) as Corner);
    return kept;
  });
  for (let c = 0; c < values.length; c += 3) {
    const shape = [c, c + 1, c + 2].map((q): Corner => [positions[q * 3], positions[q * 3 + 1], positions[q * 3 + 2], top > 0 ? (values[q] / top) * count : 0]);
    const [a, b, d] = shape, u = [0, 1, 2].map((k) => b[k] - a[k]), v = [0, 1, 2].map((k) => d[k] - a[k]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    // As in skinColors: sides that face away from above are a little darker.
    const shade = 0.88 + 0.12 * ((-0.3 * n[0] - 0.45 * n[1] + 0.84 * n[2]) / (Math.hypot(...n) || 1));
    const levels = shape.map((p) => p[3]), band = (level: number) => Math.min(count - 1, Math.max(0, Math.floor(level)));
    const first = band(Math.min(...levels)), last = band(Math.max(...levels));
    for (let k = first; k <= last; k++) {
      let piece = shape;
      if (k > first) piece = clip(piece, k, true);
      if (k < last) piece = clip(piece, k + 1, false);
      for (let i = 1; i + 1 < piece.length; i++) for (const p of [piece[0], piece[i], piece[i + 1]]) {
        out.push(p[0], p[1], p[2]);
        colors.push(rgb[k][0] * shade, rgb[k][1] * shade, rgb[k][2] * shade);
      }
    }
  }
  return { positions: Float32Array.from(out), colors: Float32Array.from(colors) };
}
