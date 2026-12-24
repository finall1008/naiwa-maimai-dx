import fs from 'node:fs';
import path from 'node:path';
import { parseMa2Chart } from '../src/core/ma2Parser';
import { inspectSimaiMaidata, parseSimaiChart } from '../src/core/simaiParser';
import { CabinetHardwareSensors } from '../src/core/hardwareSensors';
import { MaimaiJudgeEngine } from '../src/core/judgeEngine';
import { DEFAULT_PERTURBATION, NaiwaBiomechanics } from '../src/core/biomechanics';
import { evaluateHandTarget, type ChoreographyPlan } from '../src/core/choreographer';
import { buildVerifiedChoreography } from '../src/core/feedbackPlanner';
import {
  SONG_CATALOG,
  findSongByKey,
  type SongCatalogEntry,
  type SongDifficultyName,
} from '../src/songProfiles/catalog';
import type { SongMotionProfile } from '../src/songProfiles/xaleid_remaster';
import {
  TECHNIQUE_LABELS,
  type AuditSeverity,
  type ParsedChart,
  type PerturbationConfig,
  type PlanDiagnostics,
  type TechniqueTag,
} from '../src/core/types';

interface BaselineEntry {
  key: string;
  title: string;
  difficulty: string;
  achievement: number;
  dxScore: number;
  problems: number;
  miss: number;
  isSolved: boolean;
  leftDistanceM: number;
  rightDistanceM: number;
  totalDistanceM: number;
  crossoverDurationSec: number;
  minForearmAxisMm: number;
  violations: number;
  playabilityScore?: number;
  visualScore?: number;
}

interface AuditTarget {
  key: string;
  title: string;
  artist: string;
  difficulty: string;
  constant: string;
  level: string;
  refBvid: string;
  source: 'builtin' | 'simai' | 'ma2';
  sourcePath: string;
  chart: ParsedChart;
  profile: SongMotionProfile;
}

function makeDefaultProfile(meta: {
  songId: string;
  title: string;
  artist: string;
  difficulty: string;
  level: string;
  chartUrl: string;
  audioOffsetSec: number;
}): SongMotionProfile {
  return {
    songId: meta.songId,
    title: meta.title,
    artist: meta.artist,
    difficulty: meta.difficulty,
    level: meta.level,
    chartUrl: meta.chartUrl,
    audioUrl: '',
    jacketUrl: '',
    audioOffsetSec: meta.audioOffsetSec,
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

function loadCatalogTarget(entry: SongCatalogEntry): AuditTarget {
  const fullPath =
    entry.inlineChartText !== undefined
      ? entry.chartUrl
      : path.resolve(process.cwd(), 'public', entry.chartUrl.replace(/^\//, ''));
  const raw =
    entry.inlineChartText !== undefined
      ? entry.inlineChartText
      : fs.readFileSync(fullPath, 'utf-8');
  const chart =
    entry.chartFormat === 'ma2'
      ? parseMa2Chart(raw, {
          title: entry.title,
          artist: entry.artist,
          difficulty: entry.difficulty,
          level: entry.level,
          audioOffsetSec: entry.audioOffsetSec,
        })
      : parseSimaiChart(raw, entry.diffIndex, {
          title: entry.title,
          artist: entry.artist,
          difficulty: entry.difficulty,
          level: entry.level,
          audioOffsetSec: entry.audioOffsetSec,
        });

  return {
    key: entry.key,
    title: entry.title,
    artist: entry.artist,
    difficulty: entry.difficulty,
    constant: entry.constant,
    level: entry.level,
    refBvid: entry.refBvid,
    source: 'builtin',
    sourcePath: fullPath,
    chart,
    profile: entry.profile,
  };
}

function loadLocalSimaiTarget(simaiPath: string, diffArg?: number): AuditTarget {
  const fullPath = path.resolve(process.cwd(), simaiPath);
  const raw = fs.readFileSync(fullPath, 'utf-8');
  const meta = inspectSimaiMaidata(raw);

  let chosenDiff = diffArg;
  if (chosenDiff === undefined || Number.isNaN(chosenDiff)) {
    const preferred =
      meta.difficulties.find((d) => d.diffIndex === 5) ??
      meta.difficulties[meta.difficulties.length - 1];
    if (!preferred) {
      throw new Error(`No valid &inote_<2..7> chart found in ${fullPath}`);
    }
    chosenDiff = preferred.diffIndex;
  }

  const diffInfo = meta.difficulties.find((d) => d.diffIndex === chosenDiff);
  const diffName: SongDifficultyName =
    diffInfo?.difficulty ?? (chosenDiff === 6 ? 'Re:MASTER' : chosenDiff === 5 ? 'MASTER' : 'EXPERT');
  const level = diffInfo?.level ?? '?';
  const audioOffsetSec = Number.isFinite(meta.audioOffsetSec) ? meta.audioOffsetSec : 0;

  const chart = parseSimaiChart(raw, chosenDiff, {
    title: meta.title,
    artist: meta.artist,
    difficulty: diffName,
    level,
    audioOffsetSec,
  });

  const baseName = path.basename(fullPath, path.extname(fullPath));
  const key = `local_simai_${baseName}_d${chosenDiff}`;
  return {
    key,
    title: chart.title,
    artist: chart.artist,
    difficulty: chart.difficulty,
    constant: level,
    level,
    refBvid: '',
    source: 'simai',
    sourcePath: fullPath,
    chart,
    profile: makeDefaultProfile({
      songId: key,
      title: chart.title,
      artist: chart.artist,
      difficulty: chart.difficulty,
      level,
      chartUrl: fullPath,
      audioOffsetSec,
    }),
  };
}

function loadLocalMa2Target(ma2Path: string): AuditTarget {
  const fullPath = path.resolve(process.cwd(), ma2Path);
  const raw = fs.readFileSync(fullPath, 'utf-8');
  const baseName = path.basename(fullPath, path.extname(fullPath));
  const key = `local_ma2_${baseName}`;
  const chart = parseMa2Chart(raw, {
    title: baseName,
    artist: '',
    difficulty: 'MASTER',
    level: '?',
    audioOffsetSec: 0.0333,
  });

  return {
    key,
    title: chart.title,
    artist: chart.artist,
    difficulty: chart.difficulty,
    constant: '?',
    level: '?',
    refBvid: '',
    source: 'ma2',
    sourcePath: fullPath,
    chart,
    profile: makeDefaultProfile({
      songId: key,
      title: chart.title,
      artist: chart.artist,
      difficulty: chart.difficulty,
      level: '?',
      chartUrl: fullPath,
      audioOffsetSec: 0.0333,
    }),
  };
}

function runPhaseSim(
  chart: ParsedChart,
  plan: ChoreographyPlan,
  profile: SongMotionProfile,
  perturbation: PerturbationConfig,
  phaseOffsetSec = 0
) {
  const sensors = new CabinetHardwareSensors();
  const judge = new MaimaiJudgeEngine(chart);
  const bio = new NaiwaBiomechanics();
  const dt = 1 / 120;
  const totalSteps = Math.ceil((chart.durationSec + 1.0) / dt);
  let recentBreak = 0;
  for (let i = 0; i <= totalSteps; i++) {
    const now = i * dt + phaseOffsetSec;
    const planTime = now - perturbation.timingBiasMs / 1000;
    const pose = bio.solve(
      now,
      dt,
      evaluateHandTarget(plan.left, planTime, profile),
      evaluateHandTarget(plan.right, planTime, profile),
      perturbation,
      { combo: judge.getScore().combo, recentBreak, isLaughing: false }
    );
    const hw = sensors.update(
      { palmWorld: pose.leftPalm, spreadRadius: pose.leftSpread, active: !perturbation.disableLeftHand },
      { palmWorld: pose.rightPalm, spreadRadius: pose.rightSpread, active: !perturbation.disableRightHand }
    );
    const evs = judge.step(now, dt, hw);
    recentBreak = Math.max(0, recentBreak - dt * 2.5);
    for (const ev of evs) {
      if (ev.isBreak && ev.grade === 'CRITICAL') recentBreak = 1.0;
    }
  }
  return { sc: judge.getScore(), bm: bio.getMetrics(), events: judge.getAllEvents() };
}

interface UnifiedTopIssue {
  domain: 'physical' | 'playability' | 'visual';
  severity: AuditSeverity;
  category: string;
  time: number;
  bar: number;
  noteIds: number[];
  message: string;
}

function buildStructuredReport(
  target: AuditTarget,
  diag: PlanDiagnostics,
  plan: ChoreographyPlan,
  speedCap: number
) {
  const sevWeight: Record<AuditSeverity, number> = { error: 3, warn: 2, info: 1 };
  const topIssues: UnifiedTopIssue[] = [];

  for (const p of diag.problems) {
    const n = target.chart.notes[p.noteId - 1];
    topIssues.push({
      domain: 'physical',
      severity: p.grade === 'MISS' || p.grade === 'GOOD' ? 'error' : 'warn',
      category: p.reason,
      time: Number(p.time.toFixed(3)),
      bar: n?.bar ?? 0,
      noteIds: [p.noteId],
      message: `物理判定失误 #${p.noteId} ${p.grade} (${p.deltaMs.toFixed(1)}ms, ${p.reason})`,
    });
  }
  for (const e of diag.playability?.ergonomicIssues ?? []) {
    topIssues.push({
      domain: 'playability',
      severity: e.severity,
      category: e.category,
      time: e.time,
      bar: e.bar,
      noteIds: e.noteIds,
      message: e.message,
    });
  }
  for (const v of diag.visual?.visualIssues ?? []) {
    topIssues.push({
      domain: 'visual',
      severity: v.severity,
      category: v.category,
      time: v.time,
      bar: v.bar,
      noteIds: v.noteIds,
      message: v.message,
    });
  }

  topIssues.sort((a, b) => sevWeight[b.severity] - sevWeight[a.severity] || a.time - b.time);

  return {
    meta: {
      key: target.key,
      source: target.source,
      sourcePath: target.sourcePath,
      title: target.title,
      artist: target.artist,
      difficulty: target.difficulty,
      constant: target.constant,
      level: target.level,
      durationSec: Number(target.chart.durationSec.toFixed(2)),
      speedCap,
      generatedAt: new Date().toISOString(),
    },
    summary: target.chart.summary,
    planStats: plan.stats,
    physical: {
      isSolved: diag.isSolved,
      isExecutable: diag.isExecutable,
      isAPPlus: diag.isAPPlus,
      allCriticalPerfect: diag.allCriticalPerfect,
      score: diag.score,
      bio: diag.bio,
      hygiene: diag.hygiene,
      motion: diag.motion,
      repair: diag.repair,
      problems: diag.problems,
      slideConnections: diag.slideConnections,
      techniqueCounts: diag.techniqueCounts,
    },
    speedStress: diag.playability?.speedStress ?? null,
    playability: diag.playability ?? null,
    visual: diag.visual ?? null,
    hotspots: diag.playability?.hotspots ?? [],
    topIssues: topIssues.slice(0, 30),
  };
}

function auditTarget(
  target: AuditTarget,
  options: {
    phases?: boolean;
    controls?: boolean;
    verbose?: boolean;
    enableFeedback?: boolean;
    speedCap?: number;
    jsonPath?: string;
  }
): { diag: PlanDiagnostics; plan: ChoreographyPlan; chart: ParsedChart } {
  const speedCap = options.speedCap ?? 4.5;
  const chart = target.chart;
  const { plan, diagnostics: diag } = buildVerifiedChoreography(chart, target.profile, {
    enableFeedback: options.enableFeedback ?? true,
    speedCap,
  });
  const { score: sc, bio: bm, hygiene } = diag;
  const totalDist = diag.motion.leftDistanceM + diag.motion.rightDistanceM;
  const contCount = diag.slideConnections.filter((c) => c.continuous).length;
  const relayCount = diag.slideConnections.filter((c) => c.isRelay).length;
  const fixStr =
    diag.repair.roundsRun > 0
      ? `${diag.repair.initialProblems}->${diag.repair.finalProblems}`
      : `${diag.repair.finalProblems}`;
  const solvedTag = diag.isSolved ? 'SLV' : diag.isExecutable ? 'EXE' : 'BAD';
  const playScore = diag.playability?.playabilityScore ?? 0;
  const visScore = diag.visual?.visualScore ?? 0;
  const stressAch = diag.playability?.speedStress.achievement ?? sc.achievement;

  if (!options.verbose) {
    console.log(
      `${target.constant.padEnd(4)} | ${target.key.padEnd(10)} | ${(target.title + ' [' + target.difficulty + ']').padEnd(36)} | ` +
        `${sc.achievement.toFixed(4)}% ${sc.isAPPlusPace ? 'AP+ ' : sc.rank.padEnd(4)} | ` +
        `N=${String(sc.totalNotes).padStart(4)} CP=${String(sc.counts.critical).padStart(4)} P=${String(sc.counts.perfect).padStart(3)} G=${String(sc.counts.great).padStart(2)} Gd=${String(sc.counts.good).padStart(2)} M=${String(sc.counts.miss).padStart(2)} | ` +
        `arm=${bm.minForearmAxisMm.toFixed(0)}mm ov=${hygiene.overlaps} jmp=${hygiene.boundaryJumps} trl=${hygiene.singleHandIdleTrills} viol=${bm.violationCount} | ` +
        `${solvedTag} dist=${totalDist.toFixed(1)}m cross=${diag.motion.crossoverDurationSec.toFixed(1)}s sc=${contCount}/${relayCount} fix=${fixStr} | ` +
        `play=${playScore.toFixed(1)} vis=${visScore.toFixed(1)} s${speedCap}=${stressAch.toFixed(2)}%`
    );
    return { diag, plan, chart };
  }

  const refSuffix = target.refBvid ? ` (Ref: ${target.refBvid})` : ` (${target.source})`;
  console.log(
    `\n==================== ${target.key}: ${target.title} [${target.difficulty} ${target.constant}]${refSuffix} ====================`
  );
  console.log('Summary:', chart.summary);
  console.log('Plan:', plan.stats);
  console.log(
    `Hygiene: overlaps=${hygiene.overlaps}, boundaryJumps(>5mm)=${hygiene.boundaryJumps} (max=${hygiene.maxJumpMm.toFixed(2)}mm), singleHandIdleABATrills=${hygiene.singleHandIdleTrills}`
  );
  console.log(
    `Status: Solved=${diag.isSolved} Executable=${diag.isExecutable} AllCP=${diag.allCriticalPerfect} | ` +
      `Result: ${sc.achievement.toFixed(4)}% (${sc.rank}${sc.isAPPlusPace ? ' AP+' : ''}) | Combo=${sc.maxCombo}/${sc.totalNotes} | DX=${sc.dxScore}/${sc.dxScoreMax}`
  );
  console.log(
    `Judgements: CP=${sc.counts.critical} P=${sc.counts.perfect} G=${sc.counts.great} Good=${sc.counts.good} Miss=${sc.counts.miss} (Fast=${sc.fastCount} Late=${sc.lateCount})`
  );
  console.log(
    `Biomechanics: peakL=${bm.peakLeftHandSpeed.toFixed(2)}m/s peakR=${bm.peakRightHandSpeed.toFixed(2)}m/s peakAcc=${bm.peakAcceleration.toFixed(0)}m/s² minPanel=${bm.minPanelClearanceMm.toFixed(1)}mm minTorso=${bm.minTorsoClearanceMm.toFixed(1)}mm minPalm=${bm.minHandDistanceMm.toFixed(1)}mm minForearm=${bm.minForearmAxisMm.toFixed(1)}mm violations=${bm.violationCount}`,
    bm.violationsByType
  );
  console.log(
    `Motion: L=${diag.motion.leftDistanceM.toFixed(2)}m R=${diag.motion.rightDistanceM.toFixed(2)}m total=${totalDist.toFixed(2)}m crossover=${diag.motion.crossoverDurationSec.toFixed(3)}s`
  );
  console.log(
    `SlideConnections: total=${diag.slideConnections.length} continuous=${contCount} relay=${relayCount}`
  );
  console.log(
    `Repair: rounds=${diag.repair.roundsRun} problems=${diag.repair.initialProblems}->${diag.repair.finalProblems} fixes=[${diag.repair.appliedFixes.join('; ')}]`
  );
  const topTechs = Object.entries(diag.techniqueCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => `${TECHNIQUE_LABELS[k as TechniqueTag] ?? k}:${v}`)
    .join(', ');
  console.log(`Top Techniques: ${topTechs}`);

  console.log(`Score-losing events (${diag.problems.length}):`);
  for (const e of diag.problems.slice(0, 50)) {
    const n = chart.notes[e.noteId - 1];
    console.log(
      `  #${e.noteId} ${n.rawOp}${e.isBreak ? '*' : ''} t=${n.time.toFixed(3)}s 键${e.button + 1} ${e.sensorId ?? '-'} -> ${e.grade} dt=${e.deltaMs.toFixed(1)}ms [${e.reason} culprit=${e.culpritSide ?? '-'}:${e.culpritTaskId ?? '-'}]`
    );
  }

  // Playability / Ergonomics summary
  if (diag.playability) {
    const pl = diag.playability;
    const ss = pl.speedStress;
    console.log(
      `\n[顺手度 Playability] 总分: ${pl.playabilityScore.toFixed(1)}/100 | ` +
        `子分: 救场=${pl.subscores.repairCost} 降速压测=${pl.subscores.speedStress} 反手=${pl.subscores.crossover} 折返敏捷=${pl.subscores.wristAgility} 均衡=${pl.subscores.handBalance} 流畅安全=${pl.subscores.flowAndSafety}`
    );
    console.log(
      `  救场代价: natural=${pl.repairCost.naturalSolve} rounds=${pl.repairCost.roundsRun} init=${pl.repairCost.initialProblems}->final=${pl.repairCost.finalProblems} fixes=${pl.repairCost.appliedFixesCount}`
    );
    console.log(
      `  降速压测 (${ss.speedCap.toFixed(1)}m/s): ${ss.achievement.toFixed(4)}% (掉分 -${ss.achievementDrop.toFixed(4)}%) | MISS=${ss.missCount} GREAT=${ss.greatCount} GOOD=${ss.goodCount} earlyGraze=${ss.earlyGrazeCount} speedViol=${ss.speedViolationCount} | 首崩=${ss.firstBreakdownTime !== null ? `${ss.firstBreakdownTime.toFixed(2)}s (Bar ${ss.firstBreakdownBar})` : '无'}`
    );
    console.log(
      `  负荷与连贯: L/R位移=${pl.handLoad.leftDistanceM}m/${pl.handLoad.rightDistanceM}m (比${pl.handLoad.distanceRatioLR}) 任务=${pl.handLoad.leftTasks}/${pl.handLoad.rightTasks} 不均衡=${pl.handLoad.imbalanceIndex} | 反手事件=${pl.crossoverEvents.length} 单手交互=${pl.singleHandIdleTrillCount} 擦边高危=${pl.grazeRiskCount} 星星连贯=${(pl.slideFlow.continuityRate * 100).toFixed(0)}%`
    );
    if (pl.ergonomicIssues.length > 0) {
      console.log(`  Top 顺手度问题 (${pl.ergonomicIssues.length}):`);
      for (const iss of pl.ergonomicIssues.slice(0, 8)) {
        console.log(
          `    [${iss.severity.toUpperCase()}] t=${iss.time.toFixed(2)}s Bar ${iss.bar} (${iss.category}): ${iss.message}`
        );
      }
    }
    if (pl.hotspots.length > 0) {
      console.log(`  Top 分段热点 (4s 窗, 共 ${pl.hotspots.length} 段):`);
      for (const hs of pl.hotspots.slice(0, 5)) {
        console.log(
          `    ${hs.startTime}–${hs.endTime}s (Bar ${hs.startBar}-${hs.endBar}) sev=${hs.severityScore}: ${hs.summary}`
        );
      }
    }
  }

  // Visual Readability summary
  if (diag.visual) {
    const vis = diag.visual;
    const m = vis.metrics;
    console.log(
      `\n[视觉引导 Visual] 总分: ${vis.visualScore.toFixed(1)}/100 (流速窗 ${vis.approachTimeSec.toFixed(2)}s) | ` +
        `子分: 拥挤=${vis.subscores.crowding} 轨道清晰=${vis.subscores.slideClarity} 焦点流=${vis.subscores.focusFlow} 分层/同步=${vis.subscores.layerClarity} 3D视线=${vis.subscores.sightline}`
    );
    console.log(
      `  核心指标: 同屏峰值=${m.peakOnScreenNotes} (均值${m.avgOnScreenNotes}) 密度突变=${m.densitySpikeCount} | Slide重叠=${m.slideOverlapPairs} 交叉=${m.slideCrossingCount} | 焦点乱跳=${m.focusJumpCount} 外键Touch叠压=${m.ringTouchOverlapCount} 伪同步=${m.pseudoSyncCount} | 3D臂遮挡=${m.occludedNoteCount}音符 (总${m.totalOcclusionSec.toFixed(2)}s, 最长${(m.maxSingleNoteOcclusionSec * 1000).toFixed(0)}ms)`
    );
    if (vis.visualIssues.length > 0) {
      console.log(`  Top 视觉问题 (${vis.visualIssues.length}):`);
      for (const iss of vis.visualIssues.slice(0, 8)) {
        console.log(
          `    [${iss.severity.toUpperCase()}] t=${iss.time.toFixed(2)}s Bar ${iss.bar} (${iss.category}): ${iss.message}`
        );
      }
    }
  }

  if (options.phases) {
    console.log('\n8-Phase Stability:');
    for (let p = 0; p < 8; p++) {
      const r = runPhaseSim(chart, plan, target.profile, { ...DEFAULT_PERTURBATION }, (p / 8) * (1 / 120));
      console.log(
        `  phase ${p}/8: ${r.sc.achievement.toFixed(4)}% AP+=${r.sc.isAPPlusPace} (G=${r.sc.counts.great} Gd=${r.sc.counts.good} M=${r.sc.counts.miss}) armMin=${r.bm.minForearmAxisMm.toFixed(1)}mm viol=${r.bm.violationCount}`
      );
    }
  }
  if (options.controls) {
    const noL = runPhaseSim(chart, plan, target.profile, { ...DEFAULT_PERTURBATION, disableLeftHand: true });
    const slow = runPhaseSim(chart, plan, target.profile, { ...DEFAULT_PERTURBATION, maxHandSpeed: 2.0 });
    console.log(
      `Control Left-Off: ${noL.sc.achievement.toFixed(4)}% Miss=${noL.sc.counts.miss} viol=${noL.bm.violationCount}`
    );
    console.log(
      `Control Speed-2.0: ${slow.sc.achievement.toFixed(4)}% Miss=${slow.sc.counts.miss} viol=${slow.bm.violationCount}`
    );
  }

  if (options.jsonPath) {
    const outPath = path.resolve(process.cwd(), options.jsonPath);
    const report = buildStructuredReport(target, diag, plan, speedCap);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf-8');
    console.log(`\nExported structured JSON report to ${outPath}`);
  }

  return { diag, plan, chart };
}

function toBaselineEntry(entry: SongCatalogEntry, diag: PlanDiagnostics): BaselineEntry {
  return {
    key: entry.key,
    title: entry.title,
    difficulty: entry.difficulty,
    achievement: diag.score.achievement,
    dxScore: diag.score.dxScore,
    problems: diag.problems.length,
    miss: diag.score.counts.miss,
    isSolved: diag.isSolved,
    leftDistanceM: diag.motion.leftDistanceM,
    rightDistanceM: diag.motion.rightDistanceM,
    totalDistanceM: diag.motion.leftDistanceM + diag.motion.rightDistanceM,
    crossoverDurationSec: diag.motion.crossoverDurationSec,
    minForearmAxisMm: diag.bio.minForearmAxisMm,
    violations: diag.bio.violationCount,
    playabilityScore: diag.playability?.playabilityScore,
    visualScore: diag.visual?.visualScore,
  };
}

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

const args = process.argv.slice(2);
const noFeedback = args.includes('--no-feedback');
const savePath = getArgValue(args, '--save-baseline');
const comparePath = getArgValue(args, '--compare');
const simaiPath = getArgValue(args, '--simai');
const ma2Path = getArgValue(args, '--ma2');
const diffStr = getArgValue(args, '--diff');
const speedCapStr = getArgValue(args, '--speed-cap');
const jsonPath = getArgValue(args, '--json');
const speedCap = speedCapStr ? parseFloat(speedCapStr) || 4.5 : 4.5;

if (simaiPath || ma2Path) {
  const target = simaiPath
    ? loadLocalSimaiTarget(simaiPath, diffStr ? parseInt(diffStr, 10) : undefined)
    : loadLocalMa2Target(ma2Path!);
  auditTarget(target, {
    verbose: true,
    phases: args.includes('--phases'),
    controls: args.includes('--controls'),
    enableFeedback: !noFeedback,
    speedCap,
    jsonPath,
  });
} else if (args.includes('--all') || savePath || comparePath) {
  console.log(
    `=== Built-in Catalog Audit (${SONG_CATALOG.length} Chart(s)${noFeedback ? ', Feedback OFF' : ', Closed-Loop ON'}, StressCap=${speedCap}m/s) ===`
  );
  const currentRows: BaselineEntry[] = [];
  for (const entry of SONG_CATALOG) {
    const { diag } = auditTarget(loadCatalogTarget(entry), {
      verbose: false,
      enableFeedback: !noFeedback,
      speedCap,
    });
    currentRows.push(toBaselineEntry(entry, diag));
  }

  if (savePath) {
    fs.writeFileSync(path.resolve(process.cwd(), savePath), JSON.stringify(currentRows, null, 2));
    console.log(`\nSaved baseline snapshot to ${savePath} (${currentRows.length} charts).`);
  }

  if (comparePath) {
    const prevRows = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), comparePath), 'utf-8')
    ) as BaselineEntry[];
    const prevByKey = new Map(prevRows.map((r) => [r.key, r]));
    console.log(`\n=== Baseline Comparison vs ${comparePath} ===`);
    for (const cur of currentRows) {
      const prev = prevByKey.get(cur.key);
      if (!prev) continue;
      const dAch = cur.achievement - prev.achievement;
      const dProb = cur.problems - prev.problems;
      const dDist = cur.totalDistanceM - prev.totalDistanceM;
      const dCross = cur.crossoverDurationSec - prev.crossoverDurationSec;
      const dArm = cur.minForearmAxisMm - prev.minForearmAxisMm;
      const motionRegressed =
        cur.totalDistanceM > prev.totalDistanceM * 1.05 ||
        cur.crossoverDurationSec > prev.crossoverDurationSec + 0.30 ||
        cur.minForearmAxisMm < prev.minForearmAxisMm - 4.0;
      const scoreImproved = dAch > 1e-4 || dProb < 0;
      const scoreRegressed = dAch < -1e-4 || dProb > 0 || cur.violations > prev.violations;
      const tag = scoreRegressed
        ? '[REGRESSED]'
        : scoreImproved
          ? motionRegressed
            ? '[SCORE_UP_MOTION_WARN]'
            : '[IMPROVED]'
          : motionRegressed
            ? '[MOTION_REGRESSED]'
            : '[SAME]';
      console.log(
        `${tag.padEnd(22)} ${cur.key.padEnd(10)} Δach=${(dAch >= 0 ? '+' : '') + dAch.toFixed(4)}% Δprob=${dProb >= 0 ? '+' + dProb : dProb} Δdist=${(dDist >= 0 ? '+' : '') + dDist.toFixed(1)}m Δcross=${(dCross >= 0 ? '+' : '') + dCross.toFixed(2)}s Δarm=${(dArm >= 0 ? '+' : '') + dArm.toFixed(1)}mm`
      );
    }
  }
} else {
  const key = getArgValue(args, '--song') ?? SONG_CATALOG[0]?.key ?? 'demo_warmup';
  const entry = findSongByKey(key);
  auditTarget(loadCatalogTarget(entry), {
    verbose: true,
    phases: !args.includes('--no-phases'),
    controls: !args.includes('--no-controls'),
    enableFeedback: !noFeedback,
    speedCap,
    jsonPath,
  });
}
