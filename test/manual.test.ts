import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';
import { OcctKernel } from 'occt-wasm';
import { codeBlocks, renderBody, renderManual, cells, type CodeBlock } from '../scripts/manual.ts';
import { overlapFloor, sampleMove, touchDepth } from '../src/collision.ts';
import { assemblyPrelude } from '../src/engine/assembly.ts';
import { ModelBuilder } from '../src/engine/build.ts';
import { maxLeaves } from '../src/engine/flat.ts';
import { JOB_TIMEOUT_MS, MAX_ASSET_BYTES, MAX_ASSETS_BYTES, MAX_PROJECT_BYTES, MAX_PROJECT_FILES, MAX_SOURCE_BYTES, type ProjectAssets, type ProjectFiles } from '../src/engine/protocol.ts';
import { evaluateScad, renderMesh, type OpenScadFactory } from '../src/engine/scad.ts';
import { facetedText, flatRoundNotes } from '../src/engine/summary.ts';
import { layerOrder } from '../src/drawing/layers.ts';
import { sheetSizes } from '../src/drawing/layout.ts';
import { titleFieldLimit } from '../src/drawing/options.ts';
import { characteristicsOf, gdtNote } from '../src/drawing/gdt.ts';
import { buildSheet, defaultOptions, hiddenLineLimit } from '../src/drawing/sheet.ts';
import { gearedMechanism } from '../src/gearedExample.ts';
import { loadLibrary } from './libraries.ts';

const engine = new URL('../public/engines/openscad/openscad.js', import.meta.url);
const wasm = await readFile(new URL('openscad.wasm', engine));
const { default: instantiate } = await import(engine.href);
const openScad: OpenScadFactory = (options) => instantiate({ ...options, wasmBinary: wasm });
const kernel = await OcctKernel.init();
const builder = new ModelBuilder(kernel, openScad, loadLibrary);

after(() => kernel.releaseAll());

const markdown = await readFile(new URL('../docs/MANUAL.md', import.meta.url), 'utf8');
const blocks = codeBlocks(markdown);

test('the manual has its fifteen sections, in order', () => {
  const titles = [...markdown.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(titles, [
    '1. Getting started',
    '2. OpenSCAD in ten minutes',
    '3. Parts',
    '4. Joints',
    '5. Linkages and driven joints',
    '6. Several files',
    '7. Importing STEP and STL files',
    '8. Measure',
    '9. Drawings',
    '10. Collisions',
    '11. Analyse',
    '12. Exact and faceted',
    '13. When something goes wrong',
    '14. Limits',
    '15. Cheat sheet',
  ]);
});

test('the manual renders to a page: fifteen sections, a contents list that links to them, and no Markdown left over', () => {
  const page = renderManual(markdown);
  assert.equal((page.match(/<h2 /g) ?? []).length, 15);
  const { html, headings } = renderBody(markdown);
  const ids = new Set(headings.map((heading) => heading.id));
  const links = [...page.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]);
  assert.equal(links.length, 15);
  for (const id of links) assert.ok(ids.has(id), `The contents list links to #${id}, which is not a heading.`);
  assert.equal(ids.size, headings.length, 'Two headings have the same id.');
  // Outside the code blocks nothing of the Markdown should show through.
  const text = html.replace(/<pre>[\s\S]*?<\/pre>/g, '').replace(/<code>[\s\S]*?<\/code>/g, '').replace(/<[^>]+>/g, ' ');
  for (const left of ['**', '`', '](', '| ---']) assert.ok(!text.includes(left), `The page shows "${left}" as text.`);
  assert.ok(page.includes('href="./"'), 'The page should link back to the editor.');
});

test('the renderer refuses Markdown it cannot draw instead of drawing it wrong', () => {
  assert.throws(() => renderBody('> a quote'), /does not draw/);
  assert.throws(() => renderBody('- one\n  - nested'), /does not draw/);
  assert.throws(() => renderBody('| a | b |\n| 1 | 2 |'), /no header separator/);
  assert.throws(() => renderBody('| a | b |\n| --- | --- |\n| 1 |'), /1 cells instead of 2/);
  assert.throws(() => renderBody('```scad\ncube(1);'), /never closed/);
  assert.deepEqual(cells('| `a | b` | c |'), ['`a | b`', 'c']);
});

// part() and joint() are read by assembly.ts from the module signatures in assemblyPrelude, so those are what the manual must match.
function prelude(module: 'part' | 'joint') {
  const signature = new RegExp(`module ${module}\\(([^)]*)\\)`).exec(assemblyPrelude)![1];
  return signature.split(/,\s*(?![^[]*\])/).map((item) => {
    const [name, value] = item.split(/\s*=\s*/);
    return { name: name.trim(), value: value?.trim() };
  });
}

/** The rows of the first table of the section's heading `after` whose first cell is a single `name`. */
function rowsAfter(after: string) {
  const start = markdown.indexOf(after);
  assert.ok(start >= 0, `${after} is not in the manual.`);
  const rows = new Map<string, string[]>();
  for (const line of markdown.slice(start).split('\n').slice(1)) {
    if (!line.startsWith('|')) {
      if (rows.size) break;
      continue;
    }
    const row = cells(line);
    const name = /^`([a-z_]+)`$/.exec(row[0])?.[1];
    if (name) rows.set(name, row);
  }
  return rows;
}

for (const module of ['part', 'joint'] as const) {
  test(`the ${module}() signature and argument table match the module in assembly.ts`, () => {
    const arguments_ = prelude(module);
    const signature = markdown.match(new RegExp(`^${module}\\(([^)]*)\\)$`, 'm'))?.[1];
    assert.ok(signature, `The manual has no ${module}(...) signature line.`);
    assert.deepEqual(signature.split(/,\s*/).map((name) => name.trim()), arguments_.map((item) => item.name));
    const rows = rowsAfter(module === 'part' ? '| Argument | Meaning | Default |\n| --- | --- | --- |\n| `name` | The part' : '| Argument | Meaning | Unit | Default |\n| --- | --- | --- | --- |\n| `name` | The joint');
    for (const { name, value } of arguments_) {
      // follow, ratio, offset and table have their own table in section 5.
      if (module === 'joint' && ['follow', 'ratio', 'offset', 'table'].includes(name)) continue;
      const row = rows.get(name);
      assert.ok(row, `The ${module}() table has no row for ${name}.`);
      if (value && value !== 'undef') assert.ok(row.at(-1)!.includes(value), `The default of ${module}(${name}) is ${value}, and the table says: ${row.at(-1)}`);
    }
    for (const name of rows.keys()) assert.ok(arguments_.some((item) => item.name === name), `The ${module}() table lists ${name}, which assembly.ts does not read.`);
  });
}

test('the allow_overlap() signature, and the numbers the collision section gives, match the code', () => {
  const arguments_ = /module allow_overlap\(([^)]*)\)/.exec(assemblyPrelude)![1].split(',').map((item) => item.split('=')[0].trim());
  const signature = markdown.match(/^allow_overlap\(([^)]*)\)$/m)?.[1];
  assert.ok(signature, 'The manual has no allow_overlap(...) signature line.');
  assert.deepEqual(signature.split(/,\s*/).map((name) => name.trim()), arguments_);
  const section = markdown.slice(markdown.indexOf('## 10. Collisions'), markdown.indexOf('## 11. Analyse'));
  assert.ok(section.includes(`every ${sampleMove} mm that any point`), 'The section should give the sweep step in mm.');
  assert.ok(section.includes(`shallower than ${touchDepth} mm`) && section.includes(`smaller than ${overlapFloor} mm³`), 'The section should give the depth and the volume that count as touching.');
});

test('the follow table lists the arguments assembly.ts reads, with their defaults', () => {
  const rows = rowsAfter('| Argument | Meaning | Default |\n| --- | --- | --- |\n| `follow` | The name of the joint to follow');
  assert.deepEqual([...rows.keys()], ['follow', 'ratio', 'offset', 'table']);
  assert.ok(rows.get('ratio')!.at(-1)!.includes('1') && rows.get('offset')!.at(-1)!.includes('0'));
});

test('the limits table matches the numbers in the code', () => {
  const limits = new Map(markdown.split('\n').filter((line) => line.startsWith('| ')).map((line) => cells(line)).map((row) => [row[0], row[1]]));
  assert.equal(limits.get('Files in a project'), String(MAX_PROJECT_FILES));
  assert.equal(limits.get('One text file'), `${MAX_SOURCE_BYTES / 1024} KiB`);
  assert.equal(limits.get('All text files together'), `${MAX_PROJECT_BYTES / 1024 / 1024} MiB`);
  assert.equal(limits.get('One imported file'), `${MAX_ASSET_BYTES / 1024 / 1024} MB`);
  assert.equal(limits.get('All imported files together'), `${MAX_ASSETS_BYTES / 1024 / 1024} MB`);
  assert.equal(limits.get('Pieces in one extrusion'), String(maxLeaves));
  assert.equal(limits.get('Time for one build'), `${JOB_TIMEOUT_MS / 1000} seconds`);
});

// The code blocks. A block marked `scad` is built, `scad error` must fail with the message in the block after it, and `scad says`
// must give the build output in the block after it. Blocks with the same project=name are the files of one project: file=name.scad
// says which file a block is (design.scad when it does not), and `entry` marks the file that is built (the first one otherwise).
// `assets` adds a motor.step and a bracket.stl to the project, and `assembly` also adds fixture.step, an exported assembly. `same-as=name` makes the block equal an example of the site.
const scad = blocks.filter((block) => block.language === 'scad');

test('the manual has examples of each kind', () => {
  assert.ok(scad.length >= 40, `Only ${scad.length} examples.`);
  assert.ok(scad.some((block) => block.attributes.has('error')) && scad.some((block) => block.attributes.has('says')) && scad.some((block) => block.attributes.has('assets')));
  for (const block of blocks) assert.ok(['scad', 'text'].includes(block.language), `Line ${block.line}: the code block language is ${block.language}.`);
});

async function assetsOf(): Promise<ProjectAssets> {
  const motor = await builder.build({ 'm.scad': 'cylinder(h = 40, d = 36);' }, 'm.scad');
  const { csg } = await evaluateScad({ 'b.scad': 'cube([30, 20, 5]);' }, 'b.scad', openScad);
  return { 'motor.step': builder.exportStep(motor), 'bracket.stl': await renderMesh(csg, openScad) };
}
const assets = await assetsOf();
// `assembly` adds fixture.step, a plate 60 x 40 x 6 and a post (a 8 mm cylinder, 20 mm tall) exported as two parts.
const fixture = await builder.build({ 'f.scad': 'part("plate", color = "#8d99a6") cube([60, 40, 6]);\npart("post", color = "#c0604c") { translate([30, 20, 6]) cylinder(h = 20, d = 8); }' }, 'f.scad');
const assemblyAssets: ProjectAssets = { ...assets, 'fixture.step': builder.exportStep(fixture) };

// This test builds with the shared builder, so it comes after the top-level builds above have finished.
test('the numbers and names the drawing section gives match the code, and its example draws as it says', async () => {
  const section = markdown.slice(markdown.indexOf('## 9. Drawings'), markdown.indexOf('## 10. Collisions'));
  const rows = new Map(section.split('\n').filter((line) => line.startsWith('| ')).map((line) => cells(line)).map((row) => [row[0], row[1]]));
  const sizes = Object.values(sheetSizes);
  assert.equal(sizes.length, 4, 'The manual lists four sheets.');
  const label = (name: string) => rows.get(name === 'ANSI A' ? 'ANSI A (the default)' : name);
  for (const size of sizes) assert.equal(label(size.label), `${size.width} x ${size.height}`, `The manual's size for ${size.label}.`);
  assert.equal(defaultOptions().size, 'ansi-a', 'The manual says ANSI A is the default.');
  assert.equal(defaultOptions().projection, 'third');
  assert.ok(section.includes(`${titleFieldLimit} characters each`), 'The title block field limit.');
  assert.ok(section.includes(`not more than ${hiddenLineLimit} hidden curves`), 'The hidden line limit.');
  for (const layer of layerOrder) assert.ok(section.includes(`\`${layer}\``), `The DXF layer ${layer}.`);
  assert.equal(defaultOptions().title.revision, 'A');
  assert.equal(defaultOptions().title.date, '', 'The date is empty until the owner types one.');
  // The example is the first scad block of the section: a 40 x 30 x 20 block with a through hole of 6 and a counterbore of 11, 8 deep.
  const example = scad.find((block) => block.code.includes('part("stepped")'))!;
  const model = await builder.build({ 'a.scad': example.code }, 'a.scad');
  const drawing = builder.draw(model, {});
  assert.equal(drawing.parts.length, 1);
  const sheet = buildSheet(drawing.parts[0], defaultOptions());
  const words = sheet.entities.flatMap((entity) => (entity.kind === 'text' ? [entity.text] : []));
  for (const wanted of ['Ø6 THRU', 'CBORE Ø11 DEEP 8', 'SECTION A-A', '40', '30', '20']) assert.ok(words.includes(wanted), `The example's sheet has no ${wanted}: ${JSON.stringify(words)}`);
  assert.equal(sheet.scale, '1:1', 'The block fits at 1:1 on ANSI A.');
});

test('the geometric tolerances paragraph says what the code does', async () => {
  const section = markdown.slice(markdown.indexOf('## 9. Drawings'), markdown.indexOf('## 10. Collisions'));
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen'];
  assert.ok(section.includes(`ASME has ${words[characteristicsOf('asme').length]} characteristics`), 'The ASME count.');
  assert.ok(section.includes(`ISO has ${words[characteristicsOf('iso').length]}`), 'The ISO count.');
  assert.ok(section.includes(`\`${gdtNote('asme')}\``), 'The ASME note, word for word.');
  assert.equal(defaultOptions().gdt, undefined, 'The manual says no tolerances are drawn until you add them.');
  assert.ok(section.includes('`DIMENSIONS IN MM. TOLERANCES NOT SPECIFIED.`'), 'The plain note.');
  // The example plate: a datum, a position frame on its holes and a flatness frame, as the paragraph says they are drawn.
  const model = await builder.build({ 'a.scad': 'part("plate") { difference() { cube([60, 40, 6]); for (x = [10, 50], y = [10, 30]) translate([x, y, -1]) cylinder(d = 5, h = 8); translate([30, 20, -1]) cylinder(d = 12, h = 8); } }' }, 'a.scad');
  const part = builder.draw(model, {}).parts[0];
  const gdt = { standard: 'asme' as const, parts: { plate: { datums: [{ letter: 'A', view: 'front' as const, side: 'bottom' as const }, { letter: 'B', hole: 12 }], frames: [{ characteristic: 'position' as const, tolerance: 0.25, diameter: true, modifier: 'M' as const, datums: [{ letter: 'A' }], target: { hole: 5 } }, { characteristic: 'flatness' as const, tolerance: 0, target: { view: 'front' as const, side: 'top' as const } }] } } };
  const sheet = buildSheet(part, { ...defaultOptions(), gdt });
  const text = sheet.entities.flatMap((entity) => (entity.kind === 'text' ? [entity.text] : []));
  // The note is wrapped over lines, so look for the part that names the standard.
  assert.ok(text.some((line) => line.includes('GEOMETRIC TOLERANCES PER ASME Y14.5-2018')), `The note names the standard once a tolerance is on the sheet: ${JSON.stringify(text)}`);
  assert.ok(text.includes('Ø0.25') && text.includes('M') && text.includes('A'), `The position frame is drawn: ${JSON.stringify(text)}`);
  assert.ok(sheet.notes.some((note) => /flatness/.test(note) && /more than zero/.test(note)), `A frame with no tolerance is listed and not drawn: ${JSON.stringify(sheet.notes)}`);
  // The letter of a datum on a hole hangs on that hole's callout, and the sheet says where the places of the holes are measured from.
  const callout = sheet.entities.findIndex((entity) => entity.kind === 'text' && entity.text === 'Ø12 THRU');
  assert.ok(callout >= 0 && sheet.entities.slice(callout, callout + 12).some((entity) => entity.kind === 'text' && entity.text === 'B'), 'Datum B hangs on the Ø12 callout.');
  assert.ok(section.includes('**Axis of the hole Ø20**'), 'The manual names the choice in the dialog.');
  // Hidden brings back the plain sheet and the plain note.
  const hidden = buildSheet(part, { ...defaultOptions(), gdt: { ...gdt, show: false } });
  assert.ok(hidden.entities.flatMap((entity) => (entity.kind === 'text' ? [entity.text] : [])).includes('DIMENSIONS IN MM. TOLERANCES NOT SPECIFIED.'));
});

/** The files of the project that a block belongs to, and which file is built. */
function projectOf(block: CodeBlock) {
  const name = block.attributes.get('project');
  const members = typeof name === 'string' ? scad.filter((other) => other.attributes.get('project') === name) : [block];
  const files: ProjectFiles = {};
  let entry: string | undefined;
  for (const member of members) {
    const file = typeof member.attributes.get('file') === 'string' ? member.attributes.get('file') as string : 'design.scad';
    files[file] = member.code;
    if (member.attributes.has('entry')) entry = file;
  }
  return { files, entry: entry ?? Object.keys(files)[0] };
}

for (const block of scad) {
  const next = blocks[blocks.indexOf(block) + 1];
  const label = `manual line ${block.line}: ${block.code.split('\n').find((line) => line.trim() && !line.startsWith('//'))?.trim().slice(0, 60)}`;
  const { files, entry } = projectOf(block);
  const used = block.attributes.has('assembly') ? assemblyAssets : block.attributes.has('assets') ? assets : {};
  // Only the block that closes a project builds it.
  const name = block.attributes.get('project');
  const last = typeof name !== 'string' || scad.filter((other) => other.attributes.get('project') === name).at(-1) === block;
  if (!last) continue;

  if (block.attributes.has('error')) {
    test(`${label} fails with the message printed under it`, async () => {
      assert.equal(next?.language, 'text', 'An error example needs a text block with its message right after it.');
      await assert.rejects(builder.build(files, entry, undefined, used), (error: Error) => {
        assert.equal(error.message, next.code.trim());
        return true;
      });
    });
  } else if (block.attributes.has('says')) {
    test(`${label} makes the build output printed under it`, async () => {
      assert.equal(next?.language, 'text', 'A says example needs a text block with the output right after it.');
      const { preview } = await builder.build(files, entry, undefined, used);
      const notes = flatRoundNotes(preview, files, entry);
      const said = [facetedText(preview), ...notes.errors, ...notes.logs].filter(Boolean).join('\n');
      assert.equal(said, next.code.trim());
    });
  } else {
    test(`${label} builds`, async () => {
      const { preview } = await builder.build(files, entry, undefined, used);
      assert.ok(preview.meshes.length > 0 && preview.meshes.every((mesh) => mesh.volume > 0));
      const same = block.attributes.get('same-as');
      if (typeof same === 'string') assert.equal(block.code.trim(), gearedMechanism[same].trim(), `The manual's ${same} differs from the example the site ships.`);
    });
  }
}
