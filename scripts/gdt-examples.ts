// Writes the example sheets in docs/gdt-examples/: one plate drawn with three amounts and styles of geometric tolerancing, as SVG and as one PDF.
// Run with `node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/gdt-examples.ts`.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { OcctKernel } from 'occt-wasm';
import { sheetsToPdf } from '../src/drawing/pdf.ts';
import { buildSheet, defaultOptions } from '../src/drawing/sheet.ts';
import { sheetToSvg } from '../src/drawing/svg.ts';
import type { DrawingOptions, GdtFrame, PartGdt } from '../src/drawing/types.ts';
import { ModelBuilder } from '../src/engine/build.ts';
import type { OpenScadFactory } from '../src/engine/scad.ts';

const engine = new URL('../public/engines/openscad/openscad.js', import.meta.url);
const wasm = await readFile(new URL('openscad.wasm', engine));
const { default: instantiate } = await import(engine.href);
const openScad: OpenScadFactory = (options) => instantiate({ ...options, wasmBinary: wasm });
const builder = new ModelBuilder(await OcctKernel.init(), openScad);

// An 80 by 50 by 6 plate: four Ø6 holes on a 60 by 30 pattern and a Ø20 bore in the middle.
const plate = 'part("plate") { difference() { cube([80, 50, 6]); for (x = [10, 70], y = [10, 40]) translate([x, y, -1]) cylinder(d = 6, h = 8); translate([40, 25, -1]) cylinder(d = 20, h = 8); } }';
const part = builder.draw(await builder.build({ 'a.scad': plate }, 'a.scad'), {}).parts[0];

const abc = [{ letter: 'A' }, { letter: 'B' }, { letter: 'C' }];
const datums: PartGdt['datums'] = [
  { letter: 'A', view: 'front', side: 'bottom' },
  { letter: 'B', view: 'top', side: 'left' },
  { letter: 'C', view: 'top', side: 'bottom' },
];
const holes: GdtFrame[] = [
  { characteristic: 'position', tolerance: 0.25, diameter: true, modifier: 'M', datums: abc, target: { hole: 6 } },
  { characteristic: 'position', tolerance: 0.1, diameter: true, datums: abc, target: { hole: 20 } },
];
const title = { drawnBy: 'EXAMPLE', date: '2026-11-29', revision: 'A', material: '' };

const examples: { file: string; options: DrawingOptions }[] = [
  {
    // A: everything ASME Y14.5-2018 would put on this part, third angle, on an ANSI B sheet.
    file: 'a-asme-full',
    options: {
      ...defaultOptions(), size: 'ansi-b', title,
      gdt: {
        standard: 'asme',
        parts: {
          plate: {
            datums,
            frames: [
              ...holes,
              { characteristic: 'flatness', tolerance: 0.05, target: { view: 'front', side: 'top' } },
              { characteristic: 'perpendicularity', tolerance: 0.1, datums: [{ letter: 'A' }], target: { view: 'top', side: 'right' } },
            ],
          },
        },
      },
    },
  },
  {
    // B: the same part to ISO 1101, first angle, on A3. Parallelism of the top face to A in place of the flatness.
    file: 'b-iso-first-angle',
    options: {
      ...defaultOptions(), size: 'a3', projection: 'first', title,
      gdt: {
        standard: 'iso',
        parts: {
          plate: {
            datums,
            frames: [
              ...holes,
              { characteristic: 'parallelism', tolerance: 0.05, datums: [{ letter: 'A' }], target: { view: 'front', side: 'top' } },
              { characteristic: 'perpendicularity', tolerance: 0.1, datums: [{ letter: 'A' }], target: { view: 'top', side: 'right' } },
            ],
          },
        },
      },
    },
  },
  {
    // C: only what the holes need: three datums and the two position frames. Everything else is left to the general tolerance.
    file: 'c-lean',
    options: { ...defaultOptions(), size: 'ansi-b', title, gdt: { standard: 'asme', parts: { plate: { datums, frames: holes } } } },
  },
];

await mkdir(new URL('../docs/gdt-examples/', import.meta.url), { recursive: true });
const sheets = examples.map(({ file, options }) => {
  const sheet = buildSheet(part, options);
  if (sheet.notes.length) throw new Error(`${file}: ${sheet.notes.join(' ')}`);
  return { file, sheet };
});
for (const { file, sheet } of sheets) await writeFile(new URL(`../docs/gdt-examples/${file}.svg`, import.meta.url), sheetToSvg(sheet));
await writeFile(new URL('../docs/gdt-examples/plate-examples.pdf', import.meta.url), sheetsToPdf(sheets.map(({ sheet }) => sheet), 'GD&T examples'));
for (const { file, sheet } of sheets) console.log(file, sheet.scale, sheet.entities.length, 'entities');
process.exit(0);
