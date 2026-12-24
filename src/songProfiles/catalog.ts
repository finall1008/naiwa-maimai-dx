import {
  BUILTIN_DEMO_MAIDATA,
  DEFAULT_MOTION_PROFILE,
  type SongMotionProfile,
} from './xaleid_remaster';

export type SongDifficultyName =
  | 'EASY'
  | 'BASIC'
  | 'ADVANCED'
  | 'EXPERT'
  | 'MASTER'
  | 'Re:MASTER'
  | 'UTAGE';

export interface SongCatalogEntry {
  key: string;
  shortId: string;
  musicId?: number;
  cueId?: number;
  title: string;
  artist: string;
  genre?: string;
  version?: string;
  versionId?: number;
  chartType?: 'DX' | 'STD' | 'UTAGE';
  bpm?: number;
  designer?: string;
  difficulty: SongDifficultyName;
  diffIndex: number; // simai &inote_<idx> (1..7) or ma2 slot
  constant: string; // e.g. '15.0', '14.9'
  constantNum?: number;
  level: string; // e.g. '15', '14+'
  /** Preferred chart format */
  chartFormat: 'ma2' | 'simai';
  chartUrl: string;
  /** Optional inline simai chart content (used by built-in original demo pattern) */
  inlineChartText?: string;
  audioUrl: string;
  jacketUrl: string;
  audioOffsetSec: number;
  refBvid: string;
  source?: 'builtin' | 'hdd' | 'majdata';
  profile: SongMotionProfile;
}

export interface HddCatalogApiChart {
  key: string;
  slot: number; // 0..4 (or 0 for UTAGE)
  difficulty: SongDifficultyName;
  constant: string;
  constantNum: number;
  level: string;
  designer: string;
  maxNotes: number;
  chartUrl: string;
}

export interface HddCatalogApiSong {
  musicId: number;
  cueId: number;
  title: string;
  sortName: string;
  artist: string;
  genre: string;
  version: string;
  versionId: number;
  bpm: number;
  chartType: 'DX' | 'STD' | 'UTAGE';
  audioUrl: string;
  jacketUrl: string;
  charts: HddCatalogApiChart[];
}

export interface HddCatalogApiResponse {
  mode: 'hdd' | 'builtin' | 'local';
  songCount: number;
  chartCount: number;
  hddStatus?: string;
  hddMessage?: string;
  songs: HddCatalogApiSong[];
}

function makeProfile(
  key: string,
  title: string,
  artist: string,
  difficulty: SongDifficultyName,
  level: string,
  chartUrl: string,
  audioUrl: string,
  jacketUrl: string,
  audioOffsetSec = 0.0333,
  overrides?: Partial<Pick<SongMotionProfile, 'handOverrides' | 'timingOverrides' | 'slideWindowOverrides'>>
): SongMotionProfile {
  return {
    songId: key,
    title,
    artist,
    difficulty,
    level,
    chartUrl,
    audioUrl,
    jacketUrl,
    audioOffsetSec,
    hoverZ: 0.036,
    fastHoverZ: 0.016,
    pressDepth: 0.0045,
    touchSkinZ: 0.0025,
    tapDwellSec: 0.013,
    handOverrides: overrides?.handOverrides ?? {},
    timingOverrides: overrides?.timingOverrides ?? {},
    slideWindowOverrides: overrides?.slideWindowOverrides ?? {},
  };
}

export const SONG_CATALOG: SongCatalogEntry[] = [
  {
    key: 'demo_warmup',
    shortId: 'DEMO',
    title: DEFAULT_MOTION_PROFILE.title,
    artist: DEFAULT_MOTION_PROFILE.artist,
    designer: 'Naiwa',
    chartType: 'DX',
    difficulty: 'MASTER',
    diffIndex: 5,
    constant: '12.0',
    constantNum: 12.0,
    level: '12',
    chartFormat: 'simai',
    chartUrl: DEFAULT_MOTION_PROFILE.chartUrl,
    inlineChartText: BUILTIN_DEMO_MAIDATA,
    audioUrl: '',
    jacketUrl: '',
    audioOffsetSec: 0.8,
    refBvid: '',
    source: 'builtin',
    profile: { ...DEFAULT_MOTION_PROFILE },
  },
];

let activeCatalog: SongCatalogEntry[] = [...SONG_CATALOG];
let activeCatalogMeta: {
  mode: 'hdd' | 'builtin' | 'local';
  songCount: number;
  chartCount: number;
  hddMessage?: string;
} = {
  mode: 'builtin',
  songCount: new Set(SONG_CATALOG.map((s) => s.shortId)).size,
  chartCount: SONG_CATALOG.length,
};

const SLOT_TO_KEY_SUFFIX: Record<number, string> = {
  0: 'bas',
  1: 'adv',
  2: 'exp',
  3: 'mas',
  4: 'rem',
  5: 'utg',
};

export function getActiveCatalog(): SongCatalogEntry[] {
  return activeCatalog;
}

export function getActiveCatalogMeta(): typeof activeCatalogMeta {
  return activeCatalogMeta;
}

export function findSongByKey(key: string): SongCatalogEntry {
  return (
    activeCatalog.find((s) => s.key === key) ??
    SONG_CATALOG.find((s) => s.key === key) ??
    activeCatalog[0] ??
    SONG_CATALOG[0]
  );
}

/**
 * Attempt to hydrate the full catalog from the backend HDD adapter (`/api/catalog`).
 * Falls back transparently to the built-in original demo pattern when no HDD is mounted.
 */
export async function hydrateCatalogFromServer(): Promise<typeof activeCatalogMeta> {
  try {
    const res = await fetch('/api/catalog', { cache: 'no-cache' });
    if (!res.ok) return activeCatalogMeta;
    const data = (await res.json()) as HddCatalogApiResponse;
    if ((data.mode !== 'hdd' && data.mode !== 'local') || !Array.isArray(data.songs) || data.songs.length === 0) {
      activeCatalogMeta = {
        mode: 'builtin',
        songCount: new Set(SONG_CATALOG.map((s) => s.shortId)).size,
        chartCount: SONG_CATALOG.length,
        hddMessage: data.hddMessage,
      };
      return activeCatalogMeta;
    }

    const entries: SongCatalogEntry[] = [];
    for (const song of data.songs) {
      for (const ch of song.charts) {
        const suffix = song.chartType === 'UTAGE' ? 'utg' : (SLOT_TO_KEY_SUFFIX[ch.slot] ?? `d${ch.slot}`);
        const key = ch.key || `${song.musicId}_${suffix}`;
        entries.push({
          key,
          shortId: String(song.musicId),
          musicId: song.musicId,
          cueId: song.cueId,
          title: song.title,
          artist: song.artist,
          genre: song.genre,
          version: song.version,
          versionId: song.versionId,
          chartType: song.chartType,
          bpm: song.bpm,
          designer: ch.designer,
          difficulty: ch.difficulty,
          diffIndex: ch.slot + 2,
          constant: ch.constant,
          constantNum: ch.constantNum,
          level: ch.level,
          chartFormat: 'ma2',
          chartUrl: ch.chartUrl,
          audioUrl: song.audioUrl,
          jacketUrl: song.jacketUrl,
          audioOffsetSec: 0.0333,
          refBvid: '',
          source: data.mode === 'local' ? 'builtin' : 'hdd',
          profile: makeProfile(
            key,
            song.title,
            song.artist,
            ch.difficulty,
            ch.level,
            ch.chartUrl,
            song.audioUrl,
            song.jacketUrl,
            0.0333
          ),
        });
      }
    }

    // Sort descending by constant, then Re:MASTER > MASTER > EXPERT > ADVANCED > BASIC, then musicId desc
    const diffRank: Record<string, number> = {
      'Re:MASTER': 5,
      MASTER: 4,
      EXPERT: 3,
      ADVANCED: 2,
      BASIC: 1,
      UTAGE: 0,
    };
    entries.sort(
      (a, b) =>
        (b.constantNum ?? 0) - (a.constantNum ?? 0) ||
        (diffRank[b.difficulty] ?? 0) - (diffRank[a.difficulty] ?? 0) ||
        (b.musicId ?? 0) - (a.musicId ?? 0)
    );

    if (data.mode === 'local') {
      const keys = new Set(entries.map((entry) => entry.key));
      entries.push(...SONG_CATALOG.filter((entry) => !keys.has(entry.key)));
    }
    activeCatalog = entries;
    activeCatalogMeta = {
      mode: data.mode,
      songCount: data.mode === 'local' ? new Set(entries.map((entry) => entry.shortId)).size : data.songCount || data.songs.length,
      chartCount: entries.length,
      hddMessage: data.hddMessage,
    };
    return activeCatalogMeta;
  } catch {
    return activeCatalogMeta;
  }
}
