import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Play, Square, Weight, X } from 'lucide-react';
import type { ModelPreview, PartSurface, Vec3 } from '../engine/protocol.ts';
import { CadError } from '../engine/protocol.ts';
import { FeaClient } from '../fea/client.ts';
import { autoMagnify, fixtureLines, forceLines, movedPositions, probeSkin, ramp, skinColors, studyColors, type SkinHit } from '../fea/plot.ts';
import { checkStudy, facing, newStudy, partProblem, studyJob, studyKey, studyProblem, suggestedCell, toggleFace, type FaceRef, type Hold, type Study } from '../fea/study.ts';
import type { FeaProgress, StudyResult } from '../fea/types.ts';
import type { Hit } from '../picking.ts';
import type { StudyView } from './viewer.ts';

/** The Analyse tool (docs/PLAN.md, Phase 18): the faces, the force and the material of a study, and what the solver found. */

const empty = newStudy();
const plain = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4, useGrouping: false });
const text = (value: number) => (Math.abs(value) < 1e-9 ? '0' : Math.abs(value) < 1e-4 ? value.toExponential(2) : plain.format(value));
const length = (v: Vec3) => Math.hypot(...v);

export function statusText({ stage, iteration }: FeaProgress) {
  if (stage === 'mesh') return 'Filling the part with bricks…';
  if (stage === 'setup') return 'Setting up the solver…';
  if (stage === 'check') return 'Checking the answer…';
  return `Solving, step ${iteration}…`;
}

/** A number box that keeps what is typed until it is a value it can take. */
function NumberField({ label, unit, value, placeholder, min, onChange }: { label: string; unit?: string; value: number | null; placeholder?: string; min?: number; onChange(value: number | null): void }) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <label className="analyse-number"><span>{label}</span>
      <input type="number" step="any" min={min} placeholder={placeholder} value={typed ?? value ?? ''}
        onChange={(event) => {
          setTyped(event.currentTarget.value);
          const next = event.currentTarget.valueAsNumber;
          if (Number.isFinite(next) && (min === undefined || next > min)) onChange(next);
          else if (event.currentTarget.value === '' && placeholder !== undefined) onChange(null);
        }}
        onBlur={() => setTyped(null)}/>
      {unit && <i>{unit}</i>}
    </label>
  );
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
  const [role, setRole] = useState<'held' | 'loaded'>('held');
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [previous, setPrevious] = useState<Answer | null>(null);
  const [plotOn, setPlotOn] = useState(true);
  /** Null enlarges the movement until it shows. */
  const [magnify, setMagnify] = useState<number | null>(null);
  const [probe, setProbe] = useState<SkinHit | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The faces are looked up again in every build. The saved study is not changed by that, so undoing an edit brings a lost face back.
  const checked = useMemo(() => (model ? checkStudy(saved ?? empty, model) : undefined), [model, saved]);
  const study = checked?.study ?? empty;
  const part = checked?.part ?? -1;
  const mesh = model && part >= 0 ? model.meshes[model.partMesh[part]] : undefined;
  const key = mesh ? studyKey(study) : '';
  const cell = study.cell ?? (mesh ? suggestedCell(mesh) : null);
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

  const skin = shown?.result.skin;
  const diagonal = mesh ? Math.hypot(...mesh.bounds.max.map((v, k) => v - mesh.bounds.min[k])) : 1;
  const auto = shown ? autoMagnify(diagonal, shown.result.maxDisplacement) : 1;
  const scale = magnify ?? auto;
  const plotting = !!skin && plotOn;
  const colors = useMemo(() => (skin && shown ? skinColors(skin, shown.result.maxDisplacement) : undefined), [skin, shown]);

  const view = useMemo((): StudyView | undefined => {
    if (!open || !model || part < 0) return undefined;
    const moved = plotting ? shown!.result.loadedFaces[0].map((v) => v * scale) as Vec3 : undefined;
    return {
      model, part,
      faces: [...study.held.map(({ index }) => ({ index, color: studyColors.held })), ...study.loaded.map(({ index }) => ({ index, color: studyColors.loaded }))],
      lines: [
        { points: Float32Array.from(study.held.flatMap((face) => fixtureLines(face, diagonal / 18))), color: studyColors.held },
        { points: Float32Array.from(study.loaded.flatMap((face) => forceLines(face, study.force, diagonal / 6, moved))), color: studyColors.loaded },
      ],
      plot: plotting ? { positions: movedPositions(skin!, scale), colors: colors! } : undefined,
      dot: plotting && probe ? probe.at.map((v, k) => v + scale * probe.movement[k]) as Vec3 : undefined,
    };
  }, [open, model, part, study, plotting, shown, scale, colors, skin, probe, diagonal]);

  function change(next: Partial<Study>) {
    setError(null);
    onStudy({ ...study, ...next });
  }

  function onPick(hit: Hit | undefined) {
    if (!hit || !model) return;
    const next = toggleFace(study, model, hit.part, hit.index, role);
    if (typeof next === 'string') setError(next);
    else {
      setError(null);
      onStudy(next);
    }
  }

  function onSight(origin: Vec3, dir: Vec3) {
    if (skin) setProbe(probeSkin(skin, scale, origin, dir) ?? null);
  }

  const single = model?.assembly.parts.length === 1 ? partProblem(model.meshes[model.partMesh[0]]) : undefined;
  const todo = studyProblem(study);
  const pickFor = (next: 'held' | 'loaded') => {
    setRole(next);
    setPlotOn(false);
  };

  const faceList = (faces: FaceRef[], which: 'held' | 'loaded') => (
    <div className="analyse-faces">
      <button type="button" className="analyse-pick" aria-pressed={role === which && !plotting} onClick={() => pickFor(which)}>
        <i style={{ background: studyColors[which] }} aria-hidden="true"/>{which === 'held' ? 'Fixed faces' : 'Loaded faces'}
        <span>{role === which && !plotting ? 'click the part' : 'pick'}</span>
      </button>
      {faces.map((face, i) => (
        <div className="analyse-face" key={face.index}>
          <span>{facing(face)} <i>{text(face.area)} mm²</i></span>
          {which === 'held' && (
            <select aria-label={`How the ${facing(face)} face is held`} value={study.held[i].hold}
              onChange={(event) => change({ held: study.held.map((item, k) => (k === i ? { ...item, hold: event.target.value as Hold } : item)) })}>
              <option value="fixed">cannot move</option>
              <option value="slides">can slide</option>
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
        <button type="button" className="measure-clear" disabled={!saved} onClick={() => onStudy(undefined)}><X size={12}/> Clear</button>
        {shown && <button type="button" className="analyse-summary" title="Go to the numbers" onClick={() => results.current?.scrollIntoView({ block: 'start' })}>
          Moves up to {text(shown.result.maxDisplacement)} mm <span>numbers</span>
        </button>}
      </header>
      <p className="measure-hint">How far one solid part bends under a force. It does not know about layers, walls or infill yet, so a print moves more.</p>
      {single ? <p className="measure-error" role="alert">{single}</p> : <>
        {checked!.lost.map((line) => <p className="measure-note" role="alert" key={line}>{line}</p>)}
        {faceList(study.held, 'held')}
        {faceList(study.loaded, 'loaded')}
        <fieldset className="analyse-row">
          <legend>Total force, N, along the axes of the part</legend>
          {(['X', 'Y', 'Z'] as const).map((axis, k) => (
            <NumberField key={axis} label={axis} value={study.force[k]} onChange={(value) => change({ force: study.force.map((v, i) => (i === k ? value ?? 0 : v)) as Vec3 })}/>
          ))}
        </fieldset>
        <details className="analyse-more">
          <summary>Material and bricks <span>{text(study.material.young)} MPa · {cell === null ? '' : `${text(cell)} mm`}</span></summary>
          <NumberField label="Stiffness E" unit="MPa" min={0} value={study.material.young} onChange={(value) => value !== null && change({ material: { ...study.material, young: value } })}/>
          <NumberField label="Poisson's ratio" value={study.material.poisson} onChange={(value) => value !== null && value > -1 && value < 0.5 && change({ material: { ...study.material, poisson: value } })}/>
          <NumberField label="Density" unit="g/cm³" min={0} value={study.material.density} onChange={(value) => value !== null && change({ material: { ...study.material, density: value } })}/>
          <NumberField label="Brick size" unit="mm" min={0} value={study.cell} placeholder={cell === null ? 'auto' : text(cell)} onChange={(value) => change({ cell: value })}/>
          <p className="measure-hint">The starting numbers are round ones for solid PLA, not a measured filament. Smaller bricks are more accurate and slower.</p>
        </details>
        {status !== null
          ? <button type="button" className="analyse-solve" onClick={() => client.cancel()}><Square size={12}/> Cancel analysis</button>
          : <button type="button" className="analyse-solve" disabled={!!todo || part < 0 || stale} onClick={() => void solve()}><Play size={12}/> Solve</button>}
        <p className="measure-hint" role="status">{status ?? (stale ? 'The code changed. Run it, then solve.' : todo ?? '')}</p>
        {error && <p className="measure-error" role="alert">{error}</p>}
        {shown && skin && <Results answer={shown} previous={previous?.key === key ? previous : null} study={study} plotOn={plotOn} onPlot={setPlotOn} auto={auto} magnify={magnify} onMagnify={setMagnify} probe={probe} top={results}/>}
      </>}
    </section>
  ) : null;

  return { view, card, onPick, onSight };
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
  top: RefObject<HTMLDivElement | null>;
}

function Results({ answer: { result, cell }, previous, study, plotOn, onPlot, auto, magnify, onMagnify, probe, top }: ResultsProps) {
  const most = result.maxDisplacement;
  const change = previous && 100 * (most / previous.result.maxDisplacement - 1);
  // In a short window the results start below the edge of the card.
  useEffect(() => {
    // In braces: newer browsers return a promise here, which React would take for a clean-up.
    top.current?.scrollIntoView({ block: 'start' });
  }, [top, result]);
  const slack = result.supportGap > 0.05 * Math.min(...result.grid.size);
  return (
    <div className="analyse-results" ref={top}>
      <div className="analyse-toggles">
        <label><input type="checkbox" checked={plotOn} onChange={(event) => onPlot(event.currentTarget.checked)}/> Show on the part</label>
        <label>Drawn <select aria-label="How much larger the movement is drawn" value={magnify ?? 'auto'} disabled={!plotOn} onChange={(event) => onMagnify(event.target.value === 'auto' ? null : Number(event.target.value))}>
          <option value="0">unmoved</option>
          <option value="1">true size</option>
          {auto > 1 && <option value="auto">×{auto}</option>}
          {auto === 1 && <option value="auto">auto</option>}
        </select></label>
      </div>
      {plotOn && <figure className="analyse-scale">
        <figcaption>Movement, mm</figcaption>
        <div style={{ background: `linear-gradient(90deg, ${ramp.join(', ')})` }}/>
        <p><span>0</span><span>{text(most / 2)}</span><span>{text(most)}</span></p>
      </figure>}
      <table>
        <thead><tr><th scope="col">mm</th><th scope="col">X</th><th scope="col">Y</th><th scope="col">Z</th><th scope="col">Total</th></tr></thead>
        <tbody>
          <Row title="Loaded" value={result.loadedFaces[0]}/>
          {probe && <Row title="Point" value={probe.movement}/>}
        </tbody>
      </table>
      {plotOn && <p className="measure-hint">{probe ? `The point is at ${probe.at.map((v) => text(Math.round(v * 1000) / 1000)).join(', ')} mm.` : 'Click the part to read a point.'}</p>}
      <table>
        <thead><tr><th scope="col">N</th><th scope="col">X</th><th scope="col">Y</th><th scope="col">Z</th><th scope="col">Total</th></tr></thead>
        <tbody>
          <Row title="Force" value={result.applied}/>
          {result.reactions.map((reaction, i) => <Row key={i} title={`Held ${facing(study.held[i])}`} value={reaction} of={length(result.applied)}/>)}
        </tbody>
      </table>
      <p className="measure-hint">Converged in {result.iterations} steps, and the forces balance within {(100 * result.forceImbalance).toPrecision(1)}%. {result.activeCells.toLocaleString('en-US')} bricks of {text(cell)} mm, {(result.milliseconds.total / 1000).toFixed(1)} s. The part weighs {text(result.massGrams)} g.</p>
      {previous && <p className="measure-hint">With {text(previous.cell)} mm bricks it was {text(previous.result.maxDisplacement)} mm, {Math.abs(change!) < 0.05 ? 'the same' : `so this is ${text(Number(Math.abs(change!).toFixed(1)))}% ${change! > 0 ? 'more' : 'less'}`}.</p>}
      {result.thinShare > 0.02 && <p className="measure-note">{Math.round(100 * result.thinShare)}% of the part has fewer than five bricks through its thickness. Thin walls then look stiffer than they are. Use a smaller brick size.</p>}
      {slack && <p className="measure-note">A fixed face is not in line with the bricks, so what is held lies up to {text(result.supportGap)} mm away from it. Smaller bricks bring it closer.</p>}
    </div>
  );
}
