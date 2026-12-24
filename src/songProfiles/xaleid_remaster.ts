import type { HandSide } from '../core/types';

export interface SongMotionProfile {
  songId: string;
  title: string;
  artist: string;
  difficulty: string;
  level: string;
  chartUrl: string;
  audioUrl: string;
  jacketUrl: string;
  audioOffsetSec: number;
  /** Standard hover height above panel (meters) when transiting */
  hoverZ: number;
  /** Compact hover height during rapid streams/trills (meters) */
  fastHoverZ: number;
  /** Button press penetration into cap (meters, max 0.006) */
  pressDepth: number;
  /** Capacitive glass touch clearance (meters, > 0 so zero glass clipping, <= 0.010 threshold) */
  touchSkinZ: number;
  /** Nominal tap dwell time before lifting (seconds) */
  tapDwellSec: number;
  /** Optional per-note manual hand overrides (universal engine handles all patterns automatically!) */
  handOverrides: Record<number, HandSide>;
  /** Optional per-note timing micro-offsets (seconds) */
  timingOverrides: Record<number, number>;
  /** Optional per-slide custom execution windows [start, end] (seconds) */
  slideWindowOverrides: Record<number, [number, number]>;
  /** Pure inner-screen mode: prefer A-zone touch for all ring notes, with outer-button exceptions below */
  preferInnerScreen?: boolean;
  /** Note IDs where pure inner-screen mode falls back to outer buttons to avoid score loss */
  pureInnerFallbackNoteIds?: ReadonlySet<number>;
}

export const DEFAULT_MOTION_PROFILE: SongMotionProfile = {
  songId: 'demo_warmup',
  title: 'Naiwa Warmup Demo',
  artist: 'Original Built-in Pattern (No Audio)',
  difficulty: 'MASTER',
  level: '12',
  chartUrl: 'inline://demo_warmup',
  audioUrl: '',
  jacketUrl: '',
  audioOffsetSec: 0,
  hoverZ: 0.036,
  fastHoverZ: 0.016,
  pressDepth: 0.0045,
  touchSkinZ: 0.0025,
  tapDwellSec: 0.013,
  handOverrides: {},
  timingOverrides: {},
  slideWindowOverrides: {},
};

/**
 * Minimal original simai warm-up chart (no copyrighted audio/jacket/official data)
 * so the 3D simulator boots cleanly offline without mounting an external HDD.
 */
export const BUILTIN_DEMO_MAIDATA = [
  '&title=Naiwa Warmup Demo',
  '&artist=Original Built-in Pattern',
  '&wholebpm=150',
  '&first=0.8',
  '&lv_5=12',
  '&des_5=Naiwa',
  '&inote_5=(150){4}',
  ',',
  '{8}1,2,3,4,5,6,7,8,',
  '{8}8,7,6,5,4,3,2,1,',
  '{4}1/8,2/7,3/6,4/5,',
  '{4}1h[4:2]/8h[4:2],,,3b/6b,',
  '{4}1-5[4:2],,8-4[4:2],,',
  '{4}1>4[4:2]/8<5[4:2],,,C,',
  '{8}B1,B2,B3,B4,B5,B6,B7,B8,',
  '{4}Ch[2:1],,,1w5[4:2],',
  '{4},,,1b/8b,',
  'E',
].join('\n');
