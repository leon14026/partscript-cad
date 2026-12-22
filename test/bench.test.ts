import assert from 'node:assert/strict';
import test from 'node:test';
import type { CadError } from '../src/engine/protocol.ts';
import { bendingStiffness, damageInterval, type BendTest } from '../src/fea/bench.ts';

const near = (value: number, expected: number, part: number) => assert.ok(Math.abs(value - expected) <= part * expected, `${value}, expected ${expected}`);
const weights = [0, 500, 1000, 1500, 2000, 1500, 1000, 500, 0];
/** 20 x 8 mm on 180 mm: I = 853.3 mm⁴. With E = 2000 MPa, 1 kg = 9.81 N moves it 9.81 x 180³ / (48 x 2000 x 853.3) = 0.6984 mm. */
const beam = (young: number, read = (v: number) => v): BendTest => ({
  span: 180, width: 20, height: 8, resolution: 0.01,
  steps: weights.map((grams) => ({ grams, reading: read(3 + ((grams / 1000) * 9.81 * 180 ** 3) / (48 * young * (20 * 8 ** 3) / 12)) })),
});

test('a known stiffness comes back from its weights and readings', () => {
  const exact = bendingStiffness(beam(2000));
  near(beam(2000).steps[2].reading - 3, 0.6984, 1e-3);
  near(exact.slope, 14.047, 1e-3);
  near(exact.young, 2000, 1e-9);
  assert.ok(exact.worst < 1e-9);
  // Read to 0.01 mm.
  const rounded = bendingStiffness(beam(2000, (v) => Math.round(v * 100) / 100));
  near(rounded.young, 2000, 0.01);
  assert.ok(rounded.uncertainty > 0 && rounded.uncertainty < 0.01 && rounded.worst <= 0.01, JSON.stringify(rounded));
});

test('a test that cannot tell is refused', () => {
  const refuse = (change: Partial<BendTest>, message: RegExp) => assert.throws(() => bendingStiffness({ ...beam(2000), ...change }), (error: CadError) => message.test(error.message));
  // 1.4 mm of travel is under twenty steps of 0.1 mm.
  refuse({ resolution: 0.1 }, /twenty steps/);
  refuse({ steps: beam(2000).steps.slice(0, 3) }, /four different weights/);
  refuse({ steps: beam(2000).steps.map(({ grams, reading }) => ({ grams, reading: -reading })) }, /sign/);
  refuse({ span: 0 }, /above zero/);
});

test('the first damage lies between the last load that left nothing and the first that did', () => {
  const steps = [500, 1000, 1500, 2000].map((grams) => ({ grams, unloaded: 3.01, seen: '' }));
  const test = (change: (typeof steps)[number][]) => damageInterval({ first: 3, repeat: 0.02, steps: change });
  // Nothing seen up to 2 kg = 19.62 N, and no more is said than that.
  assert.deepEqual([test(steps).affected, test(steps).sign], [null, null]);
  near(test(steps).intact, 19.62, 1e-9);
  // 0.09 mm out of place is more than three times 0.02.
  const set = test([...steps.slice(0, 3), { grams: 2000, unloaded: 3.09, seen: '' }]);
  near(set.intact, 14.715, 1e-9);
  near(set.affected!, 19.62, 1e-9);
  assert.match(set.sign!, /0\.09 mm/);
  assert.deepEqual(test([{ grams: 500, unloaded: 3, seen: 'layers opened' }]), { intact: 0, affected: 4.905, sign: 'layers opened' });
  assert.throws(() => test([steps[1], steps[0]]), (error: CadError) => /heavier/.test(error.message));
  assert.throws(() => damageInterval({ first: 3, repeat: 0, steps }), (error: CadError) => /how far those readings differ/.test(error.message));
});
