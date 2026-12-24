import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  computeSha256Hex,
  parseAuthoredPlan,
  peekAuthoredChoreographyMeta,
  resolveLocalChoreography,
  sha256HexSync,
  type AuthoredChoreographyFile,
} from '../src/core/authoredPlan';
import { DEFAULT_PERTURBATION, NaiwaBiomechanics } from '../src/core/biomechanics';
import { buttonNormPos, sensorNormPos } from '../src/core/cabinetGeometry';
import { evaluateHandTarget, type ChoreographyPlan, type PlannedTask } from '../src/core/choreographer';
import { CabinetHardwareSensors } from '../src/core/hardwareSensors';
import { MaimaiJudgeEngine } from '../src/core/judgeEngine';
import { parseSimaiChart } from '../src/core/simaiParser';
import type { ParsedChart } from '../src/core/types';
import type { SongMotionProfile } from '../src/songProfiles/xaleid_remaster';

const SAMPLE_MAIDATA = [
  '&title=Authored Test Chart',
  '&artist=Unit Test',
  '&wholebpm=120',
  '&first=0.5',
  '&lv_5=13',
  '&inote_5=',
  '(120){4}',
  '1,', // t=0.5s: tap btn 0
  '2h[4:1],', // t=1.0s..1.5s: hold btn 1
  'C,', // t=1.5s: touch C0
  '1-5[4:1],', // t=2.0s: star btn 0 + straight slide 0->4 (wait=2.5s, end=3.0s)
  ',', // t=2.5s
  ',', // t=3.0s
  '1w5[4:1],', // t=3.5s: star btn 0 + wifi 0->4 (wait=4.0s, end=4.5s)
  ',', // t=4.0s
  ',', // t=4.5s
  '8-4-6[4:2],', // t=5.0s: star btn 7 + 2-segment chain slide 7->3->5 (wait=5.5s, end=6.5s)
  ',', // t=5.5s
  ',', // t=6.0s
  ',', // t=6.5s
  'E',
].join('\n');

function makeProfile(chart: ParsedChart): SongMotionProfile {
  return {
    songId: 'unit_test_authored',
    title: chart.title,
    artist: chart.artist,
    difficulty: chart.difficulty,
    level: chart.level,
    chartUrl: 'maidata.txt',
    audioUrl: '',
    jacketUrl: '',
    audioOffsetSec: chart.audioOffsetSec,
    hoverZ: 0.036,
    fastHoverZ: 0.016,
    pressDepth: 0.0045,
    touchSkinZ: 0.0025,
    tapDwellSec: 0.013,
    handOverrides: {},
    timingOverrides: {},
    slideWindowOverrides: {},
  };
}

function buildValidAuthoredFile(
  chart: ParsedChart,
  chartSha256: string,
  opts?: { singleHandWifi?: boolean; missFirstTap?: boolean }
): AuthoredChoreographyFile {
  const tapNote = chart.notes.find((n) => n.kind === 'tap')!;
  const holdNote = chart.notes.find((n) => n.kind === 'hold')!;
  const touchNote = chart.notes.find((n) => n.kind === 'touch')!;
  const stars = chart.notes.filter((n) => n.kind === 'star');
  const slides = chart.notes.filter((n) => n.kind === 'slide');

  assert.equal(stars.length, 3, 'Expected 3 separated star heads');
  assert.equal(slides.length, 3, 'Expected 3 slide bodies (straight, wifi, chain)');

  const straightSlide = slides[0];
  const wifiSlide = slides[1];
  const chainSlide = slides[2];

  assert.ok(wifiSlide.wifiBranches && wifiSlide.wifiBranches.length === 3, 'Expected Wi-Fi branches');
  assert.equal(chainSlide.slideSegments?.length, 2, 'Expected 2-segment chain slide');

  const btnPos = (b: number) => buttonNormPos(b);
  const sPos = (id: string) => sensorNormPos(id);

  // Deliberately author tap #1 (button 0, right side) on LEFT hand to prove authored hand assignment
  // is preserved verbatim and never overridden by auto hand-splitting.
  const tap1Time = opts?.missFirstTap ? tapNote.time + 0.35 : tapNote.time;
  const tap1Task: PlannedTask = {
    id: 'auth_tap_1',
    kind: 'button_tap',
    technique: 'button_tap',
    handShape: 'four_finger',
    noteIds: [tapNote.id],
    startTime: tap1Time - 0.006,
    endTime: tap1Time + 0.014,
    nominalTime: tapNote.time,
    minStartTime: tap1Time - 0.006,
    maxStartTime: tap1Time - 0.006,
    minDuration: 0.02,
    button: tapNote.button,
    start2D: btnPos(tapNote.button),
    mid2D: btnPos(tapNote.button),
    end2D: btnPos(tapNote.button),
    startSkinZ: -0.0045,
    endSkinZ: -0.0045,
    spreadRadius: 0.042,
    forcedHand: 'left',
    priority: 5,
  };

  const holdTask: PlannedTask = {
    id: 'auth_hold_1',
    kind: 'button_hold',
    technique: 'button_hold',
    handShape: 'four_finger',
    noteIds: [holdNote.id],
    startTime: holdNote.time - 0.004,
    endTime: holdNote.time + holdNote.duration + 0.01,
    nominalTime: holdNote.time,
    minStartTime: holdNote.time - 0.004,
    maxStartTime: holdNote.time - 0.004,
    minDuration: holdNote.duration,
    button: holdNote.button,
    start2D: btnPos(holdNote.button),
    mid2D: btnPos(holdNote.button),
    end2D: btnPos(holdNote.button),
    startSkinZ: -0.0045,
    endSkinZ: -0.0045,
    spreadRadius: 0.042,
    forcedHand: 'right',
    priority: 6,
  };

  const touchTask: PlannedTask = {
    id: 'auth_touch_c0',
    kind: 'touch_tap',
    technique: 'touch_tap',
    handShape: 'palm',
    noteIds: [touchNote.id],
    startTime: touchNote.time - 0.006,
    endTime: touchNote.time + 0.024,
    nominalTime: touchNote.time,
    minStartTime: touchNote.time - 0.006,
    maxStartTime: touchNote.time - 0.006,
    minDuration: 0.03,
    button: 0,
    start2D: sPos('C0'),
    mid2D: sPos('C0'),
    end2D: sPos('C0'),
    startSkinZ: 0.0025,
    endSkinZ: 0.0025,
    spreadRadius: 0.052,
    forcedHand: 'left',
    priority: 5,
  };

  const star1Task: PlannedTask = {
    id: 'auth_star_1',
    kind: 'button_tap',
    technique: 'button_tap',
    handShape: 'four_finger',
    noteIds: [stars[0].id],
    startTime: stars[0].time - 0.006,
    endTime: stars[0].time + 0.014,
    nominalTime: stars[0].time,
    minStartTime: stars[0].time - 0.006,
    maxStartTime: stars[0].time - 0.006,
    minDuration: 0.02,
    button: stars[0].button,
    start2D: btnPos(stars[0].button),
    mid2D: btnPos(stars[0].button),
    end2D: btnPos(stars[0].button),
    startSkinZ: -0.0045,
    endSkinZ: -0.0045,
    spreadRadius: 0.042,
    forcedHand: 'right',
    priority: 5,
  };

  const straightSeg = straightSlide.slideSegments![0];
  const straightSlideTask: PlannedTask = {
    id: 'auth_slide_straight',
    kind: 'slide',
    technique: 'slide',
    handShape: 'palm',
    noteIds: [straightSlide.id],
    startTime: straightSlide.slideWaitTime!,
    endTime: straightSlide.slideEndTime!,
    nominalTime: straightSlide.slideEndTime!,
    minStartTime: straightSlide.slideWaitTime!,
    maxStartTime: straightSlide.slideWaitTime!,
    minDuration: straightSlide.slideEndTime! - straightSlide.slideWaitTime!,
    button: straightSlide.button,
    start2D: straightSeg.path2D[0],
    mid2D: straightSeg.path2D[Math.floor(straightSeg.path2D.length / 2)],
    end2D: straightSeg.path2D[straightSeg.path2D.length - 1],
    startSkinZ: 0.0025,
    endSkinZ: 0.0025,
    spreadRadius: 0.056,
    slideTiming: [
      {
        startTime: straightSeg.startTime,
        endTime: straightSeg.endTime,
        path2D: straightSeg.path2D,
      },
    ],
    slideRawWait: straightSlide.slideWaitTime!,
    slideRawEnd: straightSlide.slideEndTime!,
    forcedHand: 'right',
    priority: 5,
  };

  const star2Task: PlannedTask = {
    id: 'auth_star_wifi',
    kind: 'inner_tap',
    technique: 'inner_layer',
    handShape: 'fingertip',
    noteIds: [stars[1].id],
    startTime: stars[1].time - 0.006,
    endTime: stars[1].time + 0.016,
    nominalTime: stars[1].time,
    minStartTime: stars[1].time - 0.006,
    maxStartTime: stars[1].time - 0.006,
    minDuration: 0.022,
    button: stars[1].button,
    start2D: sPos(`A${stars[1].button}`),
    mid2D: sPos(`A${stars[1].button}`),
    end2D: sPos(`A${stars[1].button}`),
    startSkinZ: 0.0025,
    endSkinZ: 0.0025,
    spreadRadius: 0.044,
    forcedHand: 'right',
    priority: 5,
  };

  const wStart = wifiSlide.slideWaitTime!;
  const wEnd = wifiSlide.slideEndTime! + 0.015;
  const pA0 = sPos('A0');
  const pB0 = sPos('B0');
  const pC0 = sPos('C0');
  const pB3 = sPos('B3');
  const pB4 = sPos('B4');
  const pB5 = sPos('B5');
  const pA3 = sPos('A3');
  const pA4 = sPos('A4');
  const pA5 = sPos('A5');

  const wifiLeftTask: PlannedTask = {
    id: 'auth_wifi_L',
    kind: 'sweep_arc',
    technique: 'wifi_dual',
    handShape: 'wide_palm',
    noteIds: [wifiSlide.id],
    startTime: wStart,
    endTime: wEnd,
    nominalTime: wifiSlide.slideEndTime!,
    minStartTime: wStart,
    maxStartTime: wStart,
    minDuration: wEnd - wStart,
    button: wifiSlide.button,
    start2D: pA0,
    mid2D: pC0,
    end2D: pA5,
    startSkinZ: 0.0025,
    endSkinZ: 0.0025,
    spreadRadius: 0.072,
    path2D: [pA0, pB0, pC0, pB5, pA5],
    pathTimes: [
      wStart,
      wStart + (wEnd - wStart) * 0.25,
      wStart + (wEnd - wStart) * 0.5,
      wStart + (wEnd - wStart) * 0.78,
      wEnd,
    ],
    forcedHand: 'left',
    priority: 8,
  };

  const wifiRightTask: PlannedTask = {
    id: 'auth_wifi_R',
    kind: 'sweep_arc',
    technique: 'wifi_dual',
    handShape: 'wide_palm',
    noteIds: [wifiSlide.id],
    startTime: wStart,
    endTime: wEnd,
    nominalTime: wifiSlide.slideEndTime!,
    minStartTime: wStart,
    maxStartTime: wStart,
    minDuration: wEnd - wStart,
    button: wifiSlide.button,
    start2D: pA0,
    mid2D: pB4,
    end2D: pA3,
    startSkinZ: 0.0025,
    endSkinZ: 0.0025,
    spreadRadius: 0.072,
    path2D: [pA0, pB0, pC0, pB4, pA4, pB3, pA3],
    pathTimes: [
      wStart,
      wStart + (wEnd - wStart) * 0.16,
      wStart + (wEnd - wStart) * 0.34,
      wStart + (wEnd - wStart) * 0.52,
      wStart + (wEnd - wStart) * 0.68,
      wStart + (wEnd - wStart) * 0.84,
      wEnd,
    ],
    forcedHand: 'right',
    priority: 8,
  };

  const wifiSingleTask: PlannedTask = {
    id: 'auth_wifi_1h',
    kind: 'sweep_arc',
    technique: 'wifi_umbrella',
    handShape: 'palm',
    noteIds: [wifiSlide.id],
    startTime: wStart,
    endTime: wEnd + 0.04,
    nominalTime: wifiSlide.slideEndTime!,
    minStartTime: wStart,
    maxStartTime: wStart,
    minDuration: wEnd - wStart + 0.04,
    button: wifiSlide.button,
    start2D: pA0,
    mid2D: pC0,
    end2D: pA3,
    startSkinZ: 0.0025,
    endSkinZ: 0.0025,
    spreadRadius: 0.072,
    path2D: [pA0, pB0, pC0, pB5, pA5, pA4, pA3],
    forcedHand: 'right',
    priority: 7,
  };

  const star3Task: PlannedTask = {
    id: 'auth_star_chain',
    kind: 'button_tap',
    technique: 'button_tap',
    handShape: 'four_finger',
    noteIds: [stars[2].id],
    startTime: stars[2].time - 0.006,
    endTime: stars[2].time + 0.014,
    nominalTime: stars[2].time,
    minStartTime: stars[2].time - 0.006,
    maxStartTime: stars[2].time - 0.006,
    minDuration: 0.02,
    button: stars[2].button,
    start2D: btnPos(stars[2].button),
    mid2D: btnPos(stars[2].button),
    end2D: btnPos(stars[2].button),
    startSkinZ: -0.0045,
    endSkinZ: -0.0045,
    spreadRadius: 0.042,
    forcedHand: 'left',
    priority: 5,
  };

  const seg0 = chainSlide.slideSegments![0];
  const seg1 = chainSlide.slideSegments![1];
  const chainSlideTask: PlannedTask = {
    id: 'auth_slide_chain',
    kind: 'slide',
    technique: 'slide',
    handShape: 'palm',
    noteIds: [chainSlide.id],
    startTime: seg0.startTime,
    endTime: seg1.endTime,
    nominalTime: seg1.endTime,
    minStartTime: seg0.startTime,
    maxStartTime: seg0.startTime,
    minDuration: seg1.endTime - seg0.startTime,
    button: chainSlide.button,
    start2D: seg0.path2D[0],
    mid2D: seg0.path2D[seg0.path2D.length - 1],
    end2D: seg1.path2D[seg1.path2D.length - 1],
    startSkinZ: 0.0025,
    endSkinZ: 0.0025,
    spreadRadius: 0.056,
    slideTiming: [
      { startTime: seg0.startTime, endTime: seg0.endTime, path2D: seg0.path2D },
      { startTime: seg1.startTime, endTime: seg1.endTime, path2D: seg1.path2D, safeHoldU: 0.85 },
    ],
    slideRawWait: chainSlide.slideWaitTime!,
    slideRawEnd: chainSlide.slideEndTime!,
    forcedHand: 'left',
    priority: 5,
  };

  const left: PlannedTask[] = opts?.singleHandWifi
    ? [tap1Task, touchTask, star3Task, chainSlideTask]
    : [tap1Task, touchTask, wifiLeftTask, star3Task, chainSlideTask];

  const right: PlannedTask[] = opts?.singleHandWifi
    ? [holdTask, star1Task, straightSlideTask, star2Task, wifiSingleTask]
    : [holdTask, star1Task, straightSlideTask, star2Task, wifiRightTask];

  return {
    version: 1,
    chartSha256,
    difficulty: chart.difficulty,
    notes: chart.notes.length,
    left,
    right,
  };
}

function runPhysicsPlayback(
  chart: ParsedChart,
  plan: ChoreographyPlan,
  profile: SongMotionProfile,
  opts?: { pauseAtSec?: number; seekToSec?: number; playbackRate?: number }
) {
  const sensors = new CabinetHardwareSensors();
  const judge = new MaimaiJudgeEngine(chart);
  const bio = new NaiwaBiomechanics();
  const fixedDt = 1 / 120;
  const totalSteps = Math.ceil((chart.durationSec + 0.5) / fixedDt);

  const stepAt = (stepIdx: number) => {
    const now = stepIdx * fixedDt;
    const tL = evaluateHandTarget(plan.left, now, profile);
    const tR = evaluateHandTarget(plan.right, now, profile);
    const pose = bio.solve(now, fixedDt, tL, tR, DEFAULT_PERTURBATION, {
      combo: judge.getScore().combo,
      recentBreak: 0,
      isLaughing: false,
    });
    const hw = sensors.update(
      { palmWorld: pose.leftPalm, spreadRadius: pose.leftSpread, active: true },
      { palmWorld: pose.rightPalm, spreadRadius: pose.rightSpread, active: true }
    );
    judge.step(now, fixedDt, hw);
  };

  if (opts?.seekToSec !== undefined) {
    // Simulate playing halfway, then seeking via reset + fast-forward from t=0 to seekToSec, then resuming
    for (let i = 0; i <= Math.floor(1.5 / fixedDt); i++) {
      stepAt(i);
    }
    sensors.reset();
    judge.reset();
    bio.reset();
    const seekSteps = Math.floor(opts.seekToSec / fixedDt);
    for (let i = 0; i <= seekSteps; i++) {
      stepAt(i);
    }
    for (let i = seekSteps + 1; i <= totalSteps; i++) {
      stepAt(i);
    }
  } else if (opts?.playbackRate !== undefined) {
    // Simulate variable playback rate advancing targetTime in outer frames while physics ticks at fixedDt
    const rate = opts.playbackRate;
    const frameDt = 1 / 60;
    let simTime = 0;
    let stepIdx = 0;
    stepAt(0);
    while (stepIdx < totalSteps) {
      const targetTime = Math.min(totalSteps * fixedDt, simTime + frameDt * rate);
      while ((stepIdx + 1) * fixedDt <= targetTime + 1e-12 && stepIdx < totalSteps) {
        stepIdx++;
        stepAt(stepIdx);
      }
      simTime = targetTime;
    }
  } else if (opts?.pauseAtSec !== undefined) {
    const pauseStep = Math.floor(opts.pauseAtSec / fixedDt);
    for (let i = 0; i <= pauseStep; i++) {
      stepAt(i);
    }
    // Paused (no steps advance), then resumed
    for (let i = pauseStep + 1; i <= totalSteps; i++) {
      stepAt(i);
    }
  } else {
    for (let i = 0; i <= totalSteps; i++) {
      stepAt(i);
    }
  }

  return {
    score: judge.getScore(),
    bio: bio.getMetrics(),
  };
}

async function testSha256Compatibility(): Promise<void> {
  const vectors: Uint8Array[] = [
    new Uint8Array([]),
    new TextEncoder().encode('abc'),
    new TextEncoder().encode('奶蛙打舞萌 DX 2026 — choreography.json'),
    // Raw UTF-8 BOM + chart content to verify raw byte hashing
    new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(SAMPLE_MAIDATA)]),
  ];

  for (const bytes of vectors) {
    const expected = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(sha256HexSync(bytes), expected, 'sha256HexSync must match node:crypto');
    assert.equal(await computeSha256Hex(bytes), expected, 'computeSha256Hex must match node:crypto');
  }

  // Simulate non-localhost HTTP browser environment where crypto.subtle is unavailable
  const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', {
      value: {},
      configurable: true,
      writable: true,
    });
    const sampleBytes = new TextEncoder().encode(SAMPLE_MAIDATA);
    const expected = crypto.createHash('sha256').update(sampleBytes).digest('hex');
    const fallbackHex = await computeSha256Hex(sampleBytes);
    assert.equal(fallbackHex, expected, 'computeSha256Hex must fall back cleanly when subtle is absent');
  } finally {
    if (origCryptoDesc) {
      Object.defineProperty(globalThis, 'crypto', origCryptoDesc);
    }
  }
}

async function main(): Promise<void> {
  await testSha256Compatibility();
  console.log('[PASS] SHA-256 raw-bytes & SubtleCrypto fallback');

  const rawChartBytes = new TextEncoder().encode(SAMPLE_MAIDATA);
  const chartSha256 = await computeSha256Hex(rawChartBytes);
  const chart = parseSimaiChart(SAMPLE_MAIDATA, 5);
  const profile = makeProfile(chart);

  // 1. Valid authored plan (Wi-Fi dual-hand + separated stars + straight & chain slides)
  const authoredObj = buildValidAuthoredFile(chart, chartSha256);
  const authoredRaw = JSON.stringify(authoredObj);

  const peek = peekAuthoredChoreographyMeta(authoredRaw);
  assert.equal(peek?.chartSha256, chartSha256);
  assert.equal(peek?.difficulty, 'MASTER');

  const parsedPlan = parseAuthoredPlan(authoredRaw, chart, chartSha256);
  assert.equal(parsedPlan.left.side, 'left');
  assert.equal(parsedPlan.right.side, 'right');
  assert.equal(parsedPlan.left.tasks.length, authoredObj.left.length);
  assert.equal(parsedPlan.right.tasks.length, authoredObj.right.length);
  assert.equal(parsedPlan.left.tasks[0].id, 'auth_tap_1');
  assert.equal(parsedPlan.left.tasks[0].startTime, authoredObj.left[0].startTime);
  assert.equal(parsedPlan.stats.totalTasks, authoredObj.left.length + authoredObj.right.length);
  assert.equal(parsedPlan.stats.leftTasks, authoredObj.left.length);
  assert.equal(parsedPlan.stats.rightTasks, authoredObj.right.length);
  assert.equal(parsedPlan.stats.innerLayerTaps, 1);
  assert.ok(parsedPlan.stats.maxPlannedSpeed > 0);
  console.log('[PASS] parseAuthoredPlan valid dual-hand Wi-Fi, separated star/slide & stats rebuild');

  // 2. Valid single-hand Wi-Fi plan
  const singleWifiObj = buildValidAuthoredFile(chart, chartSha256, { singleHandWifi: true });
  const singleWifiPlan = parseAuthoredPlan(JSON.stringify(singleWifiObj), chart, chartSha256);
  assert.equal(singleWifiPlan.left.tasks.length, singleWifiObj.left.length);
  assert.equal(singleWifiPlan.right.tasks.length, singleWifiObj.right.length);
  console.log('[PASS] parseAuthoredPlan valid single-hand Wi-Fi');

  // 3. Resolved playback path: authored mode skips auto/repair & preserves deliberate miss verbatim
  const missTapAuthored = buildValidAuthoredFile(chart, chartSha256, { missFirstTap: true });
  const resolvedMiss = resolveLocalChoreography(chart, profile, {
    chartSha256,
    authoredChoreographyRaw: JSON.stringify(missTapAuthored),
    includeAudits: false,
  });
  assert.equal(resolvedMiss.mode, 'authored');
  assert.equal(resolvedMiss.plan.left.tasks[0].id, 'auth_tap_1');
  assert.equal(resolvedMiss.plan.left.tasks[0].startTime, missTapAuthored.left[0].startTime);
  assert.equal(resolvedMiss.diagnostics.repair.roundsRun, 0, 'Must never run auto repair on authored plan');
  assert.ok(
    resolvedMiss.diagnostics.problems.length >= 1,
    'Read-only evaluatePlan must faithfully report deliberate authored miss instead of repairing it'
  );
  console.log('[PASS] resolveLocalChoreography authored mode skips auto planner/repair and runs read-only diagnostics');

  // 4. Resolved fallback path: omitted or null authoredChoreographyRaw stays/returns to auto mode
  const resolvedAutoOmitted = resolveLocalChoreography(chart, profile, {
    includeAudits: false,
  });
  assert.equal(resolvedAutoOmitted.mode, 'auto');
  assert.equal(resolvedAutoOmitted.diagnostics.score.counts.miss, 0);

  const resolvedAutoCleared = resolveLocalChoreography(chart, profile, {
    chartSha256,
    authoredChoreographyRaw: null,
    includeAudits: false,
  });
  assert.equal(resolvedAutoCleared.mode, 'auto');
  assert.notEqual(
    resolvedAutoCleared.plan.left.tasks[0]?.id,
    'auth_tap_1',
    'Clearing authored file must return to automatic choreography'
  );
  console.log('[PASS] resolveLocalChoreography auto mode default & revert after removal');

  // 5. Real physics playback: normal vs pause/resume vs seek vs replay vs 0.5x playbackRate
  const resolvedGood = resolveLocalChoreography(chart, profile, {
    chartSha256,
    authoredChoreographyRaw: authoredRaw,
    includeAudits: true,
  });
  assert.equal(resolvedGood.mode, 'authored');
  assert.equal(resolvedGood.diagnostics.score.judgedCount, chart.notes.length);
  assert.equal(resolvedGood.diagnostics.score.counts.miss, 0, 'All authored notes including Wi-Fi/slides must judge cleanly');
  assert.ok(resolvedGood.diagnostics.playability, 'Read-only playability audit should attach');
  assert.ok(resolvedGood.diagnostics.visual, 'Read-only visual audit should attach');

  const normalRun = runPhysicsPlayback(chart, resolvedGood.plan, profile);
  const pausedRun = runPhysicsPlayback(chart, resolvedGood.plan, profile, { pauseAtSec: 2.8 });
  const seekedRun = runPhysicsPlayback(chart, resolvedGood.plan, profile, { seekToSec: 3.2 });
  const slowRateRun = runPhysicsPlayback(chart, resolvedGood.plan, profile, { playbackRate: 0.5 });
  const replayRun = runPhysicsPlayback(chart, resolvedGood.plan, profile);

  assert.equal(normalRun.score.judgedCount, chart.notes.length);
  assert.equal(normalRun.score.counts.miss, 0);
  for (const [label, run] of [
    ['pause/resume', pausedRun],
    ['seek', seekedRun],
    ['0.5x rate', slowRateRun],
    ['replay', replayRun],
  ] as const) {
    assert.deepEqual(
      run.score,
      normalRun.score,
      `${label} must produce identical physics judgement snapshot`
    );
  }
  console.log('[PASS] Real physics playback parity across normal, pause, seek, 0.5x rate, and replay');

  // 6. Explicit error rejection cases (never silently downgrade)
  const expectParseError = (label: string, mutator: (draft: AuthoredChoreographyFile) => unknown, pattern: RegExp) => {
    const draft = JSON.parse(authoredRaw) as AuthoredChoreographyFile;
    const mutated = mutator(draft);
    const payload = typeof mutated === 'string' ? mutated : JSON.stringify(mutated ?? draft);
    assert.throws(
      () => parseAuthoredPlan(payload, chart, chartSha256),
      pattern,
      `Expected error for case: ${label}`
    );
  };

  expectParseError('invalid JSON', () => '{bad json', /解析失败/);
  expectParseError('wrong version', (d) => ({ ...d, version: 2 }), /version/);
  expectParseError('wrong sha256', (d) => ({ ...d, chartSha256: '0'.repeat(64) }), /哈希不匹配/);
  expectParseError('uppercase sha256', (d) => ({ ...d, chartSha256: chartSha256.toUpperCase() }), /64 位小写/);
  expectParseError('wrong difficulty', (d) => ({ ...d, difficulty: 'Re:MASTER' }), /难度不匹配/);
  expectParseError('wrong notes count', (d) => ({ ...d, notes: chart.notes.length + 1 }), /音符数不匹配/);

  expectParseError('missing tap note', (d) => {
    d.left.shift();
  }, /缺失音符任务/);

  expectParseError('missing separated star head', (d) => {
    d.right = d.right.filter((t) => t.id !== 'auth_star_1');
  }, /缺失音符任务/);

  expectParseError('missing slide body', (d) => {
    d.right = d.right.filter((t) => t.id !== 'auth_slide_straight');
  }, /缺失音符任务/);

  expectParseError('missing wifi slide', (d) => {
    d.left = d.left.filter((t) => t.id !== 'auth_wifi_L');
    d.right = d.right.filter((t) => t.id !== 'auth_wifi_R');
  }, /缺失音符任务/);

  expectParseError('unknown noteId', (d) => {
    d.left[0].noteIds.push(9999);
  }, /不存在的音符 ID/);

  expectParseError('duplicate non-Wi-Fi tap across hands', (d) => {
    const dup = structuredClone(d.left[0]);
    dup.id = 'dup_tap_right';
    dup.forcedHand = 'right';
    d.right.unshift(dup);
  }, /非法重复音符绑定/);

  expectParseError('duplicate non-Wi-Fi slide across hands', (d) => {
    const dup = structuredClone(d.right.find((t) => t.id === 'auth_slide_straight')!);
    dup.id = 'dup_slide_left';
    dup.forcedHand = 'left';
    // Place between touch (1.524s) and wifi (4.0s) so no overlap occurs
    d.left.splice(2, 0, dup);
  }, /非法重复音符绑定/);

  expectParseError('duplicate Wi-Fi on same hand', (d) => {
    const wifiR = d.right.find((t) => t.id === 'auth_wifi_R')!;
    const dup = structuredClone(wifiR);
    dup.id = 'auth_wifi_R_dup';
    dup.startTime = wifiR.endTime + 0.05;
    dup.endTime = dup.startTime + 0.2;
    dup.pathTimes = dup.path2D!.map((_, idx) => dup.startTime + idx * 0.02);
    d.right.push(dup);
  }, /Wi-Fi 音符.*同手重复绑定/);

  expectParseError('same-hand overlap', (d) => {
    d.left[1].startTime = d.left[0].endTime - 0.005;
  }, /同手重叠/);

  expectParseError('same-hand out-of-order (must not auto-sort)', (d) => {
    const [first, second] = [d.left[0], d.left[1]];
    d.left[0] = second;
    d.left[1] = first;
  }, /未按时间顺序排列/);

  expectParseError('invalid time range end <= start', (d) => {
    d.left[0].endTime = d.left[0].startTime;
  }, /时间区间非法/);

  expectParseError('sweep_arc missing path2D', (d) => {
    const wifiL = d.left.find((t) => t.id === 'auth_wifi_L')!;
    delete wifiL.path2D;
    delete wifiL.pathTimes;
  }, /sweep_arc.*path2D/);

  expectParseError('non-monotonic pathTimes', (d) => {
    const wifiL = d.left.find((t) => t.id === 'auth_wifi_L')!;
    wifiL.pathTimes![2] = wifiL.pathTimes![1] - 0.05;
  }, /pathTimes 非单调递增/);

  expectParseError('slide missing slideTiming', (d) => {
    const sl = d.right.find((t) => t.id === 'auth_slide_straight')!;
    delete sl.slideTiming;
  }, /slide.*slideTiming/);

  expectParseError('slide segment regression', (d) => {
    const ch = d.left.find((t) => t.id === 'auth_slide_chain')!;
    ch.slideTiming![1].startTime = ch.slideTiming![0].endTime - 0.05;
  }, /早于前一段结束时间/);

  expectParseError('slide note bound to button_tap', (d) => {
    const sl = d.right.find((t) => t.id === 'auth_slide_straight')!;
    sl.kind = 'button_tap';
    delete sl.slideTiming;
  }, /非滑动任务类型/);

  expectParseError('star head mixed into slide task', (d) => {
    const starNoteId = d.right.find((t) => t.id === 'auth_star_1')!.noteIds[0];
    d.right = d.right.filter((t) => t.id !== 'auth_star_1');
    const sl = d.right.find((t) => t.id === 'auth_slide_straight')!;
    sl.noteIds.push(starNoteId);
  }, /非滑星音符/);

  expectParseError('forcedHand conflicts with timeline side', (d) => {
    d.left[0].forcedHand = 'right';
  }, /forcedHand.*冲突/);

  // Ensure resolveLocalChoreography NEVER silently falls back to auto on invalid authored input
  assert.throws(
    () =>
      resolveLocalChoreography(chart, profile, {
        chartSha256,
        authoredChoreographyRaw: JSON.stringify({ ...authoredObj, difficulty: 'EXPERT' }),
        includeAudits: false,
      }),
    /难度不匹配/
  );
  assert.throws(
    () =>
      resolveLocalChoreography(chart, profile, {
        authoredChoreographyRaw: authoredRaw,
        includeAudits: false,
      }),
    /SHA-256/
  );
  console.log('[PASS] All 25 explicit validation & no-silent-downgrade error cases');
  console.log('ALL AUTHORED PLAN TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
