import type { CsgNode } from '../engine/csg.ts';
import { moveKind, unsupported } from '../engine/csg.ts';
import { extrusion, isNothing, type Flat } from '../engine/flat.ts';
import { placement } from '../engine/solid.ts';

/**
 * A part as the solids a person would model it from: boxes, cylinders, spheres and extrusions, each moved into place and
 * joined by Booleans (docs/PLAN.md, Phase 14). Plain data, so it can cross from the worker to the page. It holds exactly
 * what the exact builder in solid.ts builds, with two exceptions that are refused by name: a scaled shape and a polygon prism
 * made by `$fn`. Every number is in millimetres, and a placement is the first three rows of OpenSCAD's matrix.
 */
export type Recipe =
  /** A box with one corner at the origin and the other at `size`. */
  | { kind: 'box'; size: [number, number, number] }
  /** A cylinder along +Z from z = 0 to `height`. The radii differ for a cone, and one may be 0. */
  | { kind: 'cylinder'; r1: number; r2: number; height: number }
  /** A sphere about the origin. */
  | { kind: 'sphere'; radius: number }
  /** A flat shape in the XY plane, extruded from z = 0 to `height`. */
  | { kind: 'extrusion'; flat: Flat; height: number }
  /** `item` moved by a rotation and a translation: 12 numbers, row by row (three rows of four). */
  | { kind: 'move'; matrix: number[]; item: Recipe }
  | { kind: 'union' | 'intersection'; items: Recipe[] }
  /** `base` with every one of `cuts` taken out of it. */
  | { kind: 'difference'; base: Recipe; cuts: Recipe[] };

export type RecipeResult = { recipe: Recipe } | { reason: string };

/** The recipe of every part that shares one solid, under the names of those parts. */
export type PartRecipe = { names: string[] } & RecipeResult;

class Refused extends Error {}

function refuse(reason: string): never {
  throw new Refused(reason);
}

function clean(value: number) {
  return Math.abs(value) < 1e-9 ? 0 : Number(value.toPrecision(12));
}

function number(value: unknown, what: string) {
  if (typeof value !== 'number' || !Number.isFinite(value)) refuse(`${what} that is not a number`);
  return value;
}

function translated(x: number, y: number, z: number, item: Recipe): Recipe {
  return { kind: 'move', matrix: [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z], item };
}

function fuse(items: (Recipe | null)[]): Recipe | null {
  const found = items.filter((item): item is Recipe => item !== null);
  if (!found.length) return null;
  return found.length === 1 ? found[0] : { kind: 'union', items: found };
}

function build(node: CsgNode): Recipe | null {
  const { operation, named, positional, children } = node;
  switch (operation) {
    case 'group':
    case 'union':
    case 'color':
    case 'render':
      return fuse(children.map(build));
    case 'difference': {
      const [base, ...tools] = children.map(build);
      if (base == null) return null;
      const cuts = tools.filter((tool): tool is Recipe => tool !== null);
      return cuts.length ? { kind: 'difference', base, cuts } : base;
    }
    case 'intersection': {
      const items = children.map(build);
      if (!items.length || items.some((item) => item === null)) return null;
      const found = items as Recipe[];
      return found.length === 1 ? found[0] : { kind: 'intersection', items: found };
    }
    case 'multmatrix': {
      const move = moveKind(positional[0]);
      if (move.kind === 'uniform' || move.kind === 'axes' || move.kind === 'other') refuse('scale()');
      if (move.kind === 'invalid') refuse('an invalid transformation matrix');
      const item = fuse(children.map(build));
      if (item === null) return null;
      const matrix = placement(positional[0]);
      // The columns are the part's axes. A mirror turns the third one the wrong way.
      const [a, b, c] = [[matrix[0], matrix[4], matrix[8]], [matrix[1], matrix[5], matrix[9]], [matrix[2], matrix[6], matrix[10]]];
      const handed = (a[1] * b[2] - a[2] * b[1]) * c[0] + (a[2] * b[0] - a[0] * b[2]) * c[1] + (a[0] * b[1] - a[1] * b[0]) * c[2];
      if (handed < 0) refuse('mirror()');
      return { kind: 'move', matrix: matrix.map(clean), item };
    }
    case 'linear_extrude': {
      const found = extrusion(node);
      if ('reason' in found) refuse(`linear_extrude with ${found.reason}`);
      if (isNothing(found.flat)) return null;
      const shape: Recipe = { kind: 'extrusion', flat: found.flat, height: found.height };
      return found.center ? translated(0, 0, -found.height / 2, shape) : shape;
    }
    case 'cube': {
      const size = named.get('size');
      if (!Array.isArray(size) || size.length !== 3) refuse('a cube without three dimensions');
      const [x, y, z] = size.map((value) => number(value, 'a cube size'));
      const box: Recipe = { kind: 'box', size: [x, y, z] };
      return named.get('center') === true ? translated(-x / 2, -y / 2, -z / 2, box) : box;
    }
    case 'sphere':
      if ((named.get('$fn') ?? 0) !== 0) refuse('a sphere with $fn');
      return { kind: 'sphere', radius: number(named.get('r'), 'a sphere radius') };
    case 'cylinder': {
      const [r1, r2] = [number(named.get('r1'), 'a cylinder radius'), number(named.get('r2'), 'a cylinder radius')];
      if ((named.get('$fn') ?? 0) !== 0) refuse('a cylinder with $fn');
      const height = number(named.get('h'), 'a cylinder height');
      const cylinder: Recipe = { kind: 'cylinder', r1, r2, height };
      return named.get('center') === true ? translated(0, 0, -height / 2, cylinder) : cylinder;
    }
    default:
      refuse(`${operation}()`);
  }
}

/**
 * The recipe of one part's CSG, or the reason it has none. The reason names the first thing that cannot be a feature, for
 * example `hull()` or `scale()`, and reads after "uses". What the exact builder cannot build is refused first, with the same words.
 */
export function buildRecipe(nodes: CsgNode[]): RecipeResult {
  const reason = unsupported(nodes);
  if (reason !== undefined) return { reason: reason.endsWith(')') || reason.includes(' ') ? reason : `${reason}()` };
  try {
    const recipe = fuse(nodes.map(build));
    return recipe ? { recipe } : { reason: 'no solid volume' };
  } catch (error) {
    if (error instanceof Refused) return { reason: error.message };
    throw error;
  }
}

function walkFlat(flat: Flat, visit: (value: number) => number): Flat {
  switch (flat.kind) {
    case 'convex': return { kind: 'convex', discs: flat.discs.map((disc) => ({ x: visit(disc.x), y: visit(disc.y), r: visit(disc.r) })) };
    case 'polygon': {
      const points = (ring: [number, number][]): [number, number][] => ring.map(([x, y]) => [visit(x), visit(y)]);
      return { kind: 'polygon', outer: points(flat.outer), holes: flat.holes.map(points) };
    }
    case 'offset': return { kind: 'offset', amount: visit(flat.amount), round: flat.round, item: walkFlat(flat.item, visit) };
    default: return { kind: flat.kind, items: flat.items.map((item) => walkFlat(item, visit)) };
  }
}

function walk(recipe: Recipe, visit: (value: number) => number): Recipe {
  switch (recipe.kind) {
    case 'box': return { kind: 'box', size: [visit(recipe.size[0]), visit(recipe.size[1]), visit(recipe.size[2])] };
    case 'cylinder': return { kind: 'cylinder', r1: visit(recipe.r1), r2: visit(recipe.r2), height: visit(recipe.height) };
    case 'sphere': return { kind: 'sphere', radius: visit(recipe.radius) };
    case 'extrusion': return { kind: 'extrusion', height: visit(recipe.height), flat: walkFlat(recipe.flat, visit) };
    case 'move': return { kind: 'move', matrix: recipe.matrix.map(visit), item: walk(recipe.item, visit) };
    case 'union':
    case 'intersection': return { kind: recipe.kind, items: recipe.items.map((item) => walk(item, visit)) };
    case 'difference': return { kind: 'difference', base: walk(recipe.base, visit), cuts: recipe.cuts.map((cut) => walk(cut, visit)) };
  }
}

/** Every number in a recipe, in the order a walk from the top meets them: the same order for two recipes of the same shape. */
export function recipeNumbers(recipe: Recipe): number[] {
  const found: number[] = [];
  walk(recipe, (value) => { found.push(value); return value; });
  return found;
}

/** The recipe with its numbers replaced, in the order of `recipeNumbers`. */
export function withRecipeNumbers(recipe: Recipe, numbers: number[]): Recipe {
  let next = 0;
  return walk(recipe, () => numbers[next++]);
}

/** What a recipe is made of and how, with every number blanked: two recipes with the same shape differ only in their numbers. */
export function recipeShape(recipe: Recipe): string {
  return JSON.stringify(walk(recipe, () => 0));
}
