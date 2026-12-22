import { useEffect, useMemo, useRef, useState } from 'react';
import { Layers } from 'lucide-react';
import { CadError, type PartMesh, type PartSurface } from '../engine/protocol.ts';
import { layFlat, type PrintedLayers, type PrintProfile } from '../fea/layers.ts';
import type { LayersJob, LayersReply } from '../fea/layers.worker.ts';
import { bedLines, layerColors, layerPicture } from '../fea/plot.ts';
import { geometryOf, guessedCore, newPrint, type PrintSetup } from '../fea/study.ts';
import { NumberField, text } from './fields.tsx';

/** How the part is printed (docs/PLAN.md, Phase 19): which side lies on the bed, the profile, and what fills each layer. */

const bedColor = '#8fa2b1';

interface PrintProps {
  /** The part and the study, or undefined when no part can be told apart. */
  mesh?: PartMesh;
  part: number;
  print?: PrintSetup;
  density: number;
  stale: boolean;
  /** The next click on the part picks the side for the bed. */
  picking: boolean;
  /** Another picture is on the part. */
  covered: boolean;
  onPick(): void;
  onShow(): void;
  onChange(print: PrintSetup): void;
  onSurface(part: number): Promise<PartSurface>;
}

export function usePrint({ mesh, part, print: saved, density, stale, picking, covered, onPick, onShow, onChange, onSurface }: PrintProps) {
  const print = useMemo(() => saved ?? newPrint(), [saved]);
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<{ key: string; layers: PrintedLayers } | null>(null);
  const [at, setAt] = useState(0);
  /** Picking a face takes the layers off the part. */
  const [visible, setVisible] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const worker = useRef<Worker | undefined>(undefined);

  const { profile } = print;
  const key = mesh ? JSON.stringify([geometryOf(mesh), print.down, print.spin, profile]) : '';
  const live = useRef(key);
  live.current = key;
  const layers = answer?.key === key ? answer.layers : undefined;
  const rotation = useMemo(() => layFlat(print.down, print.spin), [print.down, print.spin]);

  // Another part, side or profile: a slicing that is under way is of no use.
  useEffect(() => {
    setError(null);
    return () => {
      worker.current?.terminate();
      worker.current = undefined;
      setWorking(false);
    };
  }, [key]);

  async function slice() {
    const started = key;
    setError(null);
    setWorking(true);
    setVisible(true);
    onShow();
    try {
      const { positions, indices, faceOf } = await onSurface(part);
      if (live.current !== started) return;
      const made = worker.current = new Worker(new URL('../fea/layers.worker.ts', import.meta.url), { type: 'module' });
      const reply = await new Promise<LayersReply>((resolve) => {
        made.onmessage = ({ data }: MessageEvent<LayersReply>) => resolve(data);
        made.onerror = () => resolve({ message: 'Working out the layers stopped unexpectedly. The part itself is not affected.' });
        made.postMessage({ surface: { positions, indices, faceOf }, rotation, profile } satisfies LayersJob);
      });
      made.terminate();
      if (live.current !== started) return;
      if ('message' in reply) throw new CadError(reply.message);
      setAnswer({ key: started, layers: reply.result });
      setAt(Math.floor(reply.result.layers / 2));
    } catch (problem) {
      if (live.current === started) setError(problem instanceof Error ? problem.message : 'The layers could not be worked out.');
    } finally {
      if (live.current === started) setWorking(false);
    }
  }

  const shown = open && visible && !picking && !covered ? layers : undefined;
  const index = Math.min(at, (layers?.layers ?? 1) - 1);
  const plot = useMemo(() => (shown && mesh ? layerPicture(mesh, shown, rotation, index) : undefined), [shown, mesh, rotation, index]);
  const lines = useMemo(() => (open && mesh ? [{ points: Float32Array.from(bedLines(mesh.positions, rotation)), color: bedColor }] : []), [open, mesh, rotation]);

  const set = (next: Partial<PrintProfile>) => onChange({ ...print, profile: { ...profile, ...next } });
  const count = (label: string, name: 'walls' | 'top' | 'bottom') => (
    <NumberField label={label} value={profile[name]} min={-1} onChange={(value) => value !== null && Number.isInteger(value) && set({ [name]: value })}/>
  );

  const section = (
    <details className="analyse-more analyse-print" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Print and layers <span>{profile.walls} walls · {text(100 * profile.infill)}%</span></summary>
      <button type="button" className="analyse-pick" aria-pressed={picking} onClick={onPick}>
        <i style={{ background: bedColor }} aria-hidden="true"/>Side on the bed<span>{picking ? 'click the part' : 'pick'}</span>
      </button>
      <NumberField label="Turn on the bed" unit="°" value={print.spin} onChange={(value) => value !== null && Math.abs(value) <= 360 && onChange({ ...print, spin: value })}/>
      <NumberField label="Layer height" unit="mm" min={0} value={profile.layer} onChange={(value) => value !== null && set({ layer: value })}/>
      <NumberField label="Outer line" unit="mm" min={0} value={profile.outer} onChange={(value) => value !== null && set({ outer: value })}/>
      <NumberField label="Other lines" unit="mm" min={0} value={profile.line} onChange={(value) => value !== null && set({ line: value })}/>
      {count('Walls', 'walls')}
      {count('Solid layers on top', 'top')}
      {count('Solid layers below', 'bottom')}
      <NumberField label="Infill" unit="%" min={-1} value={Number((100 * profile.infill).toPrecision(6))} onChange={(value) => value !== null && value >= 0 && value <= 100 && set({ infill: value / 100 })}/>
      <NumberField label="Infill stiffness" unit="%" min={0} value={print.core ? Number((100 * print.core).toPrecision(4)) : null} placeholder={text(Number((100 * guessedCore(print)).toPrecision(3)))}
        onChange={(value) => (value === null || value <= 100) && onChange({ ...print, core: value === null ? null : value / 100 })}/>
      <p className="measure-hint">Infill stiffness is that of the infill with its air, against solid plastic. Left empty it is a published figure for gyroid, not a measurement of yours.</p>
      <p className="measure-hint">The starting numbers are the standard 0.20 mm profile of the Creality Ender-3 V3 KE. {print.solve ? 'Solve uses these.' : 'Solve uses them when the part is taken as printed.'}</p>
      <button type="button" className="analyse-solve" disabled={working || !mesh || stale} onClick={() => void slice()}><Layers size={12}/> {working ? 'Working out the layers…' : 'Show layers'}</button>
      {!mesh && <p className="measure-hint">Pick the side that lies on the bed first.</p>}
      {error && <p className="measure-error" role="alert">{error}</p>}
      {layers && (
        <div className="analyse-layers">
          <label>Layer {index + 1} of {layers.layers}<i>{text(Number(((index + 1) * layers.layer).toFixed(3)))} mm high</i>
            <input type="range" min={1} max={layers.layers} value={index + 1} aria-label="Layer shown" onChange={(event) => {
              onShow();
              setVisible(true);
              setAt(event.currentTarget.valueAsNumber - 1);
            }}/>
          </label>
          {print.down[2] > -0.99 && <p className="measure-hint">Turn the view to look from where the arrow points, or the layer is out of sight.</p>}
          <table>
            <thead><tr><th scope="col">Part of the print</th><th scope="col">mm³</th></tr></thead>
            <tbody>
              {([['wall', 'Walls'], ['skin', 'Solid layers'], ['core', 'Infill, with its air']] as const).map(([name, title]) => (
                <tr key={name}><th scope="row"><i style={{ background: layerColors[name] }} aria-hidden="true"/>{title}</th><td>{Math.round(layers.volume[name])}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="measure-hint">About <strong>{text(Number((layers.plastic * density / 1000).toFixed(2)))} g</strong> of plastic at {text(density)} g/cm³, without supports, skirt or purge.</p>
          {layers.narrow > 0.1 && <p className="measure-note">Some walls are too thin for {profile.walls} lines on each side. A slicer changes the line width there, or leaves a gap.</p>}
          {layers.unsupported > 1 && <p className="measure-note">{Math.round(layers.unsupported)} mm² are printed over air. That needs supports, or a short bridge. They are not counted here.</p>}
        </div>
      )}
    </details>
  );
  return { plot, lines, section, hide: () => setVisible(false) };
}
