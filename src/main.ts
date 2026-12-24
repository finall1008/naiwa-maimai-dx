import './style.css';
import {
  NaiwaMaimaiApp,
  type CameraPreset,
  type ChoreographySourceMode,
  type HudSnapshot,
} from './render/sceneApp';
import { DEFAULT_NOTE_SPEED, type NoteSpeedValue } from './render/screenRenderer';
import { computeSha256Hex, peekAuthoredChoreographyMeta } from './core/authoredPlan';
import { inspectSimaiMaidata, type SimaiMetadata } from './core/simaiParser';
import type { PlanDiagnostics } from './core/types';
import {
  getActiveCatalog,
  getActiveCatalogMeta,
  hydrateCatalogFromServer,
  type SongCatalogEntry,
  type SongDifficultyName,
} from './songProfiles/catalog';
import {
  extractMajdataChartId,
  extractMajdataSlots,
  fetchMajdataList,
  fetchMajdataSummary,
  majdataChartUrl,
  majdataImageUrl,
  majdataTrackUrl,
  majdataWebUrl,
  pickPreferredMajdataSlot,
  type MajdataChartItem,
  type MajdataDifficultySlot,
  type MajdataSortMode,
} from './songProfiles/majdata';

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, '0')}`;
}

const rootEl = document.getElementById('viewport')!;
const songTitleEl = document.getElementById('song-title-text')!;
const songDiffPillEl = document.getElementById('song-diff-pill')!;
const choreoModePillEl = document.getElementById('choreo-mode-pill')!;
const catalogHeadingEl = document.getElementById('catalog-heading')!;
const hddStatusBannerEl = document.getElementById('hdd-status-banner')!;
const songSearchInput = document.getElementById('song-search') as HTMLInputElement;
const filterDiffSelect = document.getElementById('filter-diff') as HTMLSelectElement;
const filterLevelSelect = document.getElementById('filter-level') as HTMLSelectElement;
const filterConstantSelect = document.getElementById('filter-constant') as HTMLSelectElement;
const filterVersionSelect = document.getElementById('filter-version') as HTMLSelectElement;
const catalogMatchCountEl = document.getElementById('catalog-match-count')!;
const songListEl = document.getElementById('song-list')!;
const playBtn = document.getElementById('btn-play') as HTMLButtonElement;
const resetBtn = document.getElementById('btn-reset') as HTMLButtonElement;
const seekSlider = document.getElementById('seek-slider') as HTMLInputElement;
const timeLabel = document.getElementById('time-label')!;
const bpmLabel = document.getElementById('bpm-label')!;

const achEl = document.getElementById('score-ach')!;
const rankEl = document.getElementById('score-rank')!;
const comboEl = document.getElementById('score-combo')!;
const dxEl = document.getElementById('score-dx')!;
const countsEl = document.getElementById('score-counts')!;

const bioSpeedEl = document.getElementById('bio-speed')!;
const bioPeakEl = document.getElementById('bio-peak')!;
const bioElbowEl = document.getElementById('bio-elbow')!;
const bioClearEl = document.getElementById('bio-clear')!;
const bioViolEl = document.getElementById('bio-viol')!;
const btnLedsEl = document.getElementById('btn-leds')!;
const techLeftEl = document.getElementById('tech-left')!;
const techRightEl = document.getElementById('tech-right')!;
const diagChoreoModeEl = document.getElementById('diag-choreo-mode')!;
const diagStatusEl = document.getElementById('diag-status')!;
const diagRepairEl = document.getElementById('diag-repair')!;
const diagPlayabilityEl = document.getElementById('diag-playability')!;
const diagStressEl = document.getElementById('diag-stress')!;
const diagVisualEl = document.getElementById('diag-visual')!;
const diagSlidesEl = document.getElementById('diag-slides')!;
const diagMotionEl = document.getElementById('diag-motion')!;
const diagIssuesBoxEl = document.getElementById('diag-issues-box')!;
const cntTabPhysicalEl = document.getElementById('cnt-tab-physical')!;
const cntTabPlayabilityEl = document.getElementById('cnt-tab-playability')!;
const cntTabVisualEl = document.getElementById('cnt-tab-visual')!;
const seekMarkersEl = document.getElementById('seek-markers')!;
const prevIssueBtn = document.getElementById('btn-prev-issue') as HTMLButtonElement;
const nextIssueBtn = document.getElementById('btn-next-issue') as HTMLButtonElement;
const exportDiagBtn = document.getElementById('btn-export-diag') as HTMLButtonElement;

const localDropZoneEl = document.getElementById('local-drop-zone')!;
const localChartInput = document.getElementById('local-chart-input') as HTMLInputElement;
const localAudioInput = document.getElementById('local-audio-input') as HTMLInputElement;
const localJacketInput = document.getElementById('local-jacket-input') as HTMLInputElement;
const localChoreoInput = document.getElementById('local-choreo-input') as HTMLInputElement;
const localChartNameEl = document.getElementById('local-chart-name')!;
const localAudioNameEl = document.getElementById('local-audio-name')!;
const localJacketNameEl = document.getElementById('local-jacket-name')!;
const localChoreoNameEl = document.getElementById('local-choreo-name')!;
const clearChoreoBtn = document.getElementById('btn-clear-choreo') as HTMLButtonElement;
const localMetaBoxEl = document.getElementById('local-meta-box')!;
const localMetaTitleEl = document.getElementById('local-meta-title')!;
const localMetaArtistEl = document.getElementById('local-meta-artist')!;
const localDiffSelect = document.getElementById('local-diff-select') as HTMLSelectElement;
const loadLocalBtn = document.getElementById('btn-load-local') as HTMLButtonElement;
const localStatusEl = document.getElementById('local-status')!;

const majdataStatusEl = document.getElementById('majdata-status')!;
const majdataSearchInput = document.getElementById('majdata-search') as HTMLInputElement;
const majdataSearchBtn = document.getElementById('btn-majdata-search') as HTMLButtonElement;
const majdataSortSelect = document.getElementById('majdata-sort') as HTMLSelectElement;
const majdataCountEl = document.getElementById('majdata-count')!;
const majdataListEl = document.getElementById('majdata-list')!;

let currentSongKey = 'demo_warmup';
let localChartLoaded = false;
let filteredEntries: SongCatalogEntry[] = [];
let renderedLimit = 80;
const PAGE_SIZE = 80;

function diffToCss(diff: string): string {
  switch (diff) {
    case 'EASY':
      return 'eas';
    case 'BASIC':
      return 'bas';
    case 'ADVANCED':
      return 'adv';
    case 'EXPERT':
      return 'exp';
    case 'MASTER':
      return 'mas';
    case 'Re:MASTER':
      return 'rem';
    case 'UTAGE':
      return 'utg';
    default:
      return 'mas';
  }
}

function diffShortLabel(diff: string): string {
  switch (diff) {
    case 'EASY':
      return 'EAS';
    case 'BASIC':
      return 'BAS';
    case 'ADVANCED':
      return 'ADV';
    case 'EXPERT':
      return 'EXP';
    case 'MASTER':
      return 'MAS';
    case 'Re:MASTER':
      return 'Re:M';
    case 'UTAGE':
      return '宴';
    default:
      return diff;
  }
}

function populateVersionFilter(): void {
  const prevVal = filterVersionSelect.value;
  const catalog = getActiveCatalog();
  const versionIds = new Map<string, number>();
  for (const s of catalog) {
    if (!s.version) continue;
    const prev = versionIds.get(s.version);
    if (prev === undefined || (s.versionId ?? -1) > prev) {
      versionIds.set(s.version, s.versionId ?? -1);
    }
  }
  const versions = Array.from(versionIds.keys()).sort((a, b) => {
    const diff = (versionIds.get(b) ?? -1) - (versionIds.get(a) ?? -1);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  filterVersionSelect.innerHTML = '<option value="ALL">全部版本</option>';
  for (const v of versions) {
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = v;
    filterVersionSelect.appendChild(opt);
  }
  filterVersionSelect.style.display = versions.length > 0 ? '' : 'none';
  if (versions.includes(prevVal)) filterVersionSelect.value = prevVal;
}

// Fixed-width constant bands (min inclusive, max exclusive); null means spanning every constant or <12.
function levelBandRange(band: string): [number, number] | null {
  switch (band) {
    case '15.0':
      return [15.0, 15.1];
    case '14.6':
      return [14.6, 15.0];
    case '14.0':
      return [14.0, 14.6];
    case '13.6':
      return [13.6, 14.0];
    case '13.0':
      return [13.0, 13.6];
    case '12.0':
      return [12.0, 13.0];
    default:
      return null;
  }
}

function constantValueOf(entry: SongCatalogEntry): number {
  return entry.constantNum ?? (parseFloat(entry.constant) || 0);
}

function populateConstantFilter(resetSelection: boolean): void {
  const prevVal = resetSelection ? 'ALL' : filterConstantSelect.value;
  const band = filterLevelSelect.value;
  const catalog = getActiveCatalog();
  let values: number[] = [];
  const range = levelBandRange(band);
  if (range) {
    const count = Math.round((range[1] - range[0]) * 10);
    for (let i = 0; i < count; i++) values.push(Math.round((range[0] + i * 0.1) * 10) / 10);
  } else {
    const seen = new Set<string>();
    for (const entry of catalog) {
      if (!matchesLevelFilter(entry, band)) continue;
      const c = constantValueOf(entry);
      if (c <= 0) continue;
      seen.add(c.toFixed(1));
    }
    values = Array.from(seen)
      .map((v) => parseFloat(v))
      .sort((a, b) => b - a);
  }
  filterConstantSelect.innerHTML = '<option value="ALL">全部具体定数</option>';
  for (const v of values) {
    const opt = document.createElement('option');
    opt.value = v.toFixed(1);
    opt.textContent = v.toFixed(1);
    filterConstantSelect.appendChild(opt);
  }
  filterConstantSelect.style.display = values.length > 0 ? '' : 'none';
  if (values.some((v) => v.toFixed(1) === prevVal)) {
    filterConstantSelect.value = prevVal;
  } else {
    filterConstantSelect.value = 'ALL';
  }
}

function matchesLevelFilter(entry: SongCatalogEntry, band: string): boolean {
  if (band === 'ALL') return true;
  const c = entry.constantNum ?? (parseFloat(entry.constant) || 0);
  switch (band) {
    case '15.0':
      return c >= 15.0;
    case '14.6':
      return c >= 14.6 && c < 15.0;
    case '14.0':
      return c >= 14.0 && c < 14.6;
    case '13.6':
      return c >= 13.6 && c < 14.0;
    case '13.0':
      return c >= 13.0 && c < 13.6;
    case '12.0':
      return c >= 12.0 && c < 13.0;
    case '0':
      return c < 12.0;
    default:
      return true;
  }
}

function updateCatalogHeader(): void {
  const meta = getActiveCatalogMeta();
  if (meta.mode === 'local') {
    setText(catalogHeadingEl, `本地曲库（${meta.songCount} 曲 · ${meta.chartCount} 谱）`);
    hddStatusBannerEl.hidden = true;
  } else if (meta.mode === 'hdd') {
    setText(
      catalogHeadingEl,
      `HDD 全曲库（${meta.songCount} 曲 · ${meta.chartCount} 谱）`
    );
    hddStatusBannerEl.hidden = true;
  } else {
    setText(catalogHeadingEl, `内置示例（未挂载 HDD · ${meta.chartCount} 谱）`);
    if (meta.hddMessage && !meta.hddMessage.includes('未挂载')) {
      hddStatusBannerEl.hidden = false;
      hddStatusBannerEl.textContent = meta.hddMessage;
      hddStatusBannerEl.className = meta.hddMessage.includes('失败')
        ? 'hdd-status-banner error'
        : 'hdd-status-banner';
    } else {
      hddStatusBannerEl.hidden = false;
      hddStatusBannerEl.className = 'hdd-status-banner';
      hddStatusBannerEl.textContent =
        '未挂载本地 HDD 曲库：可切到上方「Majdata.Net」在线选谱即打，或「本地导入」自有谱面。';
    }
  }
}

let selectSongHandler: ((entry: SongCatalogEntry) => Promise<void>) | null = null;

function renderSongList(resetLimit = false): void {
  if (resetLimit) renderedLimit = PAGE_SIZE;
  const q = songSearchInput.value.trim().toLowerCase();
  const diffFilter = filterDiffSelect.value;
  const levelFilter = filterLevelSelect.value;
  const constantFilter = filterConstantSelect.value;
  const verFilter = filterVersionSelect.value;
  const catalog = getActiveCatalog();

  filteredEntries = catalog.filter((entry) => {
    if (diffFilter === 'MAIN') {
      if (entry.difficulty === 'UTAGE') return false;
    } else if (diffFilter !== 'ALL' && entry.difficulty !== diffFilter) {
      return false;
    }
    if (!matchesLevelFilter(entry, levelFilter)) return false;
    if (constantFilter !== 'ALL' && constantValueOf(entry).toFixed(1) !== constantFilter) return false;
    if (verFilter !== 'ALL' && entry.version !== verFilter) return false;
    if (q) {
      const hay = `${entry.title} ${entry.artist} ${entry.shortId} ${entry.constant} ${entry.version ?? ''} ${entry.genre ?? ''} ${entry.designer ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  setText(catalogMatchCountEl, `${filteredEntries.length} 谱`);
  songListEl.innerHTML = '';

  if (filteredEntries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'song-list-empty';
    empty.textContent = '没有匹配的谱面，请放宽搜索或筛选条件';
    songListEl.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  const slice = filteredEntries.slice(0, renderedLimit);
  for (const entry of slice) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = entry.key === currentSongKey ? 'song-row active' : 'song-row';
    btn.dataset.key = entry.key;

    const top = document.createElement('div');
    top.className = 'song-row-top';

    const dTag = document.createElement('span');
    dTag.className = `mini-diff ${diffToCss(entry.difficulty)}`;
    dTag.textContent = `${diffShortLabel(entry.difficulty)} ${entry.constant}`;
    top.appendChild(dTag);

    if (entry.chartType) {
      const tTag = document.createElement('span');
      tTag.className = `mini-tag ${entry.chartType.toLowerCase()}`;
      tTag.textContent = entry.chartType;
      top.appendChild(tTag);
    }

    const titleSpan = document.createElement('span');
    titleSpan.className = 'song-row-title';
    titleSpan.textContent = entry.title;
    top.appendChild(titleSpan);
    btn.appendChild(top);

    const sub = document.createElement('div');
    sub.className = 'song-row-sub';
    const metaParts = [entry.artist || '未知曲师'];
    if (entry.version) metaParts.push(entry.version);
    if (entry.shortId) metaParts.push(`#${entry.shortId}`);
    sub.textContent = metaParts.join(' · ');
    btn.appendChild(sub);

    btn.addEventListener('click', () => {
      if (selectSongHandler) void selectSongHandler(entry);
    });
    frag.appendChild(btn);
  }

  if (filteredEntries.length > renderedLimit) {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'chip';
    moreBtn.textContent = `加载更多（还有 ${filteredEntries.length - renderedLimit} 谱）`;
    moreBtn.addEventListener('click', () => {
      renderedLimit += PAGE_SIZE;
      renderSongList(false);
    });
    frag.appendChild(moreBtn);
  }

  songListEl.appendChild(frag);
}

type DiagTabKey = 'physical' | 'playability' | 'visual';

interface JumpableIssueItem {
  time: number;
  label: string;
  title: string;
  chipClass: string;
  markerClass: string;
}

let isSeeking = false;
let lastRenderedDiag: PlanDiagnostics | null = null;
let lastRenderedMode: ChoreographySourceMode | null = null;
let lastRenderedAuthoredName: string | null = null;
let lastRenderedInnerOnly: boolean | null = null;
let lastDurationSec = 1;
let lastCountsHtml = '';
let lastBtnLedsHtml = '';
let activeDiagTab: DiagTabKey = 'physical';
let currentIssues: JumpableIssueItem[] = [];
let issueCursor = -1;

function jumpToTime(timeSec: number): void {
  app.seekTo(Math.max(0, timeSec - 1.2));
}

function scoreToneClass(score: number): string {
  if (score >= 82) return 'val ok';
  if (score >= 62) return 'val mid';
  return 'val warn';
}

function collectTabIssues(diag: PlanDiagnostics, tab: DiagTabKey): JumpableIssueItem[] {
  if (tab === 'physical') {
    return diag.problems.map((iss) => ({
      time: iss.time,
      label: `#${iss.noteId} ${fmtTime(iss.time)} ${iss.grade === 'MISS' ? 'MISS' : iss.deltaMs.toFixed(0) + 'ms'}`,
      title: `${iss.reason} (${iss.culpritSide ?? '-'}:${iss.culpritTaskId ?? '-'})`,
      chipClass: 'issue-chip',
      markerClass:
        iss.grade === 'MISS'
          ? 'miss'
          : iss.grade === 'GOOD'
            ? 'good'
            : iss.grade.startsWith('GREAT')
              ? 'great'
              : 'breakp',
    }));
  }
  if (tab === 'playability') {
    return (diag.playability?.ergonomicIssues ?? []).map((iss) => ({
      time: iss.time,
      label: `${fmtTime(iss.time)} B${iss.bar} ${iss.category}`,
      title: `[${iss.severity}] ${iss.message}`,
      chipClass:
        iss.severity === 'error'
          ? 'issue-chip'
          : iss.severity === 'warn'
            ? 'issue-chip warn'
            : 'issue-chip info',
      markerClass: 'ergo',
    }));
  }
  return (diag.visual?.visualIssues ?? []).map((iss) => ({
    time: iss.time,
    label: `${fmtTime(iss.time)} B${iss.bar} ${iss.category}`,
    title: `[${iss.severity}] ${iss.message}`,
    chipClass:
      iss.severity === 'error'
        ? 'issue-chip'
        : iss.severity === 'warn'
          ? 'issue-chip warn'
          : 'issue-chip info',
    markerClass: 'vis',
  }));
}

function renderActiveDiagTab(): void {
  if (!lastRenderedDiag) return;
  const diag = lastRenderedDiag;
  currentIssues = collectTabIssues(diag, activeDiagTab);
  issueCursor = -1;

  document.querySelectorAll<HTMLButtonElement>('[data-diag-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.diagTab === activeDiagTab);
  });

  diagIssuesBoxEl.innerHTML = '';
  seekMarkersEl.innerHTML = '';

  if (currentIssues.length === 0) {
    const ok = document.createElement('div');
    ok.className = 'diag-ok-badge';
    ok.textContent =
      activeDiagTab === 'physical'
        ? '全曲 0 物理失误 · 101.0000% AP+'
        : activeDiagTab === 'playability'
          ? '未检出明显顺手度问题'
          : '未检出明显视觉引导问题';
    diagIssuesBoxEl.appendChild(ok);
    prevIssueBtn.disabled = true;
    nextIssueBtn.disabled = true;
    return;
  }

  prevIssueBtn.disabled = false;
  nextIssueBtn.disabled = false;

  for (const iss of currentIssues.slice(0, 20)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = iss.chipClass;
    btn.textContent = iss.label;
    btn.title = iss.title;
    btn.addEventListener('click', () => jumpToTime(iss.time));
    diagIssuesBoxEl.appendChild(btn);
  }

  const dur = Math.max(1, lastDurationSec);
  for (const iss of currentIssues.slice(0, 60)) {
    const m = document.createElement('button');
    m.type = 'button';
    m.className = `seek-marker ${iss.markerClass}`;
    m.style.left = `${Math.max(0, Math.min(100, (iss.time / dur) * 100)).toFixed(2)}%`;
    m.title = `${iss.label} — ${iss.title}`;
    m.addEventListener('click', (ev) => {
      ev.stopPropagation();
      jumpToTime(iss.time);
    });
    seekMarkersEl.appendChild(m);
  }
}

function renderDiagnosticsPanel(
  diag: PlanDiagnostics,
  durationSec: number,
  mode: ChoreographySourceMode,
  authoredFileName: string | null,
  innerScreenOnly: boolean
): void {
  lastRenderedDiag = diag;
  lastRenderedMode = mode;
  lastRenderedAuthoredName = authoredFileName;
  lastRenderedInnerOnly = innerScreenOnly;
  lastDurationSec = durationSec;

  if (mode === 'authored') {
    diagChoreoModeEl.textContent = `指定手法 (${authoredFileName || 'choreography.json'})`;
    diagChoreoModeEl.className = 'val authored';
  } else if (innerScreenOnly) {
    diagChoreoModeEl.textContent = '自动编舞 · 纯内屏';
    diagChoreoModeEl.className = 'val ok';
  } else {
    diagChoreoModeEl.textContent = '自动编舞';
    diagChoreoModeEl.className = 'val';
  }

  diagStatusEl.textContent = diag.isSolved
    ? diag.allCriticalPerfect
      ? '全CP已解 (AP+)'
      : 'AP+ 已解'
    : diag.isExecutable
      ? '可执行 (含非AP+)'
      : '存在约束违规';
  diagStatusEl.className = diag.isSolved ? 'val ok' : 'val warn';

  diagRepairEl.textContent =
    mode === 'authored'
      ? '已跳过（固定指定时间轴）'
      : diag.repair.roundsRun > 0
        ? `${diag.repair.roundsRun}轮 (${diag.repair.initialProblems}→${diag.repair.finalProblems})`
        : `直通 (${diag.repair.finalProblems} 失误)`;

  if (diag.playability) {
    const pl = diag.playability;
    const ss = pl.speedStress;
    diagPlayabilityEl.textContent = `${pl.playabilityScore.toFixed(1)} / 100`;
    diagPlayabilityEl.className = scoreToneClass(pl.playabilityScore);
    diagStressEl.textContent =
      ss.achievementDrop < 0.0001 && ss.missCount === 0
        ? `${ss.achievement.toFixed(2)}% (零崩盘)`
        : `${ss.achievement.toFixed(2)}% (-${ss.achievementDrop.toFixed(2)}% / M:${ss.missCount})`;
    diagStressEl.className =
      ss.missCount === 0 && ss.achievementDrop < 0.1
        ? 'val ok'
        : ss.missCount <= 3
          ? 'val mid'
          : 'val warn';
  } else {
    diagPlayabilityEl.textContent = '-';
    diagPlayabilityEl.className = 'val';
    diagStressEl.textContent = '-';
    diagStressEl.className = 'val';
  }

  if (diag.visual) {
    const vis = diag.visual;
    diagVisualEl.textContent = `${vis.visualScore.toFixed(1)} / 100 (峰值${vis.metrics.peakOnScreenNotes} · 遮挡${vis.metrics.occludedNoteCount})`;
    diagVisualEl.className = scoreToneClass(vis.visualScore);
  } else {
    diagVisualEl.textContent = '-';
    diagVisualEl.className = 'val';
  }

  const cont = diag.slideConnections.filter((c) => c.continuous).length;
  const relay = diag.slideConnections.filter((c) => c.isRelay).length;
  diagSlidesEl.textContent =
    diag.slideConnections.length > 0
      ? `续滑 ${cont} / 接力 ${relay} (共${diag.slideConnections.length})`
      : '无1对1接缝';

  const totalDist = diag.motion.leftDistanceM + diag.motion.rightDistanceM;
  diagMotionEl.textContent = `${totalDist.toFixed(1)}m (交叉 ${diag.motion.crossoverDurationSec.toFixed(1)}s)`;

  cntTabPhysicalEl.textContent = String(diag.problems.length);
  cntTabPlayabilityEl.textContent = String(diag.playability?.ergonomicIssues.length ?? 0);
  cntTabVisualEl.textContent = String(diag.visual?.visualIssues.length ?? 0);

  renderActiveDiagTab();
}

function setText(el: Element, value: string): void {
  if (el.textContent !== value) el.textContent = value;
}

function setClass(el: Element, value: string): void {
  if (el.className !== value) el.className = value;
}

function renderHud(snap: HudSnapshot): void {
  setText(songTitleEl, snap.songTitle);
  setText(songDiffPillEl, `${snap.songDifficulty} ${snap.songConstant}`);
  setClass(songDiffPillEl, `diff-pill ${diffToCss(snap.songDifficulty)}`);
  if (snap.choreographyMode === 'authored') {
    setText(choreoModePillEl, '指定手法');
    setClass(choreoModePillEl, 'choreo-pill authored');
    choreoModePillEl.setAttribute(
      'title',
      `当前使用指定动作文件：${snap.authoredFileName || 'choreography.json'}（已跳过自动编舞/优化/修复）`
    );
  } else if (snap.innerScreenOnly) {
    setText(choreoModePillEl, '纯内屏');
    setClass(choreoModePillEl, 'choreo-pill auto');
    choreoModePillEl.setAttribute(
      'title',
      '纯内屏模式：默认只打内屏；纯内屏会掉分的位置自动保留外键'
    );
  } else {
    setText(choreoModePillEl, '自动编舞');
    setClass(choreoModePillEl, 'choreo-pill auto');
    choreoModePillEl.setAttribute('title', '当前由自动编舞引擎规划');
  }

  setText(
    playBtn,
    snap.audioBuffering ? '缓冲音频...' : snap.playing ? '暂停' : '开始打歌'
  );
  setText(timeLabel, `${fmtTime(snap.timeSec)} / ${fmtTime(snap.durationSec)}`);
  setText(bpmLabel, `BPM ${snap.bpm.toFixed(1)}`);

  if (!isSeeking) {
    const maxStr = String(snap.durationSec.toFixed(1));
    const valStr = String(snap.timeSec.toFixed(2));
    if (seekSlider.max !== maxStr) seekSlider.max = maxStr;
    if (seekSlider.value !== valStr) seekSlider.value = valStr;
  }

  const sc = snap.score;
  setText(achEl, `${sc.achievement.toFixed(4)}%`);
  const isAPPlus = sc.isAPPlusPace;
  const isFinished = sc.judgedCount >= sc.totalNotes;
  const rankText = isFinished
    ? isAPPlus
      ? `${sc.rank} · AP+`
      : sc.rank
    : isAPPlus
      ? 'AP+ 领跑中'
      : sc.rank;
  setText(rankEl, rankText);
  setClass(rankEl, isAPPlus ? 'badge gold' : 'badge cyan');
  setText(comboEl, `${sc.combo} / ${sc.totalNotes} (Max ${sc.maxCombo})`);
  setText(dxEl, `${sc.dxScore} / ${sc.dxScoreMax}`);
  const countsHtml =
    `<span class="c-cp">CP ${sc.counts.critical}</span>` +
    `<span class="c-p">P ${sc.counts.perfect}</span>` +
    `<span class="c-g">G ${sc.counts.great}</span>` +
    `<span class="c-good">Good ${sc.counts.good}</span>` +
    `<span class="c-miss">Miss ${sc.counts.miss}</span>`;
  if (countsHtml !== lastCountsHtml) {
    lastCountsHtml = countsHtml;
    countsEl.innerHTML = countsHtml;
  }

  const b = snap.bio;
  setText(bioSpeedEl, `L ${b.leftHandSpeed.toFixed(2)} / R ${b.rightHandSpeed.toFixed(2)} m/s`);
  setText(bioPeakEl, `L ${b.peakLeftHandSpeed.toFixed(2)} / R ${b.peakRightHandSpeed.toFixed(2)} m/s`);
  setText(bioElbowEl, `L ${b.leftElbowDeg.toFixed(0)}° / R ${b.rightElbowDeg.toFixed(0)}°`);
  const panelStr = b.minPanelClearanceMm > 900 ? '-' : `${b.minPanelClearanceMm.toFixed(1)}mm`;
  const torsoStr = b.minTorsoClearanceMm > 900 ? '-' : `${b.minTorsoClearanceMm.toFixed(1)}mm`;
  const armStr = b.minForearmAxisMm > 900 ? '-' : `${b.minForearmAxisMm.toFixed(0)}mm`;
  setText(bioClearEl, `屏 ${panelStr} · 躯 ${torsoStr} · 臂距 ${armStr}`);
  setText(
    bioViolEl,
    b.violationCount === 0 ? '0 次违规 (全通过)' : `${b.violationCount} 次违规`
  );
  setClass(bioViolEl, b.violationCount === 0 ? 'val ok' : 'val warn');

  const btnLedsHtml = snap.buttons
    .map((on, i) => `<span class="led ${on ? 'on' : ''}">${i + 1}</span>`)
    .join('');
  if (btnLedsHtml !== lastBtnLedsHtml) {
    lastBtnLedsHtml = btnLedsHtml;
    btnLedsEl.innerHTML = btnLedsHtml;
  }

  setText(techLeftEl, snap.leftTechnique);
  setText(techRightEl, snap.rightTechnique);

  if (
    snap.diagnostics &&
    (snap.diagnostics !== lastRenderedDiag ||
      snap.choreographyMode !== lastRenderedMode ||
      snap.authoredFileName !== lastRenderedAuthoredName ||
      snap.innerScreenOnly !== lastRenderedInnerOnly)
  ) {
    renderDiagnosticsPanel(
      snap.diagnostics,
      snap.durationSec,
      snap.choreographyMode,
      snap.authoredFileName,
      snap.innerScreenOnly
    );
  }
}

const INNER_SCREEN_ONLY_STORAGE_KEY = 'naiwa.maimai.innerScreenOnly.v1';
const CHARACTER_MODEL_STORAGE_KEY = 'naiwa.maimai.characterModel.v1';
let innerScreenOnly = false;
let characterModel: 'naiwa' | 'stick' = 'naiwa';
try {
  innerScreenOnly = localStorage.getItem(INNER_SCREEN_ONLY_STORAGE_KEY) === '1';
  characterModel = localStorage.getItem(CHARACTER_MODEL_STORAGE_KEY) === 'stick' ? 'stick' : 'naiwa';
} catch {
  // ignore storage errors
}
const app = new NaiwaMaimaiApp(rootEl, renderHud);
app.setInnerScreenOnly(innerScreenOnly);
app.setCharacterModel(characterModel);

(async () => {
  const loading = document.getElementById('loading-overlay')!;

  const syncCatalogUi = () => {
    updateCatalogHeader();
    populateVersionFilter();
    populateConstantFilter(false);
    renderSongList(true);
  };

  await hydrateCatalogFromServer();
  syncCatalogUi();

  // Check for ?majdata=<id_or_url>&diff=<1..7> deep link
  const initialParams = new URLSearchParams(window.location.search);
  const rawMajdataParam = initialParams.get('majdata')?.trim() || '';
  const initialMajdataId = rawMajdataParam ? extractMajdataChartId(rawMajdataParam) : null;
  const rawMajdataDiff = parseInt(initialParams.get('diff') || '', 10);
  const initialMajdataDiff =
    Number.isFinite(rawMajdataDiff) && rawMajdataDiff >= 1 && rawMajdataDiff <= 7
      ? rawMajdataDiff
      : undefined;

  const initialKey = getActiveCatalogMeta().mode === 'local'
    ? getActiveCatalog()[0].key
    : getActiveCatalog().some((s) => s.key === '11820_rem')
      ? '11820_rem'
      : (getActiveCatalog()[0]?.key ?? 'demo_warmup');
  currentSongKey = initialKey;
  await app.init(initialKey);
  renderSongList(false);
  loading.style.display = 'none';

  // Character model picker (Naiwa vs simple stick figure)
  const characterBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-character-model]'));
  const characterModelLabel = document.getElementById('character-model-label');
  const syncCharacterModelUi = () => {
    for (const btn of characterBtns) {
      btn.classList.toggle('active', btn.dataset.characterModel === characterModel);
    }
    if (characterModelLabel) {
      characterModelLabel.textContent = characterModel === 'stick' ? '火柴人' : '奶蛙';
    }
  };
  syncCharacterModelUi();
  for (const btn of characterBtns) {
    btn.addEventListener('click', () => {
      characterModel = btn.dataset.characterModel === 'stick' ? 'stick' : 'naiwa';
      try {
        localStorage.setItem(CHARACTER_MODEL_STORAGE_KEY, characterModel);
      } catch {
        // ignore storage errors
      }
      app.setCharacterModel(characterModel);
      syncCharacterModelUi();
    });
  }

  // Pure inner-screen mode toggle (persisted; re-plans current auto chart with per-note outer fallback)
  const chkInnerOnly = document.getElementById('chk-inner-only') as HTMLInputElement;
  chkInnerOnly.checked = innerScreenOnly;
  chkInnerOnly.addEventListener('change', () => {
    const enabled = chkInnerOnly.checked;
    innerScreenOnly = enabled;
    try {
      localStorage.setItem(INNER_SCREEN_ONLY_STORAGE_KEY, enabled ? '1' : '0');
    } catch {
      // ignore private mode storage errors
    }
    const prevText = loading.textContent || '';
    loading.textContent = enabled
      ? '正在规划纯内屏编舞（判定会掉分的位置自动保留外键）...'
      : '正在重新规划标准自动编舞...';
    loading.style.display = 'flex';
    chkInnerOnly.disabled = true;
    window.setTimeout(() => {
      try {
        app.setInnerScreenOnly(enabled);
      } finally {
        chkInnerOnly.disabled = false;
        loading.style.display = 'none';
        loading.textContent = prevText;
      }
    }, 30);
  });

  // If HDD is still extracting/indexing on first container boot, poll until ready and auto-unlock!
  const pollHddUntilReady = async () => {
    try {
      const res = await fetch('/api/hdd/status', { cache: 'no-store' });
      if (!res.ok) return;
      const st = (await res.json()) as { status?: string; message?: string };
      if (st.status === 'extracting' || st.status === 'indexing') {
        hddStatusBannerEl.hidden = false;
        hddStatusBannerEl.className = 'hdd-status-banner';
        hddStatusBannerEl.textContent = st.message || '正在后台解包/索引 HDD 全曲库...';
        window.setTimeout(() => void pollHddUntilReady(), 3000);
      } else if (st.status === 'ready') {
        await hydrateCatalogFromServer();
        syncCatalogUi();
      } else if (st.status === 'error') {
        hddStatusBannerEl.hidden = false;
        hddStatusBannerEl.className = 'hdd-status-banner error';
        hddStatusBannerEl.textContent = st.message || 'HDD 加载失败，已回退至内置曲库';
      }
    } catch {
      // Static mode without backend API — ignore
    }
  };
  if (getActiveCatalogMeta().mode === 'builtin') {
    void pollHddUntilReady();
  }

  playBtn.addEventListener('click', () => app.togglePlay());
  resetBtn.addEventListener('click', () => {
    app.pause();
    app.resetSimulation();
  });

  seekSlider.addEventListener('pointerdown', () => {
    isSeeking = true;
  });
  seekSlider.addEventListener('change', () => {
    isSeeking = false;
    app.seekTo(parseFloat(seekSlider.value));
  });

  // Camera preset buttons
  document.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-cam]').forEach((x) => x.classList.remove('active'));
      btn.classList.add('active');
      app.setCameraPreset(btn.dataset.cam as CameraPreset);
    });
  });

  // Speed buttons
  document.querySelectorAll<HTMLButtonElement>('[data-rate]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll<HTMLButtonElement>('[data-rate]').forEach((x) => x.classList.remove('active'));
      btn.classList.add('active');
      app.setPlaybackRate(parseFloat(btn.dataset.rate!));
    });
  });

  // Original-style TAP SPEED / TOUCH SPEED options (1.00..10.00 by 0.25 + SONIC)
  const tapSpeedRange = document.getElementById('tap-speed-range') as HTMLInputElement;
  const touchSpeedRange = document.getElementById('touch-speed-range') as HTMLInputElement;
  const tapSpeedValueEl = document.getElementById('tap-speed-value')!;
  const touchSpeedValueEl = document.getElementById('touch-speed-value')!;
  const tapSonicBtn = document.getElementById('btn-tap-speed-sonic') as HTMLButtonElement;
  const touchSonicBtn = document.getElementById('btn-touch-speed-sonic') as HTMLButtonElement;
  const resetNoteSpeedBtn = document.getElementById('btn-reset-note-speed') as HTMLButtonElement;
  const NOTE_SPEED_STORAGE_KEY = 'naiwa.maimai.noteSpeed.v1';
  const normalizeNoteSpeed = (v: unknown): NoteSpeedValue => {
    if (v === 'SONIC') return 'SONIC';
    const n = typeof v === 'number' ? v : parseFloat(String(v));
    if (!Number.isFinite(n)) return DEFAULT_NOTE_SPEED;
    return Math.round(Math.max(1, Math.min(10, n)) * 4) / 4;
  };
  let tapSpeed: NoteSpeedValue = DEFAULT_NOTE_SPEED;
  let touchSpeed: NoteSpeedValue = DEFAULT_NOTE_SPEED;
  let lastTapNumeric = 7.5;
  let lastTouchNumeric = 7.5;
  try {
    const raw = localStorage.getItem(NOTE_SPEED_STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as { tap?: unknown; touch?: unknown };
      tapSpeed = normalizeNoteSpeed(saved.tap ?? DEFAULT_NOTE_SPEED);
      touchSpeed = normalizeNoteSpeed(saved.touch ?? DEFAULT_NOTE_SPEED);
      if (typeof tapSpeed === 'number') lastTapNumeric = tapSpeed;
      if (typeof touchSpeed === 'number') lastTouchNumeric = touchSpeed;
    }
  } catch {
    // ignore unavailable/corrupt local storage
  }
  const formatNoteSpeed = (v: NoteSpeedValue) => (v === 'SONIC' ? 'SONIC' : v.toFixed(2));
  const applyNoteSpeeds = (persist = true) => {
    app.setNoteSpeeds(tapSpeed, touchSpeed);
    tapSpeedRange.value = String(typeof tapSpeed === 'number' ? tapSpeed : lastTapNumeric);
    touchSpeedRange.value = String(typeof touchSpeed === 'number' ? touchSpeed : lastTouchNumeric);
    tapSpeedRange.disabled = tapSpeed === 'SONIC';
    touchSpeedRange.disabled = touchSpeed === 'SONIC';
    tapSpeedValueEl.textContent = formatNoteSpeed(tapSpeed);
    touchSpeedValueEl.textContent = formatNoteSpeed(touchSpeed);
    tapSpeedValueEl.classList.toggle('sonic', tapSpeed === 'SONIC');
    touchSpeedValueEl.classList.toggle('sonic', touchSpeed === 'SONIC');
    tapSonicBtn.classList.toggle('active', tapSpeed === 'SONIC');
    touchSonicBtn.classList.toggle('active', touchSpeed === 'SONIC');
    tapSonicBtn.setAttribute('aria-pressed', String(tapSpeed === 'SONIC'));
    touchSonicBtn.setAttribute('aria-pressed', String(touchSpeed === 'SONIC'));
    if (persist) {
      try {
        localStorage.setItem(NOTE_SPEED_STORAGE_KEY, JSON.stringify({ tap: tapSpeed, touch: touchSpeed }));
      } catch {
        // ignore storage quota/privacy mode
      }
    }
  };
  tapSpeedRange.addEventListener('input', () => {
    const v = normalizeNoteSpeed(tapSpeedRange.value);
    lastTapNumeric = typeof v === 'number' ? v : lastTapNumeric;
    tapSpeed = v;
    applyNoteSpeeds();
  });
  touchSpeedRange.addEventListener('input', () => {
    const v = normalizeNoteSpeed(touchSpeedRange.value);
    lastTouchNumeric = typeof v === 'number' ? v : lastTouchNumeric;
    touchSpeed = v;
    applyNoteSpeeds();
  });
  tapSonicBtn.addEventListener('click', () => {
    if (tapSpeed === 'SONIC') {
      tapSpeed = lastTapNumeric;
    } else {
      if (typeof tapSpeed === 'number') lastTapNumeric = tapSpeed;
      tapSpeed = 'SONIC';
    }
    applyNoteSpeeds();
  });
  touchSonicBtn.addEventListener('click', () => {
    if (touchSpeed === 'SONIC') {
      touchSpeed = lastTouchNumeric;
    } else {
      if (typeof touchSpeed === 'number') lastTouchNumeric = touchSpeed;
      touchSpeed = 'SONIC';
    }
    applyNoteSpeeds();
  });
  resetNoteSpeedBtn.addEventListener('click', () => {
    tapSpeed = DEFAULT_NOTE_SPEED;
    touchSpeed = DEFAULT_NOTE_SPEED;
    lastTapNumeric = DEFAULT_NOTE_SPEED;
    lastTouchNumeric = DEFAULT_NOTE_SPEED;
    applyNoteSpeeds();
  });
  applyNoteSpeeds(false);

  const clearMajdataQueryParam = () => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('majdata') || url.searchParams.has('diff')) {
        url.searchParams.delete('majdata');
        url.searchParams.delete('diff');
        window.history.replaceState(null, '', url.toString());
      }
    } catch {
      // ignore history errors
    }
  };

  // Song catalog switching & filters
  selectSongHandler = async (entry: SongCatalogEntry) => {
    loading.style.display = 'flex';
    loading.textContent = `正在加载 [${entry.constant}] ${entry.title} (${entry.difficulty})，首次点播将实时解码音轨...`;
    try {
      await app.loadSong(entry.key);
      currentSongKey = entry.key;
      localChartLoaded = false;
      clearMajdataQueryParam();
      renderSongList(false);
      renderMajdataList();
      if (isMobileScreen()) setPanelCollapsed(true);
    } catch (err) {
      hddStatusBannerEl.hidden = false;
      hddStatusBannerEl.className = 'hdd-status-banner error';
      hddStatusBannerEl.textContent = `切歌失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      loading.style.display = 'none';
    }
  };

  // Majdata.Net online chart browser & instant-play loader
  let majdataItems: MajdataChartItem[] = [];
  let majdataPage = 0;
  let majdataHasMore = false;
  let majdataLoading = false;
  let majdataInitialized = false;
  let majdataAbort: AbortController | null = null;
  let majdataSearchDebounce = 0;

  const setMajdataStatus = (msg: string, isError = false) => {
    if (!msg) {
      majdataStatusEl.hidden = true;
      return;
    }
    majdataStatusEl.hidden = false;
    majdataStatusEl.className = isError ? 'hdd-status-banner error' : 'hdd-status-banner';
    majdataStatusEl.textContent = msg;
  };

  const playMajdataChart = async (
    item: MajdataChartItem,
    slot?: MajdataDifficultySlot | null,
    autoPlay = true
  ) => {
    // Unlock audio synchronously inside the user's click gesture before async fetches
    if (autoPlay) app.unlockAudio();

    const slots = extractMajdataSlots(item.levels);
    const chosenSlot = slot ?? pickPreferredMajdataSlot(slots);
    const diffLabel = chosenSlot ? `${chosenSlot.difficulty} ${chosenSlot.level}` : '自动选择难度';

    loading.style.display = 'flex';
    loading.textContent = `正在从 Majdata.Net 拉取「${item.title}」(${diffLabel}) 谱面与音轨，并规划奶蛙动作...`;
    setMajdataStatus(`正在加载「${item.title}」(${diffLabel})...`);
    try {
      const entry = await app.loadMajdataChart({
        chartId: item.id,
        diffIndex: chosenSlot?.diffIndex,
        title: item.title,
        artist: item.artist,
        designer: item.designer || item.uploader,
        level: chosenSlot?.level,
        hash: item.hash,
        chartUrl: majdataChartUrl(item.id, item.hash),
        audioUrl: majdataTrackUrl(item.id, item.hash),
        jacketUrl: majdataImageUrl(item.id, true, item.hash),
        autoPlay,
      });
      currentSongKey = entry.key;
      localChartLoaded = false;
      renderSongList(false);
      renderMajdataList();

      try {
        const url = new URL(window.location.href);
        url.searchParams.set('majdata', item.id);
        url.searchParams.set('diff', String(entry.diffIndex));
        window.history.replaceState(null, '', url.toString());
      } catch {
        // ignore history errors
      }

      const d = app.getDiagnostics();
      const plScore = d.playability ? d.playability.playabilityScore.toFixed(1) : '-';
      setMajdataStatus(
        `${autoPlay ? '已开打' : '已载入'}「${entry.title}」[${entry.difficulty} ${entry.level}] · 物理 ${d.score.achievement.toFixed(2)}% · 顺手度 ${plScore}`
      );
      if (isMobileScreen()) setPanelCollapsed(true);
    } catch (err) {
      setMajdataStatus(
        `Majdata.Net 谱面载入失败：${err instanceof Error ? err.message : String(err)}`,
        true
      );
    } finally {
      loading.style.display = 'none';
    }
  };

  function renderMajdataList(): void {
    majdataListEl.innerHTML = '';

    if (majdataLoading && majdataItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'song-list-empty';
      empty.textContent = '正在从 Majdata.Net 拉取谱面列表...';
      majdataListEl.appendChild(empty);
      return;
    }

    if (majdataItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'song-list-empty';
      empty.textContent = majdataInitialized
        ? '未找到匹配的 Majdata.Net 谱面，换个关键词或直接粘贴谱面链接试试'
        : '切换到此处自动加载 Majdata.Net 谱面';
      majdataListEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of majdataItems) {
      const slots = extractMajdataSlots(item.levels);
      const isCardActive = currentSongKey.startsWith(`majdata_${item.id}_`);

      const card = document.createElement('div');
      card.className = isCardActive ? 'maj-card active' : 'maj-card';
      card.setAttribute('role', 'button');
      card.tabIndex = 0;

      const img = document.createElement('img');
      img.className = 'maj-cover';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.src = majdataImageUrl(item.id, false, item.hash);
      img.addEventListener('error', () => {
        img.style.visibility = 'hidden';
      });
      card.appendChild(img);

      const body = document.createElement('div');
      body.className = 'maj-body';

      const titleRow = document.createElement('div');
      titleRow.className = 'maj-title-row';

      const titleEl = document.createElement('span');
      titleEl.className = 'maj-title';
      titleEl.textContent = item.title || 'Untitled';
      titleEl.title = item.title || '';
      titleRow.appendChild(titleEl);

      const extLink = document.createElement('a');
      extLink.className = 'maj-ext';
      extLink.href = majdataWebUrl(item.id);
      extLink.target = '_blank';
      extLink.rel = 'noopener noreferrer';
      extLink.textContent = '↗';
      extLink.title = '在 Majdata.Net 原站查看';
      extLink.addEventListener('click', (ev) => ev.stopPropagation());
      titleRow.appendChild(extLink);
      body.appendChild(titleRow);

      const sub = document.createElement('div');
      sub.className = 'maj-sub';
      const metaParts = [item.artist || '未知曲师'];
      const author = item.designer || item.uploader;
      if (author) metaParts.push(author);
      sub.textContent = metaParts.join(' · ');
      sub.title = metaParts.join(' · ');
      body.appendChild(sub);

      const diffsRow = document.createElement('div');
      diffsRow.className = 'maj-diffs';
      if (slots.length > 0) {
        for (const slot of slots) {
          const dBtn = document.createElement('button');
          dBtn.type = 'button';
          const isSlotActive = currentSongKey === `majdata_${item.id}_${slot.diffIndex}`;
          dBtn.className = `maj-diff-btn mini-diff ${diffToCss(slot.difficulty)}${isSlotActive ? ' active' : ''}`;
          dBtn.textContent = `${diffShortLabel(slot.difficulty)} ${slot.level}`;
          dBtn.title = `立即载入 ${slot.difficulty} (${slot.level}) 并开打`;
          dBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            void playMajdataChart(item, slot, true);
          });
          diffsRow.appendChild(dBtn);
        }
      } else {
        const dBtn = document.createElement('button');
        dBtn.type = 'button';
        dBtn.className = 'maj-diff-btn mini-diff mas';
        dBtn.textContent = '载入并开打';
        dBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void playMajdataChart(item, null, true);
        });
        diffsRow.appendChild(dBtn);
      }
      body.appendChild(diffsRow);
      card.appendChild(body);

      card.addEventListener('click', () => {
        void playMajdataChart(item, null, true);
      });
      card.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          void playMajdataChart(item, null, true);
        }
      });

      frag.appendChild(card);
    }

    if (majdataHasMore) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'chip';
      moreBtn.disabled = majdataLoading;
      moreBtn.textContent = majdataLoading ? '加载中...' : '加载更多 Majdata.Net 谱面';
      moreBtn.addEventListener('click', () => {
        void loadMajdataPage(false);
      });
      frag.appendChild(moreBtn);
    }

    majdataListEl.appendChild(frag);
  }

  const loadMajdataPage = async (reset: boolean, autoPlayDirectId = false) => {
    const rawQuery = majdataSearchInput.value.trim();
    const sort = (majdataSortSelect.value as MajdataSortMode) ?? 'timep';
    const directId = extractMajdataChartId(rawQuery);

    if (majdataAbort) {
      majdataAbort.abort();
    }
    const abort = new AbortController();
    majdataAbort = abort;

    if (reset) {
      majdataPage = 0;
      majdataItems = [];
      majdataHasMore = false;
    }
    majdataLoading = true;
    majdataInitialized = true;
    renderMajdataList();

    try {
      if (directId) {
        setMajdataStatus('检测到 Majdata.Net 谱面链接/ID，正在定位...');
        const summary = await fetchMajdataSummary(directId, abort.signal);
        if (abort.signal.aborted) return;
        majdataItems = [summary];
        majdataHasMore = false;
        setText(majdataCountEl, '直达 1 谱');
        setMajdataStatus(`已定位「${summary.title}」，点击难度立即开打`);
        majdataLoading = false;
        renderMajdataList();
        if (autoPlayDirectId) {
          await playMajdataChart(summary, null, true);
        }
        return;
      }

      const targetPage = reset ? 0 : majdataPage + 1;
      const list = await fetchMajdataList({
        search: rawQuery,
        sort,
        page: targetPage,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;

      if (reset) {
        majdataItems = list;
        majdataPage = 0;
      } else {
        const seen = new Set(majdataItems.map((it) => it.id));
        for (const it of list) {
          if (!seen.has(it.id)) {
            majdataItems.push(it);
            seen.add(it.id);
          }
        }
        majdataPage = targetPage;
      }
      const isShortRanking = sort === 'scorep' && !rawQuery;
      majdataHasMore = !isShortRanking && list.length >= 30;
      setText(majdataCountEl, `已载入 ${majdataItems.length} 谱`);
      setMajdataStatus('');
    } catch (err) {
      if (abort.signal.aborted) return;
      setMajdataStatus(
        err instanceof Error ? err.message : `Majdata.Net 加载失败：${String(err)}`,
        true
      );
    } finally {
      if (!abort.signal.aborted) {
        majdataLoading = false;
        renderMajdataList();
      }
    }
  };

  majdataSearchBtn.addEventListener('click', () => {
    const directId = extractMajdataChartId(majdataSearchInput.value);
    if (directId) app.unlockAudio();
    void loadMajdataPage(true, Boolean(directId));
  });
  majdataSearchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      window.clearTimeout(majdataSearchDebounce);
      const directId = extractMajdataChartId(majdataSearchInput.value);
      if (directId) app.unlockAudio();
      void loadMajdataPage(true, Boolean(directId));
    }
  });
  majdataSearchInput.addEventListener('input', () => {
    window.clearTimeout(majdataSearchDebounce);
    majdataSearchDebounce = window.setTimeout(() => {
      void loadMajdataPage(true, false);
    }, 320);
  });
  majdataSortSelect.addEventListener('change', () => {
    void loadMajdataPage(true, false);
  });

  let searchTimer = 0;
  songSearchInput.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => renderSongList(true), 120);
  });
  filterDiffSelect.addEventListener('change', () => renderSongList(true));
  filterLevelSelect.addEventListener('change', () => {
    populateConstantFilter(true);
    renderSongList(true);
  });
  filterConstantSelect.addEventListener('change', () => renderSongList(true));
  filterVersionSelect.addEventListener('change', () => renderSongList(true));

  // Generic percentage seek buttons (work on all charts)
  document.querySelectorAll<HTMLButtonElement>('[data-pct]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pct = parseFloat(btn.dataset.pct!);
      app.seekTo(app.getDurationSec() * pct);
      if (isMobileScreen()) setPanelCollapsed(true);
    });
  });

  // Genuine Judgement Perturbation & Debug Toggles
  const chkLeft = document.getElementById('chk-no-left') as HTMLInputElement;
  const chkRight = document.getElementById('chk-no-right') as HTMLInputElement;
  const chkSlow = document.getElementById('chk-slow-cap') as HTMLInputElement;
  const chkBack = document.getElementById('chk-step-back') as HTMLInputElement;
  const chkSensors = document.getElementById('chk-sensors') as HTMLInputElement;
  const chkSfx = document.getElementById('chk-sfx') as HTMLInputElement;
  const chkCelebration = document.getElementById('chk-celebration') as HTMLInputElement;

  const syncPerturb = () => {
    app.setPerturbation({
      disableLeftHand: chkLeft.checked,
      disableRightHand: chkRight.checked,
      maxHandSpeed: chkSlow.checked ? 2.0 : 7.5,
      standOffsetZ: chkBack.checked ? 0.30 : 0.0,
    });
  };
  chkLeft.addEventListener('change', syncPerturb);
  chkRight.addEventListener('change', syncPerturb);
  chkSlow.addEventListener('change', syncPerturb);
  chkBack.addEventListener('change', syncPerturb);
  chkSensors.addEventListener('change', () => app.setShowSensors(chkSensors.checked));
  chkSfx.addEventListener('change', () => app.setSfxEnabled(chkSfx.checked));
  chkCelebration.addEventListener('change', () =>
    app.setCelebrationEnabled(chkCelebration.checked)
  );

  document.querySelectorAll<HTMLButtonElement>('[data-diag-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.diagTab as DiagTabKey | undefined;
      if (!tab) return;
      activeDiagTab = tab;
      renderActiveDiagTab();
    });
  });

  prevIssueBtn.addEventListener('click', () => {
    if (currentIssues.length === 0) return;
    issueCursor = (issueCursor - 1 + currentIssues.length) % currentIssues.length;
    jumpToTime(currentIssues[issueCursor].time);
  });
  nextIssueBtn.addEventListener('click', () => {
    if (currentIssues.length === 0) return;
    issueCursor = (issueCursor + 1) % currentIssues.length;
    jumpToTime(currentIssues[issueCursor].time);
  });
  exportDiagBtn.addEventListener('click', () => {
    const json = app.exportDiagnosticsJson();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${currentSongKey || 'chart'}_diagnostics.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  // Local chart import (drag & drop or file pickers for maidata.txt / .ma2 + audio + jacket + optional choreography.json)
  let localChartFormat: 'simai' | 'ma2' | null = null;
  let localChartText = '';
  let localChartSha256 = '';
  let localChartFileName = '';
  let localSimaiMeta: SimaiMetadata | null = null;
  let localAudioFile: File | null = null;
  let localJacketFile: File | null = null;
  let localChoreoRaw: string | null = null;
  let localChoreoFileName = '';

  const MA2_DIFF_OPTIONS: { diffIndex: number; difficulty: SongDifficultyName; label: string }[] = [
    { diffIndex: 5, difficulty: 'MASTER', label: 'MASTER (.ma2)' },
    { diffIndex: 6, difficulty: 'Re:MASTER', label: 'Re:MASTER (.ma2)' },
    { diffIndex: 4, difficulty: 'EXPERT', label: 'EXPERT (.ma2)' },
    { diffIndex: 3, difficulty: 'ADVANCED', label: 'ADVANCED (.ma2)' },
    { diffIndex: 2, difficulty: 'BASIC', label: 'BASIC (.ma2)' },
    { diffIndex: 7, difficulty: 'UTAGE', label: 'UTAGE (.ma2)' },
  ];

  const setLocalStatus = (msg: string, isError = false) => {
    if (!msg) {
      localStatusEl.hidden = true;
      return;
    }
    localStatusEl.hidden = false;
    localStatusEl.className = isError ? 'hdd-status-banner error' : 'hdd-status-banner';
    localStatusEl.textContent = msg;
  };

  const resetLocalAudioUi = () => {
    localAudioFile = null;
    localAudioNameEl.textContent = '可选（无音频静音试打）';
    localAudioNameEl.className = 'file-pick-name';
  };

  const resetLocalJacketUi = () => {
    localJacketFile = null;
    localJacketNameEl.textContent = '可选（默认背景）';
    localJacketNameEl.className = 'file-pick-name';
  };

  const resetLocalChoreoUi = () => {
    localChoreoRaw = null;
    localChoreoFileName = '';
    localChoreoNameEl.textContent = '可选（默认自动编舞）';
    localChoreoNameEl.className = 'file-pick-name';
    clearChoreoBtn.hidden = true;
  };

  const syncDifficultyFromChoreoMeta = () => {
    if (!localChoreoRaw || !localChartSha256) return;
    const peek = peekAuthoredChoreographyMeta(localChoreoRaw);
    if (!peek || peek.chartSha256 !== localChartSha256 || !peek.difficulty) return;
    if (localChartFormat === 'simai' && localSimaiMeta) {
      const matched = localSimaiMeta.difficulties.find((d) => d.difficulty === peek.difficulty);
      if (matched) {
        localDiffSelect.value = String(matched.diffIndex);
      }
    } else if (localChartFormat === 'ma2') {
      const matched = MA2_DIFF_OPTIONS.find((d) => d.difficulty === peek.difficulty);
      if (matched) {
        localDiffSelect.value = String(matched.diffIndex);
      }
    }
  };

  const applyLocalChartFile = async (
    file: File,
    opts?: {
      incomingHasAudio?: boolean;
      incomingHasJacket?: boolean;
      incomingHasChoreo?: boolean;
    }
  ): Promise<{ clearedStaleChoreo: boolean; valid: boolean }> => {
    const ext = file.name.toLowerCase().split('.').pop() ?? '';
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    const nextSha256 = await computeSha256Hex(rawBytes);
    const text = new TextDecoder('utf-8').decode(rawBytes);

    const switchedToDifferentChart =
      localChartSha256.length > 0 && nextSha256 !== localChartSha256;
    let clearedStaleChoreo = false;
    if (switchedToDifferentChart) {
      localChartLoaded = false;
      if (!opts?.incomingHasChoreo && localChoreoRaw !== null) {
        resetLocalChoreoUi();
        clearedStaleChoreo = true;
      }
      if (!opts?.incomingHasAudio && localAudioFile !== null) {
        resetLocalAudioUi();
      }
      if (!opts?.incomingHasJacket && localJacketFile !== null) {
        resetLocalJacketUi();
      }
    }

    const isMa2 = ext === 'ma2' || (!text.includes('&inote_') && /\bRESOLUTION\b/.test(text));
    localChartFormat = isMa2 ? 'ma2' : 'simai';
    localChartText = text;
    localChartSha256 = nextSha256;
    localChartFileName = file.name;
    localChartNameEl.textContent = file.name;
    localChartNameEl.className = 'file-pick-name loaded';

    localDiffSelect.innerHTML = '';
    if (localChartFormat === 'simai') {
      const meta = inspectSimaiMaidata(text);
      localSimaiMeta = meta;
      if (meta.difficulties.length === 0) {
        localMetaBoxEl.hidden = true;
        setLocalStatus('未在 maidata.txt 中检测到有效的 &inote_2..7 谱面', true);
        return { clearedStaleChoreo, valid: false };
      }
      localMetaTitleEl.textContent = meta.title;
      localMetaArtistEl.textContent = `${meta.artist || '未知曲师'} · BPM ${meta.wholeBpm} · ${meta.difficulties.length} 难度`;
      for (const d of meta.difficulties) {
        const opt = document.createElement('option');
        opt.value = String(d.diffIndex);
        opt.textContent = `${d.difficulty} (Lv.${d.level}) [&inote_${d.diffIndex}]`;
        localDiffSelect.appendChild(opt);
      }
      // Prefer Re:MASTER (6) or MASTER (5) or highest available
      const defaultDiff =
        meta.difficulties.find((d) => d.diffIndex === 6) ??
        meta.difficulties.find((d) => d.diffIndex === 5) ??
        meta.difficulties[meta.difficulties.length - 1];
      localDiffSelect.value = String(defaultDiff.diffIndex);
      localDiffSelect.disabled = false;
      localMetaBoxEl.hidden = false;
      syncDifficultyFromChoreoMeta();
      const staleTip = clearedStaleChoreo ? '（已自动清空旧谱指定动作，防止串用）' : '';
      const modeTip = localChoreoRaw !== null ? ` · 已附加指定动作 ${localChoreoFileName}` : '';
      setLocalStatus(
        `已解析 ${meta.title}（${meta.difficulties.length} 个难度）${modeTip}${staleTip}，点击“载入并试打”开始审计`
      );
      return { clearedStaleChoreo, valid: true };
    } else {
      localSimaiMeta = null;
      const baseTitle = file.name.replace(/\.[^.]+$/, '');
      localMetaTitleEl.textContent = baseTitle;
      localMetaArtistEl.textContent = 'SEGA .ma2 格式本地谱面';
      for (const d of MA2_DIFF_OPTIONS) {
        const opt = document.createElement('option');
        opt.value = String(d.diffIndex);
        opt.textContent = d.label;
        localDiffSelect.appendChild(opt);
      }
      localDiffSelect.value = '5';
      localDiffSelect.disabled = false;
      localMetaBoxEl.hidden = false;
      syncDifficultyFromChoreoMeta();
      const staleTip = clearedStaleChoreo ? '（已自动清空旧谱指定动作，防止串用）' : '';
      const modeTip = localChoreoRaw !== null ? ` · 已附加指定动作 ${localChoreoFileName}` : '';
      setLocalStatus(`已读取 ${file.name}${modeTip}${staleTip}，点击“载入并试打”开始审计`);
      return { clearedStaleChoreo, valid: true };
    }
  };

  const applyLocalAudioFile = (file: File) => {
    localAudioFile = file;
    localAudioNameEl.textContent = file.name;
    localAudioNameEl.className = 'file-pick-name loaded';
  };

  const applyLocalJacketFile = (file: File) => {
    localJacketFile = file;
    localJacketNameEl.textContent = file.name;
    localJacketNameEl.className = 'file-pick-name loaded';
  };

  const applyLocalChoreoFile = async (file: File) => {
    localChoreoRaw = await file.text();
    localChoreoFileName = file.name;
    localChoreoNameEl.textContent = file.name;
    localChoreoNameEl.className = 'file-pick-name authored';
    clearChoreoBtn.hidden = false;
    syncDifficultyFromChoreoMeta();
  };

  const triggerLoadLocalChart = async () => {
    if (!localChartFormat || !localChartText || !localChartSha256) {
      setLocalStatus('请先选择 maidata.txt 或 .ma2 谱面文件', true);
      return;
    }
    const usingAuthored = localChoreoRaw !== null;
    loading.style.display = 'flex';
    loading.textContent = usingAuthored
      ? `正在校验指定动作 ${localChoreoFileName || 'choreography.json'} 并运行只读物理诊断...`
      : '正在解析本地谱面、规划奶蛙动作并运行顺手度与视觉引导审计...';
    try {
      const diffIdx = parseInt(localDiffSelect.value, 10) || 5;
      const simaiDiff = localSimaiMeta?.difficulties.find((d) => d.diffIndex === diffIdx);
      const ma2Diff =
        localChartFormat === 'ma2'
          ? MA2_DIFF_OPTIONS.find((d) => d.diffIndex === diffIdx)?.difficulty
          : undefined;
      const entry = await app.loadLocalChart({
        format: localChartFormat,
        chartText: localChartText,
        chartSha256: localChartSha256,
        fileName: localChartFileName,
        diffIndex: diffIdx,
        title: localSimaiMeta?.title,
        artist: localSimaiMeta?.artist,
        difficulty:
          (simaiDiff?.difficulty as SongDifficultyName | undefined) ?? ma2Diff ?? undefined,
        level: simaiDiff?.level,
        audioOffsetSec: localSimaiMeta?.audioOffsetSec,
        audioFile: localAudioFile,
        jacketFile: localJacketFile,
        authoredChoreographyRaw: localChoreoRaw,
        authoredChoreographyFileName: localChoreoRaw !== null ? localChoreoFileName : null,
        speedCap: 4.5,
      });
      currentSongKey = entry.key;
      localChartLoaded = true;
      clearMajdataQueryParam();
      renderSongList(false);
      renderMajdataList();
      const d = app.getDiagnostics();
      const modeTag =
        app.getChoreographyMode() === 'authored'
          ? `指定手法 (${app.getAuthoredFileName() || 'choreography.json'})`
          : '自动编舞';
      const plScore = d.playability ? d.playability.playabilityScore.toFixed(1) : '-';
      const visScore = d.visual ? d.visual.visualScore.toFixed(1) : '-';
      setLocalStatus(
        `已载入 ${entry.title} [${entry.difficulty}] · ${modeTag} · 物理 ${d.score.achievement.toFixed(2)}% · 顺手度 ${plScore} · 视觉 ${visScore}${localAudioFile ? '' : '（无音频静音同步）'}`
      );
      if (isMobileScreen()) setPanelCollapsed(true);
    } catch (err) {
      setLocalStatus(`本地谱面载入失败：${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      loading.style.display = 'none';
    }
  };

  const ingestLocalFiles = async (files: FileList | File[]) => {
    let chartFile: File | null = null;
    let audioFile: File | null = null;
    let jacketFile: File | null = null;
    let choreoFile: File | null = null;

    for (const file of Array.from(files)) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.txt') || lower.endsWith('.ma2')) {
        chartFile = file;
      } else if (lower.endsWith('.json') || file.type === 'application/json') {
        choreoFile = file;
      } else if (/\.(mp3|flac|wav|ogg|m4a)$/.test(lower) || file.type.startsWith('audio/')) {
        audioFile = file;
      } else if (/\.(png|jpe?g|webp)$/.test(lower) || file.type.startsWith('image/')) {
        jacketFile = file;
      }
    }

    if (!chartFile && !audioFile && !jacketFile && !choreoFile) {
      return;
    }

    if (audioFile) applyLocalAudioFile(audioFile);
    if (jacketFile) applyLocalJacketFile(jacketFile);
    if (choreoFile) await applyLocalChoreoFile(choreoFile);

    let chartValid = localChartText.length > 0 && !localMetaBoxEl.hidden;
    if (chartFile) {
      const res = await applyLocalChartFile(chartFile, {
        incomingHasAudio: Boolean(audioFile),
        incomingHasJacket: Boolean(jacketFile),
        incomingHasChoreo: Boolean(choreoFile),
      });
      chartValid = res.valid;
    }

    // Load once after all files in this drop batch (including 4-file bundle) are staged.
    if (chartFile && chartValid) {
      await triggerLoadLocalChart();
    } else if (!chartFile && chartValid && (localChartLoaded || Boolean(choreoFile))) {
      await triggerLoadLocalChart();
    } else if (!chartFile && choreoFile && !localChartText) {
      setLocalStatus(`已选择指定动作 ${choreoFile.name}，请继续选择或拖入对应谱面文件`);
    }
  };

  localChartInput.addEventListener('change', () => {
    if (localChartInput.files && localChartInput.files.length > 0) {
      const file = localChartInput.files[0];
      localChartInput.value = '';
      void applyLocalChartFile(file);
    }
  });
  localAudioInput.addEventListener('change', () => {
    if (localAudioInput.files && localAudioInput.files.length > 0) {
      const file = localAudioInput.files[0];
      localAudioInput.value = '';
      applyLocalAudioFile(file);
      if (localChartLoaded && localChartText) void triggerLoadLocalChart();
    }
  });
  localJacketInput.addEventListener('change', () => {
    if (localJacketInput.files && localJacketInput.files.length > 0) {
      const file = localJacketInput.files[0];
      localJacketInput.value = '';
      applyLocalJacketFile(file);
      if (localChartLoaded && localChartText) void triggerLoadLocalChart();
    }
  });
  localChoreoInput.addEventListener('change', () => {
    if (localChoreoInput.files && localChoreoInput.files.length > 0) {
      const file = localChoreoInput.files[0];
      localChoreoInput.value = '';
      void (async () => {
        await applyLocalChoreoFile(file);
        if (localChartLoaded && localChartText) {
          await triggerLoadLocalChart();
        } else if (localChartText && !localMetaBoxEl.hidden) {
          setLocalStatus(`已附加指定动作 ${file.name}，点击“载入并试打”按指定手法运行`);
        } else {
          setLocalStatus(`已选择指定动作 ${file.name}，请继续选择对应谱面文件`);
        }
      })();
    }
  });
  clearChoreoBtn.addEventListener('click', () => {
    resetLocalChoreoUi();
    localChoreoInput.value = '';
    if (localChartLoaded && localChartText) {
      void triggerLoadLocalChart();
    } else if (localChartText && !localMetaBoxEl.hidden) {
      setLocalStatus('已移除指定动作文件，点击“载入并试打”将以自动编舞运行');
    } else {
      setLocalStatus('已移除指定动作文件，载入时将使用自动编舞');
    }
  });
  localDiffSelect.addEventListener('change', () => {
    if (localChartLoaded && localChartText) {
      void triggerLoadLocalChart();
    }
  });
  loadLocalBtn.addEventListener('click', () => {
    void triggerLoadLocalChart();
  });

  localDropZoneEl.addEventListener('click', () => {
    localChartInput.click();
  });
  localDropZoneEl.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    localDropZoneEl.classList.add('drag-over');
  });
  localDropZoneEl.addEventListener('dragleave', () => {
    localDropZoneEl.classList.remove('drag-over');
  });
  localDropZoneEl.addEventListener('drop', (ev) => {
    ev.preventDefault();
    localDropZoneEl.classList.remove('drag-over');
    if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
      void ingestLocalFiles(ev.dataTransfer.files);
    }
  });

  // Toggle side panel visibility (auto-collapsed on mobile phones so 3D scene has full screen!)
  const toggleHudBtn = document.getElementById('btn-toggle-hud') as HTMLButtonElement;
  const sidePanel = document.getElementById('side-panel')!;
  const isMobileScreen = () => window.matchMedia('(max-width: 820px)').matches;
  const setPanelCollapsed = (collapsed: boolean) => {
    sidePanel.classList.toggle('collapsed', collapsed);
    toggleHudBtn.textContent = collapsed ? '控制面板' : '收起面板';
  };
  // Top-level tabs keep the options panel compact (library / options / view / diagnostics)
  const sideTabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-panel-tab]'));
  const setActivePanelTab = (tab: string) => {
    sidePanel.dataset.activeTab = tab;
    for (const btn of sideTabButtons) {
      const active = btn.dataset.panelTab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
  };
  for (const btn of sideTabButtons) {
    btn.addEventListener('click', () => setActivePanelTab(btn.dataset.panelTab || 'library'));
  }
  setActivePanelTab(sidePanel.dataset.activeTab || 'library');

  // Library sub-tabs (Official/HDD vs Majdata.Net vs Local Import)
  const libSourceButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-lib-source]')
  );
  const setActiveLibSource = (src: 'catalog' | 'majdata' | 'local') => {
    sidePanel.dataset.libSource = src;
    for (const btn of libSourceButtons) {
      const active = btn.dataset.libSource === src;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    if (src === 'majdata' && !majdataInitialized) {
      void loadMajdataPage(true, false);
    }
  };
  for (const btn of libSourceButtons) {
    btn.addEventListener('click', () => {
      const src = btn.dataset.libSource as 'catalog' | 'majdata' | 'local' | undefined;
      if (src) setActiveLibSource(src);
    });
  }
  // Default to Majdata.Net when no external HDD catalog is mounted, or when opened via ?majdata= link
  const defaultLibSource =
    initialMajdataId || getActiveCatalogMeta().mode === 'builtin' ? 'majdata' : 'catalog';
  setActiveLibSource(defaultLibSource);

  // Auto-load chart if opened with ?majdata=<id_or_url>&diff=<1..7>
  if (initialMajdataId) {
    void (async () => {
      try {
        setMajdataStatus('正在载入链接指定的 Majdata.Net 谱面...');
        const summary = await fetchMajdataSummary(initialMajdataId);
        majdataItems = [summary];
        majdataInitialized = true;
        majdataHasMore = false;
        setText(majdataCountEl, '直达 1 谱');
        renderMajdataList();
        const slots = extractMajdataSlots(summary.levels);
        const requestedSlot = initialMajdataDiff
          ? slots.find((s) => s.diffIndex === initialMajdataDiff) ?? {
              diffIndex: initialMajdataDiff,
              difficulty: 'MASTER' as SongDifficultyName,
              level: '?',
            }
          : null;
        await playMajdataChart(summary, requestedSlot, false);
      } catch (err) {
        setMajdataStatus(
          `链接指定的 Majdata.Net 谱面加载失败：${err instanceof Error ? err.message : String(err)}`,
          true
        );
      }
    })();
  }
  if (isMobileScreen()) {
    setPanelCollapsed(true);
  }
  toggleHudBtn.addEventListener('click', () => {
    setPanelCollapsed(!sidePanel.classList.contains('collapsed'));
  });

  // On mobile, tapping a camera preset auto-closes drawer so user immediately sees the action
  document.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (isMobileScreen()) setPanelCollapsed(true);
    });
  });
})();
