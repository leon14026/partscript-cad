import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Play, Square, Weight, X } from 'lucide-react';
import type { ModelPreview, PartSurface, Vec3 } from '../engine/protocol.ts';
import { CadError } from '../engine/protocol.ts';
import { FeaClient } from '../fea/client.ts';
import { bandColors, bandedPlot, besideFace, highest, skinValues, type Quantity } from '../fea/contour.ts';
import { steadyWithin, type Limits } from '../fea/damage.ts';
import { layFlat } from '../fea/layers.ts';
import { autoMagnify, fixtureLines, forceLines, momentLines, movedPositions, probeSkin, ramp, skinColors, studyColors, type SkinHit } from '../fea/plot.ts';
import { checkStudy, facing, layOnBed, newPrint, newStudy, partProblem, studyJob, studyKey, studyProblem, suggestedCell, toggleFace, type FaceRef, type Hold, type Study } from '../fea/study.ts';
import { turnRange } from '../fea/twist.ts';
import type { FeaProgress, StudyResult } from '../fea/types.ts';
import type { Hit } from '../picking.ts';
import { candidates, type Outcome } from '../fea/compare.ts';
import { Compare, type Tried } from './Compare.tsx';
import { Damage } from './Damage.tsx';
import { NumberField, text } from './fields.tsx';
import { usePrint } from './PrintSetup.tsx';
import type { StudyView } from './viewer.ts';

/** The Analyse tool (docs/PLAN.md, Phase 18): the faces, the force and the material of a study, and what the solver found. */

const empty = newStudy();

/** What the colours can show. */
type Shown = 'movement' | Quantity;
const quantities: Record<'solid' | 'printed', [Quantity, string][]> = {
  solid: [['equivalent', 'Stress, von Mises'], ['tension', 'Strongest pull'], ['compression', 'Strongest pressure']],
  printed: [['equivalent', 'Stress, von Mises'], ['pull', 'Pull along layers'], ['press', 'Pressure'], ['open', 'Pull between layers'], ['slide', 'Slide between layers']],
};
const bands = bandColors.map((color, i) => `${color} ${(100 * i) / bandColors.length}% ${(100 * (i + 1)) / bandColors.length}%`).join(', ');
const length = (v: Vec3) => Math.hypot(...v);

export function statusText({ stage, iteration }: FeaProgress) {
  if (stage === 'mesh') return 'Filling the part with bricks…';
  if (stage === 'setup') return 'Setting up the solver…';
  if (stage === 'check') return 'Checking the answer…';
  return `Solving, step ${iteration}…`;
}

/** A row of x, y, z and their total. Under a two-thousandth of `of`, which is the total unless it is given, a number is the solver's rounding and reads 0. */
function Row({ title, value, of = length(value) }: { title: string; value: Vec3; of?: number }) {
  return <tr><th scope="row">{title}</th>{[...value, length(value)].map((v, k) => <td key={k}>{text(Math.abs(v) < 5e-4 * of ? 0 : v)}</td>)}</tr>;
}

interface Answer {
  key: string;
  cell: number;
  result: StudyResult;
}

interface AnalyseProps {
  open: boolean;
  model?: ModelPreview;
  /** The study of the project, as it was saved. */
  saved?: Study;
  /** The code changed since the build on screen. */
  stale: boolean;
  onStudy(study: Study | undefined): void;
  /** The fine surface of one part of the build on screen. */
  onSurface(part: number): Promise<PartSurface>;
}

export function useAnalyse({ open, model, saved, stale, onStudy, onSurface }: AnalyseProps) {
  const [client] = useState(() => new FeaClient());
  const [role, setRole] = useState<'held' | 'loaded' | 'bed'>('held');
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [previous, setPrevious] = useState<Answer | null>(null);
  const [plotOn, setPlotOn] = useState(true);
  /** Null enlarges the movement until it shows. */
  const [magnify, setMagnify] = useState<number | null>(null);
  const [wanted, setWanted] = useState<Shown>('movement');
  /** The stress at the top of the scale, MPa. Null takes the highest there is. */
  const [top, setTop] = useState<number | null>(null);
  const [probe, setProbe] = useState<SkinHit | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [compared, setCompared] = useState<{ key: string; cell: number; tried: Tried[] } | null>(null);
  /** Answers of earlier comparisons, by everything they depend on. */
  const solvedBefore = useRef(new Map<string, Outcome>());
  const stopped = useRef(false);

  // The faces are looked up again in every build. The saved study is not changed by that, so undoing an edit brings a lost face back.
  const checked = useMemo(() => (model ? checkStudy(saved ?? empty, model) : undefined), [model, saved]);
  const study = checked?.study ?? empty;
  const part = checked?.part ?? -1;
  const mesh = model && part >= 0 ? model.meshes[model.partMesh[part]] : undefined;
  const key = mesh ? studyKey(study) : '';
  const printing = !!study.print?.solve;
  const cell = study.cell ?? (mesh ? suggestedCell(mesh, printing) : null);
  const shown = answer && answer.key === key ? answer : null;
  const results = useRef<HTMLDivElement>(null);
  const live = useRef({ key });
  live.current = { key };

  // Whatever the answer depends on has changed: a solve that is under way is of no use.
  useEffect(() => {
    client.cancel('The part or the study changed while it was being solved, so there is no result.');
    setProbe(null);
    setError(null);
  }, [client, key]);
  useEffect(() => () => client.cancel(), [client]);

  async function solve() {
    if (part < 0 || cell === null || status !== null) return;
    const started = key;
    setError(null);
    setStatus('Reading the part…');
    try {
      const surface = await onSurface(part);
      if (live.current.key !== started) throw new CadError('The part or the study changed, so nothing was solved. Press Solve again.');
      const result = await client.solve(studyJob(study, surface, cell), (progress) => setStatus(statusText(progress)));
      if (live.current.key !== started) return;
      setPrevious(answer?.key === started && answer.cell !== cell ? answer : previous?.key === started && previous.cell !== cell ? previous : null);
      setAnswer({ key: started, cell, result });
      setProbe(null);
      setPlotOn(true);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'The analysis failed.');
    } finally {
      setStatus(null);
    }
  }

  /** One solve at a time. The study itself is not touched, so stopping half way leaves it as it was. */
  async function compare() {
    if (part < 0 || cell === null || status !== null || !study.print) return;
    const started = key, list = candidates(study.print), tried: Tried[] = [];
    stopped.current = false;
    setError(null);
    setStatus('Reading the part…');
    try {
      const surface = await onSurface(part);
      for (const [i, { name, print, excluded }] of list.entries()) {
        if (stopped.current || live.current.key !== started) break;
        const other = { ...study, print }, id = `${studyKey(other)} ${cell}`;
        let outcome = solvedBefore.current.get(id), reason = excluded;
        if (!outcome && !excluded) {
          const say = (words: string) => setStatus(`${i + 1} of ${list.length}, ${name}. ${words}`);
          say('Starting…');
          try {
            const result = await client.solve({ ...studyJob(other, surface, cell), skin: false }, (progress) => say(statusText(progress)));
            outcome = { movement: result.maxDisplacement, grams: result.massGrams, overAir: result.overAir ?? 0 };
            solvedBefore.current.set(id, outcome);
          } catch (problem) {
            if (stopped.current || live.current.key !== started) break;
            reason = problem instanceof Error ? problem.message : 'The analysis failed.';
          }
        }
        tried.push({ name, print, outcome, reason });
        setCompared({ key: started, cell, tried: [...tried] });
      }
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'The comparison failed.');
    } finally {
      setStatus(null);
    }
  }

  const skin = shown?.result.skin;
  const diagonal = mesh ? Math.hypot(...mesh.bounds.max.map((v, k) => v - mesh.bounds.min[k])) : 1;
  const auto = shown ? autoMagnify(diagonal, shown.result.maxDisplacement, length(shown.result.turns[0])) : 1;
  const scale = magnify ?? auto;
  const plotting = !!skin && plotOn;
  // The one part of a model needs no pick before its layers can be shown.
  const printed = part >= 0 ? part : model?.assembly.parts.length === 1 ? 0 : -1;
  const printMesh = model && printed >= 0 ? model.meshes[model.partMesh[printed]] : undefined;
  const print = usePrint({
    mesh: printMesh, part: printed, print: study.print, density: study.material.density, stale, picking: role === 'bed', covered: plotting,
    onPick: () => pickFor(role === 'bed' ? 'held' : 'bed'),
    onShow: () => {
      if (role === 'bed') setRole('held');
      setPlotOn(false);
    },
    onChange: (next) => onStudy({ ...study, print: next }),
    onSurface,
  });
  const quantity: Shown = quantities[printing ? 'printed' : 'solid'].some(([name]) => name === wanted) ? wanted : 'movement';
  const rotation = useMemo(() => (study.print ? layFlat(study.print.down, study.print.spin) : undefined), [study.print]);
  const values = useMemo(() => (skin && quantity !== 'movement' ? skinValues(skin, quantity, rotation) : undefined), [skin, quantity, rotation]);
  const peak = useMemo(() => (skin && values ? highest(skin, values) : undefined), [skin, values]);
  const plot = useMemo(() => {
    if (!skin || !shown) return undefined;
    const positions = movedPositions(skin, scale);
    return values ? bandedPlot(positions, values, top ?? peak!.value) : { positions, colors: skinColors(skin, shown.result.maxDisplacement) };
  }, [skin, shown, scale, values, top, peak]);

  const view = useMemo((): StudyView | undefined => {
    if (!open || !model || printed < 0) return undefined;
    const moved = plotting ? shown!.result.loadedFaces[0].map((v) => v * scale) as Vec3 : undefined;
    return {
      model, part: printed,
      faces: [...study.held.map(({ index }) => ({ index, color: studyColors.held })), ...study.loaded.map(({ index }) => ({ index, color: studyColors.loaded }))],
      lines: [
        { points: Float32Array.from(study.held.flatMap((face) => fixtureLines(face, diagonal / 18))), color: studyColors.held },
        { points: Float32Array.from(study.loaded.flatMap((face) => forceLines(face, study.force, diagonal / 6, moved)).concat(momentLines(study.loaded, study.moment ?? [0, 0, 0], diagonal / 8, moved))), color: studyColors.loaded },
        ...print.lines,
      ],
      plot: plotting ? plot : print.plot,
      // The point that was clicked, or else where the stress is highest.
      dot: !plotting ? undefined : probe ? probe.at.map((v, k) => v + scale * probe.movement[k]) as Vec3 : peak?.at.map((v, k) => v + scale * skin!.displacement[peak.corner * 3 + k]) as Vec3 | undefined,
    };
  }, [open, model, printed, print.plot, print.lines, study, plotting, shown, scale, plot, peak, skin, probe, diagonal]);

  function change(next: Partial<Study>) {
    setError(null);
    onStudy({ ...study, ...next });
  }

  function pickFor(next: 'held' | 'loaded' | 'bed') {
    setRole(next);
    setPlotOn(false);
    print.hide();
  }

  function onPick(hit: Hit | undefined) {
    if (!hit || !model) return;
    const next = role === 'bed' ? layOnBed(study, model, hit.part, hit.index) : toggleFace(study, model, hit.part, hit.index, role);
    if (typeof next === 'string') setError(next);
    else {
      setError(null);
      onStudy(next);
    }
  }

  function onSight(origin: Vec3, dir: Vec3) {
    if (skin && plotting) setProbe(probeSkin(skin, scale, origin, dir) ?? null);
  }

  const single = model?.assembly.parts.length === 1 ? partProblem(model.meshes[model.partMesh[0]]) : undefined;
  const todo = studyProblem(study);

  const faceList = (faces: FaceRef[], which: 'held' | 'loaded') => (
    <div className="analyse-faces">
      <button type="button" className="analyse-pick" aria-pressed={role === which && !view?.plot} onClick={() => pickFor(which)}>
        <i style={{ background: studyColors[which] }} aria-hidden="true"/>{which === 'held' ? 'Fixed faces' : 'Loaded faces'}
        <span>{role === which && !view?.plot ? 'click the part' : 'pick'}</span>
      </button>
      {faces.map((face, i) => (
        <div className="analyse-face" key={face.index}>
          <span>{facing(face)} <i>{text(face.area)} mm²</i></span>
          {which === 'held' && (
            <select aria-label={`How the ${facing(face)} face is held`} value={study.held[i].hold}
              onChange={(event) => change({ held: study.held.map((item, k) => (k === i ? { ...item, hold: event.target.value as Hold } : item)) })}>
              <option value="fixed">cannot move</option>
              {(!face.shape || study.held[i].hold === 'slides') && <option value="slides">can slide</option>}
            </select>
          )}
          <button type="button" className="analyse-remove" aria-label={`Remove the ${facing(face)} face`} onClick={() => change({ [which]: study[which].filter((item) => item !== face) })}><X size={12}/></button>
        </div>
      ))}
    </div>
  );

  const card = open && model ? (
    <section className="measure-card analyse-card" aria-label="Analyse">
      <header>
        <Weight size={14}/><strong>Analyse</strong>
        <button type="button" className="measure-clear" disabled={!saved} onClick={() => onStudy(study.print && (study.held.length || study.loaded.length) ? { ...newStudy(), print: study.print } : undefined)}><X size={12}/> Clear</button>
        {shown && <button type="button" className="analyse-summary" title="Go to the numbers" onClick={() => results.current?.scrollIntoView({ block: 'start' })}>
          Moves up to {text(shown.result.maxDisplacement)} mm <span>numbers</span>
        </button>}
      </header>
      <p className="measure-hint">{printing
        ? 'How far one printed part bends or twists under a load, with its walls, solid layers and infill. The stiffness numbers are not measured yet, so compare designs with it and do not trust the millimetres.'
        : 'How far one solid part bends or twists under a load. A print with infill moves more: choose “as printed” to see it.'}</p>
      {single ? <p className="measure-error" role="alert">{single}</p> : <>
        {checked!.lost.map((line) => <p className="measure-note" role="alert" key={line}>{line}</p>)}
        {faceList(study.held, 'held')}
        {faceList(study.loaded, 'loaded')}
        <fieldset className="analyse-row analyse-force">
          <legend>Total force, N, along the axes of the part</legend>
          {(['X', 'Y', 'Z'] as const).map((axis, k) => (
            <NumberField key={axis} label={axis} value={study.force[k]} onChange={(value) => change({ force: study.force.map((v, i) => (i === k ? value ?? 0 : v)) as Vec3 })}/>
          ))}
        </fieldset>
        <fieldset className="analyse-row analyse-moment">
          <legend>Moment, N·m, about the axes of the part</legend>
          {(['X', 'Y', 'Z'] as const).map((axis, k) => (
            <NumberField key={axis} label={axis} value={study.moment?.[k] ?? 0} onChange={(value) => {
              const moment = (study.moment ?? [0, 0, 0]).map((v, i) => (i === k ? value ?? 0 : v)) as Vec3;
              change({ moment: moment.some((v) => v !== 0) ? moment : undefined });
            }}/>
          ))}
        </fieldset>
        {study.moment && <p className="measure-hint">It turns the loaded faces about their common middle, the way the curved arrow goes. {length(study.force) > 0 ? 'The force acts as well. Set it to 0 for a moment alone.' : 'No force acts.'}</p>}
        <details className="analyse-more">
          <summary>Material and bricks <span>{text(study.material.young)} MPa · {cell === null ? '' : `${text(cell)} mm`}</span></summary>
          <NumberField label="Stiffness E" unit="MPa" min={0} value={study.material.young} onChange={(value) => value !== null && change({ material: { ...study.material, young: value } })}/>
          <NumberField label="Poisson's ratio" value={study.material.poisson} onChange={(value) => value !== null && value > -1 && value < 0.5 && change({ material: { ...study.material, poisson: value } })}/>
          <NumberField label="Density" unit="g/cm³" min={0} value={study.material.density} onChange={(value) => value !== null && change({ material: { ...study.material, density: value } })}/>
          <NumberField label="Brick size" unit="mm" min={0} value={study.cell} placeholder={cell === null ? 'auto' : text(cell)} onChange={(value) => change({ cell: value })}/>
          <p className="measure-hint">The starting numbers are round ones for solid PLA, not a measured filament. Smaller bricks are more accurate and slower.</p>
        </details>
        {print.section}
        <label className="analyse-as">Take the part as <select value={printing ? 'printed' : 'solid'} onChange={(event) => {
          const { solve: _, ...rest } = study.print ?? newPrint();
          change({ print: event.target.value === 'printed' ? { ...rest, solve: true } : rest });
        }}>
          <option value="solid">solid plastic</option>
          <option value="printed">as printed</option>
        </select></label>
        {status !== null
          ? <button type="button" className="analyse-solve" onClick={() => {
            stopped.current = true;
            client.cancel();
          }}><Square size={12}/> Cancel analysis</button>
          : <button type="button" className="analyse-solve" disabled={!!todo || part < 0 || stale} onClick={() => void solve()}><Play size={12}/> Solve</button>}
        <p className="measure-hint" role="status">{status ?? (stale ? 'The code changed. Run it, then solve.' : todo ?? '')}</p>
        {error && <p className="measure-error" role="alert">{error}</p>}
        {printing && <Compare tried={compared?.key === key && compared.cell === cell ? compared.tried : undefined} goal={study.goal} disabled={!!todo || part < 0 || stale || status !== null}
          onGoal={(goal) => change({ goal })} onRun={() => void compare()} onUse={(print) => change({ print })}/>}
        {shown && skin && <Results answer={shown} previous={previous?.key === key ? previous : null} study={study} plotOn={plotOn} onPlot={setPlotOn} auto={auto} magnify={magnify} onMagnify={setMagnify} probe={probe} anchor={results} onLimits={(limits) => change({ limits })}
          quantity={quantity} onQuantity={(next) => {
            setWanted(next);
            setTop(null);
          }} values={values} peak={peak} top={top} onTop={setTop}/>}
      </>}
    </section>
  ) : null;

  return { view, card, onPick, onSight };
}

/** What the limits of the plastic are given in: newtons, newton metres, or times the whole load when both act. */
function loadOf({ force, moment }: Study) {
  if (!moment) return { size: length(force), unit: 'N' };
  return length(force) > 0 ? { size: 1, unit: '× the load' } : { size: length(moment), unit: 'N·m' };
}

const degrees = (v: number) => (v * 180) / Math.PI;
/** Past this a real point goes round on a circle, and the solver moves it in a straight line. Degrees. */
const largestTurn = 10;

/** How far the loaded faces turn. `alone` is false when a force acts too. */
function Turned({ result, moment, alone }: { result: StudyResult; moment: Vec3; alone: boolean }) {
  const turn = result.turns[0].map(degrees) as Vec3, size = length(moment);
  const about = Math.abs(turn.reduce((sum, v, k) => sum + v * moment[k], 0) / size);
  const short = (v: number) => text(Number(v.toPrecision(3)));
  const [least, most] = turnRange(about, alone ? result.shearShare ?? 0 : 1);
  return <>
    <table className="analyse-turn">
      <thead><tr><th scope="col">Degrees</th><th scope="col">X</th><th scope="col">Y</th><th scope="col">Z</th><th scope="col">Total</th></tr></thead>
      <tbody><Row title="Turned" value={turn}/></tbody>
    </table>
    {result.shearShare !== undefined && most - least > 0.01 * about && <p className="measure-note">About the moment it turns <strong>{short(about)}°</strong>, and in a real print between {short(least)}° and {short(most)}°. How well a print resists twisting is not measured yet. This comes on top of the doubt about its stiffness.</p>}
    {length(turn) > largestTurn && <p className="measure-note">That is a large turn. The page is made for small ones, so take the angle as a rough one.</p>}
  </>;
}

interface ResultsProps {
  answer: Answer;
  previous: Answer | null;
  study: Study;
  plotOn: boolean;
  onPlot(on: boolean): void;
  auto: number;
  magnify: number | null;
  onMagnify(value: number | null): void;
  probe: SkinHit | null;
  anchor: RefObject<HTMLDivElement | null>;
  onLimits(limits: Limits): void;
  quantity: Shown;
  onQuantity(quantity: Shown): void;
  /** The stress at each corner of the skin, and the highest, when a stress is shown. */
  values?: Float32Array;
  peak?: { value: number; at: Vec3 };
  top: number | null;
  onTop(top: number | null): void;
}

function Results({ answer: { result, cell }, previous, study, plotOn, onPlot, auto, magnify, onMagnify, probe, anchor, onLimits, quantity, onQuantity, values, peak, top, onTop }: ResultsProps) {
  const choices = quantities[study.print?.solve ? 'printed' : 'solid'], title = choices.find(([name]) => name === quantity)?.[1];
  const before = previous?.result.skin;
  const peakBefore = useMemo(() => (before && quantity !== 'movement' ? highest(before, skinValues(before, quantity, study.print && layFlat(study.print.down, study.print.spin))).value : undefined), [before, quantity, study.print]);
  const beside = useMemo(() => !!peak && !!result.skin && besideFace(result.skin, peak.at, new Set([...study.held, ...study.loaded].map((face) => face.index)), 2 * Math.max(...result.grid.size)), [peak, result, study.held, study.loaded]);
  const highestStress = top ?? peak?.value ?? 0;
  const most = result.maxDisplacement;
  const change = previous && 100 * (most / previous.result.maxDisplacement - 1);
  // In a short window the results start below the edge of the card.
  useEffect(() => {
    // In braces: newer browsers return a promise here, which React would take for a clean-up.
    anchor.current?.scrollIntoView({ block: 'start' });
  }, [anchor, result]);
  const slack = result.supportGap > 0.05 * Math.min(...result.grid.size);
  return (
    <div className="analyse-results" ref={anchor}>
      <div className="analyse-toggles">
        <label><input type="checkbox" checked={plotOn} onChange={(event) => onPlot(event.currentTarget.checked)}/> Show on the part</label>
        <label>Drawn <select aria-label="How much larger the movement is drawn" value={magnify ?? 'auto'} disabled={!plotOn} onChange={(event) => onMagnify(event.target.value === 'auto' ? null : Number(event.target.value))}>
          <option value="0">unmoved</option>
          <option value="1">true size</option>
          {auto > 1 && <option value="auto">×{auto}</option>}
          {auto === 1 && <option value="auto">auto</option>}
        </select></label>
      </div>
      <label className="analyse-as">Colours show <select value={quantity} disabled={!plotOn} onChange={(event) => onQuantity(event.target.value as Shown)}>
        <option value="movement">Movement</option>
        {choices.map(([name, words]) => <option key={name} value={name}>{words}</option>)}
      </select></label>
      {plotOn && peak && <>
        <figure className="analyse-scale">
          <figcaption>{title}, MPa</figcaption>
          <div style={{ background: `linear-gradient(90deg, ${bands})` }}/>
          <p>{[0, 1, 2, 3].map((third) => <span key={third}>{text(Number(((highestStress * third) / 3).toPrecision(3)))}</span>)}</p>
        </figure>
        <NumberField label="Top of the scale" unit="MPa" min={0} value={top} placeholder={text(Number(peak.value.toPrecision(3)))} onChange={onTop}/>
        <p className="measure-hint">Highest <strong>{text(Number(peak.value.toPrecision(3)))} MPa</strong> at {peak.at.map((v) => text(Math.round(v * 10) / 10)).join(', ')} mm{probe ? '.' : ', where the dot is.'}{peakBefore !== undefined && ` With ${text(previous!.cell)} mm bricks it was ${text(Number(peakBefore.toPrecision(3)))}.`}</p>
        {result.thinShare > 0.02 && <p className="measure-note">Some walls have fewer than five bricks through their thickness. With one or two, the stress there can read half of what it is. Use a smaller brick size.</p>}
        {beside ? <p className="measure-note">That is beside a fixed or loaded face, where the number depends on how the part is held here and on the brick size. Give the scale a lower top to see the rest of the part.</p>
          : peakBefore !== undefined && Math.abs(peak.value - peakBefore) > steadyWithin * peak.value && <p className="measure-note">The highest stress still changes with the brick size. In a sharp inside corner it always will. Elsewhere, use smaller bricks.</p>}
        <p className="measure-hint">{study.print?.solve ? 'This is the stress in the walls and solid layers.' : 'This is the stress in solid plastic. Choose “as printed” for that in a print.'} At holes and edges it comes out too low with large bricks. It does not say whether the part breaks.</p>
      </>}
      {plotOn && !peak && <figure className="analyse-scale">
        <figcaption>Movement, mm</figcaption>
        <div style={{ background: `linear-gradient(90deg, ${ramp.join(', ')})` }}/>
        <p><span>0</span><span>{text(most / 2)}</span><span>{text(most)}</span></p>
      </figure>}
      <table>
        <thead><tr><th scope="col">mm</th><th scope="col">X</th><th scope="col">Y</th><th scope="col">Z</th><th scope="col">Total</th></tr></thead>
        <tbody>
          <Row title="Loaded" value={result.loadedFaces[0]} of={most}/>
          {probe && <Row title="Point" value={probe.movement}/>}
        </tbody>
      </table>
      {study.moment && <Turned result={result} moment={study.moment} alone={!(length(study.force) > 0)}/>}
      {plotOn && <p className="measure-hint">{probe ? `The point is at ${probe.at.map((v) => text(Math.round(v * 1000) / 1000)).join(', ')} mm.` : 'Click the part to read a point.'}{probe && values && <> The stress there is <strong>{text(Number(probe.weights.reduce((sum, w, q) => sum + w * values[probe.corner + q], 0).toPrecision(3)))} MPa</strong>.</>}</p>}
      <table>
        <thead><tr><th scope="col">N</th><th scope="col">X</th><th scope="col">Y</th><th scope="col">Z</th><th scope="col">Total</th></tr></thead>
        <tbody>
          <Row title="Force" value={result.applied}/>
          {result.reactions.map((reaction, i) => <Row key={i} title={`Held ${facing(study.held[i])}`} value={reaction} of={length(result.applied) + (1000 * length(study.moment ?? [0, 0, 0])) / Math.hypot(...result.grid.cells.map((n, k) => n * result.grid.size[k]))}/>)}
        </tbody>
      </table>
      <p className="measure-hint">Converged in {result.iterations} steps, and the loads balance within {(100 * Math.max(result.forceImbalance, result.momentImbalance)).toPrecision(1)}%. {result.activeCells.toLocaleString('en-US')} bricks of {text(cell)} mm, {(result.milliseconds.total / 1000).toFixed(1)} s. The part weighs {text(result.massGrams)} g.</p>
      {study.print?.solve && <p className="measure-note">Taken as printed, with stiffness numbers that are not measured. Compare designs with it.</p>}
      {result.stress && <Damage stress={result.stress} previous={previous?.result.stress} limits={study.limits} load={loadOf(study)} onLimits={onLimits}/>}
      {previous && <p className="measure-hint">With {text(previous.cell)} mm bricks it was {text(previous.result.maxDisplacement)} mm, {Math.abs(change!) < 0.05 ? 'the same' : `so this is ${text(Number(Math.abs(change!).toFixed(1)))}% ${change! > 0 ? 'more' : 'less'}`}.</p>}
      {result.thinShare > 0.02 && !(plotOn && peak) && <p className="measure-note">{Math.round(100 * result.thinShare)}% of the part has fewer than five bricks through its thickness. Thin walls then look stiffer than they are. Use a smaller brick size.</p>}
      {slack && <p className="measure-note">A fixed face is not in line with the bricks, so what is held lies up to {text(result.supportGap)} mm away from it. Smaller bricks bring it closer.</p>}
    </div>
  );
}
