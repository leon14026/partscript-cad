import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { OcctKernel } from 'occt-wasm';
import { Paper } from '../src/drawing/dimensions.ts';
import { boundsOf, datumProblem, drawFrame, frameProblem, frameWidth, frameHeight, toleranceText } from '../src/drawing/gdt.ts';
import { readDrawingOptions, readGdt } from '../src/drawing/options.ts';
import { buildSheet, defaultOptions } from '../src/drawing/sheet.ts';
import { sheetToDxf } from '../src/drawing/dxf.ts';
import { sheetsToPdf } from '../src/drawing/pdf.ts';
import { sheetToSvg } from '../src/drawing/svg.ts';
import type { DrawingOptions, GdtFrame, GdtOptions, Sheet } from '../src/drawing/types.ts';
import { ModelBuilder } from '../src/engine/build.ts';
import type { OpenScadFactory } from '../src/engine/scad.ts';
import { readProject, readProjectZip, serializeProject, serializeProjectZip } from '../src/project.ts';

const engine = new URL('../public/engines/openscad/openscad.js', import.meta.url);
const wasm = await readFile(new URL('openscad.wasm', engine));
const { default: instantiate } = await import(engine.href);
const openScad: OpenScadFactory = (options) => instantiate({ ...options, wasmBinary: wasm });
const builder = new ModelBuilder(await OcctKernel.init(), openScad);

function near(actual: number, expected: number, tolerance = 1e-3) {
  assert.ok(Math.abs(actual - expected) < tolerance, `Expected ${expected}, received ${actual}`);
}

const texts = (sheet: Sheet) => sheet.entities.flatMap((entity) => (entity.kind === 'text' ? [entity.text] : []));
const abc = [{ letter: 'A' }, { letter: 'B' }, { letter: 'C' }];

/** An 80 by 50 by 6 plate with four holes of Ø6 and one of Ø20, the plate of the worked example in the manual's drawing section. */
const plate = 'part("plate") { difference() { cube([80, 50, 6]); for (x = [10, 70], y = [10, 40]) translate([x, y, -1]) cylinder(d = 6, h = 8); translate([40, 25, -1]) cylinder(d = 20, h = 8); } }';

const plateGdt: GdtOptions = {
  standard: 'asme',
  parts: {
    plate: {
      datums: [
        { letter: 'A', view: 'front', side: 'bottom' },
        { letter: 'B', view: 'top', side: 'left' },
        { letter: 'C', view: 'top', side: 'bottom' },
      ],
      frames: [
        { characteristic: 'position', tolerance: 0.25, diameter: true, modifier: 'M', datums: abc, target: { hole: 6 } },
        { characteristic: 'position', tolerance: 0.1, diameter: true, datums: abc, target: { hole: 20 } },
        { characteristic: 'flatness', tolerance: 0.05, target: { view: 'front', side: 'top' } },
        { characteristic: 'perpendicularity', tolerance: 0.1, datums: [{ letter: 'A' }], target: { view: 'top', side: 'right' } },
      ],
    },
  },
};

const onA3 = (gdt?: GdtOptions): DrawingOptions => ({ ...defaultOptions(), size: 'a3', ...(gdt ? { gdt } : {}) });

async function plateDrawing() {
  const model = await builder.build({ 'a.scad': plate }, 'a.scad');
  return builder.draw(model, {}).parts[0];
}

test('a tolerance is written with up to three decimals and no trailing zeros', () => {
  assert.equal(toleranceText(0.05), '0.05');
  assert.equal(toleranceText(0.1), '0.1');
  assert.equal(toleranceText(0.25), '0.25');
  assert.equal(toleranceText(2), '2');
  assert.equal(toleranceText(0.0125), '0.013');
});

test('a flatness frame is a 6 mm symbol cell and a value cell, 14.838 mm wide and 6 mm high', () => {
  // Helvetica: 0 is 556, . is 278 and 5 is 556 thousandths of the height, so 0.05 is 1.946 of 3 mm = 5.838 mm. The cell adds 1.5 mm each side: 8.838. The symbol cell is square: 6.
  const flat: GdtFrame = { characteristic: 'flatness', tolerance: 0.05, target: { view: 'front', side: 'top' } };
  near(frameHeight, 6);
  near(frameWidth(flat), 14.838);
  const paper = new Paper();
  const width = drawFrame(paper, flat, 10, 20);
  near(width, 14.838);
  const outline = paper.entities.find((entity) => entity.kind === 'poly');
  assert.ok(outline && outline.kind === 'poly' && outline.closed);
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = outline.points;
  near(x0, 10); near(y0, 20); near(x1, 24.838); near(y1, 20); near(x2, 24.838); near(y2, 26); near(x3, 10); near(y3, 26);
  // One divider, at the end of the symbol cell.
  const dividers = paper.entities.filter((entity) => entity.kind === 'line');
  const divider = dividers.find((entity) => entity.kind === 'line' && entity.a[0] === entity.b[0] && Math.abs(entity.a[0] - 16) < 1e-9);
  assert.ok(divider, 'no divider at x = 16');
  // The value is centred in its cell: 16 + (8.838 - 5.838) / 2 = 17.5.
  const value = paper.entities.find((entity) => entity.kind === 'text' && entity.text === '0.05');
  assert.ok(value && value.kind === 'text');
  near(value.at[0], 17.5);
});

test('a position frame with a zone, a modifier and three datums is 40.372 mm wide', () => {
  // Symbol 6. Ø0.25 is 778 + 556 + 278 + 556 + 556 = 2724 thousandths: 8.172 mm. The modifier adds a 1 mm gap and a 4.2 mm circle: 13.372, and 3 mm of margin: 16.372. Each datum cell is 6 (a letter is 2 mm and its margin 3 mm, under the 6 minimum).
  const position: GdtFrame = { characteristic: 'position', tolerance: 0.25, diameter: true, modifier: 'M', datums: abc, target: { hole: 6 } };
  near(frameWidth(position), 6 + 16.372 + 18);
  const paper = new Paper();
  drawFrame(paper, position, 0, 0);
  // Six compartments' worth of text and lines, with the modifier's circle.
  assert.equal(paper.entities.filter((entity) => entity.kind === 'circle').length, 2, 'the symbol and the modifier are one circle each');
  assert.deepEqual(paper.entities.filter((entity) => entity.kind === 'text').map((entity) => (entity.kind === 'text' ? entity.text : '')).sort(), ['A', 'B', 'C', 'M', 'Ø0.25']);
});

test('a frame that cannot mean anything is refused, in words that say what to change', () => {
  const defined = new Set(['A', 'B', 'C']);
  const hole = { hole: 6 };
  const face = { view: 'front' as const, side: 'top' as const };
  const problem = (frame: GdtFrame, standard: 'asme' | 'iso' = 'asme') => frameProblem(frame, standard, defined);
  assert.equal(problem({ characteristic: 'position', tolerance: 0.2, diameter: true, datums: abc, target: hole }), undefined);
  assert.equal(problem({ characteristic: 'flatness', tolerance: 0.05, target: face }), undefined);
  assert.match(problem({ characteristic: 'flatness', tolerance: 0.05, datums: [{ letter: 'A' }], target: face })!, /form tolerance and has no datum references/);
  assert.match(problem({ characteristic: 'position', tolerance: 0.2, target: hole })!, /measured from a datum/);
  assert.match(problem({ characteristic: 'position', tolerance: 0.2, datums: [{ letter: 'D' }], target: hole })!, /no datum D is marked/);
  assert.match(problem({ characteristic: 'position', tolerance: 0.2, datums: abc, target: face })!, /locates holes and slots/);
  assert.match(problem({ characteristic: 'flatness', tolerance: 0.05, target: hole })!, /flat face, not on a hole/);
  assert.match(problem({ characteristic: 'flatness', tolerance: 0.05, diameter: true, target: face })!, /does not fit flatness/);
  assert.match(problem({ characteristic: 'perpendicularity', tolerance: 0.1, diameter: true, datums: [{ letter: 'A' }], target: face })!, /flat face, so leave Ø out/);
  assert.match(problem({ characteristic: 'flatness', tolerance: 0.05, modifier: 'M', target: face })!, /axis of a feature of size/);
  assert.match(problem({ characteristic: 'position', tolerance: 0, datums: abc, target: hole })!, /more than zero/);
  assert.match(problem({ characteristic: 'position', tolerance: 0.0004, datums: abc, target: hole })!, /under 0\.001/);
  assert.match(problem({ characteristic: 'position', tolerance: 0.2, datums: [...abc, { letter: 'A' }], target: hole })!, /at most three/);
  // Concentricity and symmetry went out of ASME Y14.5 in 2018 and stay in ISO 1101.
  const concentric: GdtFrame = { characteristic: 'concentricity', tolerance: 0.05, diameter: true, datums: [{ letter: 'A' }], target: hole };
  assert.match(problem(concentric)!, /not in ASME Y14\.5-2018/);
  assert.equal(problem(concentric, 'iso'), undefined);
  const symmetric: GdtFrame = { characteristic: 'symmetry', tolerance: 0.1, datums: [{ letter: 'A' }], target: face };
  assert.match(problem(symmetric)!, /Symmetry is not in ASME/);
  assert.equal(problem(symmetric, 'iso'), undefined);
});

test('a datum is one or two capitals, never I, O or Q in ASME, and never twice', () => {
  assert.equal(datumProblem({ letter: 'A', view: 'front', side: 'bottom' }, 'asme', new Set()), undefined);
  assert.equal(datumProblem({ letter: 'AB', view: 'front', side: 'bottom' }, 'asme', new Set()), undefined);
  assert.match(datumProblem({ letter: 'a', view: 'front', side: 'bottom' }, 'asme', new Set())!, /capital/);
  assert.match(datumProblem({ letter: 'ABC', view: 'front', side: 'bottom' }, 'asme', new Set())!, /capital/);
  assert.match(datumProblem({ letter: 'O', view: 'front', side: 'bottom' }, 'asme', new Set())!, /I, O or Q/);
  assert.equal(datumProblem({ letter: 'O', view: 'front', side: 'bottom' }, 'iso', new Set()), undefined);
  assert.match(datumProblem({ letter: 'A', view: 'top', side: 'left' }, 'asme', new Set(['A']))!, /marked twice/);
});

test('saved tolerances are read back as they were, and what is not shaped like one is dropped', () => {
  const read = readGdt(JSON.parse(JSON.stringify(plateGdt)));
  assert.deepEqual(read, plateGdt);
  const messy = readGdt({
    standard: 'din',
    parts: {
      p: {
        datums: [{ letter: 'A', view: 'front', side: 'bottom' }, { letter: 'B', view: 'iso', side: 'top' }, { letter: 7, view: 'top', side: 'left' }, 'x'],
        frames: [
          { characteristic: 'bogus', tolerance: 1, target: { hole: 6 } },
          { characteristic: 'flatness', tolerance: -1, target: { view: 'front', side: 'top' } },
          { characteristic: 'flatness', tolerance: 0.05, target: { view: 'iso', side: 'top' } },
          { characteristic: 'flatness', tolerance: 0.05, target: { view: 'front', side: 'top' }, modifier: 'Z', datums: 'A' },
        ],
      },
      q: 5,
    },
  })!;
  assert.equal(messy.standard, 'asme');
  assert.deepEqual(Object.keys(messy.parts), ['p']);
  assert.deepEqual(messy.parts.p.datums, [{ letter: 'A', view: 'front', side: 'bottom' }]);
  assert.deepEqual(messy.parts.p.frames, [{ characteristic: 'flatness', tolerance: 0.05, target: { view: 'front', side: 'top' } }]);
  assert.equal(readGdt('nothing'), undefined);
  assert.equal(readGdt({ parts: 3 }), undefined);

  // They ride along in the saved project: the zip, the older JSON and the draft all go through readDrawingOptions.
  const settings = { ...defaultOptions(), gdt: plateGdt };
  assert.deepEqual(readDrawingOptions(JSON.parse(JSON.stringify(settings)))!.gdt, plateGdt);
  const project = { files: [{ name: 'a.scad', source: 'cube(1);' }], active: 'a.scad', entry: null, drawing: settings };
  assert.deepEqual(readProjectZip(serializeProjectZip(project)).drawing, settings);
  assert.deepEqual(readProject(JSON.parse(serializeProject(project)))!.drawing, settings);
});

test('the plate gets its datums, its frames under the hole callouts, boxed basic dimensions and a note that names the standard', async () => {
  const part = await plateDrawing();
  const sheet = buildSheet(part, onA3(plateGdt));
  assert.deepEqual(sheet.notes, []);
  assert.equal(sheet.scale, '1:1');
  const words = texts(sheet);
  for (const wanted of ['A', 'B', 'C', 'Ø0.25', 'Ø0.1', '0.05', '0.1', 'M', '4X Ø6 THRU', 'Ø20 THRU']) assert.ok(words.includes(wanted), `no "${wanted}" in ${JSON.stringify(words)}`);
  assert.ok(words.some((word) => word.includes('GEOMETRIC TOLERANCES PER ASME Y14.5-2018')));
  assert.ok(!words.includes('DIMENSIONS IN MM. TOLERANCES NOT SPECIFIED.'));
  // Closed shapes on the dimension layer, worked out: the boxes round six basic dimensions (the places 10, 40 and 70 along, 10, 25 and 40 up; the 0 of the origin is not one),
  // four frames, three datum squares and three datum triangles, and the flatness symbol's parallelogram. 6 + 4 + 3 + 3 + 1 = 17.
  const closed = sheet.entities.filter((entity) => entity.kind === 'poly' && entity.layer === 'DIM' && entity.closed);
  assert.equal(closed.length, 17);
});

test('without tolerances for this part the sheet is the one it always was', async () => {
  const part = await plateDrawing();
  const plain = buildSheet(part, onA3());
  const other = buildSheet(part, onA3({ standard: 'asme', parts: { elsewhere: { datums: [], frames: [] } } }));
  assert.deepEqual(other.entities, plain.entities);
  assert.deepEqual(other.notes, plain.notes);
  assert.ok(texts(plain).includes('DIMENSIONS IN MM. TOLERANCES NOT SPECIFIED.'));
});

test('the marks of the plate touch no text, arrow or box that was there, and none of them stray off the sheet', async () => {
  const part = await plateDrawing();
  const sheet = buildSheet(part, onA3(plateGdt));
  const marks = sheet.entities.filter((entity) => entity.layer === 'DIM' && (entity.kind === 'text' || entity.kind === 'arrow' || (entity.kind === 'poly' && entity.closed)));
  const boxes = marks.map(boundsOf);
  // Pairs that belong together: a text in its own box. Anything else that overlaps is a collision. A box inside a box (a frame's cell, a compartment) is its own frame.
  const contains = (a: number[], b: number[]) => a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3];
  const collisions: string[] = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const [a, b] = [boxes[i], boxes[j]];
      const apart = a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1];
      if (!apart && !contains(a, b) && !contains(b, a)) collisions.push(`${JSON.stringify(marks[i])} / ${JSON.stringify(marks[j])}`);
    }
  }
  assert.deepEqual(collisions, []);
  for (const box of boxes) assert.ok(box[0] > 10 && box[1] > 10 && box[2] < sheet.width - 10 && box[3] < sheet.height - 10, `outside the border: ${box}`);
});

test('a frame that cannot be drawn is named in the notes with the reason, and the rest of the sheet is drawn', async () => {
  const part = await plateDrawing();
  const bad: GdtOptions = {
    standard: 'asme',
    parts: {
      plate: {
        datums: [{ letter: 'A', view: 'front', side: 'bottom' }, { letter: 'B', view: 'right', side: 'top' }],
        frames: [
          { characteristic: 'flatness', tolerance: 0.05, datums: [{ letter: 'A' }], target: { view: 'front', side: 'top' } },
          { characteristic: 'position', tolerance: 0.2, diameter: true, datums: [{ letter: 'A' }], target: { hole: 9 } },
          { characteristic: 'concentricity', tolerance: 0.05, diameter: true, datums: [{ letter: 'A' }], target: { hole: 20 } },
          { characteristic: 'flatness', tolerance: 0.02, target: { view: 'top', side: 'top' } },
        ],
      },
    },
  };
  const sheet = buildSheet(part, onA3(bad));
  const joined = sheet.notes.join('\n');
  assert.match(joined, /Datum B was not drawn, because the right view is not on this sheet\./);
  assert.match(joined, /flatness 0\.05 on the top of the front view was not drawn\. Flatness is a form tolerance and has no datum references/);
  assert.match(joined, /position 0\.2 on the holes of Ø9 was not drawn, because no hole of Ø9 is dimensioned on this sheet/);
  assert.match(joined, /concentricity 0\.05 on the holes of Ø20 was not drawn\. Concentricity is not in ASME Y14\.5-2018/);
  const words = texts(sheet);
  assert.ok(words.includes('A') && words.includes('0.02'));
  assert.ok(!words.includes('0.05') && !words.includes('Ø0.2'));
});

test('a sheet too small for the marks says so, and a larger sheet holds them', async () => {
  const part = await plateDrawing();
  const small = buildSheet(part, { ...defaultOptions(), gdt: plateGdt });
  // On ANSI A the area is 145.9 mm high. The top view needs 9 above it, two rows of callouts of 7 + (6 + 1) = 14 each, the 50 of the view and 22 below: 109.
  // The front view needs 9, its 6 and 22: 37. 146 is 0.1 mm too much for full size. At 1:2 it is 9 + 28 + 25 + 22 + 9 + 3 + 22 = 118, which fits, and nothing is left out.
  assert.equal(small.scale, '1:2');
  assert.deepEqual(small.notes, []);
  assert.equal(buildSheet(part, onA3(plateGdt)).scale, '1:1');
});

test('ISO 1101 allows coaxiality and symmetry, and the note names the standard', async () => {
  const part = await plateDrawing();
  const iso: GdtOptions = {
    standard: 'iso',
    parts: {
      plate: {
        datums: [{ letter: 'A', view: 'front', side: 'bottom' }],
        frames: [{ characteristic: 'concentricity', tolerance: 0.05, diameter: true, datums: [{ letter: 'A' }], target: { hole: 20 } }],
      },
    },
  };
  const sheet = buildSheet(part, { ...onA3(iso), projection: 'first' });
  assert.deepEqual(sheet.notes, []);
  assert.ok(texts(sheet).some((word) => word.includes('GEOMETRICAL TOLERANCES PER ISO 1101')));
  assert.ok(texts(sheet).includes('Ø0.05'));
});

test('the same sheet reaches SVG, PDF and DXF', async () => {
  const part = await plateDrawing();
  const sheet = buildSheet(part, onA3(plateGdt));
  const svg = sheetToSvg(sheet);
  assert.ok(svg.includes('Ø0.25') && svg.includes('0.05'));
  const dxf = sheetToDxf(sheet);
  // DXF writes the diameter sign as %%c.
  assert.ok(dxf.includes('%%c0.25'));
  const pdf = sheetsToPdf([sheet], 'plate');
  assert.ok(pdf.length > 1000);
});
