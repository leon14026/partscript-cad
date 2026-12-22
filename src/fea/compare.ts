import type { Vec3 } from '../engine/protocol.ts';
import type { PrintSetup } from './study.ts';

/** The same part and force with other print settings, side by side (docs/PLAN.md, Phase 22). */

/** What the part has to do. */
export interface Goal {
  /** The most it may move, mm. */
  most: number;
  /** How far the calculated movement may be off, as a share of it. */
  within: number;
}

/**
 * Nobody has measured these filaments here. Solid PLA alone is sold as 2,000 to 3,500 MPa, which is 27% either side of the middle, and the
 * solver adds a few percent (docs/PLAN.md, F70).
 */
export const newGoal = (): Goal => ({ most: 1, within: 0.3 });

export interface Candidate {
  name: string;
  print: PrintSetup;
  /** Why this one is not solved. */
  excluded?: string;
}

/** The print as it is, and one change at a time. */
export function candidates(print: PrintSetup): Candidate[] {
  const { profile, down } = print, percent = (share: number) => Number((100 * share).toFixed(1));
  const denser = Math.min(1, profile.infill + 0.1), size = Math.hypot(...down);
  const list: Candidate[] = [
    { name: 'As it is', print },
    { name: 'One more wall', print: { ...print, profile: { ...profile, walls: profile.walls + 1 } } },
    { name: 'One more solid layer', print: { ...print, profile: { ...profile, top: profile.top + 1, bottom: profile.bottom + 1 } } },
  ];
  if (denser > profile.infill) list.push({
    name: `Infill ${percent(denser)}%`, print: { ...print, profile: { ...profile, infill: denser } },
    ...(print.core && { excluded: `The infill stiffness was given by hand for ${percent(profile.infill)}%, so there is none for ${percent(denser)}%.` }),
  });
  // On its other sides. The side that is down now, and the one on top, have the same layers but for the order.
  for (let k = 0; k < 3; k++) if (Math.abs(down[k]) / size < 0.7) {
    list.push({ name: `On its −${'XYZ'[k]} side`, print: { ...print, spin: 0, down: [0, 1, 2].map((i) => (i === k ? -1 : 0)) as Vec3 } });
  }
  return list;
}

export interface Outcome {
  /** The largest movement, mm. */
  movement: number;
  grams: number;
  /** mm² printed over air. */
  overAir: number;
}

/** meets and misses hold for every movement within the uncertainty. unsure is when the limit lies inside it. */
export type Verdict = 'meets' | 'unsure' | 'misses' | 'none';

export interface Ranked {
  name: string;
  verdict: Verdict;
  /** 1 is the lightest that meets the goal. Those that weigh the same share a place. Null for the others. */
  place: number | null;
  outcome?: Outcome;
  /** Why there is no answer. */
  reason?: string;
}

/** Weights closer than this share are a tie: the plastic is itself only known to about 1% (docs/PLAN.md, F67). */
const sameWeight = 0.01;

export function judge({ movement }: Outcome, { most, within }: Goal): Verdict {
  if (movement * (1 + within) <= most) return 'meets';
  return movement * (1 - within) > most ? 'misses' : 'unsure';
}

/** Those that meet the goal by weight, then the doubtful and those that miss it by movement, then those without an answer. */
export function rank(tried: { name: string; outcome?: Outcome; reason?: string }[], goal: Goal): Ranked[] {
  const order: Verdict[] = ['meets', 'unsure', 'misses', 'none'];
  const rows = tried.map((item): Ranked => ({ ...item, verdict: item.outcome ? judge(item.outcome, goal) : 'none', place: null }));
  rows.sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict)
    || (a.verdict === 'meets' ? a.outcome!.grams - b.outcome!.grams : a.outcome && b.outcome ? a.outcome.movement - b.outcome.movement : 0));
  let lightest = 0, place = 0;
  rows.forEach((row, i) => {
    if (row.verdict !== 'meets') return;
    const { grams } = row.outcome!;
    if (!place || grams > lightest * (1 + sameWeight)) {
      lightest = grams;
      place = i + 1;
    }
    row.place = place;
  });
  return rows;
}
