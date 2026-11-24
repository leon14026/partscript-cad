import { CadError, type ProjectFiles } from '../engine/protocol.ts';
import { recipeNumbers, recipeShape, type PartRecipe } from './recipe.ts';

/**
 * Links the numbers of a recipe to the variables of the OpenSCAD files (docs/PLAN.md, Phase 14, step 3). OpenSCAD has already worked every
 * expression out by the time a recipe exists, so this finds them again by experiment: change a variable, evaluate again, see which numbers moved
 * and by how much. A number that moves along a straight line becomes `constant + scale * variable`, and the line is checked on two runs
 * where every variable changes at once. A number that fails the check stays a plain number, and so does one that no variable explains.
 */

export interface Variable {
  name: string;
  value: number;
}

/** `constant` plus the sum of `scale * variable` over the terms. */
export interface Expression {
  constant: number;
  terms: { name: string; scale: number }[];
}

export interface LinkedPart {
  names: string[];
  /** One entry for each number of the part's recipe, in the order of `recipeNumbers`. Null is a plain number. */
  expressions: (Expression | null)[];
}

export interface Linking {
  parts: LinkedPart[];
  /** Variables whose change moved no number of any part. */
  unused: string[];
  /** What the owner should know, in plain words: variables not examined, and parts whose numbers could not be linked. */
  notes: string[];
}

/** The most variables examined: each costs one evaluation of the project. */
export const maxVariables = 60;
/** The size of the first nudge of a variable, tried in this order: a design may refuse the first with one of its own assert() checks. */
const stepFactors = [1.1, 0.9, 1.02];
/** Two checks where every variable moves at once, each by a different amount, and the same two at half the distance for a design that refuses them. */
const checkFactors = [[[1.07, 0.93], [0.89, 1.13]], [[1.035, 0.965], [0.945, 1.065]]];

function stripComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');
}

/** The names and values of the top-level `name = number;` lines of one file. A line inside a module or a block is not one. */
export function topLevelNumbers(source: string): Variable[] {
  const found: Variable[] = [];
  let depth = 0;
  let statement = '';
  for (const char of stripComments(source)) {
    if (char === '{') depth++;
    else if (char === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (char === ';') {
        const match = /^\s*([A-Za-z_]\w*)\s*=\s*(-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*$/.exec(statement);
        if (match) found.push({ name: match[1], value: Number(match[2]) });
        statement = '';
      } else statement += char;
    }
    if (char === '}' && depth === 0) statement = '';
  }
  return found;
}

/**
 * The numeric variables of a project, the entry file first and then the other files in order. A name that two files set once is listed once.
 * Only the first `limit` are returned, and `skipped` counts the rest.
 */
export function findVariables(files: ProjectFiles, entry: string, limit = maxVariables) {
  const names = [entry, ...Object.keys(files).filter((name) => name !== entry && name.endsWith('.scad'))];
  const seen = new Set<string>();
  const all: Variable[] = [];
  for (const name of names) {
    if (!Object.hasOwn(files, name)) continue;
    for (const variable of topLevelNumbers(files[name])) {
      if (seen.has(variable.name)) continue;
      seen.add(variable.name);
      all.push(variable);
    }
  }
  return { variables: all.slice(0, limit), skipped: Math.max(0, all.length - limit) };
}

/** The variables a number uses, as one key: numbers with the same key are checked together. */
function setKey(terms: { name: string }[]) {
  return terms.map((term) => term.name).sort().join('\0');
}

function nudged(value: number, factor: number) {
  return value === 0 ? (factor - 1) * 10 : value * factor;
}

function round(value: number, places: number) {
  return Number(value.toFixed(places));
}

interface Measured {
  names: string[];
  numbers: number[];
  shape: string;
}

function measured(parts: PartRecipe[]): Map<string, Measured> {
  const found = new Map<string, Measured>();
  for (const part of parts) {
    if ('recipe' in part) found.set(part.names[0], { names: part.names, numbers: recipeNumbers(part.recipe), shape: recipeShape(part.recipe) });
  }
  return found;
}

/** The recipes with `defines` set, or nothing when the design stops them with one of its own checks (an assert() that fails is an error). */
async function attempt(evaluate: (defines: Record<string, number>) => Promise<PartRecipe[]>, defines: Record<string, number>) {
  try {
    return measured(await evaluate(defines));
  } catch (error) {
    if (error instanceof CadError) return undefined;
    throw error;
  }
}

/** Whether a number moved, allowing for the six digits OpenSCAD prints. */
function moved(before: number, after: number) {
  return Math.abs(after - before) > 1e-5 * Math.max(1, Math.abs(before));
}

/**
 * Links every part's numbers to `variables`. `evaluate` returns the parts' recipes with the given variables set, and is called once for the
 * files as they are, once for each variable, and twice for each distinct set of variables that a number uses, to check it. It stops looking at
 * more variables after 70% of `budgetMs`, and leaves out any link it has no time to check.
 */
export async function linkParameters(
  evaluate: (defines: Record<string, number>) => Promise<PartRecipe[]>,
  variables: Variable[],
  budgetMs = 30_000,
): Promise<Linking> {
  const started = performance.now();
  const notes: string[] = [];
  const base = measured(await evaluate({}));  // The files as they are must build: an error here is the owner's to see.
  // For each part and each of its numbers, the straight line each variable gives it.
  const lines = new Map<string, { name: string; scale: number }[][]>();
  for (const [key, part] of base) lines.set(key, part.numbers.map(() => []));
  const examined: Variable[] = [];
  const unused: string[] = [];
  for (const variable of variables) {
    if (performance.now() - started > budgetMs * 0.7) {
      notes.push(`Only ${examined.length} of ${variables.length} variables were examined before the time ran out.`);
      break;
    }
    examined.push(variable);
    let step = 0;
    let after: Map<string, Measured> | undefined;
    for (const factor of stepFactors) {
      step = nudged(variable.value, factor) - variable.value;
      after = await attempt(evaluate, { [variable.name]: variable.value + step });
      if (after) break;
    }
    if (!after) {
      notes.push(`A check in the design stops ${variable.name} from changing, so its numbers are not linked to it.`);
      continue;
    }
    let used = false;
    for (const [key, part] of base) {
      const other = after.get(key);
      // A different shape means this variable changes how many features the part has: no line can say that.
      if (!other || other.shape !== part.shape) { used = true; notes.push(`Changing ${variable.name} changes how ${key} is made, so its numbers are not linked to it.`); continue; }
      part.numbers.forEach((value, k) => {
        if (!moved(value, other.numbers[k])) return;
        const scale = round((other.numbers[k] - value) / step, 3);
        if (scale !== 0) { lines.get(key)![k].push({ name: variable.name, scale }); used = true; }
      });
    }
    if (!used) unused.push(variable.name);
  }

  // Check each line again with only the variables it uses moved together, twice, by amounts unlike the first nudge. Numbers that use the same
  // variables share a check. A number that is not on its line (a product of two variables, a square root, an angle) fails here and stays a
  // plain number. Moving a few variables at a time also keeps clear of a design's own assert() checks, which several changes at once can trip.
  const valueOf = new Map(examined.map((variable) => [variable.name, variable.value]));
  const sets = new Map<string, string[]>();
  for (const part of lines.values()) {
    for (const terms of part) if (terms.length) sets.set(setKey(terms), terms.map((term) => term.name));
  }
  const failed = new Map<string, boolean[]>([...base].map(([key, part]) => [key, part.numbers.map(() => false)]));
  const markFailed = (setId: string) => {
    for (const [key, part] of lines) part.forEach((terms, k) => { if (terms.length && setKey(terms) === setId) failed.get(key)![k] = true; });
  };
  let unchecked = false;
  for (const [setId, names] of sets) {
    for (let run = 0; run < checkFactors[0].length; run++) {
      if (performance.now() - started > budgetMs) { unchecked = true; markFailed(setId); break; }
      let changed: Map<string, Measured> | undefined;
      let used: number[] = [];
      for (const factors of checkFactors) {
        used = factors[run];
        const defines = Object.fromEntries(names.map((name, i) => [name, nudged(valueOf.get(name)!, used[i % 2])]));
        changed = await attempt(evaluate, defines);
        if (changed) break;
      }
      if (!changed) {
        notes.push(`The links of ${names.join(' and ')} could not be checked, because the design refuses to change them.`);
        markFailed(setId);
        break;
      }
      for (const [key, part] of base) {
        const other = changed.get(key);
        part.numbers.forEach((value, k) => {
          const terms = lines.get(key)![k];
          if (!terms.length || setKey(terms) !== setId) return;
          if (!other || other.shape !== part.shape) { failed.get(key)![k] = true; return; }
          let predicted = value;
          for (const term of terms) predicted += term.scale * (nudged(valueOf.get(term.name)!, used[names.indexOf(term.name) % 2]) - valueOf.get(term.name)!);
          if (Math.abs(predicted - other.numbers[k]) > 2e-5 * Math.max(1, Math.abs(other.numbers[k]))) failed.get(key)![k] = true;
        });
      }
    }
  }
  if (unchecked) notes.push('Some links were left out because the time ran out before they could be checked.');

  const parts: LinkedPart[] = [...base].map(([key, part]) => ({
    names: part.names,
    expressions: part.numbers.map((value, k) => {
      const terms = lines.get(key)![k];
      if (!terms.length || failed.get(key)?.[k]) return null;
      let constant = value;
      for (const term of terms) constant -= term.scale * (examined.find((variable) => variable.name === term.name)!.value);
      return { constant: round(constant, 6), terms };
    }),
  }));
  return { parts, unused, notes: [...new Set(notes)] };
}
