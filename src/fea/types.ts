import { CadError, type Vec3 } from '../engine/protocol.ts';
import type { PlasticStress } from './damage.ts';
import type { PrintProfile, Rotation } from './layers.ts';

/**
 * Structural analysis (docs/PLAN.md, Phase 17). Units everywhere in src/fea: mm, N and MPa (N/mm²), so energy is in N·mm (mJ).
 * Density is given in g/cm³, the way filament is sold, and 1 g/cm³ = 0.001 g/mm³.
 */
export interface Material {
  /** Young's modulus, MPa. */
  young: number;
  poisson: number;
  /** g/cm³. */
  density: number;
}

/** A closed triangle surface with outward triangles. A snapshot of a built part: plain arrays, no kernel handles. */
export interface Surface {
  /** x, y, z of each vertex, mm. */
  positions: Float32Array | Float64Array;
  indices: Uint32Array;
  /** The face each triangle belongs to. */
  faceOf: Uint32Array;
}

export type Axes = [boolean, boolean, boolean];

/** Hold a set of flat faces, or the mesh node nearest to a point, along the axes that are true. */
export type Support = { faces: number[]; axes: Axes } | { point: Vec3; axes: Axes };

/** A total force in N, spread evenly over the area of the faces, and a moment in N·mm about their common middle, right-handed about x, y and z. */
export interface Load {
  faces: number[];
  force: Vec3;
  moment?: Vec3;
}

export interface FeaLimits {
  /** Milliseconds from the start of the job. */
  timeMs: number;
  /** The most the solver may allocate, bytes. */
  memoryBytes: number;
}

export const defaultLimits: FeaLimits = { timeMs: 60_000, memoryBytes: 512 * 1024 * 1024 };

export interface StudyJob {
  surface: Surface;
  material: Material;
  /** The wanted size of a brick, mm. The bricks are fitted to the part's box, so they come out this size or a little smaller. */
  cell: number;
  /** Move the grid by this fraction of a brick on each axis (0 to 1). Only to see how much a result depends on where the grid falls. */
  shift?: Vec3;
  supports: Support[];
  loads: Load[];
  /** Take the part as printed, with walls and skins of the material and a softer core. Without this it is solid. */
  print?: {
    rotation: Rotation;
    profile: PrintProfile;
    /** Stiffness of the core with its air, as a share of the material's. */
    core: number;
  };
  /** Points to read displacement and stress at. */
  probes?: Vec3[];
  /** Also return the surface with its movement, to draw. */
  skin?: boolean;
  limits?: Partial<FeaLimits>;
  /** Jacobi is kept to compare with. */
  preconditioner?: 'multigrid' | 'jacobi';
}

/** The surface of the part cut into small triangles, each corner with its own movement. */
export interface Skin {
  /** Nine numbers a triangle, mm, before it moves. */
  positions: Float32Array<ArrayBuffer>;
  /** The movement of each corner, mm. */
  displacement: Float32Array<ArrayBuffer>;
  /** The stress at each corner, xx, yy, zz, yz, zx, xy, MPa. In a print it is that of the walls and solid layers. */
  stress: Float32Array<ArrayBuffer>;
  /** The face of the part each triangle belongs to. */
  faceOf: Uint32Array<ArrayBuffer>;
}

export interface Probe {
  displacement: Vec3;
  /** xx, yy, zz, yz, zx, xy at the middle of the brick that holds the point, MPa. */
  stress: [number, number, number, number, number, number];
}

export type FeaStage = 'mesh' | 'setup' | 'solve' | 'check';

export interface FeaProgress {
  stage: FeaStage;
  iteration?: number;
  /** Relative residual: 1 at the start, 1e-8 at the end. */
  residual?: number;
}

/** Only ever returned for a solution that converged and passed its checks. Anything else is a thrown CadError. */
export interface StudyResult {
  grid: { cells: Vec3; size: Vec3; origin: Vec3 };
  activeCells: number;
  nodes: number;
  /** Free degrees of freedom, after the supports. */
  freedoms: number;
  /** Lattice index of each node: i + (nx + 1) * (j + (ny + 1) * k). */
  lattice: Int32Array<ArrayBuffer>;
  /** x, y, z of each node's movement, mm. */
  displacement: Float32Array<ArrayBuffer>;
  /** Volume inside the surface, and in the bricks, mm³. */
  surfaceVolume: number;
  cellVolume: number;
  massGrams: number;
  /** Movement of each load's faces, averaged over their area, mm. */
  loadedFaces: Vec3[];
  /** How far each load's faces turn as a whole about x, y and z, radians. A moment times this is twice the energy it puts in. */
  turns: Vec3[];
  maxDisplacement: number;
  strainEnergy: number;
  /** Only for a part taken as printed: the share of the energy that is in shear, 0 for a pull and 1 for a twist (twist.ts). */
  shearShare?: number;
  applied: Vec3;
  /** Force on the part from each support, N, in the order given. */
  reactions: Vec3[];
  /** |applied + reactions| over the size of the load, and the same for the moments about the middle of the part (over that size times its diagonal). A moment counts as the force that makes it over the diagonal. */
  forceImbalance: number;
  momentImbalance: number;
  probes: Probe[];
  skin?: Skin;
  /** Only for a part taken as printed: the stress in its walls and solid layers, and the area that is printed over air, mm². */
  stress?: PlasticStress;
  overAir?: number;
  /** The share of the volume in walls of fewer than five bricks, 0 to 1. Those come out too stiff in bending. */
  thinShare: number;
  /** How far the layer that is held lies from the fixed face, mm. 0 when the face is square to an axis. */
  supportGap: number;
  iterations: number;
  /** |f - K u| over |f|, computed afresh from the answer. */
  residual: number;
  levels: number;
  /** Bytes of typed arrays the solver was estimated to need, and counted while it ran. */
  estimatedBytes: number;
  allocatedBytes: number;
  milliseconds: { mesh: number; setup: number; solve: number; total: number };
}

/** Throw when the job has run past its time. */
export type Clock = () => void;

export function clock(limitMs: number, advice = 'Use a larger brick size.'): Clock {
  const start = performance.now();
  return () => {
    if (performance.now() - start > limitMs) {
      throw new CadError(`The analysis reached its limit of ${Math.round(limitMs / 1000)} seconds and was stopped, so there is no result. ${advice}`);
    }
  };
}
