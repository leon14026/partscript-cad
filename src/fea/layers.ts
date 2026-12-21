import { CadError, type Vec3 } from '../engine/protocol.ts';
import type { Clock, Surface } from './types.ts';
import { surfaceBounds, surfaceVolume } from './voxel.ts';

/**
 * What a slicer would make of a part (docs/PLAN.md, Phase 19): walls along every contour, solid skins under and over exposed areas, and a
 * sparse core. It works on a fine square raster of each layer, not on offset paths: a point belongs to the walls when it is within their
 * width of a contour, which is what offsetting inward gives, and overlapping regions cannot be counted twice.
 */

export interface PrintProfile {
  /** mm. */
  layer: number;
  /** Width of the outermost line and of the lines inside it, mm. */
  outer: number;
  line: number;
  walls: number;
  /** Solid layers. */
  top: number;
  bottom: number;
  /** Share of the core that is plastic, 0 to 1. */
  infill: number;
  /** A patch of core smaller than this in a layer is filled solid, mm². PrusaSlicer does this below 70. */
  solidBelow: number;
  /** How far the lines of skins and core run into the walls, as a share of a line. */
  overlap: number;
}

/**
 * How far one line lies from the next. Lines have round sides and are pressed together, so three lines of 0.4 mm at 0.2 mm high make a wall
 * of 1.07 mm and not 1.2.
 */
export const spacing = ({ line, layer }: Pick<PrintProfile, 'line' | 'layer'>) => line - layer * (1 - Math.PI / 4);

/** Three walls of 0.4 mm, five and four layers of 0.2 mm, 15% infill: the plan's example, not a profile of any printer. */
export const exampleProfile: PrintProfile = { layer: 0.2, outer: 0.4, line: 0.4, walls: 3, top: 5, bottom: 4, infill: 0.15, solidBelow: 70, overlap: 0.25 };

/**
 * Creality Ender-3 V3 KE, 0.4 mm nozzle, "0.20mm Standard": OrcaSlicer's own profile, read on 21 December 2026. Its infill is cross hatch.
 */
export const enderV3KE: PrintProfile = { layer: 0.2, outer: 0.42, line: 0.45, walls: 2, top: 4, bottom: 4, infill: 0.15, solidBelow: 10, overlap: 0.25 };

/** Thickness of all the walls together, mm. */
export const wallThickness = (profile: PrintProfile) => (profile.walls ? spacing({ ...profile, line: profile.outer }) + (profile.walls - 1) * spacing(profile) : 0);

/** Rows of a rotation from the part's coordinates to the printer's. The third row is the direction the layers stack in. */
export type Rotation = [Vec3, Vec3, Vec3];
export const upright: Rotation = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/** What fills a point: nothing, a wall, a solid skin or the core. */
export const region = { outside: 0, wall: 1, skin: 2, core: 3 } as const;

export interface Slice {
  /** Middle of the layer above the bed, mm. */
  z: number;
  /** One of `region` for each square, by rows of y. */
  regions: Uint8Array;
  columns: number;
  /** How far the middle of each square lies inside the contour, mm. Negative outside, and no more than a little over the walls. */
  distance: Float32Array;
  /** Size of a square and where the first one starts, mm in the printer's coordinates. */
  pixel: number;
  origin: [number, number];
}

export interface LayerPlan {
  /** Squares along x and y, the size of one, and where the first one starts, mm in the printer's coordinates. */
  columns: number;
  rows: number;
  pixel: number;
  origin: [number, number];
  layers: number;
  /** mm³ of the part in each region. */
  volume: { wall: number; skin: number; core: number };
  /**
   * mm³ of plastic a slicer feeds: the walls and skins whole, the core at the infill share, and what is laid twice at the edge of an infill,
   * where the lines run into the wall and turn along it.
   */
  plastic: number;
  /** Volume inside the surface, mm³, to compare the layers with. */
  surfaceVolume: number;
  /** Share of the walls where the part is too thin for all of them, so a slicer changes the line width or leaves a gap. */
  narrow: number;
  /** Area that a layer prints over air, mm², apart from the first layer and overhangs of up to a line width. */
  unsupported: number;
}

/** Squares in all the layers together: about ten seconds of work. */
const maxSquares = 120_000_000;

/** The surface in the printer's coordinates, standing on z = 0. */
export function turned(surface: Surface, rotation: Rotation): Surface {
  const p = surface.positions, positions = new Float64Array(p.length);
  let low = Infinity;
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) positions[i + k] = rotation[k][0] * p[i] + rotation[k][1] * p[i + 1] + rotation[k][2] * p[i + 2];
    low = Math.min(low, positions[i + 2]);
  }
  for (let i = 2; i < p.length; i += 3) positions[i] -= low;
  return { ...surface, positions };
}

/** The contour lines of every layer, cut at its middle, with the inside on the left. Four numbers a line. */
function contours({ positions: p, indices }: Surface, heights: number[]) {
  const lines: number[][] = heights.map(() => []);
  const step = heights.length > 1 ? heights[1] - heights[0] : 1;
  for (let t = 0; t < indices.length; t += 3) {
    const v = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3];
    const z = v.map((at) => p[at + 2]);
    const from = Math.max(0, Math.ceil((Math.min(...z) - heights[0]) / step - 1e-9)), to = Math.min(heights.length - 1, Math.floor((Math.max(...z) - heights[0]) / step + 1e-9));
    for (let l = from; l <= to; l++) {
      let start: number[] | undefined, end: number[] | undefined;
      for (let q = 0; q < 3; q++) {
        const a = q, b = (q + 1) % 3;
        const below = z[a] < heights[l];
        if (below === z[b] < heights[l]) continue;
        // From the lower end always, so two triangles that share an edge give the same point.
        const [low, high] = below ? [v[a], v[b]] : [v[b], v[a]];
        const s = (heights[l] - p[low + 2]) / (p[high + 2] - p[low + 2]);
        const point = [p[low] + s * (p[high] - p[low]), p[low + 1] + s * (p[high + 1] - p[low + 1])];
        if (below) end = point;
        else start = point;
      }
      if (start && end) lines[l].push(start[0], start[1], end[0], end[1]);
    }
  }
  return lines;
}

/**
 * Slice a part that is already in the printer's coordinates. `each` gets every layer from the bed up.
 */
export function sliceLayers(surface: Surface, profile: PrintProfile, check: Clock, each: (slice: Slice, layer: number) => void = () => {}, wanted?: number): LayerPlan {
  const { layer, outer, line, walls, top, bottom, infill, solidBelow, overlap } = profile;
  if (!(layer > 0.02 && layer <= 2) || !([outer, line].every((width) => width > 0.05 && width <= 5))) throw new CadError('Give a layer height from 0.02 to 2 mm and a line width from 0.05 to 5 mm.');
  if (!(Math.min(outer, line) > layer)) throw new CadError('A line has to be wider than the layer is high.');
  if (![walls, top, bottom].every((n) => Number.isInteger(n) && n >= 0 && n <= 1000) || !(infill >= 0 && infill <= 1)) throw new CadError('Give whole numbers of walls and solid layers, and an infill from 0 to 100%.');
  const { min, max } = surfaceBounds(surface);
  const layers = Math.max(1, Math.round((max[2] - min[2]) / layer));
  const pixel = wanted ?? Math.max(line / 4, Math.sqrt((max[0] - min[0]) * (max[1] - min[1]) * layers / maxSquares));
  if (pixel > line) throw new CadError('The part is too large to work out its layers at this line width.');
  const origin: [number, number] = [min[0] - pixel, min[1] - pixel];
  const columns = Math.ceil((max[0] - min[0]) / pixel) + 2, rows = Math.ceil((max[1] - min[1]) / pixel) + 2;
  const size = columns * rows;
  const heights = Array.from({ length: layers }, (_, l) => min[2] + (l + 0.5) * layer);
  const lines = contours(surface, heights);

  const wallWidth = wallThickness(profile), edge = spacing(profile) + overlap * line, reach = Math.max(wallWidth + edge, line) + pixel;
  /** Share of a square that lies in the band of an infill that is laid twice. */
  const banded = (d: number) => Math.min(1, Math.max(0, 0.5 + (wallWidth + edge - d) / pixel));
  /** Distance of each square's middle inside the contour, mm, up to `reach`. Negative outside. */
  function field(l: number) {
    const distance = new Float32Array(size).fill(reach);
    const crossings: number[][] = Array.from({ length: rows }, () => []);
    const at = lines[l];
    for (let i = 0; i < at.length; i += 4) {
      const ax = (at[i] - origin[0]) / pixel - 0.5, ay = (at[i + 1] - origin[1]) / pixel - 0.5, bx = (at[i + 2] - origin[0]) / pixel - 0.5, by = (at[i + 3] - origin[1]) / pixel - 0.5;
      const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy, far = reach / pixel;
      for (let r = Math.max(0, Math.ceil(Math.min(ay, by))); r <= Math.min(rows - 1, Math.floor(Math.max(ay, by))); r++) {
        if (ay <= r !== by <= r) crossings[r].push(ax + (dx * (r - ay)) / dy);
      }
      for (let r = Math.max(0, Math.ceil(Math.min(ay, by) - far)); r <= Math.min(rows - 1, Math.floor(Math.max(ay, by) + far)); r++) {
        for (let c = Math.max(0, Math.ceil(Math.min(ax, bx) - far)); c <= Math.min(columns - 1, Math.floor(Math.max(ax, bx) + far)); c++) {
          const s = length > 0 ? Math.min(1, Math.max(0, ((c - ax) * dx + (r - ay) * dy) / length)) : 0;
          const d = Math.hypot(ax + s * dx - c, ay + s * dy - r) * pixel;
          if (d < distance[c + r * columns]) distance[c + r * columns] = d;
        }
      }
    }
    for (let r = 0; r < rows; r++) {
      const row = crossings[r].sort((a, b) => a - b);
      let k = 0;
      for (let c = 0; c < columns; c++) {
        while (k < row.length && row[k] <= c) k++;
        if (k % 2 === 0) distance[c + r * columns] *= -1;
      }
    }
    return distance;
  }

  const kept = new Map<number, Float32Array>();
  const distanceAt = (l: number) => {
    let found = kept.get(l);
    if (!found) kept.set(l, found = field(l));
    return found;
  };
  const stack = new Int32Array(size);
  /** Per square, what is laid twice there. */
  const twice = { skin: 0, core: 0 };
  const squares = { wall: 0, skin: 0, core: 0 };
  let thin = 0, air = 0;
  // For a skin: how many layers ago the square was last outside, and how many layers until it is outside again.
  const since = new Int32Array(size);
  for (let l = 0; l < layers; l++) {
    check();
    kept.delete(l - 2);
    const here = distanceAt(l), below = l ? distanceAt(l - 1) : undefined;
    const above = Array.from({ length: Math.min(top, layers - 1 - l) }, (_, i) => distanceAt(l + 1 + i));
    const roof = above.length < top;
    const regions = new Uint8Array(size);
    for (let s = 0; s < size; s++) {
      const d = here[s];
      since[s] = d > 0 ? since[s] + 1 : 0;
      // A square on the contour is partly inside.
      const inside = Math.min(1, Math.max(0, 0.5 + d / pixel));
      if (!inside) continue;
      if (below && below[s] < -line) air += inside;
      const wall = Math.min(inside, Math.max(0, 0.5 + (wallWidth - d) / pixel));
      const solid = since[s] <= bottom || roof || above.some((next) => next[s] <= 0);
      squares.wall += wall;
      squares[solid ? 'skin' : 'core'] += inside - wall;
      twice[solid ? 'skin' : 'core'] += Math.min(inside - wall, banded(d));
      if (d > 0) regions[s] = d < wallWidth ? region.wall : solid ? region.skin : region.core;
    }
    // Small patches of core are filled.
    const small = solidBelow / pixel / pixel, visited = 4;
    for (let start = 0; start < size; start++) {
      if (regions[start] !== region.core) continue;
      let count = 1, deepest = 0, doubled = 0;
      stack[0] = start;
      regions[start] = visited;
      for (let i = 0; i < count; i++) {
        const d = here[stack[i]];
        deepest = Math.max(deepest, d);
        doubled += banded(d);
        for (const next of [stack[i] - 1, stack[i] + 1, stack[i] - columns, stack[i] + columns]) {
          if (regions[next] !== region.core) continue;
          regions[next] = visited;
          stack[count++] = next;
        }
      }
      // A gap under a line wide is closed by wider walls.
      const gap = deepest - wallWidth < line / 2;
      if (count >= small && !gap) continue;
      twice.core -= doubled;
      for (let i = 0; i < count; i++) regions[stack[i]] = region.skin;
      squares.core -= count;
      squares.skin += count;
    }
    for (let s = 0; s < size; s++) if (regions[s] === visited) regions[s] = region.core;
    // Across a rib the distance grows to half its width and falls again. A ridge inside the walls is a place without room for all of them.
    for (let r = 1; r + 1 < rows; r++) for (let c = 1; c + 1 < columns; c++) {
      const s = c + r * columns, d = here[s];
      if (d <= pixel || d >= wallWidth - pixel) continue;
      if ((d >= here[s - 1] && d >= here[s + 1] && d - Math.min(here[s - 1], here[s + 1]) > 0.7 * pixel) || (d >= here[s - columns] && d >= here[s + columns] && d - Math.min(here[s - columns], here[s + columns]) > 0.7 * pixel)) thin += 2 * d / pixel;
    }
    each({ z: (l + 0.5) * layer, regions, columns, distance: here, pixel, origin }, l);
  }
  // A gap that was filled counts its squares whole, which can take a little more from the core than it had.
  if (squares.core < 0) {
    squares.skin += squares.core;
    squares.core = 0;
  }
  twice.core = Math.max(0, twice.core);
  const block = pixel * pixel * layer;
  const volume = { wall: squares.wall * block, skin: squares.skin * block, core: squares.core * block };
  return {
    columns, rows, pixel, origin, layers, volume,
    plastic: volume.wall + volume.skin + twice.skin * block + infill * (volume.core + twice.core * block),
    surfaceVolume: surfaceVolume(surface),
    narrow: squares.wall ? Math.min(1, thin / squares.wall) : 0,
    unsupported: air * pixel * pixel,
  };
}

/** A slicer's idea of a whole part, small enough to send to the page and to draw. */
export interface PrintedLayers extends LayerPlan {
  layer: number;
  /** Rows of one region: region, row, first column and the column after the last. Those of layer l are from starts[l] to starts[l + 1], counted in fours. */
  runs: Uint16Array<ArrayBuffer>;
  starts: Uint32Array<ArrayBuffer>;
  /** What to add to a height over the bed for the z of the turned part. */
  low: number;
}

export function printLayers(surface: Surface, rotation: Rotation, profile: PrintProfile, check: Clock): PrintedLayers {
  let runs = new Uint16Array(1 << 16), used = 0;
  const starts = [0];
  let low = Infinity;
  for (let i = 0; i < surface.positions.length; i += 3) low = Math.min(low, rotation[2][0] * surface.positions[i] + rotation[2][1] * surface.positions[i + 1] + rotation[2][2] * surface.positions[i + 2]);
  const place = turned(surface, rotation);
  const plan = sliceLayers(place, profile, check, ({ regions, columns }) => {
    for (let s = 0; s < regions.length;) {
      const row = Math.floor(s / columns), last = (row + 1) * columns;
      let end = s + 1;
      while (end < last && regions[end] === regions[s]) end++;
      if (regions[s]) {
        if (used + 4 > runs.length) {
          const more = new Uint16Array(runs.length * 2);
          more.set(runs);
          runs = more;
        }
        runs.set([regions[s], row, s - row * columns, end - row * columns], used);
        used += 4;
      }
      s = end;
    }
    starts.push(used / 4);
  });
  return { ...plan, layer: profile.layer, runs: runs.slice(0, used), starts: Uint32Array.from(starts), low };
}

/** The rotation that puts the side of the part that looks along `down` on the bed, turned about the vertical by `spin` degrees. */
export function layFlat(down: Vec3, spin = 0): Rotation {
  const size = Math.hypot(...down);
  const up = down.map((v) => -v / size) as Vec3;
  // The part's x stays along the printer's x as far as it can.
  const start: Vec3 = Math.abs(up[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const dot = start[0] * up[0] + start[1] * up[1] + start[2] * up[2];
  const flat = start.map((v, k) => v - dot * up[k]);
  const x = flat.map((v) => v / Math.hypot(...flat)) as Vec3;
  const y: Vec3 = [up[1] * x[2] - up[2] * x[1], up[2] * x[0] - up[0] * x[2], up[0] * x[1] - up[1] * x[0]];
  const c = Math.cos((spin * Math.PI) / 180), s = Math.sin((spin * Math.PI) / 180);
  // Plus zero, so that no axis holds a minus zero.
  const clean = (v: number) => (Math.abs(v) < 1e-15 ? 0 : v);
  return [x.map((v, k) => clean(c * v - s * y[k])) as Vec3, x.map((v, k) => clean(s * v + c * y[k])) as Vec3, up.map(clean) as Vec3];
}
