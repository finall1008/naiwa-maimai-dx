import assert from 'node:assert/strict';
import { parseSimaiChart } from '../src/core/simaiParser';
import { buildVerifiedChoreography } from '../src/core/feedbackPlanner';
import { evaluateHandTarget } from '../src/core/choreographer';
import { CabinetHardwareSensors } from '../src/core/hardwareSensors';
import { MaimaiJudgeEngine } from '../src/core/judgeEngine';
import { handFrame, NaiwaBiomechanics, DEFAULT_PERTURBATION } from '../src/core/biomechanics';
import { panelLocalToWorld } from '../src/core/cabinetGeometry';
import { DEFAULT_MOTION_PROFILE } from '../src/songProfiles/xaleid_remaster';

const profile = { ...DEFAULT_MOTION_PROFILE, slideWindowOverrides: {} };
function planFor(pattern: string) {
  const chart = parseSimaiChart(`&title=motion\n&inote_2=(120){8},,,,${pattern},,,,,,,,,,,,E`, 2);
  const { plan, diagnostics } = buildVerifiedChoreography(chart, profile);
  assert.equal(diagnostics.problems.length, 0, pattern);
  assert.equal(diagnostics.bio.violationCount, 0, pattern);
  return [plan.left, plan.right];
}

for (const [pattern, left, right] of [
  ['1,12,1,12,1,12', '111111', '222'],
  ['4,34,4,34,4,34', '444444', '333'],
  ['1,2,1,2,1,2', '111', '222'],
  ['3,4,3,4,3,4', '444', '333'],
  ['1,1,2,2,3,3,4,4', '', '11223344'],
]) {
  assert.deepEqual(planFor(pattern).map(h => h.tasks.map(t => t.button + 1).join('')), [left, right], pattern);
}

// Independent stars, one beat apart, with a tap on the final destination.
// The first head is in a chord. The other hand taps the following heads.
for (const pattern of ['3<6[4:1]/8,6<1[4:1],1>4[4:1],4,7', '6>3[4:1]/1,3>8[4:1],8<5[4:1],5,2']) {
  const chart = parseSimaiChart(`&title=chain\n&inote_2=(178){4},,,${pattern},,,,,E`, 2);
  for (const pureInnerScreen of [false, true]) {
    const { plan, diagnostics } = buildVerifiedChoreography(chart, profile, { pureInnerScreen });
    assert.equal(diagnostics.problems.length, 0, pattern);
    assert.equal(diagnostics.bio.violationCount, 0, pattern);
    const links = diagnostics.slideConnections!;
    assert.equal(links.length, 2, pattern);
    assert.ok(links.every(link => link.continuous), pattern);
    const sliding = plan[links[0].previousHand!];
    const tapping = sliding === plan.left ? plan.right : plan.left;
    for (const head of chart.notes.filter(n => n.kind === 'star').slice(1)) {
      assert.ok(tapping.tasks.some(t => t.noteIds.includes(head.id)), pattern);
    }
    for (const link of links) {
      const before = sliding.tasks.find(t => t.noteIds.includes(link.previousId))!;
      const after = sliding.tasks.find(t => t.noteIds.includes(link.nextId))!;
      assert.ok(evaluateHandTarget(sliding, (before.endTime + after.startTime) / 2, profile).pressing);
    }
  }
}

// Two free hands follow two stars. One free hand follows a star through
// sparse off-hand taps. Neither should wait near the end of the path.
for (const [pattern, count] of [
  ['8-5[4:4]/1-4[4:4]', 2],
  ['1-5[4:4],,,7,,,6', 1],
  ['1w5[4:4]', 2],
  ['7-3[4:8]', 1],
  ['3v6[4:8]/6v3[4:8]', 2],
] as const) {
  let seen = 0;
  for (const hand of planFor(pattern)) {
    const task = hand.tasks.find(t => t.kind === 'slide' || t.technique === 'wifi_dual');
    if (!task) continue;
    seen++;
    assert.ok(Math.abs(task.startTime - 1.5) < 0.05, pattern);
    const sample = (u: number) => evaluateHandTarget(hand,
      task.startTime + u * (task.endTime - task.startTime), profile).pos;
    for (let i = 0; i < 20; i++) {
      const a = sample(i / 20), b = sample((i + 1) / 20);
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > 0.002, pattern);
    }
  }
  assert.equal(seen, count, pattern);
}

const contact = handFrame(panelLocalToWorld(0, 0, 0.020), -1);
const rest = handFrame(panelLocalToWorld(0, 0, 0.113), -1);
assert.equal(contact.lift, 0);
assert.equal(rest.lift, 1);
assert.ok(contact.wrist.y < rest.wrist.y);
assert.ok(contact.heading > 0);
assert.ok(handFrame(panelLocalToWorld(0, 0, 0.020), 1).heading < 0);
console.log('分手、连续滑星、双手交接和腕部姿态测试通过');

// The judge must see real rising edges on the correct lanes, including
// the last repeat while the other hand is already returning to rest.
function checkPhysicalSweep(pattern: string, owners: string[]) {
  const chart = parseSimaiChart(`&title=sweep\n&inote_2=(230){16},,,,${pattern},,,,,,,,E`, 2);
  const { plan, diagnostics } = buildVerifiedChoreography(chart, profile);
  assert.equal(diagnostics.problems.length, 0);
  const strokes = [plan.left, plan.right].flatMap(hand =>
    hand.tasks.map(task => ({ hand: hand.side, task }))).sort((a,b) => a.task.startTime - b.task.startTime);
  assert.deepEqual(strokes.map(s => s.hand), owners);
  const sensors = new CabinetHardwareSensors();
  const solver = new NaiwaBiomechanics();
  const judge = new MaimaiJudgeEngine(chart);
  const hit = new Set<number>();
  for (let i = 0; i <= chart.durationSec * 120; i++) {
    const t = i / 120;
    const pose = solver.solve(t, 1/120, evaluateHandTarget(plan.left, t, profile),
      evaluateHandTarget(plan.right, t, profile), DEFAULT_PERTURBATION,
      { combo: 0, recentBreak: 0, isLaughing: false });
    const hw = sensors.update(
      { palmWorld: pose.leftPalm, spreadRadius: pose.leftSpread, active: true },
      { palmWorld: pose.rightPalm, spreadRadius: pose.rightSpread, active: true });
    for (const event of judge.step(t, 1/120, hw)) {
      assert.equal(hw.buttonEdges[event.button], 'down', '每个音符都应由对应外键按下触发');
      hit.add(event.noteId);
    }
  }
  assert.equal(hit.size, chart.notes.length);
}
checkPhysicalSweep('4,3,2,1,8,7,6,5,8,7,6,5,8,7,6,5', ['right','left','right','left']);
checkPhysicalSweep('48,37,26,15', ['left','right']);

const branches = planFor('1V75[4:2]*V35[4:2]');
assert.equal(branches.flatMap(h => h.tasks).filter(t => t.kind === 'slide').length, 2);
const arcs = planFor('4>5[4:12]/5<4[4:12]');
for (let i = 180; i < 900; i++) {
  assert.ok(evaluateHandTarget(arcs[0], i/120, profile).pos.x < 0);
  assert.ok(evaluateHandTarget(arcs[1], i/120, profile).pos.x > 0);
}
console.log('连续扫键触发、同端点分支与镜像交接测试通过');

// Moderate/slow 16th sweeps (down to ~125ms/step) stay sweeps for >=4-key runs,
// while slow 3-key staircases remain normal alternating taps.
for (const bpm of [125, 176]) {
  const outer = parseSimaiChart(`&title=slow_outer_${bpm}\n&inote_5=(${bpm}){16},,,,1,2,3,4,5,6,7,8,,,,,,,,E`, 5);
  const outerRes = buildVerifiedChoreography(outer, profile, { includeAudits: false });
  assert.equal(outerRes.diagnostics.isSolved, true, `outer ${bpm}`);
  assert.ok((outerRes.diagnostics.techniqueCounts['button_sweep'] ?? 0) >= 1, `outer ${bpm} sweep`);

  const touch = parseSimaiChart(`&title=slow_touch_${bpm}\n&inote_5=(${bpm}){16},,,,A1,A2,A3,A4,A5,A6,A7,A8,,,,,,,,E`, 5);
  const touchRes = buildVerifiedChoreography(touch, profile, { includeAudits: false });
  assert.equal(touchRes.diagnostics.isSolved, true, `touch ${bpm}`);
  assert.ok((touchRes.diagnostics.techniqueCounts['touch_sweep'] ?? 0) >= 1, `touch ${bpm} sweep`);

  const dual = parseSimaiChart(`&title=slow_dual_${bpm}\n&inote_5=(${bpm}){16},,,,1/5,2/6,3/7,4/8,5/1,6/2,,,,,,,,E`, 5);
  const dualRes = buildVerifiedChoreography(dual, profile, { includeAudits: false });
  assert.equal(dualRes.diagnostics.isSolved, true, `dual ${bpm}`);
  assert.ok((dualRes.diagnostics.techniqueCounts['dual_button_sweep'] ?? 0) >= 1, `dual ${bpm} sweep`);
}
const slow3 = parseSimaiChart('&title=slow3\n&inote_5=(150){16},,,,1,2,3,,,,6,7,8,,,,,,,,E', 5);
const slow3Res = buildVerifiedChoreography(slow3, profile, { includeAudits: false });
assert.equal(slow3Res.diagnostics.isSolved, true, 'slow3');
assert.equal(slow3Res.diagnostics.techniqueCounts['button_sweep'] ?? 0, 0, 'slow3 stays tap');
console.log('中慢速外键/内屏/双扫识别与 3 键防误扫测试通过');
