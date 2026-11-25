import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';
import { OcctKernel, type ShapeHandle } from 'occt-wasm';
import { ModelBuilder } from '../src/engine/build.ts';
import { extrudeFlat } from '../src/engine/extrude.ts';
import type { OpenScadFactory } from '../src/engine/scad.ts';
import { exampleProjects } from '../src/examples.ts';
import { axisAngle, featureScript, lengthText, lit, planRecipe, plus, quantitiesOf, times, type Plan } from '../src/export/featurescript.ts';
import { findVariables, linkParameters } from '../src/export/parameters.ts';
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
 * Follows a plan the way Onshape would, with the kernel's own calls: the bodies are found by their queries, a Boolean keeps one of the bodies it is
 * given (the first that is still there) and consumes the tools, and the volume is that of whatever the plan's leaves still find.
 */
function follow(plan: Extract<Plan, { steps: unknown }>): number {
  const bodies = new Map<string, ShapeHandle>();
  const found = (leaves: string[]) => leaves.filter((leaf) => bodies.has(leaf));
  const value = (q: { value: number }) => q.value;
  for (const step of plan.steps) {
    switch (step.op) {
      case 'box': {
        const [x, y, z] = step.corner.map(value);
        const [dx, dy, dz] = step.far.map((far, i) => far.value - step.corner[i].value);
        bodies.set(step.query, kernel.translate(kernel.makeBox(dx, dy, dz), x, y, z));
        break;
      }
      case 'cylinder': bodies.set(step.query, kernel.translate(kernel.makeCylinder(step.r.value, step.h.value), step.x.value, step.y.value, 0)); break;
      case 'cone': bodies.set(step.query, kernel.makeCone(step.r1.value, step.r2.value, step.h.value)); break;
      case 'sphere': bodies.set(step.query, kernel.makeSphere(step.r.value)); break;
      case 'prism': {
        const shape = extrudeFlat(kernel, { kind: 'polygon', outer: step.ring.map(([x, y]) => [x.value, y.value]), holes: [] }, step.h.value);
        assert.ok(shape);
        bodies.set(step.query, shape);
        break;
      }
      case 'union':
      case 'intersection': {
        const keys = found(step.of);
        const shapes = keys.map((key) => bodies.get(key)!);
        const result = step.op === 'union' ? kernel.fuseAll(shapes) : shapes.reduce((a, b) => kernel.intersect(a, b));
        keys.forEach((key) => bodies.delete(key));
        bodies.set(keys[0], result);
        break;
      }
      case 'difference': {
        const [base, ...rest] = found(step.base);
        const cuts = found(step.cuts);
        const result = kernel.cutAll(rest.length ? kernel.fuseAll([base, ...rest].map((key) => bodies.get(key)!)) : bodies.get(base)!, cuts.map((key) => bodies.get(key)!));
        [base, ...rest, ...cuts].forEach((key) => bodies.delete(key));
        bodies.set(base, result);
        break;
      }
      case 'move':
        for (const key of found(step.of)) bodies.set(key, kernel.transform(bodies.get(key)!, step.matrix));
        break;
    }
  }
  return found(plan.leaves).reduce((sum, key) => sum + kernel.getVolume(bodies.get(key)!), 0);
}

async function planOf(source: string) {
  const model = await builder.build({ 'design.scad': source }, 'design.scad');
  const [found] = builder.recipe(model);
  assert.ok('recipe' in found, source);
  const plan = planRecipe(found.recipe, quantitiesOf(found.recipe));
  return { plan, found };
}

async function volumeOf(source: string) {
  const { plan } = await planOf(source);
  assert.ok('steps' in plan, source);
  return follow(plan);
}

test('the primitives follow their plans to volumes worked out by hand', async () => {
  near(await volumeOf('cube([10, 20, 30]);'), 6000);
  near(await volumeOf('cylinder(h = 10, r = 3);'), 90 * Math.PI);
  near(await volumeOf('cylinder(h = 10, r1 = 4, r2 = 2);'), (Math.PI * 10 * 28) / 3);
  near(await volumeOf('cylinder(h = 6, r1 = 5, r2 = 0);'), (Math.PI * 25 * 6) / 3);
  near(await volumeOf('translate([10, 0, 0]) sphere(5);'), (4 / 3) * Math.PI * 125);
});

test('a cube with a hole, a pocket cut by a turned box, and an intersection', async () => {
  near(await volumeOf('difference() { cube(10); translate([5, 5, -1]) cylinder(d = 4, h = 12); }'), 1000 - 40 * Math.PI);
  // The box 10 x 6 x 8 is centred 15 mm up, so 4 mm of it is inside the block: 10 x 6 x 4 = 240, however it is turned.
  near(await volumeOf('difference() { cube([30, 30, 15]); translate([15, 15, 15]) rotate([0, 0, 30]) cube([10, 6, 8], center = true); }'), 13500 - 240);
  // A 10 mm cube and the sphere of radius 5 about its centre: the sphere is inside, so the whole sphere.
  near(await volumeOf('intersection() { cube(10); translate([5, 5, 5]) sphere(5); }'), (4 / 3) * Math.PI * 125);
});

test('flat shapes become extruded pieces: a rectangle, a slot, a rounded rectangle, a pentagon and an L with a hole', async () => {
  // A rectangle along the axes is a box, so nothing is sketched.
  const rectangle = await planOf('linear_extrude(3) square([8, 5]);');
  assert.ok('steps' in rectangle.plan);
  assert.deepEqual(rectangle.plan.steps.map((step) => step.op), ['box']);
  near(follow(rectangle.plan), 120);
  // A slot: two circles of radius 3 with their centres 20 apart is a 20 x 6 strip and two half discs, 120 + 9 pi, 5 mm high.
  near(await volumeOf('linear_extrude(5) hull() { circle(3); translate([20, 0]) circle(3); }'), 5 * (120 + 9 * Math.PI));
  // A 20 x 10 rectangle with corners of radius 2: 200 + 2 (20 + 10) 2 + 4 pi, 2 mm high.
  near(await volumeOf('linear_extrude(2) hull() { for (x = [0, 20], y = [0, 10]) translate([x, y]) circle(2); }'), 2 * (320 + 4 * Math.PI));
  // A regular pentagon of radius 10 (n / 2 r2 sin(360 / n)), 4 mm high, is sketched and extruded.
  const pentagon = await planOf('linear_extrude(4) circle(r = 10, $fn = 5);');
  assert.ok('steps' in pentagon.plan);
  assert.deepEqual(pentagon.plan.steps.map((step) => step.op), ['prism']);
  near(follow(pentagon.plan), 4 * 2.5 * 100 * Math.sin((72 * Math.PI) / 180));
  // An L of two arms 10 wide (30 x 10 and 10 x 20: 500 mm2) with a hole of diameter 3, 8 mm high.
  near(await volumeOf('linear_extrude(8) difference() { polygon([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]); translate([4, 4]) circle(d = 3); }'), 8 * (500 - 2.25 * Math.PI));
});

test('what cannot be planned is refused with its name', async () => {
  // An offset of a square is a rounded rectangle, which is a plan. An offset of an L has no pieces to extrude.
  const { plan } = await planOf('linear_extrude(2) offset(r = 1) polygon([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]);');
  assert.deepEqual(plan, { reason: 'an offset of a flat shape' });
  const slot = await planOf('linear_extrude(2) hull() { circle(3); translate([20, 0]) circle(2); }');
  assert.deepEqual(slot.plan, { reason: 'a slot or rounded corner whose circles differ in size' });
});

test('lengths print as FeatureScript, with a variable where the fit found one', () => {
  assert.equal(lengthText(lit(20)), '20 * millimeter');
  assert.equal(lengthText(lit(-0.5)), '-0.5 * millimeter');
  const wall = { value: 3, constant: 0, terms: [{ name: 'wall', scale: 1 }] };
  assert.equal(lengthText(plus(times(wall, 2), lit(1))), '(2 * definition.wall + 1 * millimeter)');
  assert.equal(lengthText(plus(lit(20), times(wall, -2))), '(-2 * definition.wall + 20 * millimeter)');
});

function balanced(text: string) {
  const stack: string[] = [];
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  let inString = false;
  for (const char of text.replace(/\/\/[^\n]*/g, '')) {
    if (char === '"') inString = !inString;
    if (inString) continue;
    if ('([{'.includes(char)) stack.push(char);
    else if (')]}'.includes(char) && stack.pop() !== pairs[char]) return false;
  }
  return stack.length === 0 && !inString;
}

test('a part with linked variables becomes a feature whose dialog has those variables', async () => {
  const files = { 'design.scad': 'wall = 3; w = 20; d = 10; spare = 5;\ndifference() { cube([w, d, 2 * wall + 1]); translate([wall, wall, -1]) cylinder(r = wall / 2, h = 20); }' };
  const model = await builder.build(files, 'design.scad');
  const [found] = builder.recipe(model);
  assert.ok('recipe' in found);
  const { variables } = findVariables(files, 'design.scad');
  const linking = await linkParameters((defines) => builder.recipes(files, 'design.scad', {}, defines), variables);
  const result = featureScript([{ names: found.names, recipe: found.recipe, linked: linking.parts[0] }], variables);
  assert.deepEqual(result.refused, []);
  assert.ok(balanced(result.text), 'the brackets of the generated text are balanced');
  assert.doesNotMatch(result.text, /undefined|NaN|Infinity/);
  // The block is w x d x (2 wall + 1) and the dialog asks for the three variables it uses. `spare` moves nothing, so it is not asked for.
  assert.match(result.text, /fCuboid\(context, id \+ "s1", \{ "corner1" : vector\(0 \* millimeter, 0 \* millimeter, 0 \* millimeter\), "corner2" : vector\(\(1 \* definition\.w \+ 0 \* millimeter\), \(1 \* definition\.d \+ 0 \* millimeter\), \(2 \* definition\.wall \+ 1 \* millimeter\)\) \}\);/);
  for (const name of ['wall', 'w', 'd']) assert.match(result.text, new RegExp(`isLength\\(definition\\.${name}, \\{ \\(millimeter\\) : \\[-1000000, `));
  assert.doesNotMatch(result.text, /definition\.spare/);
  assert.match(result.text, /export const partscriptDesign = defineFeature/);
});

test('every exact part of every example follows its plan to the same volume, and its text is balanced', async () => {
  const refused = new Map<string, string>();
  let followed = 0;
  for (const example of exampleProjects) {
    const model = await builder.build(example.files, example.open);
    const meshes = new Map(model.assembly.parts.map((part, i) => [part.name, model.preview.meshes[model.preview.partMesh[i]]]));
    for (const found of builder.recipe(model)) {
      if (!('recipe' in found)) continue;
      const plan = planRecipe(found.recipe, quantitiesOf(found.recipe));
      if ('reason' in plan) { refused.set(`${example.name}: ${found.names[0]}`, plan.reason); continue; }
      const mark = kernel.checkpoint();
      near(follow(plan), meshes.get(found.names[0])!.volume, 1e-6);
      kernel.releaseSince(mark);
      const text = featureScript([{ names: found.names, recipe: found.recipe }], []).text;
      assert.ok(balanced(text), `${example.name}: ${found.names[0]}`);
      followed++;
    }
  }
  // A part with an offset or slot of unequal circles is refused. Today none of the examples has one.
  assert.deepEqual(Object.fromEntries(refused), {});
  assert.ok(followed > 0);
});

/** The matrix OpenSCAD writes for rotate([a, b, c]), in degrees: turn about X, then Y, then Z. Twelve numbers, the translation 0. */
function turned(a: number, b: number, c: number) {
  const [ca, sa, cb, sb, cc, sc] = [a, b, c].flatMap((angle) => [Math.cos((angle * Math.PI) / 180), Math.sin((angle * Math.PI) / 180)]);
  const rows = [
    [cc * cb, cc * sb * sa - sc * ca, cc * sb * ca + sc * sa],
    [sc * cb, sc * sb * sa + cc * ca, sc * sb * ca - cc * sa],
    [-sb, cb * sa, cb * ca],
  ];
  return rows.flatMap((row) => [...row, 0]);
}

test('a turn becomes an axis and an angle that rebuild the matrix', () => {
  assert.equal(axisAngle(turned(0, 0, 0)), null);
  const quarter = axisAngle(turned(0, 0, 30))!;
  near(quarter.angle, Math.PI / 6);
  assert.deepEqual(quarter.axis.map((value) => Number(value.toFixed(9))), [0, 0, 1]);
  for (const turn of [[90, 0, 0], [0, 180, 0], [180, 0, 0], [0, 0, 180], [45, 30, 60], [0, 0, -120], [10, 150, -90], [120, 120, 120]] as const) {
    // OpenSCAD writes six significant digits, so the matrices here have them too.
    const m = turned(turn[0], turn[1], turn[2]).map((value) => Number(value.toPrecision(6)));
    const { axis, angle } = axisAngle(m)!;
    near(Math.hypot(...axis), 1);
    // Rodrigues: R = cos I + (1 - cos) a aT + sin [a]x.
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const [x, y, z] = axis;
    const rebuilt = [
      [c + (1 - c) * x * x, (1 - c) * x * y - s * z, (1 - c) * x * z + s * y],
      [(1 - c) * x * y + s * z, c + (1 - c) * y * y, (1 - c) * y * z - s * x],
      [(1 - c) * x * z - s * y, (1 - c) * y * z + s * x, c + (1 - c) * z * z],
    ];
    rebuilt.forEach((row, i) => row.forEach((value, j) => assert.ok(Math.abs(value - m[i * 4 + j]) < 1e-5, `${turn}: row ${i}, column ${j}: ${value} against ${m[i * 4 + j]}`)));
  }
});

test('a turned part is written with rotationAround, and a cut tool of a flat difference reaches past both faces', async () => {
  const pocket = await planOf('difference() { cube([30, 30, 15]); translate([15, 15, 15]) rotate([0, 0, 30]) cube([10, 6, 8], center = true); }');
  assert.ok('steps' in pocket.plan);
  const text = featureScript([{ names: pocket.found.names, recipe: pocket.found.recipe }], []).text;
  assert.match(text, /transform\(vector\(0 \* millimeter, 0 \* millimeter, 0 \* millimeter\)\) \* rotationAround\(line\(vector\(0, 0, 0\) \* meter, vector\(0, 0, 1\)\), 0\.523598776 \* radian\)/);
  assert.doesNotMatch(text, /transform\(\[\[/);
  // The hole of an 8 mm plate is cut by a tool 10 mm tall that starts 1 mm below it, so the tool's faces are not in the plate's.
  const plate = await planOf('linear_extrude(8) difference() { polygon([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]); translate([4, 4]) circle(d = 3); }');
  assert.ok('steps' in plate.plan);
  const tool = plate.plan.steps.find((step) => step.op === 'cylinder')!;
  assert.ok(tool.op === 'cylinder' && tool.z.value === -1 && tool.h.value === 10);
  near(follow(plate.plan), 8 * (500 - 2.25 * Math.PI));
});

test('the prism helper names its depth the way opExtrude does', async () => {
  // Onshape's opExtrude reads "endDepth". "depth" is the key of the Extrude feature, not of opExtrude: with it Onshape answers "Invalid input selections." (owner's test of 25 November 2026).
  const plate = await planOf('linear_extrude(8) polygon([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]);');
  assert.ok('steps' in plate.plan);
  const text = featureScript([{ names: plate.found.names, recipe: plate.found.recipe }], []).text;
  const extrudes = text.split('\n').filter((line) => line.includes('opExtrude('));
  assert.equal(extrudes.length, 1);
  assert.match(extrudes[0], /"endBound" : BoundingType\.BLIND, "endDepth" : height/);
  assert.doesNotMatch(extrudes[0], /"depth"/);
});

test('a half turn that OpenSCAD rounded to six digits is still a half turn about the right axis', () => {
  // rotate(a = 180, v = [1, 1, 0]) is R = 2 a aT - I with a = (1, 1, 0) / sqrt 2: [[0, 1, 0], [1, 0, 0], [0, 0, -1]]. Six digits of noise on it:
  const noisy = [3e-7, 1, -2e-7, 0, 1, -4e-7, 3e-7, 0, 2e-7, -3e-7, -1, 0];
  const { axis, angle } = axisAngle(noisy)!;
  assert.equal(angle, Math.PI);
  near(axis[0], Math.SQRT1_2, 1e-5);
  near(axis[1], Math.SQRT1_2, 1e-5);
  assert.equal(axis[2], 0);
});
