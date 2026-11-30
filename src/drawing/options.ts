import { sheetSizes } from './layout.ts';
import { defaultOptions } from './sheet.ts';
import { characteristicNames, viewSides } from './gdt.ts';
import type { DatumMark, DatumRef, DrawingOptions, GdtFrame, GdtOptions, GdtTarget, Modifier, PartGdt, Projection, SheetSize, ViewName } from './types.ts';

/** The longest any title block field can be. The block has room for about this many capitals. */
export const titleFieldLimit = 40;

const projections: Projection[] = ['third', 'first'];
const hiddenChoices: DrawingOptions['hidden'][] = ['auto', 'on', 'off'];

const flatViews: ViewName[] = ['front', 'top', 'right'];
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const modifierOf = (value: unknown): Modifier | undefined => (value === 'M' || value === 'L' ? value : undefined);

function readTarget(value: unknown): GdtTarget | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.hole === 'number' && value.hole > 0 && value.hole < 10_000) return { hole: value.hole };
  const view = flatViews.find((name) => name === value.view);
  const side = viewSides.find((name) => name === value.side);
  return view && side ? { view, side } : undefined;
}

function readFrame(value: unknown): GdtFrame | undefined {
  if (!isRecord(value)) return undefined;
  const characteristic = characteristicNames.find((name) => name === value.characteristic);
  const target = readTarget(value.target);
  if (!characteristic || !target || typeof value.tolerance !== 'number' || !(value.tolerance > 0) || value.tolerance >= 10_000) return undefined;
  const datums: DatumRef[] = [];
  for (const item of Array.isArray(value.datums) ? value.datums.slice(0, 4) : []) {
    if (!isRecord(item) || typeof item.letter !== 'string') continue;
    datums.push({ letter: item.letter.slice(0, 2), ...(modifierOf(item.modifier) ? { modifier: modifierOf(item.modifier) } : {}) });
  }
  return { characteristic, tolerance: value.tolerance, ...(value.diameter === true ? { diameter: true } : {}), ...(modifierOf(value.modifier) ? { modifier: modifierOf(value.modifier) } : {}), ...(datums.length ? { datums } : {}), target };
}

/**
 * Geometric tolerances from a saved project. A mark or frame that is not shaped like one is left out; one that is shaped right but cannot
 * mean anything (a flatness with a datum, say) is kept, and the sheet says why it was not drawn.
 */
export function readGdt(value: unknown): GdtOptions | undefined {
  if (!isRecord(value) || !isRecord(value.parts)) return undefined;
  const parts: Record<string, PartGdt> = {};
  for (const [name, entry] of Object.entries(value.parts)) {
    // A part named __proto__ would set the object's prototype instead of a key.
    if (!isRecord(entry) || name === '__proto__') continue;
    const datums = (Array.isArray(entry.datums) ? entry.datums : []).flatMap((item): DatumMark[] => {
      if (!isRecord(item) || typeof item.letter !== 'string') return [];
      const letter = item.letter.slice(0, 2);
      if (typeof item.hole === 'number' && item.hole > 0 && item.hole < 10_000) return [{ letter, hole: item.hole }];
      const view = flatViews.find((candidate) => candidate === item.view);
      const side = viewSides.find((candidate) => candidate === item.side);
      return view && side ? [{ letter, view, side }] : [];
    });
    const frames = (Array.isArray(entry.frames) ? entry.frames : []).flatMap((item) => readFrame(item) ?? []);
    parts[name.slice(0, 64)] = { datums, frames };
  }
  return { standard: value.standard === 'iso' ? 'iso' : 'asme', parts, ...(value.show === false ? { show: false } : {}) };
}

/**
 * Drawing settings read from a saved project or a draft. Anything that is not a valid setting falls back to its default,
 * so a file edited by hand, or one from a later version, still opens.
 */
export function readDrawingOptions(value: unknown): DrawingOptions | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  const fallback = defaultOptions();
  const title = (data.title && typeof data.title === 'object' ? data.title : {}) as Record<string, unknown>;
  const text = (item: unknown, other: string) => (typeof item === 'string' ? item.slice(0, titleFieldLimit) : other);
  const gdt = readGdt(data.gdt);
  return {
    size: typeof data.size === 'string' && data.size in sheetSizes ? data.size as SheetSize : fallback.size,
    projection: projections.find((item) => item === data.projection) ?? fallback.projection,
    hidden: hiddenChoices.find((item) => item === data.hidden) ?? fallback.hidden,
    title: {
      drawnBy: text(title.drawnBy, fallback.title.drawnBy),
      date: text(title.date, fallback.title.date),
      revision: text(title.revision, fallback.title.revision),
      material: text(title.material, fallback.title.material),
    },
    ...(gdt ? { gdt } : {}),
  };
}
