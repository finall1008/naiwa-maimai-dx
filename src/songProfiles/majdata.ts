import type { SongDifficultyName } from './catalog';

export type MajdataSortMode =
  | 'timep'
  | ''
  | 'scorep'
  | 'playp'
  | 'likep'
  | 'commp';

export interface MajdataChartItem {
  id: string;
  title: string;
  artist: string;
  designer: string;
  description?: string;
  levels: (string | null)[];
  uploader: string;
  timestamp: string;
  hash?: string;
  tags?: string[];
  publicTags?: string[];
}

export interface MajdataDifficultySlot {
  diffIndex: number; // 1..7 -> simai &inote_<diffIndex>
  difficulty: SongDifficultyName;
  level: string;
}

const SLOT_DIFF_NAMES: readonly SongDifficultyName[] = [
  'EASY',
  'BASIC',
  'ADVANCED',
  'EXPERT',
  'MASTER',
  'Re:MASTER',
  'UTAGE',
];

const PREFERRED_DIFF_ORDER = [6, 5, 7, 4, 3, 2, 1];

const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;

/**
 * Extract a Majdata.Net chart UUID from a pasted URL (e.g. `https://majdata.net/song?id=...`,
 * `https://cdn.majdata.net/MaiCharts/...`) or a bare UUID string.
 */
export function extractMajdataChartId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const idParam = url.searchParams.get('id');
      if (idParam && UUID_RE.test(idParam)) {
        return idParam.match(UUID_RE)![0];
      }
      const pathMatch = url.pathname.match(UUID_RE);
      if (pathMatch) return pathMatch[0];
    } catch {
      // Fallback to raw UUID regex below
    }
  }

  if (/^[0-9a-fA-F-]{36}$/.test(trimmed) && UUID_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function extractMajdataSlots(
  levels: (string | null)[] | undefined
): MajdataDifficultySlot[] {
  if (!Array.isArray(levels)) return [];
  const slots: MajdataDifficultySlot[] = [];
  for (let i = 0; i < Math.min(levels.length, SLOT_DIFF_NAMES.length); i++) {
    const raw = levels[i];
    const lv = typeof raw === 'string' ? raw.trim() : '';
    if (!lv) continue;
    slots.push({
      diffIndex: i + 1,
      difficulty: SLOT_DIFF_NAMES[i],
      level: lv,
    });
  }
  return slots;
}

export function pickPreferredMajdataSlot(
  slots: MajdataDifficultySlot[]
): MajdataDifficultySlot | null {
  if (slots.length === 0) return null;
  for (const idx of PREFERRED_DIFF_ORDER) {
    const found = slots.find((s) => s.diffIndex === idx);
    if (found) return found;
  }
  return slots[slots.length - 1];
}

export function diffIndexToName(diffIndex: number): SongDifficultyName {
  return SLOT_DIFF_NAMES[diffIndex - 1] ?? 'MASTER';
}

function withVersion(url: string, hash?: string): string {
  if (!hash) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}v=${encodeURIComponent(hash)}`;
}

export function majdataChartUrl(chartId: string, hash?: string): string {
  return withVersion(`/api/majdata/charts/${encodeURIComponent(chartId)}/chart`, hash);
}

export function majdataTrackUrl(chartId: string, hash?: string): string {
  return withVersion(`/api/majdata/charts/${encodeURIComponent(chartId)}/track`, hash);
}

export function majdataImageUrl(chartId: string, full = false, hash?: string): string {
  const base = `/api/majdata/charts/${encodeURIComponent(chartId)}/image${full ? '?full=1' : ''}`;
  return withVersion(base, hash);
}

export function majdataWebUrl(chartId: string): string {
  return `https://majdata.net/song?id=${encodeURIComponent(chartId)}`;
}

export async function fetchMajdataList(params: {
  search?: string;
  sort?: MajdataSortMode;
  page?: number;
  signal?: AbortSignal;
}): Promise<MajdataChartItem[]> {
  const search = (params.search ?? '').trim();
  const sort = params.sort ?? 'timep';
  const page = Math.max(0, params.page ?? 0);
  const ranking = sort === 'scorep' && !search ? '1' : '0';
  const qs = new URLSearchParams({
    search,
    sort,
    page: String(page),
    ranking,
  });
  const res = await fetch(`/api/majdata/list?${qs.toString()}`, {
    signal: params.signal,
  });
  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(`Majdata.Net 列表拉取失败 (HTTP ${res.status})${msg ? `: ${msg.slice(0, 120)}` : ''}`);
  }
  const data = (await res.json()) as unknown;
  if (!Array.isArray(data)) {
    throw new Error('Majdata.Net 返回了非预期的列表格式');
  }
  return data as MajdataChartItem[];
}

export async function fetchMajdataSummary(
  chartId: string,
  signal?: AbortSignal
): Promise<MajdataChartItem> {
  const res = await fetch(`/api/majdata/charts/${encodeURIComponent(chartId)}/summary`, {
    signal,
  });
  if (!res.ok) {
    throw new Error(`未找到该 Majdata.Net 谱面 (HTTP ${res.status})`);
  }
  return (await res.json()) as MajdataChartItem;
}
