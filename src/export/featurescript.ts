import { hull, type Flat, type Point } from '../engine/flat.ts';
import type { Variable, Expression, LinkedPart } from './parameters.ts';
import { recipeNumbers, type Recipe } from './recipe.ts';

/**
 * Onshape FeatureScript for a part (docs/PLAN.md, Phase 14, step 5). Two layers: `planRecipe` turns a recipe into a short list of solid steps (a
 * box, a cylinder, a cone, a sphere, a prism, a Boolean, a move) that a test follows with the kernel, and `featureScript` prints those steps as
 * FeatureScript. Every length is a `Quantity`: a number, and when the owner's variables explain it, the line `constant + scale * variable`.
 */

/** A length in millimetres. `terms` are empty for a plain number. value = constant + the sum of scale * variable, at the variables' current values. */
export interface Quantity {
  value: number;
  constant: number;
  terms: { name: string; scale: number }[];
}

export const lit = (value: number): Quantity => ({ value, constant: value, terms: [] });

function merged(terms: { name: string; scale: number }[]) {
  const sums = new Map<string, number>();
  for (const { name, scale } of terms) sums.set(name, (sums.get(name) ?? 0) + scale);
  return [...sums].map(([name, scale]) => ({ name, scale: Number(scale.toFixed(6)) })).filter((term) => term.scale !== 0);
}

export function plus(a: Quantity, b: Quantity): Quantity {
  return { value: a.value + b.value, constant: a.constant + b.constant, terms: merged([...a.terms, ...b.terms]) };
}

export function times(a: Quantity, factor: number): Quantity {
  return { value: a.value * factor, constant: a.constant * factor, terms: merged(a.terms.map((term) => ({ name: term.name, scale: term.scale * factor }))) };
}

export const minus = (a: Quantity, b: Quantity) => plus(a, times(b, -1));

function quantity(value: number, expression: Expression | null): Quantity {
  return expression ? { value, constant: expression.constant, terms: expression.terms.map((term) => ({ ...term })) } : lit(value);
}

/** One step of the plan. Every result is named by the queries that find it (`leaves`), because a Boolean keeps one of the bodies it is given. */
export type Step =
  | { op: 'box'; query: string; corner: Quantity[]; far: Quantity[] }
  | { op: 'cylinder'; query: string; x: Quantity; y: Quantity; z: Quantity; r: Quantity; h: Quantity }
  | { op: 'cone'; query: string; r1: Quantity; r2: Quantity; h: Quantity }
  | { op: 'sphere'; query: string; r: Quantity }
  | { op: 'prism'; query: string; ring: Quantity[][]; z: Quantity; h: Quantity }
  | { op: 'union' | 'intersection'; of: string[] }
  | { op: 'difference'; base: string[]; cuts: string[] }
  | { op: 'move'; of: string[]; matrix: number[]; shift: Quantity[] };

export type Plan = { steps: Step[]; leaves: string[] } | { reason: string };

class Refused extends Error {}

const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

function cylinderRound(value: number) {
  return Number(value.toFixed(9));
}

/**
 * The steps that build a recipe, or the reason there are none. `quantities` has one entry for each number of the recipe in the order of
 * `recipeNumbers`. A flat shape becomes extruded pieces joined in 3D, which is the same solid because every piece has the same height.
 */
export function planRecipe(recipe: Recipe, quantities: Quantity[]): Plan {
  const steps: Step[] = [];
  let next = 0;
  let count = 0;
  const read = () => {
    if (next >= quantities.length) throw new Error('The numbers of the recipe and its quantities do not match.');
    return quantities[next++];
  };
  const leaf = (suffix = '') => {
    const name = `s${++count}`;
    return { query: `qCreatedBy(id + "${name}"${suffix}, EntityType.BODY)`, id: `id + "${name}"` };
  };

  const zero = lit(0);

  /** A cut tool of a flat difference reaches 1 mm past both faces of what it cuts, so no face of the tool lies in a face of the part. */
  const reach = (h: Quantity, z: Quantity) => ({ h: plus(h, lit(2)), z: plus(z, lit(-1)) });

  function prism(ring: Quantity[][], h: Quantity, z: Quantity = zero): string[] {
    // A rectangle along the axes is a box: nothing to sketch.
    if (ring.length === 4) {
      const xs = [...new Set(ring.map((point) => cylinderRound(point[0].value)))];
      const ys = [...new Set(ring.map((point) => cylinderRound(point[1].value)))];
      if (xs.length === 2 && ys.length === 2 && ring.every((point) => xs.includes(cylinderRound(point[0].value)) && ys.includes(cylinderRound(point[1].value)))) {
        const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
        const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
        const pick = (axis: 0 | 1, wanted: number) => ring.find((point) => cylinderRound(point[axis].value) === wanted)![axis];
        const { query } = leaf();
        steps.push({ op: 'box', query, corner: [pick(0, x0), pick(1, y0), z], far: [pick(0, x1), pick(1, y1), plus(z, h)] });
        return [query];
      }
    }
    const { query } = leaf(' + "ex"');
    steps.push({ op: 'prism', query, ring, z, h });
    return [query];
  }

  function disc(x: Quantity, y: Quantity, r: Quantity, h: Quantity, z: Quantity = zero): string[] {
    const { query } = leaf();
    steps.push({ op: 'cylinder', query, x, y, z, r, h });
    return [query];
  }

  function join(op: 'union' | 'intersection', parts: string[][]): string[] {
    if (parts.length === 1) return parts[0];
    const of = parts.flat();
    steps.push({ op, of });
    return of;
  }

  /** A flat shape with the height of its extrusion. The numbers are read in the order `recipeNumbers` finds them. */
  function flat(shape: Flat, h: Quantity, z: Quantity = zero): string[] {
    switch (shape.kind) {
      case 'convex': {
        const discs = shape.discs.map(() => ({ x: read(), y: read(), r: read() }));
        const radius = discs[0].r.value;
        if (!discs.every((item) => near(item.r.value, radius))) throw new Refused('a slot or rounded corner whose circles differ in size');
        const corners = hull(discs.map((item): Point => [item.x.value, item.y.value]))
          .map((point) => discs.find((item) => item.x.value === point[0] && item.y.value === point[1])!);
        const distinct = [...new Map(discs.map((item) => [`${item.x.value},${item.y.value}`, item])).values()];
        if (radius <= 0) {
          if (corners.length < 3) throw new Refused('a flat shape with no area');
          return prism(corners.map((item) => [item.x, item.y]), h, z);
        }
        if (distinct.length === 1) return disc(distinct[0].x, distinct[0].y, distinct[0].r, h, z);
        // The outline of equal circles is their centres' polygon, a strip of width r along each edge, and the circles.
        const pieces: string[][] = [];
        const edges: [typeof corners[0], typeof corners[0]][] = corners.length === 2 ? [[corners[0], corners[1]]] : corners.map((item, i) => [item, corners[(i + 1) % corners.length]]);
        if (corners.length >= 3) pieces.push(prism(corners.map((item) => [item.x, item.y]), h, z));
        for (const [a, b] of edges) {
          const [dx, dy] = [b.x.value - a.x.value, b.y.value - a.y.value];
          const length = Math.hypot(dx, dy);
          // The unit normal to the edge. A normal along an axis stays exact when a variable moves; a slanted one is fixed to today's numbers.
          let [nx, ny] = [dy / length, -dx / length];
          if (near(nx, 0)) nx = 0;
          if (near(ny, 0)) ny = 0;
          const exact = nx === 0 || ny === 0;
          const out = (item: typeof a, side: number): Quantity[] => {
            const shift = (axis: number) => (exact ? times(item.r, side * axis) : lit(item.r.value * side * axis));
            return [plus(item.x, shift(nx)), plus(item.y, shift(ny))];
          };
          // For two circles the strip runs both ways; for a polygon, outwards only (its inside is already the polygon).
          const back = corners.length === 2 ? -1 : 0;
          pieces.push(prism([out(a, back), out(b, back), out(b, 1), out(a, 1)], h, z));
        }
        for (const item of distinct) pieces.push(disc(item.x, item.y, item.r, h, z));
        return join('union', pieces);
      }
      case 'polygon': {
        const ring = (points: Point[]) => points.map(() => [read(), read()]);
        const outer = ring(shape.outer);
        const holes = shape.holes.map(ring);
        const body = prism(outer, h, z);
        if (!holes.length) return body;
        const past = reach(h, z);
        const cuts = holes.map((hole) => prism(hole, past.h, past.z));
        steps.push({ op: 'difference', base: body, cuts: cuts.flat() });
        return body;
      }
      case 'offset':
        throw new Refused('an offset of a flat shape');
      case 'union':
      case 'intersection': {
        const parts = shape.items.map((item) => flat(item, h, z));
        return parts.length ? join(shape.kind as 'union' | 'intersection', parts) : [];
      }
      case 'difference': {
        const past = reach(h, z);
        const [base, ...cuts] = shape.items.map((item, i) => (i === 0 ? flat(item, h, z) : flat(item, past.h, past.z)));
        if (cuts.length) steps.push({ op: 'difference', base, cuts: cuts.flat() });
        return base;
      }
    }
  }

  function build(item: Recipe): string[] {
    switch (item.kind) {
      case 'box': {
        const size = [read(), read(), read()];
        const { query } = leaf();
        steps.push({ op: 'box', query, corner: [zero, zero, zero], far: size });
        return [query];
      }
      case 'cylinder': {
        const [r1, r2, h] = [read(), read(), read()];
        if (near(r1.value, r2.value)) return disc(zero, zero, r1, h);
        const { query } = leaf(' + "rv"');
        steps.push({ op: 'cone', query, r1, r2, h });
        return [query];
      }
      case 'sphere': {
        const r = read();
        const { query } = leaf(' + "ball"');
        steps.push({ op: 'sphere', query, r });
        return [query];
      }
      case 'extrusion': {
        const h = read();
        return flat(item.flat, h);
      }
      case 'move': {
        const entries = item.matrix.map(() => read());
        const of = build(item.item);
        const matrix = entries.map((entry) => entry.value);
        steps.push({ op: 'move', of, matrix, shift: [entries[3], entries[7], entries[11]] });
        return of;
      }
      case 'union':
      case 'intersection':
        return join(item.kind, item.items.map(build));
      case 'difference': {
        const base = build(item.base);
        const cuts = item.cuts.flatMap(build);
        steps.push({ op: 'difference', base, cuts });
        return base;
      }
    }
  }

  try {
    const leaves = build(recipe);
    if (next !== quantities.length) throw new Error('The numbers of the recipe and its quantities do not match.');
    return { steps, leaves };
  } catch (error) {
    if (error instanceof Refused) return { reason: error.message };
    throw error;
  }
}

/** The quantities of a recipe's numbers: each a plain number, or an expression where the fit found one. */
export function quantitiesOf(recipe: Recipe, expressions: (Expression | null)[] = []): Quantity[] {
  return recipeNumbers(recipe).map((value, i) => quantity(value, expressions[i] ?? null));
}

// ---- Printing ----

function number(value: number) {
  const text = Number(value.toFixed(6)).toString();
  return text === '-0' ? '0' : text;
}

/** A length as FeatureScript: `20 * millimeter`, or `(2 * definition.wall + 1 * millimeter)` when a variable explains it. */
export function lengthText(q: Quantity) {
  if (!q.terms.length) return `${number(q.value)} * millimeter`;
  const terms = q.terms.map((term) => `${number(term.scale)} * definition.${term.name}`);
  return `(${[...terms, `${number(q.constant)} * millimeter`].join(' + ')})`;
}

const vector = (...items: Quantity[]) => `vector(${items.map(lengthText).join(', ')})`;

const queryOf = (leaves: string[]) => (leaves.length === 1 ? leaves[0] : `qUnion([${leaves.join(', ')}])`);

function stepText(step: Step, index: number) {
  // A Boolean or a move gets an id of its own, so it never shares one with the step that made a body (those are s1, s2, ...).
  const id = `id + "b${index}"`;
  switch (step.op) {
    case 'box':
      return [`fCuboid(context, ${stepId(step.query)}, { "corner1" : ${vector(...step.corner)}, "corner2" : ${vector(...step.far)} });`];
    case 'cylinder':
      return [`fCylinder(context, ${stepId(step.query)}, { "bottomCenter" : ${vector(step.x, step.y, step.z)}, "topCenter" : ${vector(step.x, step.y, plus(step.z, step.h))}, "radius" : ${lengthText(step.r)} });`];
    case 'cone':
      return [`psCone(context, ${stepId(step.query)}, ${lengthText(step.r1)}, ${lengthText(step.r2)}, ${lengthText(step.h)});`];
    case 'sphere':
      return [`psSphere(context, ${stepId(step.query)}, ${lengthText(step.r)});`];
    case 'prism':
      return [`psPrism(context, ${stepId(step.query)}, [${step.ring.map(([x, y]) => `vector(${lengthText(x)}, ${lengthText(y)})`).join(', ')}], ${lengthText(step.h)}, ${lengthText(step.z)});`];
    case 'union':
      return [`opBoolean(context, ${id}, { "tools" : ${queryOf(step.of)}, "operationType" : BooleanOperationType.UNION });`];
    case 'intersection':
      return [`opBoolean(context, ${id}, { "tools" : ${queryOf(step.of)}, "operationType" : BooleanOperationType.INTERSECTION });`];
    case 'difference':
      return [`opBoolean(context, ${id}, { "tools" : ${queryOf(step.cuts)}, "targets" : ${queryOf(step.base)}, "operationType" : BooleanOperationType.SUBTRACTION });`];
    case 'move': {
      const shift = vector(...step.shift);
      const turn = axisAngle(step.matrix);
      // A turn is written as an axis and an angle: a matrix of 9 digits is not exactly a rotation, and an axis and angle always is.
      const change = turn
        ? `transform(${shift}) * rotationAround(line(vector(0, 0, 0) * meter, vector(${turn.axis.map(number6).join(', ')})), ${number6(turn.angle)} * radian)`
        : `transform(${shift})`;
      return [`opTransform(context, ${id}, { "bodies" : ${queryOf(step.of)}, "transform" : ${change} });`];
    }
  }
}

/**
 * The turn in the first three rows of a move's matrix, as a unit axis and an angle in radians, or null for no turn. OpenSCAD writes six digits, so
 * the matrix is a little off: an angle within a thousandth of a degree of a round one is that angle, and an angle within 0.1 degrees of a half turn is
 * one (the cosine is flat there, so a tiny error in the matrix shows as a large one in the angle). A half turn takes its axis from the diagonal,
 * because the sine that the usual formula divides by is 0 there.
 */
export function axisAngle(m: number[]): { axis: [number, number, number]; angle: number } | null {
  const [r00, r01, r02, , r10, r11, r12, , r20, r21, r22] = m;
  let angle = Math.acos(Math.max(-1, Math.min(1, (r00 + r11 + r22 - 1) / 2)));
  if (angle < 1e-6) return null;
  const degrees = (angle * 180) / Math.PI;
  const snapped = Math.round(degrees * 1000) / 1000;
  if (Math.abs(degrees - snapped) < 1.5e-4) angle = (snapped * Math.PI) / 180;
  let axis: [number, number, number];
  if (Math.PI - angle < 2e-3) {
    angle = Math.PI;
    const [x, y, z] = [Math.sqrt(Math.max(0, (r00 + 1) / 2)), Math.sqrt(Math.max(0, (r11 + 1) / 2)), Math.sqrt(Math.max(0, (r22 + 1) / 2))];
    const [xy, xz, yz] = [(r01 + r10) / 4, (r02 + r20) / 4, (r12 + r21) / 4];
    if (x >= y && x >= z) axis = [x, xy / x, xz / x];
    else if (y >= z) axis = [xy / y, y, yz / y];
    else axis = [xz / z, yz / z, z];
  } else {
    const sine = 2 * Math.sin(angle);
    axis = [(r21 - r12) / sine, (r02 - r20) / sine, (r10 - r01) / sine];
  }
  // A component of the axis that is only noise is 0, and the axis is a unit vector again.
  const cleaned = axis.map((value) => (Math.abs(value) < 1e-6 ? 0 : value));
  const length = Math.hypot(...cleaned);
  return { axis: [cleaned[0] / length, cleaned[1] / length, cleaned[2] / length], angle };
}

function number6(value: number) {
  return Number(value.toFixed(9)).toString();
}

/** `id + "s3"` for a leaf query written as `qCreatedBy(id + "s3" + "ex", EntityType.BODY)`: the operation that makes it has the id without the suffix. */
function stepId(query: string) {
  return /qCreatedBy\((id \+ "s\d+")/.exec(query)![1];
}

const helpers = `// A prism: the polygon of points on the plane z = level, extruded up by height.
function psPrism(context is Context, id is Id, points is array, height is ValueWithUnits, level is ValueWithUnits)
{
    var sketch = newSketchOnPlane(context, id + "sk", { "sketchPlane" : plane(vector(0 * meter, 0 * meter, level), vector(0, 0, 1), vector(1, 0, 0)) });
    for (var i = 0; i < size(points); i += 1)
    {
        skLineSegment(sketch, "e" ~ i, { "start" : points[i], "end" : points[(i + 1) % size(points)] });
    }
    skSolve(sketch);
    opExtrude(context, id + "ex", { "entities" : qSketchRegion(id + "sk"), "direction" : vector(0, 0, 1), "endBound" : BoundingType.BLIND, "endDepth" : height });
    opDeleteBodies(context, id + "dsk", { "entities" : qCreatedBy(id + "sk", EntityType.BODY) });
}

// A cone, or a truncated cone, about the Z axis from z = 0 to height, made by revolving its profile.
function psCone(context is Context, id is Id, r1 is ValueWithUnits, r2 is ValueWithUnits, height is ValueWithUnits)
{
    var sketch = newSketchOnPlane(context, id + "sk", { "sketchPlane" : plane(vector(0, 0, 0) * meter, vector(0, -1, 0), vector(1, 0, 0)) });
    var points = [vector(0 * meter, 0 * meter)];
    if (r1 > 0 * meter)
        points = append(points, vector(r1, 0 * meter));
    if (r2 > 0 * meter)
        points = append(points, vector(r2, height));
    points = append(points, vector(0 * meter, height));
    for (var i = 0; i < size(points); i += 1)
    {
        skLineSegment(sketch, "e" ~ i, { "start" : points[i], "end" : points[(i + 1) % size(points)] });
    }
    skSolve(sketch);
    opRevolve(context, id + "rv", { "entities" : qSketchRegion(id + "sk"), "axis" : line(vector(0, 0, 0) * meter, vector(0, 0, 1)), "angleForward" : 2 * PI * radian });
    opDeleteBodies(context, id + "dsk", { "entities" : qCreatedBy(id + "sk", EntityType.BODY) });
}

// A sphere about the origin. Onshape wants its centre as a point it can find, so make one and remove it again.
function psSphere(context is Context, id is Id, radius is ValueWithUnits)
{
    opPoint(context, id + "pt", { "point" : vector(0, 0, 0) * meter });
    fSphere(context, id + "ball", { "center" : qCreatedBy(id + "pt", EntityType.VERTEX), "radius" : radius });
    try silent(opDeleteBodies(context, id + "dpt", { "entities" : qCreatedBy(id + "pt", EntityType.BODY) }));
}
`;

export interface PartInput {
  /** The names of the parts that share this solid. The first names the feature. */
  names: string[];
  recipe: Recipe;
  /** The fit's expressions for the recipe's numbers, when the owner linked variables. */
  linked?: LinkedPart;
  /** Partscript's own volume of the part, mm³, at the numbers exported: Onshape's Mass Properties should agree. */
  volume?: number;
}

export interface FeatureScriptResult {
  /** Everything to paste into a Feature Studio below the two lines Onshape writes first. */
  text: string;
  /** The parts that could not be exported, and why. */
  refused: { names: string[]; reason: string }[];
  /** The name of each feature as the Part Studio toolbar shows it. */
  features: { names: string[]; title: string }[];
}

function identifier(name: string) {
  const clean = name.replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1)).join('');
  return `partscript${/^\d/.test(clean) ? '_' : ''}${clean || 'Part'}`;
}

/** The FeatureScript for some parts: the helpers once, then one feature for each part. Parameters are the variables the part's expressions use. */
export function featureScript(parts: PartInput[], variables: Variable[]): FeatureScriptResult {
  const refused: FeatureScriptResult['refused'] = [];
  const features: FeatureScriptResult['features'] = [];
  const blocks: string[] = [];
  const used = new Set<string>();
  for (const part of parts) {
    const plan = planRecipe(part.recipe, quantitiesOf(part.recipe, part.linked?.expressions));
    if ('reason' in plan) {
      refused.push({ names: part.names, reason: plan.reason });
      continue;
    }
    let name = identifier(part.names[0]);
    for (let n = 2; used.has(name); n++) name = `${identifier(part.names[0])}${n}`;
    used.add(name);
    const names = new Set<string>();
    for (const step of plan.steps) collectNames(step, names);
    const inputs = variables.filter((variable) => names.has(variable.name));
    const title = part.names.length > 1 ? `${part.names[0]} (and ${part.names.length - 1} more)` : part.names[0];
    const lines = [
      ...(part.volume === undefined ? [] : [`// Partscript's volume of ${title.replace(/[\r\n]+/g, ' ')}: ${number(part.volume)} mm3 with the variables as exported. Mass Properties in Onshape should say the same.`]),
      `annotation { "Feature Type Name" : "Partscript ${title.replace(/"/g, "'")}" }`,
      `export const ${name} = defineFeature(function(context is Context, id is Id, definition is map)`,
      '    precondition',
      '    {',
      ...inputs.flatMap((variable) => [
        `        annotation { "Name" : "${variable.name}" }`,
        `        isLength(definition.${variable.name}, { (millimeter) : [-1000000, ${number(variable.value)}, 1000000] } as LengthBoundSpec);`,
      ]),
      '    }',
      '    {',
      ...plan.steps.flatMap((step, i) => stepText(step, i + 1).map((line) => `        ${line}`)),
      '    });',
    ];
    blocks.push(lines.join('\n'));
    features.push({ names: part.names, title });
  }
  const intro = [
    '// Made by Partscript. Paste all of this into an Onshape Feature Studio below the two lines Onshape writes first',
    '// (FeatureScript NNNN; and the import line). Then add the features from the Part Studio toolbar.',
  ].join('\n');
  return { text: `${intro}\n\n${helpers}\n${blocks.join('\n\n')}\n`, refused, features };
}

function collectNames(step: Step, found: Set<string>) {
  const quantities: Quantity[] = [];
  switch (step.op) {
    case 'box': quantities.push(...step.corner, ...step.far); break;
    case 'cylinder': quantities.push(step.x, step.y, step.z, step.r, step.h); break;
    case 'cone': quantities.push(step.r1, step.r2, step.h); break;
    case 'sphere': quantities.push(step.r); break;
    case 'prism': quantities.push(...step.ring.flat(), step.z, step.h); break;
    case 'move': quantities.push(...step.shift); break;
    default: break;
  }
  for (const item of quantities) for (const term of item.terms) found.add(term.name);
}
