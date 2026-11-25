import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';
import { OcctKernel } from 'occt-wasm';
import { ModelBuilder } from '../src/engine/build.ts';
import type { OpenScadFactory } from '../src/engine/scad.ts';
import { findVariables } from '../src/export/parameters.ts';
import { ExportCancelled, makeExports, partFacts, readSetup } from '../src/export/session.ts';
import { loadLibrary } from './libraries.ts';

const engine = new URL('../public/engines/openscad/openscad.js', import.meta.url);
const wasm = await readFile(new URL('openscad.wasm', engine));
const { default: instantiate } = await import(engine.href);
const openScad: OpenScadFactory = (options) => instantiate({ ...options, wasmBinary: wasm });
const kernel = await OcctKernel.init();
const builder = new ModelBuilder(kernel, openScad, loadLibrary);

after(() => kernel.releaseAll());

const design = `wall = 3; w = 40;
part("block") difference() { cube([w, 30, 10]); translate([wall, wall, -1]) cylinder(d = 5, h = 12); }
part("hulled") hull() { cube(5); translate([10, 0, 0]) sphere(3); }
part("bent") linear_extrude(2) offset(r = 1) polygon([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]);
`;
const files = { 'design.scad': design };

async function setup() {
  const model = await builder.build(files, 'design.scad');
  const parts = builder.recipe(model);
  const meshes = new Map(model.assembly.parts.map((part, i) => [part.name, model.preview.meshes[model.preview.partMesh[i]]]));
  const facts = Object.fromEntries([...meshes].map(([name, mesh]) => [name, { volume: mesh.volume, bounds: mesh.bounds }]));
  return { parts, facts, evaluate: (defines: Record<string, number>) => builder.recipes(files, 'design.scad', {}, defines) };
}

test('with no variables both files are made, the parts that cannot be are listed with their reasons, and the figures are in the files', async () => {
  const { parts, facts, evaluate } = await setup();
  const out = await makeExports({ parts, variables: [], evaluate: async () => assert.fail('no variable is linked, so nothing is evaluated again'), facts });
  assert.deepEqual(out.onshape.features.map((feature) => feature.names), [['block']]);
  assert.deepEqual(out.solidworks.parts.map((item) => item.names), [['block']]);
  // The hull has no recipe at all; the offset of an L has a recipe and no plan. Neither file has either.
  assert.deepEqual(out.refused.map((item) => [item.names, item.reason]), [[['hulled'], 'hull()'], [['bent'], 'an offset of a flat shape']]);
  assert.ok(!out.onshape.text.includes('hulled') && !out.solidworks.text.includes('Part_hulled'));
  // The block is 40 x 30 x 10 less a hole of diameter 5: 12000 - 62.5 pi = 11803.65 mm3, and both files say so.
  const volume = 12000 - Math.PI * 2.5 * 2.5 * 10;
  assert.ok(Math.abs(facts.block.volume - volume) < 1e-6);
  assert.match(out.onshape.text, /\/\/ Partscript's volume of block: 11803\.6\d* mm3/);
  assert.match(out.solidworks.text, /PsStart "block", 11803\.6\d*, 0, 0, 0, 0\.04, 0\.03, 0\.01\r\n/);
  assert.equal(out.linking, undefined);
  assert.deepEqual(out.notes, []);
  void evaluate;
});

test('a chosen variable becomes an input of the Onshape feature, and the macro keeps the numbers', async () => {
  const { parts, facts, evaluate } = await setup();
  const { variables } = findVariables(files, 'design.scad');
  assert.deepEqual(variables.map((variable) => variable.name), ['wall', 'w']);
  let calls = 0;
  const out = await makeExports({ parts, variables: [variables[0]], evaluate: (defines) => { calls++; return evaluate(defines); }, facts });
  // The base evaluation, the nudge of wall, and the two checks of the numbers that use it.
  assert.ok(calls >= 4, `${calls} evaluations`);
  assert.match(out.onshape.text, /isLength\(definition\.wall, /);
  assert.match(out.onshape.text, /definition\.wall/);
  assert.ok(out.linking && out.linking.chosen[0] === 'wall' && out.linking.linkedNumbers >= 2 && out.linking.totalNumbers > out.linking.linkedNumbers);
  assert.ok(!out.solidworks.text.includes('wall'), 'the macro has plain numbers');
  assert.ok(out.notes.some((note) => note.startsWith('SolidWorks gets the numbers as they are')));
});

test('cancelling stops the linking and makes nothing', async () => {
  const { parts, evaluate } = await setup();
  const { variables } = findVariables(files, 'design.scad');
  let calls = 0;
  await assert.rejects(
    makeExports({ parts, variables, evaluate: (defines) => { if (++calls > 2) throw new ExportCancelled(); return evaluate(defines); } }),
    (error: unknown) => error instanceof ExportCancelled,
  );
  assert.equal(calls, 3, 'it stops at the first evaluation after the cancel');
});

test('the dialog reads each part: its steps or its reason, the variables, and the figures of the model on screen', async () => {
  const model = await builder.build(files, 'design.scad');
  const setup = readSetup(builder.recipe(model), files, 'design.scad');
  // The block is a box, a cylinder, the move of the cylinder and the cut: four steps. The hull has no recipe, and the offset has a recipe and no plan.
  assert.deepEqual(setup.status, [{ steps: 4 }, { reason: 'hull()' }, { reason: 'an offset of a flat shape' }]);
  assert.deepEqual(setup.variables, [{ name: 'wall', value: 3 }, { name: 'w', value: 40 }]);
  assert.equal(setup.skipped, 0);
  // The figures are by part name, in the part's own coordinates: the block spans 40 x 30 x 10 from the origin.
  const facts = partFacts(model.preview);
  assert.deepEqual(Object.keys(facts), ['block', 'hulled', 'bent']);
  assert.deepEqual(facts.block.bounds, { min: [0, 0, 0], max: [40, 30, 10] });
  assert.ok(Math.abs(facts.block.volume - (12000 - Math.PI * 62.5 / 10 * 10)) < 1e-6, 'the volume is 12000 less a hole of diameter 5 through 10 mm');
});

test('a part that is moved by at and rot has the figures of its own coordinates, as its recipe does', async () => {
  const placed = { 'p.scad': 'part("plate", at = [100, 50, 0], rot = [0, 0, 90]) cube([20, 10, 5]);' };
  const model = await builder.build(placed, 'p.scad');
  const setup = readSetup(builder.recipe(model), placed, 'p.scad');
  assert.deepEqual(setup.status, [{ steps: 1 }]);
  assert.deepEqual(partFacts(model.preview).plate.bounds, { min: [0, 0, 0], max: [20, 10, 5] });
});
