import { textWidth } from './font.ts';
import { arrowPoints } from './layers.ts';
import { Paper, style, type CalloutFlag, type CalloutGroup, type PlacedFrame, toSheet } from './dimensions.ts';
import type {
  AxisDatum, DatumMark, Entity, FaceDatum, GdtCharacteristic, GdtFrame, GdtStandard, GdtTarget, Modifier, PartGdt, Vec2, ViewName, ViewSide,
} from './types.ts';

/**
 * Datums and feature control frames, drawn from plain data. Nothing here reads the solid: a tolerance is the designer's intent, so it
 * has to come from outside (`DrawingOptions.gdt`), and this file only draws it and checks that it can mean something.
 *
 * Everything is built from the entity kinds the three writers already have (lines, arcs, circles, text), so SVG, PDF and DXF agree
 * with no new code. The symbols are drawn as geometry because the standard PDF font has no glyphs for them.
 */

/** A frame is twice as high as its text, as ASME Y14.5 draws it. */
export const frameHeight = 2 * style.textHeight;
const pad = 1.5;
const modifierRadius = 2.1;
const modifierText = 2.6;
/** The datum feature symbol: a triangle on the face, a short line, and a square holding the letter. */
const triangle = { base: 3, height: 2.6 };

export type Family = 'form' | 'profile' | 'orientation' | 'location' | 'runout';

interface Info {
  family: Family;
  /** For messages: how an engineer says it. */
  name: string;
  standards: GdtStandard[];
}

const both: GdtStandard[] = ['asme', 'iso'];

export const characteristics: Record<GdtCharacteristic, Info> = {
  straightness: { family: 'form', name: 'straightness', standards: both },
  flatness: { family: 'form', name: 'flatness', standards: both },
  circularity: { family: 'form', name: 'circularity', standards: both },
  cylindricity: { family: 'form', name: 'cylindricity', standards: both },
  'profile-line': { family: 'profile', name: 'profile of a line', standards: both },
  'profile-surface': { family: 'profile', name: 'profile of a surface', standards: both },
  angularity: { family: 'orientation', name: 'angularity', standards: both },
  perpendicularity: { family: 'orientation', name: 'perpendicularity', standards: both },
  parallelism: { family: 'orientation', name: 'parallelism', standards: both },
  position: { family: 'location', name: 'position', standards: both },
  // ASME Y14.5-2018 removed both. ISO 1101 still has them (as coaxiality and symmetry).
  concentricity: { family: 'location', name: 'concentricity', standards: ['iso'] },
  symmetry: { family: 'location', name: 'symmetry', standards: ['iso'] },
  runout: { family: 'runout', name: 'circular runout', standards: both },
  'total-runout': { family: 'runout', name: 'total runout', standards: both },
};

export const characteristicNames = Object.keys(characteristics) as GdtCharacteristic[];

/** The ones whose zone can be a cylinder, written with Ø. */
const cylindrical: GdtCharacteristic[] = ['straightness', 'position', 'perpendicularity', 'parallelism', 'angularity', 'concentricity'];
/** The ones that may carry M or L: they control a feature of size by its axis. */
const modifiable: GdtCharacteristic[] = ['straightness', 'position', 'perpendicularity', 'parallelism', 'angularity'];
/** What makes sense on a hole, and on a flat face. */
const onHole: GdtCharacteristic[] = ['straightness', 'circularity', 'cylindricity', 'profile-line', 'profile-surface', 'angularity', 'perpendicularity', 'parallelism', 'position', 'concentricity', 'runout', 'total-runout'];
const onFace: GdtCharacteristic[] = ['straightness', 'flatness', 'profile-line', 'profile-surface', 'angularity', 'perpendicularity', 'parallelism', 'runout', 'total-runout', 'symmetry'];

export const viewSides: ViewSide[] = ['left', 'right', 'top', 'bottom'];

/** What a characteristic can carry, for a form that offers only what makes sense. */
export interface Capabilities {
  /** Form tolerances have no datums, a profile may have them, and the rest need at least one. */
  datums: 'none' | 'optional' | 'required';
  hole: boolean;
  face: boolean;
  /** A Ø zone, which belongs to the axis of a hole. */
  diameter: boolean;
  /** M or L. */
  modifier: boolean;
}

export function capabilities(characteristic: GdtCharacteristic): Capabilities {
  const family = characteristics[characteristic].family;
  return {
    datums: family === 'form' ? 'none' : family === 'profile' ? 'optional' : 'required',
    hole: onHole.includes(characteristic),
    face: onFace.includes(characteristic),
    diameter: cylindrical.includes(characteristic),
    modifier: modifiable.includes(characteristic),
  };
}

/** The characteristics a standard has, in the order of the standard's own table: form, profile, orientation, location, runout. */
export function characteristicsOf(standard: GdtStandard): GdtCharacteristic[] {
  return characteristicNames.filter((name) => characteristics[name].standards.includes(standard));
}

/**
 * A frame after its characteristic or target changed, with what no longer applies taken off: the datums of a form tolerance, a Ø zone or a modifier
 * that is not on a hole, and a target the characteristic cannot have. `hole` is a hole size to move to when the characteristic needs a hole.
 */
export function fitFrame(frame: GdtFrame, hole?: number): GdtFrame {
  const caps = capabilities(frame.characteristic);
  let target: GdtTarget = frame.target;
  if ('hole' in target && !caps.hole) target = { view: 'front', side: 'top' };
  else if (!('hole' in target) && !caps.face && hole !== undefined) target = { hole };
  const onAHole = 'hole' in target;
  const { diameter, modifier, datums, target: _target, ...rest } = frame;
  const kept = caps.datums === 'none' ? [] : (datums ?? []).slice(0, 3);
  return {
    ...rest,
    target,
    ...(diameter && caps.diameter && onAHole ? { diameter: true } : {}),
    ...(modifier && caps.modifier && onAHole ? { modifier } : {}),
    ...(kept.length ? { datums: kept } : {}),
  };
}

/** The first datum letter not yet used: A, B, C and on, skipping I, O and Q under ASME, then AA, AB and so on. */
export function nextDatumLetter(used: string[], standard: GdtStandard): string {
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].filter((letter) => standard !== 'asme' || !/[IOQ]/.test(letter));
  const free = letters.find((letter) => !used.includes(letter));
  if (free) return free;
  for (const first of letters) for (const second of letters) if (!used.includes(first + second)) return first + second;
  return 'A';
}

/** A tolerance value: up to three decimals, no trailing zeros, always a leading zero (0.05, not .05). */
export function toleranceText(value: number) {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

const sideWord = (view: ViewName, side: ViewSide) => `the ${side} of the ${view} view`;

/** What a frame is about, for a message. */
export function describeFrame(frame: GdtFrame) {
  const what = `${characteristics[frame.characteristic].name} ${toleranceText(frame.tolerance)}`;
  const target = 'hole' in frame.target ? `on the holes of Ø${toleranceText(frame.target.hole)}` : `on ${sideWord(frame.target.view, frame.target.side)}`;
  return `${what} ${target}`;
}

/**
 * Why a frame cannot be drawn, in words for the person reading the sheet, or undefined when it can. `defined` is the datum letters the sheet marks.
 */
export function frameProblem(frame: GdtFrame, standard: GdtStandard, defined: Set<string>): string | undefined {
  const info = characteristics[frame.characteristic];
  if (!info.standards.includes(standard)) {
    return frame.characteristic === 'concentricity'
      ? 'Concentricity is not in ASME Y14.5-2018. Use position or runout to control a coaxial feature, or set the standard to ISO 1101, where it is coaxiality.'
      : 'Symmetry is not in ASME Y14.5-2018. Use position or profile of a surface, or set the standard to ISO 1101.';
  }
  if (!(frame.tolerance > 0)) return 'The tolerance must be more than zero.';
  if (toleranceText(frame.tolerance) === '0') return 'The tolerance is under 0.001 mm, which a frame cannot write. Use 0.001 or more.';
  const datums = frame.datums ?? [];
  if (datums.length > 3) return 'A frame has at most three datum references: primary, secondary and tertiary.';
  if (info.family === 'form' && datums.length) return `${info.name[0].toUpperCase()}${info.name.slice(1)} is a form tolerance and has no datum references. Remove ${datums.map((d) => d.letter).join(' ')}.`;
  if ((info.family === 'orientation' || info.family === 'location' || info.family === 'runout') && !datums.length) {
    return `${info.name[0].toUpperCase()}${info.name.slice(1)} is measured from a datum. Name at least one, such as A.`;
  }
  const missing = datums.find((datum) => !defined.has(datum.letter));
  if (missing) return `It refers to datum ${missing.letter}, but no datum ${missing.letter} is marked on this sheet.`;
  const hole = 'hole' in frame.target;
  if (hole && !onHole.includes(frame.characteristic)) return `${info.name[0].toUpperCase()}${info.name.slice(1)} belongs on a flat face, not on a hole.`;
  if (!hole && !onFace.includes(frame.characteristic)) {
    return frame.characteristic === 'position'
      ? 'Position locates holes and slots. For a face, use profile of a surface.'
      : `${info.name[0].toUpperCase()}${info.name.slice(1)} belongs on a round feature, not on a flat face.`;
  }
  if (frame.diameter) {
    if (!cylindrical.includes(frame.characteristic)) return `A Ø zone does not fit ${info.name}. Leave Ø out.`;
    if (!hole) return 'A Ø zone belongs to the axis of a hole or a shaft. This frame is on a flat face, so leave Ø out.';
  }
  const modifiers = [frame.modifier, ...datums.map((datum) => datum.modifier)].filter(Boolean);
  if (modifiers.length && !(hole && modifiable.includes(frame.characteristic))) {
    return 'M and L apply to the axis of a feature of size, such as a hole. Leave the modifier out.';
  }
  return undefined;
}

/** Why a datum mark cannot be drawn, or undefined. */
export function datumProblem(mark: DatumMark, standard: GdtStandard, seen: Set<string>): string | undefined {
  if (!/^[A-Z]{1,2}$/.test(mark.letter)) return 'A datum is named with one or two capital letters.';
  if (standard === 'asme' && /[IOQ]/.test(mark.letter)) return 'ASME Y14.5 does not use I, O or Q for datums, because they read as 1, 0 and a circle.';
  if (seen.has(mark.letter)) return `Datum ${mark.letter} is marked twice. Each letter names one feature.`;
  return undefined;
}

export function gdtNote(standard: GdtStandard) {
  return standard === 'asme'
    ? 'DIMENSIONS IN MM. GEOMETRIC TOLERANCES PER ASME Y14.5-2018. OTHER TOLERANCES NOT SPECIFIED.'
    : 'DIMENSIONS IN MM. GEOMETRICAL TOLERANCES PER ISO 1101. OTHER TOLERANCES NOT SPECIFIED.';
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Drawing

const add = (a: Vec2, b: Vec2): Vec2 => [a[0] + b[0], a[1] + b[1]];
const scale = (a: Vec2, k: number): Vec2 => [a[0] * k, a[1] * k];

/** The baseline that centres capitals of this height on a line, as the balloons' numbers do. */
const centred = (y: number, height: number) => y - 0.357 * height;

/** The symbol of a characteristic, in a square cell of side `h` centred on `c`. */
export function drawSymbol(paper: Paper, characteristic: GdtCharacteristic, c: Vec2, h = frameHeight) {
  const p = (x: number, y: number): Vec2 => [c[0] + x * h, c[1] + y * h];
  const line = (a: Vec2, b: Vec2) => paper.line('DIM', a, b);
  const circle = (r: number, at: Vec2 = c) => paper.circle('DIM', at, r * h);
  const arrow = (from: Vec2, to: Vec2) => {
    line(from, to);
    // An open arrowhead, small enough for the cell.
    const back = Math.atan2(from[1] - to[1], from[0] - to[0]);
    for (const turn of [-0.45, 0.45]) line(to, [to[0] + 0.2 * h * Math.cos(back + turn), to[1] + 0.2 * h * Math.sin(back + turn)]);
  };
  switch (characteristic) {
    case 'straightness':
      line(p(-0.32, 0), p(0.32, 0));
      break;
    case 'flatness':
      paper.poly('DIM', [p(-0.32, -0.14), p(0.14, -0.14), p(0.32, 0.14), p(-0.14, 0.14)], true);
      break;
    case 'circularity':
      circle(0.28);
      break;
    case 'cylindricity': {
      circle(0.2);
      // Two lines at 60 degrees, each touching the circle.
      const direction: Vec2 = [Math.cos(Math.PI / 3), Math.sin(Math.PI / 3)];
      const normal: Vec2 = [-direction[1], direction[0]];
      for (const side of [-1, 1]) {
        const touch = add(c, scale(normal, side * 0.2 * h));
        line(add(touch, scale(direction, -0.38 * h)), add(touch, scale(direction, 0.38 * h)));
      }
      break;
    }
    case 'profile-line':
      paper.entities.push({ kind: 'arc', layer: 'DIM', c: p(0, -0.12), r: 0.3 * h, from: 0, to: Math.PI });
      break;
    case 'profile-surface':
      paper.entities.push({ kind: 'arc', layer: 'DIM', c: p(0, -0.12), r: 0.3 * h, from: 0, to: Math.PI });
      line(p(-0.3, -0.12), p(0.3, -0.12));
      break;
    case 'angularity':
      line(p(-0.32, -0.25), p(0.32, -0.25));
      line(p(-0.32, -0.25), p(-0.32 + 0.64 * Math.cos(Math.PI / 6), -0.25 + 0.64 * Math.sin(Math.PI / 6)));
      break;
    case 'perpendicularity':
      line(p(-0.3, -0.25), p(0.3, -0.25));
      line(p(0, -0.25), p(0, 0.3));
      break;
    case 'parallelism':
      line(p(-0.22, -0.28), p(0, 0.28));
      line(p(0.04, -0.28), p(0.26, 0.28));
      break;
    case 'position':
      circle(0.3);
      line(p(-0.42, 0), p(0.42, 0));
      line(p(0, -0.42), p(0, 0.42));
      break;
    case 'concentricity':
      circle(0.3);
      circle(0.16);
      break;
    case 'symmetry':
      line(p(-0.2, 0.16), p(0.2, 0.16));
      line(p(-0.32, 0), p(0.32, 0));
      line(p(-0.2, -0.16), p(0.2, -0.16));
      break;
    case 'runout':
      arrow(p(-0.28, -0.28), p(0.28, 0.28));
      break;
    case 'total-runout':
      arrow(p(-0.4, -0.28), p(0.1, 0.28));
      arrow(p(-0.1, -0.28), p(0.4, 0.28));
      break;
  }
}

/** The circle with M or L in it. */
function drawModifier(paper: Paper, letter: Modifier, c: Vec2) {
  paper.circle('DIM', c, modifierRadius);
  paper.text('DIM', [c[0], centred(c[1], modifierText)], letter, modifierText, 'middle');
}

interface Cell {
  width: number;
  draw(paper: Paper, x: number, y: number): void;
}

/** A compartment holding text and, after it, an optional modifier. */
function textCell(text: string, modifier: Modifier | undefined, minimum: number): Cell {
  const body = textWidth(text, style.textHeight);
  const content = body + (modifier ? 1 + 2 * modifierRadius : 0);
  const width = Math.max(minimum, content + 2 * pad);
  return {
    width,
    draw(paper, x, y) {
      // Centred in the compartment as a whole.
      const left = x + (width - content) / 2;
      paper.text('DIM', [left, centred(y + frameHeight / 2, style.textHeight)], text, style.textHeight, 'start');
      if (modifier) drawModifier(paper, modifier, [left + body + 1 + modifierRadius, y + frameHeight / 2]);
    },
  };
}

function cellsOf(frame: GdtFrame): Cell[] {
  const cells: Cell[] = [{ width: frameHeight, draw: (paper, x, y) => drawSymbol(paper, frame.characteristic, [x + frameHeight / 2, y + frameHeight / 2]) }];
  cells.push(textCell(`${frame.diameter ? 'Ø' : ''}${toleranceText(frame.tolerance)}`, frame.modifier, 0));
  for (const datum of frame.datums ?? []) cells.push(textCell(datum.letter, datum.modifier, frameHeight));
  return cells;
}

/** How wide a frame is. */
export function frameWidth(frame: GdtFrame) {
  return cellsOf(frame).reduce((sum, cell) => sum + cell.width, 0);
}

/** A feature control frame with its lower left corner at (x, y). Returns its width. */
export function drawFrame(paper: Paper, frame: GdtFrame, x: number, y: number) {
  const cells = cellsOf(frame);
  const width = cells.reduce((sum, cell) => sum + cell.width, 0);
  paper.poly('DIM', [[x, y], [x + width, y], [x + width, y + frameHeight], [x, y + frameHeight]], true);
  let at = x;
  cells.forEach((cell, i) => {
    if (i > 0) paper.line('DIM', [at, y], [at, y + frameHeight]);
    cell.draw(paper, at, y);
    at += cell.width;
  });
  return width;
}

/** Frames stacked one above the other, the first at the bottom, as they sit under a hole callout. */
export function stackOf(frames: GdtFrame[]) {
  return {
    width: Math.max(...frames.map(frameWidth)),
    height: frames.length * frameHeight,
    draw(paper: Paper, x: number, y: number) {
      frames.forEach((frame, i) => drawFrame(paper, frame, x, y + i * frameHeight));
    },
  };
}

const outward: Record<ViewSide, Vec2> = { left: [-1, 0], right: [1, 0], top: [0, 1], bottom: [0, -1] };

/** The pieces of a datum feature symbol on a face: what touches the face, and the square with its letter. `at` is on the face, `out` points away from the part. */
function datumPieces(letter: string, at: Vec2, out: Vec2, stub: number): { touching: Entity[]; body: Entity[] } {
  const touching = new Paper();
  const body = new Paper();
  const along: Vec2 = [-out[1], out[0]];
  const apex = add(at, scale(out, triangle.height));
  touching.poly('DIM', [add(at, scale(along, -triangle.base / 2)), add(at, scale(along, triangle.base / 2)), apex], true);
  const end = add(apex, scale(out, stub));
  touching.line('DIM', apex, end);
  const centre = add(end, scale(out, frameHeight / 2));
  const half = frameHeight / 2;
  body.poly('DIM', [[centre[0] - half, centre[1] - half], [centre[0] + half, centre[1] - half], [centre[0] + half, centre[1] + half], [centre[0] - half, centre[1] + half]], true);
  body.text('DIM', [centre[0], centred(centre[1], style.textHeight)], letter, style.textHeight, 'middle');
  return { touching: touching.entities, body: body.entities };
}

/** A datum on the axis of a hole is marked on its size callout, not on a face. */
export const isAxisDatum = (mark: DatumMark): mark is AxisDatum => 'hole' in mark;

/**
 * The datum feature symbol of a feature of size, hung on the end of its size callout: the triangle's base is the gap after the text, then a
 * short line and the square with the letter. The square stands a little above the baseline so it clears frames that sit under the text.
 */
export function datumFlag(letter: string): CalloutFlag {
  const stub = 1.5;
  return {
    width: triangle.height + stub + frameHeight,
    draw(paper, x, y) {
      const pieces = datumPieces(letter, [x, y + frameHeight / 2], [1, 0], stub);
      paper.entities.push(...pieces.touching, ...pieces.body);
    },
  };
}

/** A frame on a face by a leader that ends in an arrow on the face. */
function leaderPieces(frame: GdtFrame, at: Vec2, out: Vec2, length: number): { touching: Entity[]; body: Entity[] } {
  const touching = new Paper();
  const body = new Paper();
  const end = add(at, scale(out, length));
  touching.line('DIM', at, end);
  touching.entities.push({ kind: 'arrow', layer: 'DIM', tip: at, angle: Math.atan2(-out[1], -out[0]) });
  const width = frameWidth(frame);
  // The leader meets the middle of the frame's near side.
  const origin: Vec2 = out[1] !== 0
    ? [end[0] - width / 2, out[1] > 0 ? end[1] : end[1] - frameHeight]
    : [out[0] > 0 ? end[0] : end[0] - width, end[1] - frameHeight / 2];
  drawFrame(body, frame, origin[0], origin[1]);
  return { touching: touching.entities, body: body.entities };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Keeping clear of what is already on the sheet

export type Box = [number, number, number, number];

/** The box a mark covers, rounded outward: an arc counts as its whole circle and text as a rectangle, so a test against it is on the safe side. */
export function boundsOf(entity: Entity): Box {
  const of = (points: Vec2[]): Box => [
    Math.min(...points.map((p) => p[0])), Math.min(...points.map((p) => p[1])), Math.max(...points.map((p) => p[0])), Math.max(...points.map((p) => p[1])),
  ];
  switch (entity.kind) {
    case 'line': return of([entity.a, entity.b]);
    case 'poly': return of(entity.points);
    case 'circle':
    case 'arc': return [entity.c[0] - entity.r, entity.c[1] - entity.r, entity.c[0] + entity.r, entity.c[1] + entity.r];
    case 'arrow': return of(arrowPoints(entity.tip, entity.angle));
    case 'text': {
      const width = textWidth(entity.text, entity.height);
      const left = entity.anchor === 'start' ? 0 : entity.anchor === 'middle' ? -width / 2 : -width;
      const [c, s] = [Math.cos(entity.angle), Math.sin(entity.angle)];
      const corners: Vec2[] = [[left, -0.2 * entity.height], [left + width, -0.2 * entity.height], [left + width, 0.8 * entity.height], [left, 0.8 * entity.height]];
      return of(corners.map(([x, y]) => [entity.at[0] + x * c - y * s, entity.at[1] + x * s + y * c] as Vec2));
    }
  }
}

const overlap = (a: Box, b: Box, gap: number) => a[0] < b[2] + gap && a[2] > b[0] - gap && a[1] < b[3] + gap && a[3] > b[1] - gap;

export interface Area {
  left: number;
  bottom: number;
  right: number;
  top: number;
}

/**
 * Put the first attempt on the sheet that touches nothing else. What touches the face by design (the triangle, the leader and its arrow)
 * is checked against dimensions and text only; the rest is checked against everything but the border.
 */
function placeFirst(paper: Paper, area: Area, keepOut: Box[], attempts: Iterable<{ touching: Entity[]; body: Entity[] }>): boolean {
  const existing = paper.entities.map((entity) => ({ layer: entity.layer, kind: entity.kind, box: boundsOf(entity) }));
  const inside = (box: Box) => box[0] >= area.left && box[1] >= area.bottom && box[2] <= area.right && box[3] <= area.top;
  // Nothing of a mark goes over another view, which is why `keepOut` holds the other views' boxes.
  const clearOfViews = (box: Box) => keepOut.every((other) => !overlap(box, other, 0));
  for (const attempt of attempts) {
    const clearOfBody = attempt.body.every((entity) => {
      const box = boundsOf(entity);
      return inside(box) && clearOfViews(box) && existing.every((other) => other.layer === 'BORDER' || !overlap(box, other.box, 0.8));
    });
    if (!clearOfBody) continue;
    // A leader may cross a dimension line or a hatch line, as leaders do, but never text, an arrow or a box.
    const clearOfTouching = attempt.touching.every((entity) => {
      const box = boundsOf(entity);
      return inside(box) && clearOfViews(box) && existing.every((other) => (other.layer !== 'DIM' && other.layer !== 'TEXT') || other.kind === 'line' || !overlap(box, other.box, 0.4));
    });
    if (!clearOfTouching) continue;
    paper.entities.push(...attempt.touching, ...attempt.body);
    return true;
  }
  return false;
}

const along = [0.5, 0.2, 0.8, 0.35, 0.65, 0.08, 0.92];

/** The points to try along a side of a view, in sheet coordinates, middle first. */
function* sidePoints(frame: PlacedFrame, side: ViewSide): Generator<Vec2> {
  const map = toSheet(frame);
  const [x0, y0, x1, y1] = frame.box;
  const [a, b] = side === 'bottom' ? [map([x0, y0]), map([x1, y0])] : side === 'top' ? [map([x0, y1]), map([x1, y1])] : side === 'left' ? [map([x0, y0]), map([x0, y1])] : [map([x1, y0]), map([x1, y1])];
  for (const t of along) yield [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** Datum feature symbols, shortest line first, along the side. Returns false when there is no room. */
export function placeDatum(paper: Paper, area: Area, keepOut: Box[], frame: PlacedFrame, mark: FaceDatum): boolean {
  const out = outward[mark.side];
  function* attempts() {
    for (const stub of [4, 9, 14, 19, 24]) for (const at of sidePoints(frame, mark.side)) yield datumPieces(mark.letter, at, out, stub);
  }
  return placeFirst(paper, area, keepOut, attempts());
}

/** The box a view covers on the sheet, grown by `margin`. */
export function viewBox(frame: PlacedFrame, margin: number): Box {
  const map = toSheet(frame);
  const [x0, y0, x1, y1] = frame.box;
  const [a, b] = [map([x0, y0]), map([x1, y1])];
  return [Math.min(a[0], b[0]) - margin, Math.min(a[1], b[1]) - margin, Math.max(a[0], b[0]) + margin, Math.max(a[1], b[1]) + margin];
}

/** A frame on a face of a view, with a leader and an arrow, shortest leader first. */
export function placeFaceFrame(paper: Paper, area: Area, keepOut: Box[], frame: PlacedFrame, side: ViewSide, control: GdtFrame): boolean {
  const out = outward[side];
  function* attempts() {
    for (const length of [8, 14, 20, 26, 32]) for (const at of sidePoints(frame, side)) yield leaderPieces(control, at, out, length);
  }
  return placeFirst(paper, area, keepOut, attempts());
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Planning a part's tolerances against the views its sheet has

export interface GdtPlan {
  /** The datums on faces, each drawn on a side of a view. */
  datums: FaceDatum[];
  /** The datums on the axis of a hole: the letter that hangs on each callout. */
  axisDatums: Map<CalloutGroup, string>;
  faceFrames: { frame: GdtFrame; view: ViewName; side: ViewSide }[];
  /** For each hole callout that has frames: its frames, in the order given. */
  holeFrames: Map<CalloutGroup, GdtFrame[]>;
  /** The views whose ordinates are basic dimensions, because a position frame locates their holes. */
  basic: Set<ViewName>;
  notes: string[];
}

const flat = (view: ViewName) => view === 'front' || view === 'top' || view === 'right';

/**
 * What can be drawn of a part's tolerances on a sheet with these views and callouts, and a note, in words, for each thing that cannot.
 * `groups` holds the hole callouts of each view as the sheet will draw them.
 */
export function planGdt(gdt: PartGdt, standard: GdtStandard, shown: ViewName[], groups: Map<ViewName, CalloutGroup[]>): GdtPlan {
  const plan: GdtPlan = { datums: [], axisDatums: new Map(), faceFrames: [], holeFrames: new Map(), basic: new Set(), notes: [] };
  const seen = new Set<string>();
  /** The callouts of the holes of one diameter, in whichever view each is dimensioned. */
  const calloutsOf = (diameter: number) => [...groups].flatMap(([view, list]) => list.filter((group) => Math.abs(group.hole.diameter - diameter) < 0.005).map((group) => ({ view, group })));
  for (const mark of gdt.datums) {
    const problem = datumProblem(mark, standard, seen);
    if (problem) {
      plan.notes.push(`Datum ${mark.letter} was not drawn. ${problem}`);
      continue;
    }
    seen.add(mark.letter);
    if (isAxisDatum(mark)) {
      const size = `Ø${toleranceText(mark.hole)}`;
      const matches = calloutsOf(mark.hole);
      const holes = matches.reduce((sum, match) => sum + match.group.count, 0);
      if (!matches.length) plan.notes.push(`Datum ${mark.letter} was not drawn, because no hole of ${size} is dimensioned on this sheet.`);
      else if (holes > 1) plan.notes.push(`Datum ${mark.letter} was not drawn, because ${holes} holes are ${size} and a datum is one feature. Make the hole you mean a different size from the others, or mark a face.`);
      else if (plan.axisDatums.has(matches[0].group)) plan.notes.push(`Datum ${mark.letter} was not drawn, because datum ${plan.axisDatums.get(matches[0].group)} is already on that hole. A hole carries one datum letter.`);
      else plan.axisDatums.set(matches[0].group, mark.letter);
      continue;
    }
    if (!flat(mark.view) || !shown.includes(mark.view)) {
      plan.notes.push(`Datum ${mark.letter} was not drawn, because the ${mark.view} view is not on this sheet. Put it on the ${shown.filter(flat).join(' or ')} view.`);
      continue;
    }
    plan.datums.push(mark);
  }
  const defined = new Set([...plan.datums.map((mark) => mark.letter), ...plan.axisDatums.values()]);
  const told = new Set<string>();
  for (const frame of gdt.frames) {
    const problem = frameProblem(frame, standard, defined);
    if (problem) {
      plan.notes.push(`A frame for ${describeFrame(frame)} was not drawn. ${problem}`);
      continue;
    }
    const target: GdtTarget = frame.target;
    if ('hole' in target) {
      const matches = calloutsOf(target.hole);
      if (!matches.length) {
        plan.notes.push(`A frame for ${describeFrame(frame)} was not drawn, because no hole of Ø${toleranceText(target.hole)} is dimensioned on this sheet.`);
        continue;
      }
      for (const { view, group } of matches) {
        plan.holeFrames.set(group, [...(plan.holeFrames.get(group) ?? []), frame]);
        if (frame.characteristic === 'position') plan.basic.add(view);
      }
      // The places of the holes are given from a corner of the view, which is not where an axis datum is.
      if (frame.characteristic === 'position') {
        for (const ref of frame.datums ?? []) {
          if (told.has(ref.letter) || ![...plan.axisDatums.values()].includes(ref.letter)) continue;
          told.add(ref.letter);
          plan.notes.push(`Datum ${ref.letter} is the axis of a hole, but the places of the holes are still given from the lower left corner of the view, not from datum ${ref.letter}. Dimension them from the datum yourself.`);
        }
      }
    } else if (!flat(target.view) || !shown.includes(target.view)) {
      plan.notes.push(`A frame for ${describeFrame(frame)} was not drawn, because the ${target.view} view is not on this sheet.`);
    } else {
      plan.faceFrames.push({ frame, view: target.view, side: target.side });
    }
  }
  return plan;
}

/** The room a view gives, on each side that carries a datum or a face frame, on top of its usual padding. */
export function reserveFor(plan: GdtPlan, view: ViewName, extra: number): Record<ViewSide, number> {
  const room: Record<ViewSide, number> = { left: 0, right: 0, top: 0, bottom: 0 };
  for (const mark of plan.datums) if (mark.view === view) room[mark.side] = extra;
  for (const item of plan.faceFrames) if (item.view === view) room[item.side] = extra;
  return room;
}
