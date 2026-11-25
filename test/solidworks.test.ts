import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';
import { OcctKernel, type ShapeHandle } from 'occt-wasm';
import { ModelBuilder } from '../src/engine/build.ts';
import { extrudeFlat } from '../src/engine/extrude.ts';
import type { OpenScadFactory } from '../src/engine/scad.ts';
import { exampleProjects } from '../src/examples.ts';
import { fixedAxisAngles, metres, solidWorksMacro } from '../src/export/solidworks.ts';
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

/** The rows of Rz(z) Ry(y) Rx(x), the way SolidWorks' three turns, one after the other about the fixed axes, compose. */
function composed(x: number, y: number, z: number) {
  const [cx, sx, cy, sy, cz, sz] = [x, y, z].flatMap((angle) => [Math.cos(angle), Math.sin(angle)]);
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

/** A stand-in for SolidWorks that follows the macro's calls with the kernel, so the numbers the emitter prints are checked against real volumes. */
function runMacro(text: string) {
  const block = /Private Sub (Part_\w+)\(\)\r\n([\s\S]*?)\r\nEnd Sub/.exec(text);
  assert.ok(block, 'no procedure for a part');
  const bodies = new Map<number, ShapeHandle>();
  const leafBody = new Map<string, number>();
  let next = 1;
  let polygon: { leaf: string; z: number; h: number; corners: [number, number][] } | undefined;
  let start: { volume: number; box: number[] } | undefined;
  const mm = (metresValue: number) => metresValue * 1000;
  const expand = (list: string) => list === '' ? [] : list.split(',').flatMap((token) => {
    const [from, to] = token.includes('-') ? token.split('-').map((part) => Number(part.slice(1))) : [Number(token.slice(1)), Number(token.slice(1))];
    return Array.from({ length: to - from + 1 }, (_, i) => `s${from + i}`);
  });
  const add = (leaf: string, shape: ShapeHandle) => { bodies.set(next, shape); leafBody.set(leaf, next++); };
  for (const raw of block[2].split('\r\n')) {
    const call = /^\s*(Ps\w+)(?:\s+(.*))?$/.exec(raw);
    if (!call) continue;
    const args: string[] = [];
    let item = '';
    let quoted = false;
    for (const char of call[2] ?? '') {
      if (char === '"') quoted = !quoted;
      else if (char === ',' && !quoted) { args.push(item.trim()); item = ''; } else item += char;
    }
    if (call[2] !== undefined) args.push(item.trim());
    const n = (i: number) => Number(args[i]);
    switch (call[1]) {
      case 'PsStart': start = { volume: n(1), box: args.slice(2).map(Number) }; break;
      case 'PsBox': add(args[0], kernel.translate(kernel.makeBox(mm(n(4) - n(1)), mm(n(5) - n(2)), mm(n(6) - n(3))), mm(n(1)), mm(n(2)), mm(n(3)))); break;
      case 'PsCylinder': add(args[0], kernel.translate(kernel.makeCylinder(mm(n(4)), mm(n(5))), mm(n(1)), mm(n(2)), mm(n(3)))); break;
      case 'PsCone': add(args[0], kernel.makeCone(mm(n(1)), mm(n(2)), mm(n(3)))); break;
      case 'PsSphere': add(args[0], kernel.makeSphere(mm(n(1)))); break;
      case 'PsPolygon': polygon = { leaf: args[0], z: mm(n(1)), h: mm(n(2)), corners: [] }; break;
      case 'PsCorner': polygon!.corners.push([mm(n(0)), mm(n(1))]); break;
      case 'PsPolygonEnd': {
        const shape = extrudeFlat(kernel, { kind: 'polygon', outer: polygon!.corners, holes: [] }, polygon!.h);
        assert.ok(shape);
        add(polygon!.leaf, kernel.translate(shape, 0, 0, polygon!.z));
        polygon = undefined;
        break;
      }
      case 'PsCombine': {
        // Add, cut and common keep the first body and use up the others. Leaves of one body are one body.
        const main = expand(args[1].replace(/"/g, '')), tools = expand(args[2].replace(/"/g, ''));
        const mainId = leafBody.get(main[0])!;
        const toolIds = [...new Set(tools.map((leaf) => leafBody.get(leaf)!))].filter((id) => id !== mainId);
        const shapes = toolIds.map((id) => bodies.get(id)!);
        const result = args[0] === 'PS_ADD' ? kernel.fuseAll([bodies.get(mainId)!, ...shapes])
          : args[0] === 'PS_CUT' ? kernel.cutAll(bodies.get(mainId)!, shapes)
            : shapes.reduce((a, b) => kernel.intersect(a, b), bodies.get(mainId)!);
        for (const id of [mainId, ...toolIds]) bodies.delete(id);
        bodies.set(next, result);
        for (const leaf of [...main, ...tools]) leafBody.set(leaf, next);
        next++;
        break;
      }
      case 'PsMove': {
        const ids = [...new Set(expand(args[0].replace(/"/g, '')).map((leaf) => leafBody.get(leaf)!))];
        // A turn about X, then about Y, then about Z, about the origin, each by the right-hand rule, then the shift.
        const turns: number[][] = [];
        if (n(1)) turns.push(composed(n(1), 0, 0).flatMap((row) => [...row, 0]));
        if (n(2)) turns.push(composed(0, n(2), 0).flatMap((row) => [...row, 0]));
        if (n(3)) turns.push(composed(0, 0, n(3)).flatMap((row) => [...row, 0]));
        if (n(4) || n(5) || n(6)) turns.push([1, 0, 0, mm(n(4)), 0, 1, 0, mm(n(5)), 0, 0, 1, mm(n(6))]);
        for (const id of ids) bodies.set(id, turns.reduce((shape, matrix) => kernel.transform(shape, matrix), bodies.get(id)!));
        break;
      }
      case 'PsFail': case 'PsFinish': break;
      default: assert.fail(`the macro calls ${call[1]}, which the stand-in does not know`);
    }
  }
  assert.ok(start, 'PsStart');
  return { bodies: bodies.size, volume: [...bodies.values()].reduce((sum, shape) => sum + kernel.getVolume(shape), 0), start };
}

async function macroOf(source: string) {
  const model = await builder.build({ 'design.scad': source }, 'design.scad');
  const [found] = builder.recipe(model);
  assert.ok('recipe' in found, source);
  const mesh = model.preview.meshes[model.preview.partMesh[0]];
  const result = solidWorks(found.names, found.recipe, mesh.volume, mesh.bounds);
  return { ...result, volume: mesh.volume, name: found.names[0] };
}

function solidWorks(names: string[], recipe: Parameters<typeof solidWorksMacro>[0][0]['recipe'], volume?: number, bounds?: Parameters<typeof solidWorksMacro>[0][0]['bounds']) {
  const result = solidWorksMacro([{ names, recipe, volume, bounds }]);
  assert.deepEqual(result.refused, []);
  return result;
}

/** Counts the opening and closing lines of VBA's blocks, ignoring strings and comments. A single-line If has no End If. */
function balanced(text: string) {
  const counts = { procedure: 0, branch: 0, loop: 0, select: 0 };
  for (const raw of text.split('\r\n')) {
    const line = raw.replace(/"(?:[^"]|"")*"/g, '""').replace(/'.*$/, '').trim();
    if (/^(Public |Private )?(Sub|Function) /.test(line)) counts.procedure++;
    else if (/^End (Sub|Function)$/.test(line)) counts.procedure--;
    else if (/^If .* Then$/.test(line)) counts.branch++;
    else if (line === 'End If') counts.branch--;
    else if (/^For /.test(line)) counts.loop++;
    else if (line === 'Next' || /^Next \w+$/.test(line)) counts.loop--;
    else if (/^Do /.test(line)) counts.loop++;
    else if (line === 'Loop') counts.loop--;
    else if (/^Select Case /.test(line)) counts.select++;
    else if (line === 'End Select') counts.select--;
  }
  return Object.values(counts).every((count) => count === 0);
}

test('lengths are metres, to a nanometre', () => {
  assert.equal(metres(10), '0.01');
  assert.equal(metres(-1), '-0.001');
  assert.equal(metres(0), '0');
  assert.equal(metres(0.1 + 0.2), '0.0003');
  assert.equal(metres(12.345678912), '0.012345679');
});

test('three turns about the fixed axes, X then Y then Z, rebuild the matrix OpenSCAD writes', () => {
  for (const [a, b, c] of [[0, 0, 30], [90, 0, 0], [90, 0, 90], [30, 20, 10], [-45, 60, 120], [180, 0, 0], [0, 180, 0], [10, 90, 0], [0, -90, 25]]) {
    const matrix = turned(a, b, c);
    const angles = fixedAxisAngles(matrix);
    const rebuilt = composed(angles.x, angles.y, angles.z);
    rebuilt.forEach((row, i) => row.forEach((value, j) => assert.ok(Math.abs(value - matrix[i * 4 + j]) < 1e-9, `rotate([${a}, ${b}, ${c}]) row ${i} column ${j}: ${value} against ${matrix[i * 4 + j]}`)));
  }
  // A turn of 30 degrees about Z is a turn about Z and nothing else, and 90 about X is one quarter turn about X.
  const z = fixedAxisAngles(turned(0, 0, 30));
  assert.deepEqual([z.x, z.y], [0, 0]);
  near(z.z, Math.PI / 6);
  const x = fixedAxisAngles(turned(90, 0, 0));
  assert.deepEqual([x.y, x.z], [0, 0]);
  near(x.x, Math.PI / 2);
  // Six digits of noise, the way OpenSCAD prints them, are still the round angle.
  const noisy = turned(0, 0, 90).map((value) => Number(value.toFixed(6)));
  near(fixedAxisAngles(noisy).z, Math.PI / 2, 1e-9);
});

test('a box and a box with a hole are written in metres with the calls worked out by hand', async () => {
  const box = await macroOf('cube([10, 20, 30]);');
  assert.match(box.text, /PsStart "[^"]*", 6000, 0, 0, 0, 0\.01, 0\.02, 0\.03\r\n/);
  assert.match(box.text, /PsBox "s1", 0, 0, 0, 0\.01, 0\.02, 0\.03\r\n/);
  near(runMacro(box.text).volume, 6000);
  const pocket = await macroOf('difference() { cube(10); translate([5, 5, -1]) cylinder(d = 4, h = 12); }');
  assert.match(pocket.text, /PsBox "s1", 0, 0, 0, 0\.01, 0\.01, 0\.01\r\n/);
  assert.match(pocket.text, /PsCylinder "s2", 0\.005, 0\.005, -0\.001, 0\.002, 0\.012\r\n/);
  assert.match(pocket.text, /PsCombine PS_CUT, "s1", "s2"\r\n/);
  // The cylinder's move is folded into it, so no part of this macro calls PsMove.
  assert.doesNotMatch(pocket.text.replace(/Public Sub PsMove[\s\S]*?End Sub/, ''), /^\s+PsMove /m);
  // 1000 less a hole of radius 2 through 10 mm: 40 pi.
  near(runMacro(pocket.text).volume, 1000 - 40 * Math.PI);
});

test('a cone, a sphere and a polygon prism are the solids they should be', async () => {
  const cone = await macroOf('cylinder(h = 10, r1 = 4, r2 = 2);');
  assert.match(cone.text, /PsCone "s1", 0\.004, 0\.002, 0\.01\r\n/);
  near(runMacro(cone.text).volume, (Math.PI * 10 * 28) / 3);
  const ball = await macroOf('translate([10, 0, 0]) sphere(5);');
  assert.match(ball.text, /PsSphere "s1", 0\.005\r\n/);
  assert.match(ball.text, /PsMove "s1", 0, 0, 0, 0\.01, 0, 0\r\n/);
  near(runMacro(ball.text).volume, (4 / 3) * Math.PI * 125);
  // An L of 500 mm2, 8 mm tall, with a hole of diameter 3: the polygon is sketched corner by corner.
  const plate = await macroOf('linear_extrude(8) difference() { polygon([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]); translate([4, 4]) circle(d = 3); }');
  assert.match(plate.text, /PsPolygon "s1", 0, 0\.008\r\n    PsCorner 0, 0\r\n    PsCorner 0\.03, 0\r\n    PsCorner 0\.03, 0\.01\r\n    PsCorner 0\.01, 0\.01\r\n    PsCorner 0\.01, 0\.03\r\n    PsCorner 0, 0\.03\r\n    PsPolygonEnd\r\n/);
  near(runMacro(plate.text).volume, 8 * (500 - 2.25 * Math.PI));
});

test('a turned box is turned about Z by 30 degrees and then shifted, in that order', async () => {
  const turnedBox = await macroOf('translate([5, 5, 0]) rotate([0, 0, 30]) cube([10, 6, 8]);');
  const lines = turnedBox.text.split('\r\n').filter((line) => line.trim().startsWith('PsMove'));
  assert.deepEqual(lines.map((line) => line.trim()), ['PsMove "s1", 0, 0, 0.523598776, 0, 0, 0', 'PsMove "s1", 0, 0, 0, 0.005, 0.005, 0']);
  const result = runMacro(turnedBox.text);
  near(result.volume, 480);
  // The part sits at the volume Partscript says, and the box it checks against is the one Partscript reports.
  assert.equal(result.start.volume, 480);
  // A pocket cut by a turned box (the box is 4 mm into the block): 13500 - 240.
  const pocket = await macroOf('difference() { cube([30, 30, 15]); translate([15, 15, 15]) rotate([0, 0, 30]) cube([10, 6, 8], center = true); }');
  near(runMacro(pocket.text).volume, 13500 - 240);
  // A turn about X and one about Z make a part that two single turns would get wrong if the order were reversed.
  const both = await macroOf('rotate([90, 0, 90]) cube([4, 6, 10]);');
  assert.match(both.text, /PsMove "s1", 1\.570796327, 0, 1\.570796327, 0, 0, 0\r\n/);
  near(runMacro(both.text).volume, 240);
});

test('a pattern of holes is a range of leaves, not a list of two hundred names', async () => {
  const source = 'difference() { cube([60, 40, 5]); for (i = [0 : 5], j = [0 : 1]) translate([8 + i * 9, 10 + j * 20, -1]) cylinder(d = 4, h = 7); }';
  const grid = await macroOf(source);
  assert.match(grid.text, /PsCombine PS_CUT, "s1", "s2-s13"\r\n/);
  near(runMacro(grid.text).volume, 12000 - 12 * Math.PI * 4 * 5);
  // Two tools are listed, and three or more in a row are a range.
  const pair = await macroOf('difference() { cube(10); translate([2, 2, -1]) cylinder(d = 2, h = 12); translate([6, 6, -1]) cylinder(d = 2, h = 12); }');
  assert.match(pair.text, /PsCombine PS_CUT, "s1", "s2,s3"\r\n/);
  const triple = await macroOf('difference() { cube(10); for (i = [2, 5, 8]) translate([i, i, -1]) cylinder(d = 2, h = 12); }');
  assert.match(triple.text, /PsCombine PS_CUT, "s1", "s2-s4"\r\n/);
});

test('a union, an intersection and a part that cannot be written are each handled', async () => {
  const fused = await macroOf('union() { cube([10, 10, 10]); translate([5, 0, 0]) cube([10, 10, 10]); }');
  assert.match(fused.text, /PsCombine PS_ADD, "s1", "s2"\r\n/);
  near(runMacro(fused.text).volume, 1500);
  const common = await macroOf('intersection() { cube(10); translate([5, 5, 5]) sphere(5); }');
  assert.match(common.text, /PsCombine PS_COMMON, "s1", "s2"\r\n/);
  near(runMacro(common.text).volume, (4 / 3) * Math.PI * 125);
  // An offset of an L has no pieces to extrude, so the macro leaves it out and says why in its first lines.
  const model = await builder.build({ 'design.scad': 'linear_extrude(2) offset(r = 1) polygon([[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]);' }, 'design.scad');
  const [found] = builder.recipe(model);
  assert.ok('recipe' in found);
  const refusal = solidWorksMacro([{ names: ['bent'], recipe: found.recipe }]);
  assert.deepEqual(refusal.refused, [{ names: ['bent'], reason: 'an offset of a flat shape' }]);
  assert.deepEqual(refusal.parts, []);
  assert.match(refusal.text, /' Not exported: bent, because it uses an offset of a flat shape\./);
  assert.ok(balanced(refusal.text));
});

test('the macro file is plain ASCII with CRLF line ends, short lines and balanced blocks', async () => {
  const { text, parts } = await macroOf('difference() { cube(10); translate([5, 5, -1]) cylinder(d = 4, h = 12); }');
  assert.equal(parts.length, 1);
  assert.ok(text.startsWith('Attribute VB_Name = "Partscript"\r\nOption Explicit\r\n'));
  assert.ok(/^[\x20-\x7e\r\n]*$/.test(text), 'ASCII only');
  assert.ok(!/(^|[^\r])\n/.test(text), 'every line end is CRLF');
  assert.ok(text.split('\r\n').every((line) => line.length < 400), 'no long line');
  assert.ok(balanced(text));
  // The names of parts are made safe: quotes are doubled, other characters are a question mark, and two names that clash get a number.
  const model = await builder.build({ 'design.scad': 'cube(1);' }, 'design.scad');
  const [found] = builder.recipe(model);
  assert.ok('recipe' in found);
  const odd = solidWorksMacro([{ names: ['say "hi" \u00e9'], recipe: found.recipe }, { names: ['say hi'], recipe: found.recipe }]);
  assert.ok(/PsStart "say ""hi"" \?"/.test(odd.text));
  assert.ok(odd.text.includes('Private Sub Part_say_hi()') && odd.text.includes('Private Sub Part_say_hi_2()'));
  assert.ok(balanced(odd.text));
});

test('every exact part of every example is rebuilt by the macro to the volume Partscript has, in one body', async () => {
  let followed = 0;
  for (const example of exampleProjects) {
    const model = await builder.build(example.files, example.open);
    const meshes = new Map(model.assembly.parts.map((part, i) => [part.name, model.preview.meshes[model.preview.partMesh[i]]]));
    for (const found of builder.recipe(model)) {
      if (!('recipe' in found)) continue;
      const mesh = meshes.get(found.names[0])!;
      const result = solidWorksMacro([{ names: found.names, recipe: found.recipe, volume: mesh.volume, bounds: mesh.bounds }]);
      if (result.refused.length) continue;
      assert.ok(balanced(result.text), `${example.name}: ${found.names[0]}`);
      const mark = kernel.checkpoint();
      const rebuilt = runMacro(result.text);
      assert.equal(rebuilt.bodies, 1, `${example.name}: ${found.names[0]} should be one body`);
      near(rebuilt.volume, mesh.volume, 1e-6);
      kernel.releaseSince(mark);
      followed++;
    }
  }
  assert.ok(followed > 0);
});
