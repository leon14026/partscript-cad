import type { ModelPreview, PartMesh, Vec3 } from '../engine/protocol.ts';
import { eigen } from './boundary.ts';
import { newGoal, type Goal } from './compare.ts';
import { modes, noLimits, type Limits } from './damage.ts';
import { enderV3KE, layFlat, type PrintProfile } from './layers.ts';
import { leastCore } from './mix.ts';
import type { Axes, Material, StudyJob, Support, Surface } from './types.ts';

/**
 * What a person sets up to analyse one part (docs/PLAN.md, Phase 18). Saved with the project. Everything is in the part's own coordinates,
 * before `at`, `rot` and the joints, so moving a joint does not change a study.
 */

/** A face and what it looked like when it was picked. Its number alone means nothing after a rebuild. */
export interface FaceRef {
  index: number;
  /** Which way a flat face looks. For a round one, the line it goes round, and z when there is no such line. */
  normal: Vec3;
  centre: Vec3;
  /** mm². */
  area: number;
  /** Absent when the face is flat. `round` is a cylinder or a part of one, `curved` is anything else. */
  shape?: 'round' | 'curved';
}

/** fixed: cannot move. slides: cannot move square to the face, and is free to slide along it. */
export type Hold = 'fixed' | 'slides';

export interface Study {
  version: 1;
  /** The part's name. Empty until a face is picked. */
  part: string;
  /** The axes that the faces and the force are given in. Only the part's own for now. */
  frame: 'part';
  /** What the part's shape was when the faces were last checked. */
  geometry: string;
  held: (FaceRef & { hold: Hold })[];
  loaded: FaceRef[];
  /** The total force on the loaded faces, N, along the part's x, y and z. */
  force: Vec3;
  /** A moment on the loaded faces, N·m, about the part's x, y and z through their common middle. Absent when there is none. */
  moment?: Vec3;
  material: Material;
  /** Brick size, mm. Null lets the page choose. */
  cell: number | null;
  /** How the part is printed. Absent until it is changed. */
  print?: PrintSetup;
  /** What the plastic takes, MPa, where the person knows it. Only read after a solve, so it is not part of `studyKey`, and neither is `goal`. */
  limits?: Limits;
  /** What to compare print settings by. */
  goal?: Goal;
}

export interface PrintSetup {
  /** The direction of the part that lies on the bed. */
  down: Vec3;
  /** Degrees about the vertical. */
  spin: number;
  profile: PrintProfile;
  /** Solve takes the part as printed, and not as solid. */
  solve?: boolean;
  /** Stiffness of the infill with its air, as a share of the solid plastic. Null takes `guessedCore`. */
  core?: number | null;
}

/**
 * Stiffness of an infill nobody has measured here, by a published fit for gyroid, from simulations that were checked by compressing printed PLA
 * blocks of 25 to 100% (doi 10.3390/app12042180): D - (1 - D)^0.77 D^1.2. At 15% that is 5.9%. Other patterns differ. For the Phase 20 tests to replace.
 */
export const guessedCore = ({ profile: { infill: d } }: PrintSetup) => Math.max(leastCore, d - (1 - d) ** 0.77 * d ** 1.2);

export const newPrint = (): PrintSetup => ({ down: [0, 0, -1], spin: 0, profile: { ...enderV3KE } });

function readPrint(value: unknown): PrintSetup | undefined {
  if (!isRecord(value)) return undefined;
  const fallback = newPrint();
  const down = readPoint(value.down);
  const saved = isRecord(value.profile) ? value.profile : {};
  const whole = (name: 'walls' | 'top' | 'bottom') => Math.round(finite(saved[name], fallback.profile[name], 0, 1000));
  return {
    down: down && Math.hypot(...down) > 1e-6 ? down : fallback.down,
    spin: finite(value.spin, 0, -360, 360),
    ...(value.solve === true && { solve: true }),
    ...(typeof value.core === 'number' && value.core > 0 && value.core <= 1 && { core: value.core }),
    profile: {
      layer: finite(saved.layer, fallback.profile.layer, 0.02, 2),
      outer: finite(saved.outer, fallback.profile.outer, 0.05, 5),
      line: finite(saved.line, fallback.profile.line, 0.05, 5),
      walls: whole('walls'), top: whole('top'), bottom: whole('bottom'),
      infill: finite(saved.infill, fallback.profile.infill, 0, 1),
      solidBelow: finite(saved.solidBelow, fallback.profile.solidBelow, 0),
      overlap: finite(saved.overlap, fallback.profile.overlap, 0, 1),
    },
  };
}

/** Lay a flat face on the bed. Returns the new study, or why it cannot be done. */
export function layOnBed(study: Study, model: ModelPreview, part: number, index: number): Study | string {
  const mesh = model.meshes[model.partMesh[part]];
  const { name } = model.assembly.parts[part];
  if ((study.held.length || study.loaded.length) && study.part !== name) return `The faces picked so far are on "${study.part}". One study is about one part. Clear them to analyse "${name}".`;
  const face = partProblem(mesh) ?? faceRef(mesh, index);
  if (typeof face === 'string') return face;
  if (!face || face.shape) return 'That face is curved, so it cannot lie on the bed. Pick a flat face.';
  // Rounding in the mesh would tilt the part by nothing that matters, but upright should be exactly upright.
  const down = face.normal.map((v) => (Math.abs(v) < 1e-6 ? 0 : Math.abs(v) > 1 - 1e-6 ? Math.sign(v) : v)) as Vec3;
  return { ...study, part: name, geometry: geometryOf(mesh), print: { ...(study.print ?? newPrint()), down } };
}

/** Round numbers for solid PLA. Not measured on any filament, and the page says so. */
export const exampleMaterial: Material = { young: 2000, poisson: 0.3, density: 1.24 };

export const newStudy = (): Study => ({ version: 1, part: '', frame: 'part', geometry: '', held: [], loaded: [], force: [0, 0, -10], material: { ...exampleMaterial }, cell: null });

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown, fallback: number, low = -1e9, high = 1e9) => (typeof value === 'number' && value >= low && value <= high ? value : fallback);
const readPoint = (value: unknown): Vec3 | undefined => (Array.isArray(value) && value.length === 3 && value.every((v) => typeof v === 'number' && Number.isFinite(v)) ? value as Vec3 : undefined);

function readFace(value: unknown): FaceRef | undefined {
  if (!isRecord(value)) return undefined;
  const normal = readPoint(value.normal), centre = readPoint(value.centre);
  if (!normal || !centre || !Number.isInteger(value.index) || (value.index as number) < 0 || typeof value.area !== 'number' || !(value.area > 0) || !Number.isFinite(value.area)) return undefined;
  return { index: value.index as number, normal, centre, area: value.area, ...((value.shape === 'round' || value.shape === 'curved') && { shape: value.shape }) };
}

function readLimits(value: unknown): Limits | undefined {
  if (!isRecord(value)) return undefined;
  const limits = noLimits();
  for (const mode of modes) limits[mode] = finite(value[mode], 0, 0) || null;
  return modes.some((mode) => limits[mode]) ? limits : undefined;
}

function readGoal(value: unknown): Goal | undefined {
  if (!isRecord(value)) return undefined;
  const fallback = newGoal();
  return { most: finite(value.most, fallback.most, 1e-6), within: finite(value.within, fallback.within, 0, 0.99) };
}

/** A study from a saved project or a draft. A face that is not shaped like one is left out, and a bad number falls back to its default. */
export function readStudy(value: unknown): Study | undefined {
  // A later version may mean something else by the same names, so it is left alone rather than guessed at.
  if (!isRecord(value) || value.version !== 1 || (value.frame !== undefined && value.frame !== 'part')) return undefined;
  const fallback = newStudy();
  const material = isRecord(value.material) ? value.material : {};
  const moment = readPoint(value.moment), print = readPrint(value.print), limits = readLimits(value.limits), goal = readGoal(value.goal);
  const list = (items: unknown) => (Array.isArray(items) ? items.slice(0, 50) : []);
  return {
    version: 1,
    part: typeof value.part === 'string' ? value.part.slice(0, 200) : '',
    frame: 'part',
    geometry: typeof value.geometry === 'string' ? value.geometry.slice(0, 64) : '',
    held: list(value.held).flatMap((item) => {
      const face = readFace(item);
      return face ? [{ ...face, hold: (item as { hold?: unknown }).hold === 'slides' ? 'slides' as const : 'fixed' as const }] : [];
    }),
    loaded: list(value.loaded).flatMap((item) => readFace(item) ?? []),
    force: readPoint(value.force) ?? fallback.force,
    ...(moment?.some((v) => v !== 0) && { moment }),
    material: {
      young: finite(material.young, fallback.material.young, 1e-6),
      poisson: finite(material.poisson, fallback.material.poisson, -0.99, 0.499),
      density: finite(material.density, fallback.material.density, 1e-6),
    },
    cell: typeof value.cell === 'number' && value.cell > 0 && Number.isFinite(value.cell) ? value.cell : null,
    ...(print && { print }),
    ...(limits && { limits }),
    ...(goal && { goal }),
  };
}

const known = new WeakMap<object, string>();

/** A short name for the shape of a mesh. Two builds of the same shape have the same one. */
export function geometryOf(mesh: Pick<PartMesh, 'positions' | 'indices'>) {
  const before = known.get(mesh);
  if (before) return before;
  let a = 0x811c9dc5, b = 0x9e3779b9;
  const words = new Uint32Array(mesh.positions.buffer, mesh.positions.byteOffset, mesh.positions.length);
  for (const word of words) {
    a = Math.imul(a ^ word, 0x01000193);
    b = Math.imul(b ^ (word >>> 13) ^ word, 0x85ebca6b);
  }
  const name = `${words.length}-${mesh.indices.length}-${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
  known.set(mesh, name);
  return name;
}

/** Reads a face of a mesh, or undefined when it has no area. */
export function faceRef(mesh: Pick<PartMesh, 'positions' | 'indices' | 'faceOf'>, index: number): FaceRef | undefined {
  const { positions: p, indices } = mesh;
  let area = 0;
  const sum = [0, 0, 0], centre = [0, 0, 0], spread = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  mesh.faceOf.forEach((face, t) => {
    if (face !== index) return;
    const [a, b, c] = [0, 1, 2].map((q) => indices[t * 3 + q] * 3);
    const u = [0, 1, 2].map((k) => p[b + k] - p[a + k]), v = [0, 1, 2].map((k) => p[c + k] - p[a + k]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]].map((x) => x / 2);
    const size = Math.hypot(...n);
    area += size;
    for (let k = 0; k < 3; k++) {
      sum[k] += n[k];
      centre[k] += (size * (p[a + k] + p[b + k] + p[c + k])) / 3;
    }
    if (size > 0) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) spread[i][j] += (n[i] * n[j]) / size;
  });
  const length = Math.hypot(...sum);
  if (!(area > 0)) return undefined;
  const middle = centre.map((v) => v / area) as Vec3;
  // On a curved face the triangles point different ways, so their areas add up to more than their sum as arrows.
  if (length >= area * (1 - 1e-6)) return { index, normal: sum.map((v) => v / length) as Vec3, centre: middle, area };
  // All round a cylinder they are square to one line.
  const least = eigen(spread).sort((a, b) => a.value - b.value)[0];
  if (least.value > 1e-6 * area) return { index, normal: [0, 0, 1], centre: middle, area, shape: 'curved' };
  const strongest = least.vector.reduce((best, v) => (Math.abs(v) > Math.abs(best) + 1e-6 ? v : best), 0);
  return { index, normal: least.vector.map((v) => v * Math.sign(strongest) + 0) as Vec3, centre: middle, area, shape: 'round' };
}

/** The same face, apart from its number: 0.01 mm, 0.1% of the area and about a tenth of a degree. */
function sameFace(a: FaceRef, b: FaceRef) {
  return a.shape === b.shape
    && Math.hypot(...a.centre.map((v, k) => v - b.centre[k])) < 0.01
    && Math.abs(a.area - b.area) <= 1e-3 * Math.max(a.area, b.area)
    && a.normal.reduce((sum, v, k) => sum + v * b.normal[k], 0) > 1 - 1e-6;
}

export interface CheckedStudy {
  /** The study with the face numbers of this build. Faces that are gone are left out. */
  study: Study;
  /** Position in assembly.parts, or -1 when the part is not in the model. */
  part: number;
  /** What was lost, for the person to pick again. */
  lost: string[];
}

/**
 * Find the faces of a study in a new build. A face counts as the same when its place, direction and area are, whatever its number. A hole
 * through a picked face changes its area, so that pick is dropped and the person is told.
 */
export function checkStudy(study: Study, model: ModelPreview): CheckedStudy {
  const { parts } = model.assembly;
  if (!study.part) return { study, part: -1, lost: [] };
  let part = parts.findIndex((item) => item.name === study.part);
  // A project of one part is named after its file, and the file can be renamed.
  if (part < 0 && parts.length === 1) part = 0;
  if (part < 0) return { study, part: -1, lost: [`The part "${study.part}" is not in this model. Pick faces on another part, or start again.`] };
  const mesh = model.meshes[model.partMesh[part]];
  const geometry = geometryOf(mesh);
  if (geometry === study.geometry && parts[part].name === study.part) return { study, part, lost: [] };

  let all: FaceRef[] | undefined;
  const find = <T extends FaceRef>(face: T): T | undefined => {
    const same = faceRef(mesh, face.index);
    if (same && sameFace(face, same)) return face;
    all ??= [...new Set(mesh.faceOf)].flatMap((index) => faceRef(mesh, index) ?? []);
    const found = all.find((other) => sameFace(face, other));
    return found && { ...face, index: found.index };
  };
  const held = study.held.flatMap((face) => find(face) ?? []), loaded = study.loaded.flatMap((face) => find(face) ?? []);
  const lost: string[] = [];
  const say = (gone: number, what: string) => {
    if (gone) lost.push(gone === 1 ? `A ${what} face changed with the part. Pick it again.` : `${gone} ${what} faces changed with the part. Pick them again.`);
  };
  say(study.held.length - held.length, 'fixed');
  say(study.loaded.length - loaded.length, 'loaded');
  return { study: { ...study, part: parts[part].name, geometry, held, loaded }, part, lost };
}

/** Why a part cannot be analysed, in words that say how to go on, or undefined when it can. */
export function partProblem(mesh: PartMesh): string | undefined {
  if (mesh.quality === 'faceted') {
    return mesh.reason === 'an imported STL mesh'
      ? 'An STL has no true faces to pick. Import the part as STEP, or model it in OpenSCAD.'
      : `This part is faceted because it uses ${mesh.reason}, so it has no true faces to pick. Build it from shapes that stay exact (section 12 of the manual).`;
  }
  if ((mesh.bodies ?? 1) > 1) return `This STEP part holds ${mesh.bodies} separate bodies. Take one of them with part(..., body = 1) and analyse that.`;
  return undefined;
}

/** Put a face in a study, or take it out when it is already there. Returns the new study, or why the face cannot be used. */
export function toggleFace(study: Study, model: ModelPreview, part: number, index: number, role: 'held' | 'loaded'): Study | string {
  const mesh = model.meshes[model.partMesh[part]];
  const problem = partProblem(mesh);
  if (problem) return problem;
  const { name } = model.assembly.parts[part];
  const empty = !study.held.length && !study.loaded.length;
  if (!empty && study.part !== name) return `The faces picked so far are on "${study.part}". One study is about one part. Clear them to analyse "${name}".`;
  const next: Study = { ...study, part: name, geometry: geometryOf(mesh) };
  if (study[role].some((face) => face.index === index)) return { ...next, [role]: study[role].filter((face) => face.index !== index) };
  const other = role === 'held' ? 'loaded' : 'held';
  if (study[other].some((face) => face.index === index)) return `That face is already ${role === 'held' ? 'loaded' : 'fixed'}. Click it there first to take it out.`;
  const face = faceRef(mesh, index);
  if (!face) return 'That face has no area. Pick another one.';
  return role === 'held' ? { ...next, held: [...study.held, { ...face, hold: 'fixed' }] } : { ...next, loaded: [...study.loaded, face] };
}

/**
 * Bricks for a first look: six through the smallest side of the part, four through a usual wall, and at most about 250,000 in all. A print takes
 * longer a brick, so half as many. A wall is about twice the volume over the area thick: exactly that for a wide plate, half the side for a bar.
 */
export function suggestedCell(mesh: Pick<PartMesh, 'bounds' | 'volume' | 'positions' | 'indices'>, printed = false) {
  const { min, max } = mesh.bounds;
  const smallest = Math.min(...max.map((v, k) => v - min[k]));
  const { positions: p, indices } = mesh;
  let area = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map((q) => indices[t + q] * 3);
    const u = [0, 1, 2].map((k) => p[b + k] - p[a + k]), v = [0, 1, 2].map((k) => p[c + k] - p[a + k]);
    area += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
  }
  const wall = (2 * mesh.volume) / area;
  return Number(Math.max(Math.min(smallest / 6, wall / 4), Math.cbrt(mesh.volume / (printed ? 125_000 : 250_000))).toPrecision(2));
}

const squareAxis = (normal: Vec3) => normal.findIndex((v) => Math.abs(v) > 1 - 1e-6);

/** What still has to be done before the study can be solved, or undefined. */
export function studyProblem(study: Study): string | undefined {
  if (!study.held.length) return 'Pick a face that is fixed.';
  if (!study.loaded.length) return 'Pick a face that is loaded.';
  if (study.held.some((face) => face.hold === 'slides' && face.shape)) return 'A round face cannot slide. Set it to cannot move.';
  if (study.held.some((face) => face.hold === 'slides' && squareAxis(face.normal) < 0)) return 'A sliding face has to be square to x, y or z. Make it fixed, or turn the part.';
  if (![...study.force, ...(study.moment ?? [])].some((v) => v !== 0)) return 'Give a force or a moment that is not zero.';
  return undefined;
}

export function studyJob(study: Study, surface: Surface, cell: number): StudyJob {
  return {
    surface: { positions: surface.positions, indices: surface.indices, faceOf: surface.faceOf },
    material: study.material, cell, skin: true,
    supports: study.held.map((face): Support => ({
      faces: [face.index],
      axes: face.hold === 'fixed' ? [true, true, true] : [0, 1, 2].map((k) => k === squareAxis(face.normal)) as Axes,
    })),
    loads: [{ faces: study.loaded.map((face) => face.index), force: study.force, ...(study.moment && { moment: study.moment.map((v) => v * 1000) as Vec3 }) }],
    ...(study.print?.solve && { print: { rotation: layFlat(study.print.down, study.print.spin), profile: study.print.profile, core: study.print.core ?? guessedCore(study.print) } }),
  };
}

/** Everything an answer depends on. An answer is only shown while this is still the same. */
export function studyKey({ part, geometry, held, loaded, force, moment, material, print }: Study) {
  return JSON.stringify([part, geometry, held.map((face) => [face.index, face.hold]), loaded.map((face) => face.index), force, moment, material, print?.solve ? print : null]);
}

/** Which way a face looks, such as "+X" or "slanted", or the line it goes round, such as "round Z". */
export function facing({ normal, shape }: FaceRef) {
  const axis = squareAxis(normal);
  if (shape) return shape === 'round' && axis >= 0 ? `round ${'XYZ'[axis]}` : shape;
  return axis < 0 ? 'slanted' : `${normal[axis] > 0 ? '+' : '−'}${'XYZ'[axis]}`;
}
