import { useEffect, useState } from 'react';
import { Copy, Play, Square } from 'lucide-react';
import type { PartSurface } from '../engine/protocol.ts';
import { FeaClient } from '../fea/client.ts';
import { benchmarkMaterial, benchmarks, endFaces, type Benchmark } from '../fea/fixtures.ts';
import type { FeaProgress, StudyJob, StudyResult } from '../fea/types.ts';

/** What "Run all" solves: the plan's block at three sizes, and the slender parts with four bricks and more through the thickness. */
const suite: [Benchmark, number][] = [
  ['bar', 2.5], ['beam', 2.5], ['beam', 1], ['plate-pull', 2], ['plate-pull', 1], ['plate-bend', 2], ['plate-bend', 1], ['plate-bend', 0.5],
];

interface Row {
  title: string;
  cell: number;
  result: StudyResult;
  moved: number;
  reference?: number;
}

const difference = ({ moved, reference }: Row) => (reference === undefined ? '' : `${(100 * (moved / reference - 1)).toFixed(2)}%`);
const cellsOf = (row: Row) => [
  row.title, `${row.cell}`, row.result.activeCells.toLocaleString('en-US'), row.result.freedoms.toLocaleString('en-US'), `${row.result.iterations}`,
  row.moved.toPrecision(5), difference(row), (row.result.allocatedBytes / 1024 / 1024).toFixed(0), (row.result.milliseconds.total / 1000).toFixed(1),
];
const headings = ['Study', 'Brick, mm', 'Bricks', 'Unknowns', 'Steps', 'Moved, mm', 'Off by', 'MB', 'Seconds'];

function statusText({ stage, iteration, residual }: FeaProgress) {
  if (stage === 'mesh') return 'Filling the part with bricks';
  if (stage === 'setup') return 'Setting up the solver';
  if (stage === 'check') return 'Checking the answer';
  return `Solving, step ${iteration}, ${residual?.toExponential(1)} left`;
}

/** The solver benchmark of docs/PLAN.md, Phase 17. A development tool: it shows only with ?fea in the address. */
export default function FeaBench({ snapshot }: { snapshot(): Promise<PartSurface> }) {
  const [client] = useState(() => new FeaClient());
  const [which, setWhich] = useState<Benchmark | 'part'>('plate-bend');
  const [cell, setCell] = useState(1);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState('Numbers here are for checking the solver. They are not a strength check of a print.');
  const [rows, setRows] = useState<Row[]>([]);

  useEffect(() => () => client.cancel(), [client]);

  async function solve(list: [Benchmark | 'part', number][]) {
    setRunning(true);
    setRows([]);
    try {
      for (const [name, size] of list) {
        let job: Omit<StudyJob, 'cell'>, title: string, axis: number, reference: number | undefined;
        if (name === 'part') {
          const surface = await snapshot();
          const { low, high } = endFaces(surface);
          title = `${surface.name}, 10 N down`;
          axis = 2;
          job = { surface, material: benchmarkMaterial, supports: [{ faces: low, axes: [true, true, true] }], loads: [{ faces: high, force: [0, 0, -10] }] };
        } else ({ job, title, axis, reference } = benchmarks[name]);
        const result = await client.solve({ ...job, cell: size }, (progress) => setStatus(`${title}: ${statusText(progress)}`));
        setRows((before) => [...before, { title, cell: size, result, moved: result.loadedFaces[0][axis], reference }]);
      }
      setStatus('Done.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'The analysis failed.');
    } finally {
      setRunning(false);
    }
  }

  function copy() {
    const lines = [headings, headings.map(() => '---'), ...rows.map(cellsOf)].map((line) => `| ${line.join(' | ')} |`);
    const memory = (navigator as { deviceMemory?: number }).deviceMemory;
    void navigator.clipboard.writeText(`${lines.join('\n')}\n\n${navigator.userAgent}, ${navigator.hardwareConcurrency} threads${memory ? `, ${memory} GB or more` : ''}\n`)
      .then(() => setStatus('Copied.'), () => setStatus('The browser did not allow copying. Select the table instead.'));
  }

  return (
    <aside className="fea-bench" aria-label="Solver benchmark">
      <h2>Solver benchmark (development)</h2>
      <div className="fea-controls">
        <label>Study <select value={which} disabled={running} onChange={(event) => setWhich(event.target.value as Benchmark | 'part')}>
          {Object.entries(benchmarks).map(([name, { title }]) => <option key={name} value={name}>{title}</option>)}
          <option value="part">The part on screen: lowest x fixed, 10 N down at the highest x</option>
        </select></label>
        <label>Brick, mm <input type="number" min={0.1} step={0.1} value={cell} disabled={running} onChange={(event) => setCell(Number(event.target.value))}/></label>
        {running
          ? <button className="button button-run" type="button" onClick={() => client.cancel()}><Square size={14}/><span>Cancel analysis</span></button>
          : <>
            <button className="button button-run" type="button" onClick={() => void solve([[which, cell]])}><Play size={14}/><span>Solve</span></button>
            <button className="button button-quiet" type="button" onClick={() => void solve(suite)}>Run all</button>
            <button className="button button-quiet" type="button" disabled={!rows.length} onClick={copy}><Copy size={14}/><span>Copy table</span></button>
          </>}
      </div>
      <p role="status">{status}</p>
      {rows.length > 0 && <table>
        <thead><tr>{headings.map((heading) => <th key={heading}>{heading}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>{cellsOf(row).map((value, k) => <td key={k}>{value}</td>)}</tr>)}</tbody>
      </table>}
    </aside>
  );
}
