import { featureScript, planRecipe, quantitiesOf, type FeatureScriptResult } from './featurescript.ts';
import { findVariables, linkParameters, type LinkedPart, type Variable } from './parameters.ts';
import type { ModelPreview, ProjectFiles } from '../engine/protocol.ts';
import type { PartRecipe } from './recipe.ts';
import { solidWorksMacro, type SolidWorksResult } from './solidworks.ts';

/**
 * What the page does to make the Onshape feature and the SolidWorks macro of a build (docs/PLAN.md, Phases 14 and 15): read each part's recipe,
 * link the variables the owner chose to its numbers, and print both files. The pieces are pure; the page supplies `evaluate`, which asks the
 * geometry worker for the recipes with some variables changed, one job for each call because a job has 60 seconds.
 */

/** Partscript's own figures for a part, to be checked in the other program. By the part's first name. */
export type PartFacts = Record<string, { volume: number; bounds: { min: [number, number, number]; max: [number, number, number] } }>;

export interface Refusal {
  names: string[];
  reason: string;
}

export interface ExportOutputs {
  onshape: { text: string; features: FeatureScriptResult['features'] };
  solidworks: { text: string; parts: SolidWorksResult['parts'] };
  /** Parts neither program can be given, and why: the recipe has none, or the plan does not take it. The two emitters share one plan, so they refuse the same parts. */
  refused: Refusal[];
  /** What the linking found, when variables were chosen. */
  linking?: { chosen: string[]; unused: string[]; linkedNumbers: number; totalNumbers: number };
  /** Things the owner should know, in plain words. */
  notes: string[];
}

/** Raised by the page's `evaluate` when the owner pressed Cancel: the linking stops and nothing is made. */
export class ExportCancelled extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'ExportCancelled';
  }
}

export interface ExportRequest {
  /** The recipes of the build on screen. */
  parts: PartRecipe[];
  /** The variables to link to the numbers of the parts. None means plain numbers. */
  variables: Variable[];
  /** The recipes with some variables set, as the geometry worker gives them. Only used when there are variables. */
  evaluate: (defines: Record<string, number>) => Promise<PartRecipe[]>;
  facts?: PartFacts;
  /** The time the linking may take. After 70% of it no more variables are looked at. */
  budgetMs?: number;
}

/** About six jobs of 30 seconds is as long as an owner will wait for a design as big as his machine's. */
export const defaultBudgetMs = 150_000;

export async function makeExports(request: ExportRequest): Promise<ExportOutputs> {
  const { parts, variables, facts = {} } = request;
  const notes: string[] = [];
  let linkedParts: LinkedPart[] = [];
  let linking: ExportOutputs['linking'];
  if (variables.length) {
    const result = await linkParameters(request.evaluate, variables, request.budgetMs ?? defaultBudgetMs);
    linkedParts = result.parts;
    notes.push(...result.notes);
    const expressions = result.parts.flatMap((part) => part.expressions);
    linking = {
      chosen: variables.map((variable) => variable.name),
      unused: result.unused,
      linkedNumbers: expressions.filter((expression) => expression !== null).length,
      totalNumbers: expressions.length,
    };
  }
  const made = parts.flatMap((part) => ('recipe' in part ? [part] : []));
  const refused: Refusal[] = parts.flatMap((part) => ('reason' in part ? [{ names: part.names, reason: part.reason }] : []));

  const figures = (names: string[]) => facts[names[0]];
  const onshape = featureScript(made.map((part) => ({
    names: part.names, recipe: part.recipe, volume: figures(part.names)?.volume,
    linked: linkedParts.find((linked) => linked.names[0] === part.names[0]),
  })), variables);
  const solidworks = solidWorksMacro(made.map((part) => ({ names: part.names, recipe: part.recipe, volume: figures(part.names)?.volume, bounds: figures(part.names)?.bounds })));
  refused.push(...onshape.refused);
  if (variables.length) notes.push('SolidWorks gets the numbers as they are: its dimensions are changed by double-clicking a feature.');
  return {
    onshape: { text: onshape.text, features: onshape.features },
    solidworks: { text: solidworks.text, parts: solidworks.parts },
    refused,
    linking,
    notes: [...new Set(notes)],
  };
}

/** What the dialog shows before anything is made: each part and whether it can be exported, and the variables that could be linked. */
export interface ExportSetup {
  parts: PartRecipe[];
  /** For each part, in the same order: how many steps its plan has, or why it has none. */
  status: ({ steps: number } | { reason: string })[];
  variables: Variable[];
  /** Variables left out of the list because there are too many. */
  skipped: number;
}

export function readSetup(parts: PartRecipe[], files: ProjectFiles, entry: string): ExportSetup {
  const { variables, skipped } = findVariables(files, entry);
  const status = parts.map((part) => {
    if ('reason' in part) return { reason: part.reason };
    const plan = planRecipe(part.recipe, quantitiesOf(part.recipe));
    return 'reason' in plan ? { reason: plan.reason } : { steps: plan.steps.length };
  });
  return { parts, status, variables, skipped };
}

/** Partscript's volume and box of each part of the model on screen, by name, for the files to check the other program's parts against. */
export function partFacts(preview: ModelPreview): PartFacts {
  const facts: PartFacts = {};
  preview.assembly.parts.forEach((part, i) => {
    const mesh = preview.meshes[preview.partMesh[i]];
    facts[part.name] = { volume: mesh.volume, bounds: mesh.bounds };
  });
  return facts;
}
