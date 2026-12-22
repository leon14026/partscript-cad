import { CadError, type Vec3 } from '../engine/protocol.ts';
import type { StudyJob, Surface } from './types.ts';
import { surfaceBounds } from './voxel.ts';

/** The parts of the Phase 17 benchmark, made without the CAD kernel, so the solver can be checked on its own. */

/** A box from the origin. Faces 0 to 5: x = 0, x = length, y = 0, y = width, z = 0, z = height. */
export function box([lx, ly, lz]: Vec3): Surface {
  const positions = new Float64Array(24);
  for (let q = 0; q < 8; q++) positions.set([q & 1 ? lx : 0, q & 2 ? ly : 0, q & 4 ? lz : 0], q * 3);
  const quads = [[0, 4, 6, 2], [1, 3, 7, 5], [0, 1, 5, 4], [2, 6, 7, 3], [0, 2, 3, 1], [4, 5, 7, 6]];
  return {
    positions,
    indices: Uint32Array.from(quads.flatMap(([a, b, c, d]) => [a, b, c, a, c, d])),
    faceOf: Uint32Array.from(quads.flatMap((_, f) => [f, f])),
  };
}

/** The same box with a round hole along z. Faces 0 to 5 as in box, and 6 is the wall of the hole. */
export function plateWithHole([lx, ly, lz]: Vec3, [cx, cy]: [number, number], radius: number, sides = 180): Surface {
  // Rings of `sides` points: the hole, and where the same ray meets the outline. The corners of the box are added to the outer ring.
  const angles = Array.from({ length: sides }, (_, i) => (2 * Math.PI * i) / sides);
  for (const [x, y] of [[0, 0], [lx, 0], [lx, ly], [0, ly]]) angles.push((Math.atan2(y - cy, x - cx) + 2 * Math.PI) % (2 * Math.PI));
  const ring = [...new Set(angles.map((a) => Math.round(a * 1e12) / 1e12))].sort((a, b) => a - b);
  const positions: number[] = [], indices: number[] = [], faceOf: number[] = [];
  const outward = (a: number) => {
    const c = Math.cos(a), s = Math.sin(a);
    const tx = c > 1e-12 ? (lx - cx) / c : c < -1e-12 ? -cx / c : Infinity;
    const ty = s > 1e-12 ? (ly - cy) / s : s < -1e-12 ? -cy / s : Infinity;
    const x = tx <= ty ? (c > 0 ? lx : 0) : cx + ty * c, y = ty <= tx ? (s > 0 ? ly : 0) : cy + tx * s;
    return { x, y };
  };
  for (const a of ring) {
    const { x, y } = outward(a);
    const hx = cx + radius * Math.cos(a), hy = cy + radius * Math.sin(a);
    positions.push(hx, hy, 0, hx, hy, lz, x, y, 0, x, y, lz);
  }
  const quad = (a: number, b: number, c: number, d: number, face: number) => {
    indices.push(a, b, c, a, c, d);
    faceOf.push(face, face);
  };
  ring.forEach((_, i) => {
    const a = i * 4, b = ((i + 1) % ring.length) * 4;
    quad(a + 1, a + 3, b + 3, b + 1, 5);
    quad(a, b, b + 2, a + 2, 4);
    quad(a, a + 1, b + 1, b, 6);
    const mx = (positions[(a + 2) * 3] + positions[(b + 2) * 3]) / 2, my = (positions[(a + 2) * 3 + 1] + positions[(b + 2) * 3 + 1]) / 2;
    const face = mx < 1e-9 ? 0 : mx > lx - 1e-9 ? 1 : my < 1e-9 ? 2 : 3;
    quad(a + 2, b + 2, b + 3, a + 3, face);
  });
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(indices), faceOf: Uint32Array.from(faceOf) };
}

/** A ring round z, standing on z = 0. Faces: 0 the hole, 1 the outside, 2 the bottom, 3 the top. */
export function ring(inner: number, outer: number, height: number, sides = 180): Surface {
  const positions: number[] = [], indices: number[] = [], faceOf: number[] = [];
  for (let i = 0; i < sides; i++) {
    const c = Math.cos((2 * Math.PI * i) / sides), s = Math.sin((2 * Math.PI * i) / sides);
    for (const r of [inner, outer]) for (const z of [0, height]) positions.push(outer + r * c, outer + r * s, z);
  }
  for (let i = 0; i < sides; i++) {
    const p = i * 4, q = ((i + 1) % sides) * 4;
    [[p, p + 1, q + 1, q], [p + 2, q + 2, q + 3, p + 3], [p, q, q + 2, p + 2], [p + 1, p + 3, q + 3, q + 1]].forEach(([a, b, c, d], face) => {
      indices.push(a, b, c, a, c, d);
      faceOf.push(face, face);
    });
  }
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(indices), faceOf: Uint32Array.from(faceOf) };
}

/** The numbers of the plan: E = 2,000 MPa. Not a measured filament. */
export const benchmarkMaterial = { young: 2000, poisson: 0.3, density: 1.24 };

export type Benchmark = 'bar' | 'beam' | 'plate-pull' | 'plate-bend';

export interface BenchmarkCase {
  title: string;
  job: Omit<StudyJob, 'cell'>;
  /** What to read: the movement of the loaded face along this axis. */
  axis: 0 | 1 | 2;
  /** The converged answer, mm, and where it comes from: a formula, or ten-node tetrahedra in CalculiX (scripts/fea_reference.py). */
  reference: number;
  source: string;
}

const everyWay: [boolean, boolean, boolean] = [true, true, true];

export const benchmarks: Record<Benchmark, BenchmarkCase> = {
  bar: {
    title: 'Bar 100 × 10 × 10 mm, 100 N pull, free to narrow',
    job: {
      surface: box([100, 10, 10]), material: benchmarkMaterial,
      supports: [
        { faces: [0], axes: [true, false, false] },
        { point: [0, 0, 0], axes: [false, true, true] },
        { point: [0, 10, 0], axes: [false, false, true] },
      ],
      loads: [{ faces: [1], force: [100, 0, 0] }],
      probes: [[50, 5, 5]],
    },
    axis: 0, reference: 0.05, source: 'FL/(EA)',
  },
  beam: {
    title: 'Beam 200 × 10 × 10 mm, fixed at one end, 1 N down at the other',
    job: { surface: box([200, 10, 10]), material: benchmarkMaterial, supports: [{ faces: [0], axes: everyWay }], loads: [{ faces: [1], force: [0, 0, -1] }] },
    axis: 2, reference: -1.5975, source: 'CalculiX',
  },
  'plate-pull': {
    title: 'Plate 100 × 40 × 10 mm with a Ø12 hole, 100 N pull',
    job: { surface: plateWithHole([100, 40, 10], [50, 20], 6), material: benchmarkMaterial, supports: [{ faces: [0], axes: everyWay }], loads: [{ faces: [1], force: [100, 0, 0] }] },
    axis: 0, reference: 0.013591, source: 'CalculiX',
  },
  'plate-bend': {
    title: 'The same plate, 10 N down at the end',
    job: { surface: plateWithHole([100, 40, 10], [50, 20], 6), material: benchmarkMaterial, supports: [{ faces: [0], axes: everyWay }], loads: [{ faces: [1], force: [0, 0, -10] }] },
    axis: 2, reference: -0.5162, source: 'CalculiX',
  },
};

/** The flat faces at the two x ends of a part, to fix one and load the other. Throws when an end is not flat. */
export function endFaces(surface: Surface): { low: number[]; high: number[] } {
  const { min, max } = surfaceBounds(surface);
  const ends = [min[0], max[0]].map((x) => {
    const flat = new Set<number>(), other = new Set<number>();
    surface.faceOf.forEach((face, t) => {
      const on = [0, 1, 2].every((q) => Math.abs(surface.positions[surface.indices[t * 3 + q] * 3] - x) < 1e-4);
      (on ? flat : other).add(face);
    });
    return [...flat].filter((face) => !other.has(face));
  });
  if (!ends[0].length || !ends[1].length) throw new CadError('This check fixes the flat face at the lowest x of the part and pulls the one at the highest x down. This part has no flat face at one of them.');
  return { low: ends[0], high: ends[1] };
}
