import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';
import { OcctKernel, type ShapeHandle } from 'occt-wasm';
import { ModelBuilder } from '../src/engine/build.ts';
import { extrudeFlat } from '../src/engine/extrude.ts';
import type { OpenScadFactory } from '../src/engine/scad.ts';
import { exampleProjects } from '../src/examples.ts';
import { findVariables, linkParameters, topLevelNumbers } from '../src/export/parameters.ts';
import { recipeNumbers, withRecipeNumbers, type Recipe } from '../src/export/recipe.ts';
import { loadLibrary } from './libraries.ts';

const engine = new URL('../public/engines/openscad/openscad.js', import.meta.url);
const wasm = await readFile(new URL('openscad.wasm', engine));
const { default: instantiate } = await import(engine.href);
const openScad: OpenScadFactory = (options) => instantiate({ ...options, wasmBinary: wasm });
const kernel = await OcctKernel.init();
const builder = new ModelBuilder(kernel, openScad, loadLibrary);

after(() => kernel.releaseAll());

function near(actual: number, expected: number, relative = 1e-7) {
  assert.ok(Math.abs(actual - expected) <= relative * Math.abs(expected), `Expected ${expected}, received ${actual}`);
}

/**
 * Builds a recipe the way a person would follow it, with the kernel's own calls and none of solid.ts, so a recipe that
 * leaves something out gives a different volume from the part it came from.
 */
function follow(recipe: Recipe): ShapeHandle {
  switch (recipe.kind) {
    case 'box': return kernel.makeBox(...recipe.size);
    case 'sphere': return kernel.makeSphere(recipe.radius);
    case 'cylinder':
      return recipe.r1 === recipe.r2 ? kernel.makeCylinder(recipe.r1, recipe.height) : kernel.makeCone(recipe.r1, recipe.r2, recipe.height);
    case 'extrusion': {
      const shape = extrudeFlat(kernel, recipe.flat, recipe.height);
      assert.ok(shape, 'an extrusion in a recipe is never empty');
      return shape;
    }
    case 'move': return kernel.transform(follow(recipe.item), recipe.matrix);
    case 'union': return kernel.fuseAll(recipe.items.map(follow));
    case 'difference': return kernel.cutAll(follow(recipe.base), recipe.cuts.map(follow));
    case 'intersection': return recipe.items.map(follow).reduce((a, b) => kernel.intersect(a, b));
  }
}

async function recipeOf(source: string) {
  const model = await builder.build({ 'design.scad': source }, 'design.scad');
  const [found, ...rest] = builder.recipe(model);
  assert.equal(rest.length, 0);
  return { found, model };
}

test('a 10 x 20 x 30 box is one box of 6000 mm³', async () => {
  const { found } = await recipeOf('cube([10, 20, 30]);');
  assert.ok('recipe' in found);
  assert.deepEqual(found.recipe, { kind: 'box', size: [10, 20, 30] });
  near(kernel.getVolume(follow(found.recipe)), 6000);
});

test('a 10 mm cube with a 4 mm hole through it is a box with a cylinder cut out: 1000 - 40 pi', async () => {
  const { found } = await recipeOf('difference() { cube(10); translate([5, 5, -1]) cylinder(d = 4, h = 12); }');
  assert.ok('recipe' in found);
  assert.equal(found.recipe.kind, 'difference');
  near(kernel.getVolume(follow(found.recipe)), 1000 - 40 * Math.PI);
});

test('a centred cube is a box moved by minus half its size, and a cone keeps both radii', async () => {
  const { found: box } = await recipeOf('cube([10, 20, 30], center = true);');
  assert.ok('recipe' in box);
  assert.deepEqual(box.recipe, { kind: 'move', matrix: [1, 0, 0, -5, 0, 1, 0, -10, 0, 0, 1, -15], item: { kind: 'box', size: [10, 20, 30] } });
  // A cone: pi h / 3 (R2 + R r + r2) = pi 10 / 3 (16 + 8 + 4).
  const { found: cone } = await recipeOf('cylinder(h = 10, r1 = 4, r2 = 2);');
  assert.ok('recipe' in cone);
  assert.deepEqual(cone.recipe, { kind: 'cylinder', r1: 4, r2: 2, height: 10 });
  near(kernel.getVolume(follow(cone.recipe)), (Math.PI * 10 * 28) / 3);
});

test('a turned and moved part keeps both moves, outer first, and an extrusion keeps its height', async () => {
  const { found } = await recipeOf('translate([10, 0, 0]) rotate([0, 0, 90]) linear_extrude(5) circle(r = 3);');
  assert.ok('recipe' in found);
  // OpenSCAD writes the translation and the turn as two nested moves. A quarter turn about Z is exact: x' = -y, y' = x.
  assert.deepEqual(found.recipe, {
    kind: 'move',
    matrix: [1, 0, 0, 10, 0, 1, 0, 0, 0, 0, 1, 0],
    item: {
      kind: 'move',
      matrix: [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0],
      item: { kind: 'extrusion', flat: { kind: 'convex', discs: [{ x: 0, y: 0, r: 3 }] }, height: 5 },
    },
  });
  near(kernel.getVolume(follow(found.recipe)), 45 * Math.PI);
});

test('what cannot be a feature is refused with its name, and nothing is left out', async () => {
  const reasons = new Map([
    ['hull() { cube(5); translate([8, 0, 0]) cube(5); }', 'hull()'],
    ['scale([2, 1, 1]) cube(5);', 'scale()'],
    ['cylinder(h = 5, r = 3, $fn = 6);', 'a cylinder with $fn'],
    ['rotate_extrude() translate([5, 0]) circle(2);', 'rotate_extrude()'],
  ]);
  for (const [source, reason] of reasons) {
    const { found } = await recipeOf(source);
    assert.deepEqual('reason' in found ? found.reason : found, reason, source);
  }
  // A mirror turns a part inside out, which a recipe cannot say with a rotation and a move.
  const { found } = await recipeOf('mirror([1, 0, 0]) translate([2, 0, 0]) cube(5);');
  assert.deepEqual('reason' in found ? found.reason : found, 'mirror()');
});

test('parts that share a solid share a recipe and list every name', async () => {
  const model = await builder.build({ 'design.scad': 'part("a") cube(5); part("b") cube(5); part("c") cube(6);' }, 'design.scad');
  const found = builder.recipe(model);
  assert.deepEqual(found.map((item) => item.names), [['a', 'b'], ['c']]);
});

test('every exact part of every example follows its recipe to the same volume', async () => {
  const refused = new Map<string, string>();
  let followed = 0;
  for (const example of exampleProjects) {
    const model = await builder.build(example.files, example.open);
    const volumes = new Map(model.assembly.parts.map((part, i) => [part.name, model.preview.meshes[model.preview.partMesh[i]]]));
    for (const found of builder.recipe(model)) {
      const mesh = volumes.get(found.names[0])!;
      if ('reason' in found) {
        // A faceted part has a reason too (hull and the like), and an exact one only for the two things the recipe leaves out.
        if (mesh.quality === 'exact') refused.set(`${example.name}: ${found.names[0]}`, found.reason);
        continue;
      }
      assert.equal(mesh.quality, 'exact', `${example.name}: ${found.names[0]} has a recipe, so the exact builder built it`);
      const mark = kernel.checkpoint();
      near(kernel.getVolume(follow(found.recipe)), mesh.volume, 1e-6);
      kernel.releaseSince(mark);
      followed++;
    }
  }
  // Today every exact part of every example has a recipe. A future example may use scale() or a $fn prism: then list it here, on purpose.
  assert.deepEqual(Object.fromEntries(refused), {});
  assert.ok(followed > 0);
});

test('the numbers of a recipe come out in one order and go back in unchanged', async () => {
  const { found } = await recipeOf('difference() { cube([20, 10, 7]); translate([3, 3, -1]) cylinder(d = 4, h = 12); }');
  assert.ok('recipe' in found);
  const numbers = recipeNumbers(found.recipe);
  // The box (20, 10, 7), then the move of the cylinder (twelve numbers, the translation 3, 3, -1 among them), then its radii and height.
  assert.deepEqual(numbers, [20, 10, 7, 1, 0, 0, 3, 0, 1, 0, 3, 0, 0, 1, -1, 2, 2, 12]);
  assert.deepEqual(withRecipeNumbers(found.recipe, numbers), found.recipe);
});

test('only the top-level numbers are variables: not a module body, a comment, $fn, a list or a calculation', () => {
  const source = `
    wall = 3;            // the wall
    /* gap = 9; */
    w = 20.5; neg = -4;
    $fn = 32;
    list = [1, 2];
    twice = 2 * wall;
    module m() { inner = 7; cube(inner); }
    d = 1e2;
  `;
  assert.deepEqual(topLevelNumbers(source), [
    { name: 'wall', value: 3 }, { name: 'w', value: 20.5 }, { name: 'neg', value: -4 }, { name: 'd', value: 100 },
  ]);
  const { variables, skipped } = findVariables({ 'a.scad': 'x = 1;', 'b.scad': 'x = 2; y = 3;', 'notes.txt': 'z = 4;' }, 'a.scad');
  assert.deepEqual(variables, [{ name: 'x', value: 1 }, { name: 'y', value: 3 }]);
  assert.equal(skipped, 0);
});

async function link(source: string) {
  const files = { 'design.scad': source };
  const { variables } = findVariables(files, 'design.scad');
  return linkParameters((defines) => builder.recipes(files, 'design.scad', {}, defines), variables);
}

test('numbers that follow a variable in a straight line become expressions of it', async () => {
  const linking = await link(`
    wall = 3; w = 20; d = 10;
    difference() {
      cube([w, d, 2 * wall + 1]);
      translate([wall, wall, -1]) cube([w - 2 * wall, d - 2 * wall, 20]);
    }`);
  assert.equal(linking.parts.length, 1);
  const line = (name: string, scale: number) => ({ name, scale });
  // The box 20 x 10 x 7: size = [w, d, 2 wall + 1].
  const [first, second, third] = linking.parts[0].expressions;
  assert.deepEqual(first, { constant: 0, terms: [line('w', 1)] });
  assert.deepEqual(second, { constant: 0, terms: [line('d', 1)] });
  assert.deepEqual(third, { constant: 1, terms: [line('wall', 2)] });
  // The cut: the move's translation is [wall, wall, -1] (the 4th, 8th and 12th of its twelve numbers), and its box is [w - 2 wall, d - 2 wall, 20].
  const cut = linking.parts[0].expressions.slice(3);
  assert.deepEqual(cut.map((expression, k) => (expression ? k : -1)).filter((k) => k >= 0), [3, 7, 12, 13]);
  assert.deepEqual(cut[3], { constant: 0, terms: [line('wall', 1)] });
  assert.deepEqual(cut[7], { constant: 0, terms: [line('wall', 1)] });
  assert.deepEqual(cut[12], { constant: 0, terms: [line('wall', -2), line('w', 1)] });
  assert.deepEqual(cut[13], { constant: 0, terms: [line('wall', -2), line('d', 1)] });
  assert.deepEqual(linking.unused, []);
});

test('a product of two variables is not a straight line, so it stays a plain number', async () => {
  const linking = await link('w = 20; d = 10; cube([w * d, 5, 5]);');
  assert.deepEqual(linking.parts[0].expressions, [null, null, null]);
});

test('a variable that moves nothing is listed as unused, and parts that share a solid share their links', async () => {
  const files = { 'design.scad': 'w = 20; spare = 5; part("a") cube([w, 5, 5]); part("b") cube([w, 5, 5]);' };
  const { variables } = findVariables(files, 'design.scad');
  const linking = await linkParameters((defines) => builder.recipes(files, 'design.scad', {}, defines), variables);
  assert.equal(linking.parts.length, 1);
  assert.deepEqual(linking.parts[0].names, ['a', 'b']);
  assert.deepEqual(linking.parts[0].expressions[0], { constant: 0, terms: [{ name: 'w', scale: 1 }] });
  assert.deepEqual(linking.unused, ['spare']);
});

test('a variable that changes how many features a part has is reported, and its numbers stay plain', async () => {
  const linking = await link('n = 3; for (i = [0 : n - 1]) translate([i * 5, 0, 0]) cube(2);');
  assert.ok(linking.parts[0].expressions.every((expression) => expression === null));
});
