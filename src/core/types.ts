export type Vec2 = { x: number; y: number };
export type Vec3 = { x: number; y: number; z: number };

export type TouchRegionGroup = 'A' | 'B' | 'C' | 'D' | 'E';

/** 33/34 canonical maimai DX touch sensor IDs: A0..A7, B0..B7, C0, D0..D7, E0..E7 */
export type SensorId = string; // e.g. 'A0', 'B3', 'C0', 'D7', 'E2'

export type SlideShape =
  | 'SI_' // straight (-)
  | 'SCL' // counter-clockwise arc (<)
  | 'SCR' // clockwise arc (>)
  | 'SF_' // wifi fan (w)
  | 'SV_' // V via center (v)
  | 'SVB' // grand V via intermediate rim button (V)
  | 'SLR' // S/Z lightning right (z)
  | 'SLL' // S/Z lightning left (s)
  | 'SXL' // p-curve inner CCW loop (p)
  | 'SXR' // q-curve inner CW loop (q)
  | 'SPP' // grand pp-curve outer CCW loop (pp)
  | 'SQQ'; // grand qq-curve outer CW loop (qq)

export interface SlideSegment {
  shape: SlideShape;
  startBtn: number; // 0..7
  endBtn: number; // 0..7
  midBtn?: number; // 0..7 for grand V (SVB)
  startTime: number; // seconds (after wait)
  endTime: number; // seconds
  path2D: Vec2[]; // normalized screen coordinates [-1, 1], y up
  /** Authentic maimai DX judgement segments: 1~2 candidate sensors per segment, D/E only in WiFi */
  checkpoints: SensorId[][];
  /** Fraction of this segment's travel time spent inside its final judgement zone (used for slide tail timing) */
  lastZoneRatio?: number;
}

export type NoteKind = 'tap' | 'hold' | 'star' | 'touch' | 'touchHold' | 'slide';

export interface ChartNote {
  id: number;
  kind: NoteKind;
  isBreak: boolean;
  isEx: boolean;
  isEach: boolean;
  /** Primary hit time in seconds (for tap/star/touch: exact beat; for hold: start; for slide: head star time) */
  time: number;
  /** Duration in seconds (for hold/touchHold) */
  duration: number;
  /** Button index 0..7 for tap/hold/star/slide-start */
  button: number;
  /** Touch sensor ID for touch/touchHold */
  sensorId?: SensorId;
  /** Touch firework flag */
  hasFirework?: boolean;
  /** Slide specific fields */
  slideWaitTime?: number; // time when slide starts moving
  slideEndTime?: number; // target completion time
  slideSegments?: SlideSegment[];
  slideCheckpoints?: SensorId[][]; // flattened ordered checkpoints across all segments
  /** For WiFi (SF_) slides: 3 independent parallel branch checkpoint queues (left, center, right) that MUST ALL complete! */
  wifiBranches?: SensorId[][][];
  /** Original bar/tick for debugging and per-song tuning */
  bar: number;
  tick: number;
  rawOp: string;
}

export interface BpmPoint {
  tick: number;
  time: number;
  bpm: number;
}

export interface ParsedChart {
  title: string;
  artist: string;
  difficulty: string;
  level: string;
  audioOffsetSec: number;
  resolution: number;
  bpms: BpmPoint[];
  notes: ChartNote[];
  durationSec: number;
  summary: {
    totalNotes: number;
    tapCount: number; // tap + star + touch (non-break)
    holdCount: number; // hold + touchHold (non-break)
    slideCount: number; // slide (non-break)
    breakCount: number; // all break notes
    baseMaxScore: number;
    breakBonusMax: number;
  };
}

export type JudgementGrade =
  | 'CRITICAL'
  | 'PERFECT_HIGH'
  | 'PERFECT_LOW'
  | 'GREAT_HIGH'
  | 'GREAT_MID'
  | 'GREAT_LOW'
  | 'GOOD'
  | 'MISS';

export type JudgeTimingTag = 'EXACT' | 'FAST' | 'LATE';

export interface JudgeEvent {
  noteId: number;
  kind: NoteKind;
  isBreak: boolean;
  isEx?: boolean;
  hasFirework?: boolean;
  grade: JudgementGrade;
  timing: JudgeTimingTag;
  deltaMs: number;
  time: number; // actual judgement time in seconds
  screenPos: Vec2; // normalized screen pos [-1, 1]
  button: number;
  sensorId?: SensorId;
}

export interface HardwareState {
  /** 8 physical buttons: pressed state & normalized depression [0..1] */
  buttons: boolean[];
  buttonEdges: ('none' | 'down' | 'up')[];
  buttonDepth: number[]; // 0..1 (1 = fully pressed 6mm)
  /** 33 capacitive touch zones active state */
  sensors: Record<SensorId, boolean>;
  sensorEdges: Record<SensorId, 'none' | 'down' | 'up'>;
  /** Debug contact points projected onto panel plane */
  leftContact2D: Vec2 | null;
  rightContact2D: Vec2 | null;
  leftTouchingPanel: boolean;
  rightTouchingPanel: boolean;
}

export interface ScoreSnapshot {
  achievement: number; // 0.0000 .. 101.0000
  baseScore: number;
  baseMaxScore: number;
  breakBonus: number;
  breakBonusMax: number;
  dxScore: number;
  dxScoreMax: number;
  combo: number;
  maxCombo: number;
  judgedCount: number;
  totalNotes: number;
  counts: {
    critical: number;
    perfect: number;
    great: number;
    good: number;
    miss: number;
  };
  fastCount: number;
  lateCount: number;
  rank: string;
  isAPPlusPace: boolean;
}

export type HandSide = 'left' | 'right';

export type TechniqueTag =
  | 'button_tap'
  | 'button_hold'
  | 'inner_screen'
  | 'outer_fallback'
  | 'inner_layer'
  | 'pinch_jack'
  | 'dual_chord'
  | 'button_sweep'
  | 'dual_button_sweep'
  | 'ring_sweep'
  | 'dual_sweep'
  | 'co_sweep'
  | 'arc_ribbon'
  | 'slide'
  | 'slide_chain'
  | 'slide_relay'
  | 'wifi_dual'
  | 'wifi_umbrella'
  | 'touch_tap'
  | 'touch_hold'
  | 'c0_handoff'
  | 'touch_sweep'
  | 'touch_wreath'
  | 'celebration';

export type HandShapeKind = 'fingertip' | 'four_finger' | 'palm' | 'wide_palm';

export const TECHNIQUE_LABELS: Record<TechniqueTag, string> = {
  button_tap: '单键点按',
  button_hold: '外键长按',
  inner_screen: '纯内屏',
  outer_fallback: '外键补位',
  inner_layer: '内外分层纵连',
  pinch_jack: '内外同掐',
  dual_chord: '单掌双押对拍',
  button_sweep: '外键连扫',
  dual_button_sweep: '外键双扫',
  ring_sweep: '内屏 A 区连扫',
  dual_sweep: '内屏 A 区双扫',
  co_sweep: '外键+E/A共扫',
  arc_ribbon: '弧星连续丝带',
  slide: '滑条划动',
  slide_chain: '连续续滑',
  slide_relay: '滑条换手接力',
  wifi_dual: '双手Wi-Fi推掌',
  wifi_umbrella: '单手伞扫Wi-Fi',
  touch_tap: '内屏点按',
  touch_hold: '内屏长按',
  c0_handoff: 'C0换手接力',
  touch_sweep: '内屏连扫',
  touch_wreath: '花环大扫',
  celebration: '转身捧腹大笑',
};

export const HAND_SHAPE_LABELS: Record<HandShapeKind, string> = {
  fingertip: '指尖',
  four_finger: '四指',
  palm: '整掌',
  wide_palm: '展掌',
};

export interface HandPoseTarget {
  pos: Vec3; // palm center in world space
  spreadRadius: number; // effective contact radius on panel (0.042m normal, up to 0.085m spread fingers)
  pressing: boolean; // intentionally applying press force on button/screen
  targetNoteId?: number;
  technique?: TechniqueTag;
  handShape?: HandShapeKind;
}

export interface SkeletonPose {
  pelvis: Vec3;
  spine: Vec3;
  chest: Vec3;
  neck: Vec3;
  head: Vec3;
  headLookAt: Vec3;
  torsoYaw: number; // rad
  torsoPitch: number; // rad
  torsoRoll: number; // rad
  leftShoulder: Vec3;
  leftElbow: Vec3;
  leftWrist: Vec3;
  leftPalm: Vec3;
  leftSpread: number;
  rightShoulder: Vec3;
  rightElbow: Vec3;
  rightWrist: Vec3;
  rightPalm: Vec3;
  rightSpread: number;
  leftHip: Vec3;
  leftKnee: Vec3;
  leftAnkle: Vec3;
  rightHip: Vec3;
  rightKnee: Vec3;
  rightAnkle: Vec3;
  /** Expressive metrics */
  mouthOpen: number; // 0..1
  eyeSquint: number; // 0..1 (0 = wide green-sclera stare, 1 = laughing crescent eyes)
}

export interface BiomechanicsViolation {
  time: number;
  type: 'SPEED' | 'JOINT_ROM' | 'PANEL_CLIP' | 'TORSO_CLIP' | 'HAND_CLIP' | 'REACH';
  detail: string;
  value: number;
  limit: number;
}

export interface BiomechanicsMetrics {
  leftHandSpeed: number;
  rightHandSpeed: number;
  peakLeftHandSpeed: number;
  peakRightHandSpeed: number;
  peakAcceleration: number;
  leftElbowDeg: number;
  rightElbowDeg: number;
  minPanelClearanceMm: number;
  minTorsoClearanceMm: number;
  minHandDistanceMm: number;
  minForearmAxisMm: number;
  violationCount: number;
  violationsByType: Record<BiomechanicsViolation['type'], number>;
  recentViolations: BiomechanicsViolation[];
}

export interface PerturbationConfig {
  disableLeftHand: boolean;
  disableRightHand: boolean;
  maxHandSpeed: number; // m/s (default 7.0)
  standOffsetX: number; // m
  standOffsetZ: number; // m (positive = further from cabinet)
  timingBiasMs: number; // ms artificial hand delay/lead
}

export type IssueReason =
  | 'early_graze'
  | 'late_arrival'
  | 'missed_timeout'
  | 'hold_short'
  | 'break_off_cp';

export interface DiagnosticIssue {
  noteId: number;
  time: number;
  kind: NoteKind;
  button: number;
  sensorId?: SensorId;
  isBreak: boolean;
  grade: JudgementGrade;
  deltaMs: number;
  reason: IssueReason;
  culpritSide?: HandSide;
  culpritTaskId?: string;
  culpritNoteIds?: number[];
}

export interface SlideConnection {
  previousId: number;
  nextId: number;
  time: number;
}

export interface SlideConnectionOutcome {
  previousId: number;
  nextId: number;
  time: number;
  previousHand?: HandSide;
  nextHand?: HandSide;
  contactGapSec: number;
  endpointDistanceMm: number;
  continuous: boolean;
  isRelay: boolean;
}

export type AuditSeverity = 'info' | 'warn' | 'error';

export type ErgonomicIssueCategory =
  | 'crossover'
  | 'sharp_reversal'
  | 'high_accel'
  | 'single_hand_trill'
  | 'graze_risk'
  | 'slide_relay'
  | 'speed_stress'
  | 'repair_dependency'
  | 'hand_imbalance';

export interface ErgonomicIssue {
  time: number;
  endTime?: number;
  bar: number;
  noteIds: number[];
  severity: AuditSeverity;
  category: ErgonomicIssueCategory;
  message: string;
  metric?: number;
}

export interface CrossoverEvent {
  startTime: number;
  endTime: number;
  durationSec: number;
  bar: number;
  maxOverlapMm: number;
  noteIds: number[];
}

export interface SpeedStressBreakdownSection {
  startTime: number;
  endTime: number;
  bar: number;
  problemCount: number;
  missCount: number;
  noteIds: number[];
}

export interface SpeedStressSummary {
  speedCap: number;
  achievement: number;
  achievementDrop: number;
  missCount: number;
  greatCount: number;
  goodCount: number;
  earlyGrazeCount: number;
  speedViolationCount: number;
  totalViolations: number;
  failingNoteIds: number[];
  firstBreakdownTime: number | null;
  firstBreakdownBar: number | null;
  topBreakdownSections: SpeedStressBreakdownSection[];
}

export interface PlayabilityHotspot {
  startTime: number;
  endTime: number;
  startBar: number;
  endBar: number;
  issueCount: number;
  severityScore: number;
  peakSpeedMs: number;
  crossoverSec: number;
  categories: ErgonomicIssueCategory[];
  summary: string;
}

export interface PlayabilityReport {
  playabilityScore: number;
  subscores: {
    repairCost: number;
    speedStress: number;
    crossover: number;
    wristAgility: number;
    handBalance: number;
    flowAndSafety: number;
  };
  repairCost: {
    naturalSolve: boolean;
    roundsRun: number;
    initialProblems: number;
    finalProblems: number;
    appliedFixesCount: number;
    usedShrinkSpread: boolean;
    usedTimingShift: boolean;
    usedForcedHand: boolean;
    usedSlideShift: boolean;
    usedBreakSweep: boolean;
  };
  speedStress: SpeedStressSummary;
  handLoad: {
    leftDistanceM: number;
    rightDistanceM: number;
    distanceRatioLR: number;
    leftTasks: number;
    rightTasks: number;
    taskRatioLR: number;
    peakLeftSpeedMs: number;
    peakRightSpeedMs: number;
    imbalanceIndex: number;
  };
  slideFlow: {
    totalSeams: number;
    continuousSeams: number;
    relaySeams: number;
    continuityRate: number;
  };
  crossoverEvents: CrossoverEvent[];
  singleHandIdleTrillCount: number;
  grazeRiskCount: number;
  ergonomicIssues: ErgonomicIssue[];
  hotspots: PlayabilityHotspot[];
}

export type VisualIssueCategory =
  | 'density_crowd'
  | 'density_spike'
  | 'slide_overlap'
  | 'focus_jump'
  | 'ring_touch_overlap'
  | 'pseudo_sync'
  | 'arm_occlusion';

export interface VisualIssue {
  time: number;
  endTime?: number;
  bar: number;
  noteIds: number[];
  severity: AuditSeverity;
  category: VisualIssueCategory;
  message: string;
  metric?: number;
}

export interface ArmOcclusionEvent {
  noteId: number;
  time: number;
  bar: number;
  occludedSec: number;
  occludedBy: HandSide | 'both';
  kind: NoteKind;
}

export interface VisualReadabilityReport {
  visualScore: number;
  approachTimeSec: number;
  subscores: {
    crowding: number;
    slideClarity: number;
    focusFlow: number;
    layerClarity: number;
    sightline: number;
  };
  metrics: {
    peakOnScreenNotes: number;
    avgOnScreenNotes: number;
    densitySpikeCount: number;
    slideOverlapPairs: number;
    slideCrossingCount: number;
    focusJumpCount: number;
    ringTouchOverlapCount: number;
    pseudoSyncCount: number;
    occludedNoteCount: number;
    totalOcclusionSec: number;
    maxSingleNoteOcclusionSec: number;
  };
  armOcclusions: ArmOcclusionEvent[];
  visualIssues: VisualIssue[];
}

export interface PlanDiagnostics {
  isAPPlus: boolean;
  allCriticalPerfect: boolean;
  isExecutable: boolean;
  isSolved: boolean;
  score: ScoreSnapshot;
  bio: BiomechanicsMetrics;
  hygiene: {
    overlaps: number;
    boundaryJumps: number;
    maxJumpMm: number;
    singleHandIdleTrills: number;
  };
  motion: {
    leftDistanceM: number;
    rightDistanceM: number;
    crossoverDurationSec: number;
  };
  problems: DiagnosticIssue[];
  slideConnections: SlideConnectionOutcome[];
  techniqueCounts: Record<string, number>;
  repair: {
    roundsRun: number;
    initialProblems: number;
    finalProblems: number;
    appliedFixes: string[];
  };
  playability?: PlayabilityReport;
  visual?: VisualReadabilityReport;
}
