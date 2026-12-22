import { CadError, type Vec3 } from '../engine/protocol.ts';
import type { Clock, Surface } from './types.ts';

/** A regular grid of bricks over a part. */
export interface Grid {
  /** Bricks along x, y and z. */
  n: Vec3;
  /** Size of a brick, mm. */
  h: Vec3;
  origin: Vec3;
}

export type Point = [number, number, number];

/** A piece of the surface inside one brick. Coordinates count bricks from the grid's origin. */
export interface Piece {
  corners: Point[];
  /** The brick, along x, y and z. */
  at: number[];
  /** Outward. */
  normal: Point;
  face: number;
}

/** A brick less full than this is left out. What the grid leaves out is reported as the difference of the two volumes. */
export const leastFill = 0.01;

export const cross = (a: Point, b: Point): Point => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const minus = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** The part of a convex polygon where sign * (coordinate - at) >= 0. */
function clip(polygon: Point[], axis: number, at: number, sign: 1 | -1) {
  const out: Point[] = [];
  polygon.forEach((a, i) => {
    const b = polygon[(i + 1) % polygon.length];
    const da = sign * (a[axis] - at), db = sign * (b[axis] - at);
    if (da >= 0) out.push(a);
    if ((da > 0 && db < 0) || (da < 0 && db > 0)) {
      const t = da / (da - db);
      const p: Point = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])];
      p[axis] = at;
      out.push(p);
    }
  });
  return out;
}

/**
 * Cut triangles along the brick boundaries. A piece that lies on the boundary of two bricks belongs to the one on the inside of the part.
 */
export function* surfacePieces(surface: Surface, wanted: (face: number) => boolean, grid: Grid): Generator<Piece> {
  const { n, h, origin } = grid;
  for (let t = 0; t < surface.faceOf.length; t++) {
    if (!wanted(surface.faceOf[t])) continue;
    const triangle = [0, 1, 2].map((q) => {
      const v = surface.indices[t * 3 + q] * 3;
      return [0, 1, 2].map((k) => (surface.positions[v + k] - origin[k]) / h[k]) as Point;
    });
    // The normal in mm, not in bricks.
    const mm = triangle.map((p) => [p[0] * h[0], p[1] * h[1], p[2] * h[2]] as Point);
    const area = cross(minus(mm[1], mm[0]), minus(mm[2], mm[0]));
    const length = Math.hypot(...area);
    if (length < 1e-12) continue;
    const normal = area.map((v) => v / length) as Point;

    const cut = function* (corners: Point[], axis: number, at: number[]): Generator<Piece> {
      if (axis === 3) {
        yield { corners, at, normal, face: surface.faceOf[t] };
        return;
      }
      let low = Infinity, high = -Infinity;
      for (const p of corners) {
        low = Math.min(low, p[axis]);
        high = Math.max(high, p[axis]);
      }
      if (high - low < 1e-6) {
        const inside = Math.floor((low + high) / 2 - 1e-3 * normal[axis]);
        yield* cut(corners, axis + 1, [...at, Math.min(n[axis] - 1, Math.max(0, inside))]);
        return;
      }
      const last = Math.min(n[axis], Math.ceil(high - 1e-9));
      let rest = corners;
      for (let k = Math.max(0, Math.floor(low + 1e-9)); k < last && rest.length > 2; k++) {
        const piece = k < last - 1 ? clip(rest, axis, k + 1, -1) : rest;
        if (piece.length > 2) yield* cut(piece, axis + 1, [...at, k]);
        if (k < last - 1) rest = clip(rest, axis, k + 1, 1);
      }
    };
    yield* cut(triangle, 0, []);
  }
}

export function surfaceBounds({ positions: p }: Surface): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) {
    const k = i % 3;
    if (p[i] < min[k]) min[k] = p[i];
    if (p[i] > max[k]) max[k] = p[i];
  }
  return { min, max };
}

/** Signed volume of a triangle surface: positive when closed with outward triangles. */
export function surfaceVolume({ positions: p, indices }: Surface) {
  let sum = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
    sum += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
      - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c])
      + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return sum / 6;
}

/**
 * How many separate outer skins the surface has, and how many edges have a triangle on one side only. A cavity is a skin too, but its volume is negative, so it is not counted.
 * Bricks cannot tell two bodies apart when the gap is narrower than a brick, so this looks at the surface itself.
 */
export function inspectSkins({ positions: p, indices }: Surface) {
  const welded = new Map<string, number>();
  const corner = new Int32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i] * 3;
    const key = `${Math.round(p[v] * 1e4)} ${Math.round(p[v + 1] * 1e4)} ${Math.round(p[v + 2] * 1e4)}`;
    let id = welded.get(key);
    if (id === undefined) welded.set(key, id = welded.size);
    corner[i] = id;
  }
  const parent = Int32Array.from({ length: welded.size }, (_, i) => i);
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  for (let t = 0; t < corner.length; t += 3) {
    parent[root(corner[t + 1])] = root(corner[t]);
    parent[root(corner[t + 2])] = root(corner[t]);
  }
  // Each edge of a closed skin is walked once each way, so the two cancel.
  const edges = new Map<number, number>();
  for (let t = 0; t < corner.length; t += 3) for (let q = 0; q < 3; q++) {
    const a = corner[t + q], b = corner[t + ((q + 1) % 3)];
    if (a === b) continue;
    const key = Math.min(a, b) * welded.size + Math.max(a, b);
    edges.set(key, (edges.get(key) ?? 0) + (a < b ? 1 : -1));
  }
  let open = 0;
  for (const sum of edges.values()) if (sum !== 0) open++;
  const volumes = new Map<number, number>();
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
    const six = p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
    const r = root(corner[t]);
    volumes.set(r, (volumes.get(r) ?? 0) + six / 6);
  }
  const total = [...volumes.values()].reduce((sum, v) => sum + v, 0);
  return { bodies: [...volumes.values()].filter((v) => v > 1e-6 * total).length, open };
}

/**
 * Bricks no larger than `cell` that fit the box exactly, so the flat ends of a part fall on brick faces. `planes` holds, for each axis,
 * where fixed faces lie. One inside the box moves the grid so that it falls on a brick face too: a fixed face holds whole layers of nodes,
 * and one in the middle of a brick would hold a layer up to half a brick away. With several, the bricks shrink by up to a quarter to meet them all.
 */
export function fitGrid({ min, max }: { min: Vec3; max: Vec3 }, cell: number, shift: Vec3 = [0, 0, 0], planes: number[][] = [[], [], []]): Grid {
  const n: Vec3 = [0, 0, 0], h: Vec3 = [0, 0, 0], origin: Vec3 = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const length = max[k] - min[k];
    n[k] = Math.max(1, Math.ceil(length / cell - 1e-4));
    h[k] = length / n[k];
    origin[k] = min[k];
    if (shift[k] > 0) {
      origin[k] -= shift[k] * h[k];
      n[k]++;
      continue;
    }
    const onGrid = (plane: number, from: number, size: number) => Math.abs((plane - from) / size - Math.round((plane - from) / size));
    if (planes[k].every((plane) => onGrid(plane, min[k], h[k]) < 1e-3)) continue;
    // Set the grid by the first plane inside the box, then look for a size that suits the others.
    const lead = planes[k].find((plane) => onGrid(plane, min[k], h[k]) >= 1e-3)!;
    let best = Infinity, size = h[k];
    for (let step = 0; step <= 50; step++) {
      const trial = h[k] * (1 - step / 200);
      const off = Math.max(...planes[k].map((plane) => onGrid(plane, lead, trial)));
      if (off < best - 0.01) {
        best = off;
        size = trial;
      }
    }
    h[k] = size;
    origin[k] = lead - Math.ceil((lead - min[k]) / size - 1e-4) * size;
    n[k] = Math.ceil((max[k] - origin[k]) / size - 1e-4);
  }
  return { n, h, origin };
}

/** What the grid knows of a part. */
export interface Filling {
  /** How full each brick of the box is, 0 to 1. */
  fill: Float32Array<ArrayBuffer>;
  /** For a brick that is partly full, its place in `parts`. -1 for a full or an empty one, and `coreBrick` for one full of a print's core. */
  partOf: Int32Array<ArrayBuffer>;
  /** Stiffness of a print's core as a share of the material's. */
  core?: number;
  /** Eight numbers for each partly full brick: the share of the brick's volume that each of its integration points stands for. */
  parts: Float64Array<ArrayBuffer>;
}

/** In `partOf`: a brick with nothing but core. There are many, and one number says all about them. */
export const coreBrick = -2;

/** Where the integration points of a brick sit along each side, from 0 to 1. */
const near = 0.5 - Math.sqrt(1 / 12), far = 1 - near;

/** A rule exact for polynomials up to degree 4 on a triangle: barycentric a, a, 1 - 2a and a weight for each of its three turns. */
const triangleRule = [[0.445948490915965, 0.223381589678011], [0.091576213509771, 0.109951743655322]];

/**
 * How full each brick is and, for a brick the surface cuts, where in the brick the material is.
 *
 * Every triangle is cut along the brick boundaries, and the column of space under each piece is added or taken away, so the volume and its
 * first moments are exact for the triangles given. Nothing is sampled. The moments matter as much as the volume: spreading the
 * material of a half-full brick over the whole brick moves it outward, and made a 10 mm beam on 2.5 mm bricks 18% too stiff in bending.
 */
export function fillGrid(surface: Surface, grid: Grid, tick: Clock): Filling {
  const { n: [nx, ny, nz] } = grid;
  const layer = nx * ny, cells = layer * nz;
  const partOf = new Int32Array(cells).fill(-1);
  // For each brick the surface passes through: 8 moments of the material under it inside the brick (1, x, y, xy, z, xz, yz, xyz), then
  // the 4 of the footprint, which every brick below gets in full.
  let sums = new Float64Array(12 * 1024);
  let touched = 0;
  let count = 0;
  for (const { corners, at } of surfacePieces(surface, () => true, grid)) {
    if (count++ % 10_000 === 0) tick();
    const brick = at[0] + nx * (at[1] + ny * at[2]);
    let slot = partOf[brick];
    if (slot < 0) {
      slot = partOf[brick] = touched++;
      if (touched * 12 > sums.length) {
        const more = new Float64Array(sums.length * 2);
        more.set(sums);
        sums = more;
      }
    }
    const [a] = corners;
    const ax = a[0] - at[0], ay = a[1] - at[1], az = a[2] - at[2];
    for (let i = 1; i + 1 < corners.length; i++) {
      const bx = corners[i][0] - at[0], by = corners[i][1] - at[1], bz = corners[i][2] - at[2];
      const cx = corners[i + 1][0] - at[0], cy = corners[i + 1][1] - at[1], cz = corners[i + 1][2] - at[2];
      // Seen from above: positive for a surface that faces up, so what is under it is added, and negative for one that faces down.
      const area = ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) / 2;
      if (area === 0) continue;
      for (const [side, weight] of triangleRule) for (let turn = 0; turn < 3; turn++) {
        const u = turn === 0 ? 1 - 2 * side : side, v = turn === 1 ? 1 - 2 * side : side, w = 1 - u - v;
        const x = u * ax + v * bx + w * cx, y = u * ay + v * by + w * cy, z = u * az + v * bz + w * cz;
        const under = weight * area * z, half = (under * z) / 2, foot = weight * area;
        const s = slot * 12;
        sums[s] += under; sums[s + 1] += under * x; sums[s + 2] += under * y; sums[s + 3] += under * x * y;
        sums[s + 4] += half; sums[s + 5] += half * x; sums[s + 6] += half * y; sums[s + 7] += half * x * y;
        sums[s + 8] += foot; sums[s + 9] += foot * x; sums[s + 10] += foot * y; sums[s + 11] += foot * x * y;
      }
    }
  }

  const fill = new Float32Array(cells);
  const parts = new Float64Array(touched * 8);
  const above = new Float64Array(4), m = new Float64Array(8);
  let kept = 0;
  for (let column = 0; column < layer; column++) {
    above.fill(0);
    for (let k = nz - 1; k >= 0; k--) {
      const brick = column + layer * k;
      const slot = partOf[brick];
      for (let q = 0; q < 4; q++) {
        m[q] = above[q] + (slot < 0 ? 0 : sums[slot * 12 + q]);
        m[q + 4] = above[q] / 2 + (slot < 0 ? 0 : sums[slot * 12 + q + 4]);
        if (slot >= 0) above[q] += sums[slot * 12 + q + 8];
      }
      partOf[brick] = -1;
      if (m[0] < -0.01 || m[0] > 1.01) throw new CadError('The surface of the part passes through itself, so its inside is not clear. Repair the mesh, or build the part from solids.');
      if (m[0] < leastFill) continue;
      if (m[0] > 1 - 1e-5) {
        fill[brick] = 1;
        continue;
      }
      fill[brick] = m[0];
      pointShares(m, parts, kept * 8);
      partOf[brick] = kept++;
    }
  }
  return { fill, partOf, parts: parts.slice(0, kept * 8) };
}

/**
 * Give the eight integration points weights that have the volume, the centroid and the mixed moments of the material. Material close to one
 * side of a brick would need a negative weight on the other side, which could make a brick push back the wrong way, so the weights are then
 * moved toward ones that are never negative: the same volume at the nearest place between the points.
 */
function pointShares(m: Float64Array, out: Float64Array, start: number) {
  const width = far - near;
  // The weight of a point is the integral of (its line in x) (in y) (in z): near is (far - x) / width and far is (x - near) / width.
  const line = [[far / width, -1 / width], [-near / width, 1 / width]];
  const centre = [m[1], m[2], m[4]].map((v) => (Math.min(far, Math.max(near, v / m[0])) - near) / width);
  const safe = new Float64Array(8);
  let blend = 0;
  for (let g = 0; g < 8; g++) {
    const x = line[g & 1], y = line[(g >> 1) & 1], z = line[g >> 2];
    let sum = 0;
    for (let q = 0; q < 8; q++) sum += x[q & 1] * y[(q >> 1) & 1] * z[q >> 2] * m[q];
    out[start + g] = sum;
    safe[g] = m[0] * (g & 1 ? centre[0] : 1 - centre[0]) * (g & 2 ? centre[1] : 1 - centre[1]) * (g & 4 ? centre[2] : 1 - centre[2]);
    if (sum < 0) blend = Math.max(blend, sum / (sum - safe[g]));
  }
  if (blend) for (let g = 0; g < 8; g++) out[start + g] = Math.max(0, out[start + g] + blend * (safe[g] - out[start + g]));
}

/**
 * Bricks belong together when they share a face: bricks that meet along an edge only would act as a hinge. Returns how many separate
 * groups remain. A group with less material than one brick is a crumb the grid cut off a rounded edge, and is emptied.
 */
export function joinedGroups(fill: Float32Array, [nx, ny, nz]: Vec3) {
  const seen = new Uint8Array(fill.length);
  const stack: number[] = [];
  let groups = 0;
  for (let start = 0; start < fill.length; start++) {
    if (seen[start] || fill[start] === 0) continue;
    const members: number[] = [];
    let volume = 0;
    seen[start] = 1;
    stack.push(start);
    while (stack.length) {
      const at = stack.pop()!;
      volume += fill[at];
      if (volume < 2) members.push(at);
      const i = at % nx, j = Math.floor(at / nx) % ny, k = Math.floor(at / (nx * ny));
      const visit = (inside: boolean, next: number) => {
        if (inside && !seen[next] && fill[next] > 0) {
          seen[next] = 1;
          stack.push(next);
        }
      };
      visit(i > 0, at - 1); visit(i < nx - 1, at + 1);
      visit(j > 0, at - nx); visit(j < ny - 1, at + nx);
      visit(k > 0, at - nx * ny); visit(k < nz - 1, at + nx * ny);
    }
    if (volume < 1) for (const at of members) fill[at] = 0;
    else groups++;
  }
  return groups;
}

export function checkSurface(surface: Surface) {
  const volume = surfaceVolume(surface);
  if (!Number.isFinite(volume) || volume <= 0) throw new CadError('The part has no closed volume to analyse. Run the code again, or repair the imported STL.');
  const { bodies, open } = inspectSkins(surface);
  if (open) throw new CadError(`The surface of the part is not closed (${open.toLocaleString('en-US')} open edges), so its inside is not clear. Repair the mesh, or build the part from solids.`);
  if (bodies > 1) throw new CadError(`The part is ${bodies} separate bodies that do not touch, and one of them would float away. Join them with union(), or analyse them one at a time.`);
  return volume;
}

/** Fewer bricks than this through a wall make it too stiff in bending (docs/PLAN.md, F57). */
export const leastThrough = 5;

/**
 * The share of the part's volume that lies in walls thinner than `leastThrough` bricks. The thickness at a brick is the shortest of the three
 * runs of material through it along x, y and z, so a slanted wall reads a little thicker than it is.
 */
export function thinShare(fill: Float32Array, [nx, ny, nz]: Vec3) {
  const thickness = new Float32Array(fill.length).fill(Infinity);
  const steps = [1, nx, nx * ny], counts = [nx, ny, nz];
  for (let axis = 0; axis < 3; axis++) {
    const step = steps[axis], count = counts[axis];
    for (let start = 0; start < fill.length; start++) {
      if (Math.floor(start / step) % count !== 0) continue;
      for (let i = 0; i < count;) {
        let run = 0, end = i;
        while (end < count && fill[start + end * step] > 0) run += fill[start + end++ * step];
        for (let q = i; q < end; q++) thickness[start + q * step] = Math.min(thickness[start + q * step], run);
        i = end + 1;
      }
    }
  }
  let thin = 0, all = 0;
  for (let at = 0; at < fill.length; at++) {
    all += fill[at];
    if (fill[at] > 0 && thickness[at] < leastThrough - 0.02) thin += fill[at];
  }
  return thin / all;
}
