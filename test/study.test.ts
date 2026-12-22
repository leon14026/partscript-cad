import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';
import { OcctKernel } from 'occt-wasm';
import { ModelBuilder } from '../src/engine/build.ts';
import type { ModelPreview, ProjectFiles, Vec3 } from '../src/engine/protocol.ts';
import type { OpenScadFactory } from '../src/engine/scad.ts';
import { box } from '../src/fea/fixtures.ts';
import { autoMagnify, forceLines, probeSkin, rampColor, ramp } from '../src/fea/plot.ts';
import { solveStudy } from '../src/fea/solve.ts';
import { checkStudy, faceRef, facing, geometryOf, layOnBed, newPrint, newStudy, readStudy, studyJob, studyKey, studyProblem, suggestedCell, toggleFace, type Study } from '../src/fea/study.ts';
import { fillGrid, fitGrid, surfaceBounds, thinShare } from '../src/fea/voxel.ts';
import { readProject, readProjectZip, serializeProject, serializeProjectZip } from '../src/project.ts';
import { loadLibrary } from './libraries.ts';

const engine = new URL('../public/engines/openscad/openscad.js', import.meta.url);
const wasm = await readFile(new URL('openscad.wasm', engine));
const { default: instantiate } = await import(engine.href);
const openScad: OpenScadFactory = (options) => instantiate({ ...options, wasmBinary: wasm });
const kernel = await OcctKernel.init();
const builder = new ModelBuilder(kernel, openScad, loadLibrary);
after(() => kernel.releaseAll());

const near = (value: number, expected: number, part: number, what: string) =>
  assert.ok(Math.abs(value - expected) <= part * Math.abs(expected), `${what}: ${value}, expected ${expected} within ${100 * part}%`);

const build = (source: string, files: ProjectFiles = {}) => builder.build({ 'a.scad': source, ...files }, 'a.scad');
/** The face of a part that looks along an axis and lies farthest that way. */
function outer(model: ModelPreview, axis: number, sign: 1 | -1, part = 0) {
  const mesh = model.meshes[model.partMesh[part]];
  const faces = [...new Set(mesh.faceOf)].flatMap((index) => faceRef(mesh, index) ?? []).filter(({ normal, shape }) => !shape && normal[axis] * sign > 0.999);
  return faces.sort((a, b) => sign * (b.centre[axis] - a.centre[axis]))[0].index;
}
function pick(study: Study, model: ModelPreview, axis: number, sign: 1 | -1, role: 'held' | 'loaded', part = 0) {
  const next = toggleFace(study, model, part, outer(model, axis, sign, part), role);
  assert.ok(typeof next !== 'string', String(next));
  return next;
}

test('a study is kept in the project file and the older format, and a project without one has no such key', () => {
  const face = { index: 3, normal: [0, 0, 1] as Vec3, centre: [1, 2, 3] as Vec3, area: 40 };
  const study: Study = { ...newStudy(), part: 'a', geometry: 'x', held: [{ ...face, hold: 'slides' }], loaded: [{ ...face, index: 4 }], force: [1, 2, -3], cell: 0.5 };
  const project = { files: [{ name: 'a.scad', source: 'cube(1);' }], active: 'a.scad', entry: null, study };
  assert.deepEqual(readProjectZip(serializeProjectZip(project)).study, study);
  assert.deepEqual(readProject(JSON.parse(serializeProject(project)))!.study, study);
  assert.equal('study' in readProjectZip(serializeProjectZip({ ...project, study: undefined })), false);
  assert.equal('study' in readProject({ source: 'cube(1);', filename: 'old.scad' })!, false);
  // A later version is left alone, and bad values fall back.
  assert.equal(readStudy({ ...study, version: 2 }), undefined);
  assert.deepEqual(readStudy({ version: 1, part: 7, held: [{ ...face, area: 'big' }, null], loaded: 'no', force: [1, 2], material: { young: -5, poisson: 0.7 }, cell: -1 }), newStudy());
  // How it is printed is kept too, and does not make a solved study old.
  const printed: Study = { ...study, print: { ...newPrint(), down: [0, 1, 0], spin: 30 } };
  assert.deepEqual(readProjectZip(serializeProjectZip({ ...project, study: printed })).study, printed);
  assert.equal(studyKey(printed), studyKey(study));
  // Once Solve uses it, it does.
  const solving: Study = { ...printed, print: { ...printed.print!, solve: true, core: 0.1 } };
  assert.deepEqual(readProjectZip(serializeProjectZip({ ...project, study: solving })).study, solving);
  assert.notEqual(studyKey(solving), studyKey(printed));
  const surface = box([1, 1, 1]);
  assert.equal(studyJob(printed, surface, 1).print, undefined);
  assert.equal(studyJob(solving, surface, 1).print!.core, 0.1);
  // Unmeasured, 15% infill counts as 0.15 - 0.85^0.77 x 0.15^1.2 = 0.15 - 0.8824 x 0.1026 of the plastic.
  near(studyJob({ ...solving, print: { ...solving.print!, core: null } }, surface, 1).print!.core, 0.0594, 1e-3, 'the guess');
  assert.deepEqual(readStudy({ ...study, print: { down: [0, 0, 0], spin: 'x', profile: { walls: 3, infill: 15 } } })!.print, { ...newPrint(), profile: { ...newPrint().profile, walls: 3 } });
});

test('a flat face is laid on the bed, and the force stays with the part', async () => {
  const { preview } = await build('difference() { cube([60, 40, 10]); translate([30, 20, -1]) cylinder(d = 12, h = 30); }');
  const loaded = pick(newStudy(), preview, 0, 1, 'loaded');
  const study = layOnBed(loaded, preview, 0, outer(preview, 2, 1)) as Study;
  assert.deepEqual(study.print!.down, [0, 0, 1]);
  assert.deepEqual([study.force, study.loaded], [loaded.force, loaded.loaded]);
  const mesh = preview.meshes[0], round = [...new Set(mesh.faceOf)].find((index) => faceRef(mesh, index)!.shape)!;
  assert.match(layOnBed(study, preview, 0, round) as string, /curved/);
});

test('the 100 mm bar, picked face by face: three faces that slide, 100 N, 0.05 mm', async () => {
  const model = await build('cube([100, 10, 10]);');
  let study: Study = { ...newStudy(), force: [100, 0, 0] };
  for (const axis of [0, 1, 2]) study = pick(study, model.preview, axis, -1, 'held');
  assert.equal(studyProblem(study), 'Pick a face that is loaded.');
  study = pick(study, model.preview, 0, 1, 'loaded');
  study = { ...study, held: study.held.map((face) => ({ ...face, hold: 'slides' })) };
  assert.equal(studyProblem(study), undefined);
  assert.deepEqual(study.held.map(facing), ['−X', '−Y', '−Z']);
  const mesh = model.preview.meshes[0];
  // 2 x volume / area is 20000 / 4200 = 4.76 mm, and a quarter of that is the brick.
  assert.equal(suggestedCell(mesh), 1.2);
  const result = solveStudy(studyJob(study, builder.surface(model, 0), suggestedCell(mesh)));
  // F L / (E A) = 100 * 100 / (2000 * 100).
  near(result.loadedFaces[0][0], 0.05, 1e-4, 'elongation');
  near(result.reactions[0][0], -100, 1e-6, 'reaction');
  // The drawn surface is cut into pieces that move evenly along the bar, and narrow by 0.3 * 0.0005 * 10 mm.
  const { positions, displacement } = result.skin!;
  assert.ok(positions.length > 9 * 1000, `${positions.length / 9} triangles`);
  for (let i = 0; i < positions.length; i += 3) assert.ok(Math.abs(displacement[i] - positions[i] * 0.0005) < 1e-6 && Math.abs(displacement[i + 1] + positions[i + 1] * 0.00015) < 1e-6);
  // Looking down at the middle, with the movement drawn 100 times: the point that shows at x = 52.5 came from 50.
  const hit = probeSkin(result.skin!, 100, [52.5, 5, 50], [0, 0, -1])!;
  near(hit.at[0], 50, 1e-4, 'the point');
  near(hit.at[2], 10, 1e-6, 'its height');
  near(hit.movement[0], 0.025, 1e-3, 'its movement');
  assert.equal(probeSkin(result.skin!, 100, [52.5, 50, 50], [0, 0, -1]), undefined);
});

test('twice the load moves twice as far, and a finer mesh keeps the force and the moment', async () => {
  const model = await build('cube([60, 20, 10]);');
  let study = pick(pick(newStudy(), model.preview, 0, -1, 'held'), model.preview, 0, 1, 'loaded');
  const surface = builder.surface(model, 0);
  const coarse = solveStudy(studyJob(study, surface, 2.5)), fine = solveStudy(studyJob(study, surface, 1.25));
  for (const result of [coarse, fine]) {
    result.applied.forEach((v, k) => assert.ok(Math.abs(v - study.force[k]) < 1e-9));
    assert.ok(result.forceImbalance < 1e-6 && result.momentImbalance < 1e-6, 'balance');
  }
  study = { ...study, force: [0, 0, -20] };
  near(solveStudy(studyJob(study, surface, 2.5)).maxDisplacement, 2 * coarse.maxDisplacement, 1e-6, 'twice the load');
});

const plate = (hole: number, extra = '') => `difference() { union() { cube([60, 40, 6]); ${extra} } translate([30, 20, -1]) cylinder(d = ${hole}, h = 8); }`;

test('a changed hole drops the face it goes through and keeps the rest, and changing it back finds the face again', async () => {
  const before = (await build(plate(12))).preview;
  const saved = pick(pick(newStudy(), before, 0, -1, 'held'), before, 2, 1, 'loaded');
  near(saved.loaded[0].area, 2400 - Math.PI * 36, 2e-3, 'area with the hole');
  const wider = checkStudy(saved, (await build(plate(14))).preview);
  assert.deepEqual([wider.study.held.length, wider.study.loaded.length], [1, 0]);
  assert.deepEqual(wider.lost, ['A loaded face changed with the part. Pick it again.']);
  assert.notEqual(studyKey(wider.study), studyKey(saved));
  const back = checkStudy(saved, (await build(plate(12))).preview);
  assert.deepEqual(back, { study: saved, part: 0, lost: [] });
});

test('faces are found by what they look like, not by their number', async () => {
  const before = (await build(plate(12))).preview;
  const saved = pick(newStudy(), before, 0, -1, 'held');
  // A block on the far side changes how the faces are numbered.
  const after = (await build(`union() { translate([60, 10, 0]) cube([10, 10, 6]); ${plate(12)} }`)).preview;
  const { study, lost } = checkStudy(saved, after);
  assert.deepEqual(lost, []);
  assert.equal(study.held[0].index, outer(after, 0, -1));
  assert.notEqual(study.geometry, saved.geometry);
  // Even with a wrong number and the geometry of another build.
  const wrong = checkStudy({ ...saved, geometry: '', held: [{ ...saved.held[0], index: outer(before, 0, 1) }] }, before);
  assert.equal(wrong.study.held[0].index, saved.held[0].index);
  assert.equal(geometryOf(before.meshes[0]), saved.geometry);
});

test('faces that cannot be used are refused with a way to go on', async () => {
  const { preview } = await build(plate(12));
  const mesh = preview.meshes[0];
  const curved = [...new Set(mesh.faceOf)].find((index) => faceRef(mesh, index)!.shape)!;
  const hole = toggleFace(newStudy(), preview, 0, curved, 'held') as Study;
  assert.match(studyProblem({ ...hole, held: [{ ...hole.held[0], hold: 'slides' }], loaded: hole.held }) as string, /round face cannot slide/);
  const held = pick(newStudy(), preview, 2, 1, 'held');
  assert.match(toggleFace(held, preview, 0, held.held[0].index, 'loaded') as string, /already fixed/);
  // A second click takes the face out.
  assert.equal((toggleFace(held, preview, 0, held.held[0].index, 'held') as Study).held.length, 0);
  const faceted = (await build('hull() { cube(10); translate([20, 0, 0]) cube(5); }')).preview;
  assert.match(toggleFace(newStudy(), faceted, 0, 0, 'held') as string, /faceted because it uses hull/);
  const imported = { ...faceted, meshes: [{ ...faceted.meshes[0], reason: 'an imported STL mesh' }] };
  assert.match(toggleFace(newStudy(), imported, 0, 0, 'held') as string, /Import the part as STEP/);
  const bodies = { ...preview, meshes: [{ ...mesh, bodies: 2 }] };
  assert.match(toggleFace(newStudy(), bodies, 0, 0, 'held') as string, /2 separate bodies.*body = 1/);
  const two = (await build('part("one") cube(10); part("two", at = [20, 0, 0]) cube(12);')).preview;
  const one = pick(newStudy(), two, 0, -1, 'held', 0);
  assert.match(toggleFace(one, two, 1, 0, 'loaded') as string, /on "one".*to analyse "two"/);
  // The part is gone.
  const gone = checkStudy(one, (await build('part("two") cube(12); part("three", at = [20, 0, 0]) cube(5);')).preview);
  assert.equal(gone.part, -1);
  assert.match(gone.lost[0], /"one" is not in this model/);
});

test('a hole is held by its round wall, and found again after a build', async () => {
  const source = (d: number, wide = 100) => `difference() { cube([${wide}, 40, 10]); translate([20, 20, -1]) cylinder(d = ${d}, h = 20); }`;
  const model = await build(source(12)), { preview } = model;
  const mesh = preview.meshes[0], index = [...new Set(mesh.faceOf)].find((i) => faceRef(mesh, i)!.shape)!;
  const face = faceRef(mesh, index)!;
  assert.deepEqual([face.shape, face.normal, facing(face)], ['round', [0, 0, 1], 'round Z']);
  near(face.area, Math.PI * 12 * 10, 2e-3, 'the wall of the hole');
  [20, 20, 5].forEach((v, k) => assert.ok(Math.abs(face.centre[k] - v) < 0.01));
  const study = toggleFace(newStudy(), preview, 0, index, 'held') as Study;
  assert.deepEqual(readStudy(JSON.parse(JSON.stringify(study))), study);
  // The other end pulled: what the hole pushes back with is the whole force.
  const job = studyJob({ ...pick(study, preview, 0, 1, 'loaded'), force: [100, 0, 0] }, builder.surface(model, 0), 2);
  near(-solveStudy(job).reactions[0][0], 100, 1e-6, 'the reaction');
  // A longer plate keeps the hole, and a wider hole is another face.
  assert.deepEqual(checkStudy(study, (await build(source(12, 120))).preview).lost, []);
  assert.equal(checkStudy(study, (await build(source(13))).preview).lost.length, 1);
  // A round edge is part of a cylinder, and a ball is not one.
  const kinds = async (code: string) => {
    const other = (await build(code)).preview.meshes[0];
    return [...new Set(other.faceOf)].map((i) => facing(faceRef(other, i)!));
  };
  assert.deepEqual(await kinds('sphere(d = 20);'), ['curved']);
  assert.ok((await kinds('rotate([90, 0, 0]) cylinder(d = 8, h = 20);')).includes('round Y'));
});

test('the grid lies on a fixed face in the middle of the part', async () => {
  // A step at x = 33.3: an L whose lower shelf is held on its top, z = 4.1.
  const model = await build('union() { cube([60, 10, 4.1]); cube([33.3, 10, 12]); }');
  const mesh = model.preview.meshes[0];
  const shelf = [...new Set(mesh.faceOf)].flatMap((index) => faceRef(mesh, index) ?? []).find(({ normal, centre, shape }) => !shape && normal[2] > 0.999 && centre[2] < 5)!;
  const held = toggleFace(newStudy(), model.preview, 0, shelf.index, 'held') as Study;
  const result = solveStudy(studyJob(pick(held, model.preview, 2, 1, 'loaded'), builder.surface(model, 0), 2));
  assert.ok(result.supportGap < 1e-3, `held ${result.supportGap} mm away`);
  const layer = (4.1 - result.grid.origin[2]) / result.grid.size[2];
  assert.ok(Math.abs(layer - Math.round(layer)) < 1e-3);
  assert.ok(result.grid.size[2] <= 2 && result.grid.size[2] >= 1.5);
  // Two faces at once: 3 and 7.7 of 10 mm.
  const grid = fitGrid({ min: [0, 0, 0], max: [10, 10, 10] }, 1, [0, 0, 0], [[3, 7.7], [], []]);
  for (const plane of [3, 7.7]) assert.ok(Math.abs((plane - grid.origin[0]) / grid.h[0] - Math.round((plane - grid.origin[0]) / grid.h[0])) < 0.05);
  assert.ok(grid.origin[0] <= 0 && grid.origin[0] + grid.n[0] * grid.h[0] >= 10);
});

test('walls of fewer than five bricks are counted', () => {
  const share = (thickness: number) => {
    const surface = box([40, 40, thickness]);
    const grid = fitGrid(surfaceBounds(surface), 1);
    return thinShare(fillGrid(surface, grid, () => {}).fill, grid.n);
  };
  assert.equal(share(4), 1);
  assert.equal(share(5), 0);
});

test('the scale, the enlargement and the arrow', () => {
  assert.deepEqual([rampColor(0), rampColor(1)], [[0x17, 0x57, 0xac], [0xcc, 0xe3, 0xfd]]);
  assert.equal(ramp.length, 11);
  // A twelfth of 120 mm is 10 mm: 0.03 mm is drawn 200 times larger. A large movement is drawn as it is.
  assert.equal(autoMagnify(120, 0.03), 200);
  assert.equal(autoMagnify(120, 30), 1);
  const top = { index: 0, normal: [0, 0, 1] as Vec3, centre: [5, 5, 10] as Vec3, area: 100 };
  // Pushing down ends on the face, pulling up starts on it.
  assert.deepEqual(forceLines(top, [0, 0, -7], 4).slice(0, 6), [5, 5, 14, 5, 5, 10]);
  assert.deepEqual(forceLines(top, [0, 0, 7], 4).slice(0, 6), [5, 5, 10, 5, 5, 14]);
});

test('limits and the goal of a comparison are kept, do not touch an answer, and bad ones fall back', () => {
  const study: Study = { ...newStudy(), limits: { pull: 30, press: null, open: 12, slide: null }, goal: { most: 0.5, within: 0.2 } };
  assert.deepEqual(readStudy(JSON.parse(JSON.stringify(study))), study);
  assert.equal(studyKey(study), studyKey(newStudy()));
  const bad = readStudy({ ...study, limits: { pull: -3, open: 'strong' }, goal: { most: 0, within: 4 } })!;
  assert.equal(bad.limits, undefined);
  assert.deepEqual(bad.goal, { most: 1, within: 0.3 });
});

test('a bracket of thin plates gets bricks by its walls, not by its outside', async () => {
  // 100 x 40 x 6 mm with a 34 mm upright of 6 mm: 32160 mm³ and 12808 mm², so walls of about 5.02 mm. Its smallest outside is 40 mm.
  const { preview } = await build('cube([100, 40, 6]); cube([6, 40, 40]);');
  assert.equal(suggestedCell(preview.meshes[0]), 1.3);
});
