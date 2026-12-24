import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { parseMa2Chart } from '../core/ma2Parser';
import { inspectSimaiMaidata, parseSimaiChart } from '../core/simaiParser';
import { CabinetHardwareSensors } from '../core/hardwareSensors';
import { MaimaiJudgeEngine } from '../core/judgeEngine';
import { DEFAULT_PERTURBATION, NAIWA_BODY, NaiwaBiomechanics } from '../core/biomechanics';
import { evaluateHandTarget, type ChoreographyPlan } from '../core/choreographer';
import {
  resolveLocalChoreography,
  type ChoreographySourceMode,
} from '../core/authoredPlan';
import { buildVerifiedChoreography } from '../core/feedbackPlanner';
import type { SongMotionProfile } from '../songProfiles/xaleid_remaster';
import {
  SONG_CATALOG,
  findSongByKey,
  type SongCatalogEntry,
  type SongDifficultyName,
} from '../songProfiles/catalog';
import {
  HAND_SHAPE_LABELS,
  TECHNIQUE_LABELS,
  type BiomechanicsMetrics,
  type HandPoseTarget,
  type HardwareState,
  type ParsedChart,
  type PerturbationConfig,
  type PlanDiagnostics,
  type ScoreSnapshot,
} from '../core/types';
import { MaimaiScreenRenderer, type NoteSpeedValue } from './screenRenderer';
import { buildMaimaiCabinet, type CabinetRig } from './cabinetModel';
import { buildNaiwaModel, type NaiwaRig } from './naiwaModel';
import { buildStickFigureModel } from './stickFigureModel';
import { MaimaiAudioEngine } from './audioEngine';

export type CameraPreset = 'angle45' | 'overShoulder' | 'sideCheck' | 'frontFace' | 'firstPerson';
export type { ChoreographySourceMode };

export interface LocalChartPayload {
  format: 'simai' | 'ma2';
  chartText: string;
  chartSha256?: string;
  fileName: string;
  diffIndex?: number;
  title?: string;
  artist?: string;
  difficulty?: SongDifficultyName;
  level?: string;
  audioOffsetSec?: number;
  audioFile?: File | null;
  jacketFile?: File | null;
  authoredChoreographyRaw?: string | null;
  authoredChoreographyFileName?: string | null;
  speedCap?: number;
}

export interface MajdataChartPayload {
  chartId: string;
  diffIndex?: number;
  title?: string;
  artist?: string;
  designer?: string;
  level?: string;
  hash?: string;
  chartUrl: string;
  audioUrl: string;
  jacketUrl: string;
  autoPlay?: boolean;
}

export interface HudSnapshot {
  songKey: string;
  songTitle: string;
  songDifficulty: string;
  songConstant: string;
  choreographyMode: ChoreographySourceMode;
  authoredFileName: string | null;
  timeSec: number;
  durationSec: number;
  bpm: number;
  playing: boolean;
  audioBuffering: boolean;
  playbackRate: number;
  innerScreenOnly: boolean;
  score: ScoreSnapshot;
  bio: BiomechanicsMetrics;
  buttons: boolean[];
  leftTechnique: string;
  rightTechnique: string;
  diagnostics: PlanDiagnostics;
}

export class NaiwaMaimaiApp {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;

  private currentEntry: SongCatalogEntry = SONG_CATALOG[0];
  private profile: SongMotionProfile = SONG_CATALOG[0].profile;
  private chart!: ParsedChart;
  private plan!: ChoreographyPlan;
  private diagnostics!: PlanDiagnostics;
  private choreographyMode: ChoreographySourceMode = 'auto';
  private authoredFileName: string | null = null;
  private sensors = new CabinetHardwareSensors();
  private judge!: MaimaiJudgeEngine;
  private bio = new NaiwaBiomechanics();

  private screenRenderer = new MaimaiScreenRenderer();
  private cabinet!: CabinetRig;
  private naiwa!: NaiwaRig;
  private stick!: NaiwaRig;
  private characterModel: 'naiwa' | 'stick' = 'naiwa';
  private audio!: MaimaiAudioEngine;
  private ownedObjectUrls: string[] = [];
  private rafStarted = false;

  private perturbation: PerturbationConfig = { ...DEFAULT_PERTURBATION };
  private simTime = 0;
  private readonly fixedDt = 1 / 120;
  private playing = false;
  private startingPlay = false;
  private playSeq = 0;
  private loadSeq = 0;
  private playbackRate = 1.0;
  private innerScreenOnly = false;
  private lastRafMs = 0;
  private recentBreak = 0;
  private latestHw!: HardwareState;
  private latestPose?: import('../core/types').SkeletonPose;
  private fpHeadOffset = new THREE.Vector3();
  private fpAnchorPos = new THREE.Vector3(0, 1.36, 0.72);
  private fpAnchorTarget = new THREE.Vector3(0, 1.21, -0.02);
  private leftTechniqueLabel = '待机归位';
  private rightTechniqueLabel = '待机归位';
  private celebrationEnabled = true;
  private celebrationLaughPlayed = false;
  private readonly celAxisX = new THREE.Vector3(1, 0, 0);
  private readonly celAxisY = new THREE.Vector3(0, 1, 0);
  private readonly celAxisZ = new THREE.Vector3(0, 0, 1);
  private readonly celQuat = new THREE.Quaternion();
  private readonly celQuatY = new THREE.Quaternion();
  private readonly celQuatX = new THREE.Quaternion();
  private readonly celQuatZ = new THREE.Quaternion();
  private readonly celPivot = new THREE.Vector3();
  private readonly celPivotRotated = new THREE.Vector3();
  private sfxTriggeredHoldHeads = new Set<number>();
  private sfxTriggeredSlideStarts = new Set<number>();

  private onHudUpdate?: (snap: HudSnapshot) => void;
  private hudThrottleCounter = 0;
  private currentPreset: CameraPreset = 'angle45';
  private isMobile: boolean;

  constructor(container: HTMLElement, onHudUpdate?: (snap: HudSnapshot) => void) {
    this.container = container;
    this.onHudUpdate = onHudUpdate;
    this.isMobile =
      window.matchMedia('(max-width: 820px)').matches || navigator.maxTouchPoints > 0;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, this.isMobile ? 1.25 : 2));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x090d1a);
    this.scene.fog = new THREE.FogExp2(0x090d1a, 0.14);

    const aspect = container.clientWidth / Math.max(1, container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(aspect < 0.85 ? 54 : 46, aspect, 0.05, 30);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 0.45;
    this.controls.maxDistance = 5.5;
    this.controls.maxPolarAngle = Math.PI * 0.495;

    this.setupLightingAndArcadeRoom();
    this.setCameraPreset('angle45');

    window.addEventListener('resize', this.handleResize);
  }

  private setupLightingAndArcadeRoom(): void {
    // Soft ambient + arcade overhead spotlights + neon rim lights
    const hemi = new THREE.HemisphereLight(0xaad0ff, 0x1b1530, 0.85);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.45);
    keyLight.position.set(1.6, 3.2, 2.2);
    keyLight.castShadow = true;
    const shadowRes = this.isMobile ? 1024 : 2048;
    keyLight.shadow.mapSize.set(shadowRes, shadowRes);
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 9;
    keyLight.shadow.camera.left = -2;
    keyLight.shadow.camera.right = 2;
    keyLight.shadow.camera.top = 2.6;
    keyLight.shadow.camera.bottom = -0.5;
    keyLight.shadow.bias = -0.0005;
    this.scene.add(keyLight);

    // Magenta & Cyan arcade accent lights
    const cyanRim = new THREE.PointLight(0x28d8ff, 1.8, 5.0);
    cyanRim.position.set(-1.2, 1.9, 0.8);
    this.scene.add(cyanRim);

    const pinkRim = new THREE.PointLight(0xff4fa8, 1.6, 5.0);
    pinkRim.position.set(1.3, 1.8, 0.7);
    this.scene.add(pinkRim);

    // Warm fill preserves the yellow skin under the cyan arcade rim.
    const screenFill = new THREE.DirectionalLight(0xffefdc, 1.9);
    screenFill.position.set(-0.25, 0.55, -1);
    this.scene.add(screenFill);

    // Arcade hall reflective grid floor
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(16, 16),
      new THREE.MeshStandardMaterial({
        color: 0x0e1324,
        roughness: 0.42,
        metalness: 0.25,
      })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);

    const grid = new THREE.GridHelper(14, 28, 0x2a4585, 0x15203c);
    grid.position.y = 0.002;
    this.scene.add(grid);

    // Subtle silhouette backdrop wall behind arcade machine
    const backWall = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 4.5),
      new THREE.MeshStandardMaterial({ color: 0x0c1020, roughness: 0.85 })
    );
    backWall.position.set(0, 2.25, -1.25);
    this.scene.add(backWall);
  }

  async init(initialSongKey?: string): Promise<void> {
    this.cabinet = buildMaimaiCabinet(
      this.screenRenderer.mainCanvas,
      this.screenRenderer.topCanvas
    );
    this.scene.add(this.cabinet.root);

    this.naiwa = buildNaiwaModel();
    this.scene.add(this.naiwa.root);
    this.stick = buildStickFigureModel();
    this.scene.add(this.stick.root);
    this.applyCharacterModel();

    await this.loadSong(initialSongKey ?? SONG_CATALOG[0].key);

    if (!this.rafStarted) {
      this.rafStarted = true;
      this.lastRafMs = performance.now();
      requestAnimationFrame(this.animate);
    }
  }

  private revokeOwnedObjectUrls(): void {
    for (const url of this.ownedObjectUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore already-revoked URLs
      }
    }
    this.ownedObjectUrls = [];
  }

  async loadSong(songKey: string): Promise<SongCatalogEntry> {
    const myLoadSeq = ++this.loadSeq;
    this.playSeq++;
    this.startingPlay = false;
    const entry = findSongByKey(songKey);
    this.playing = false;
    this.audio?.pause();
    this.revokeOwnedObjectUrls();

    this.currentEntry = entry;
    this.profile = entry.profile;

    // Kick off audio fetch/transcode in parallel with chart download so playback starts faster
    if (!this.audio) {
      this.audio = new MaimaiAudioEngine(entry.audioUrl);
    } else {
      this.audio.loadAudio(entry.audioUrl);
    }
    this.audio.setPlaybackRate(this.playbackRate);

    let chartText: string;
    if (entry.inlineChartText !== undefined) {
      chartText = entry.inlineChartText;
    } else {
      const chartRes = await fetch(entry.chartUrl);
      if (!chartRes.ok) {
        throw new Error(`谱面加载失败 (HTTP ${chartRes.status})`);
      }
      chartText = await chartRes.text();
    }
    if (myLoadSeq !== this.loadSeq) return entry;

    if (entry.chartFormat === 'ma2') {
      this.chart = parseMa2Chart(chartText, {
        title: entry.title,
        artist: entry.artist,
        difficulty: entry.difficulty,
        level: entry.level,
        audioOffsetSec: entry.audioOffsetSec,
      });
    } else {
      this.chart = parseSimaiChart(chartText, entry.diffIndex, {
        title: entry.title,
        artist: entry.artist,
        difficulty: entry.difficulty,
        level: entry.level,
        audioOffsetSec: entry.audioOffsetSec,
      });
    }

    const verified = buildVerifiedChoreography(this.chart, this.profile, {
      pureInnerScreen: this.innerScreenOnly,
    });
    this.plan = verified.plan;
    this.diagnostics = verified.diagnostics;
    this.choreographyMode = 'auto';
    this.authoredFileName = null;
    this.judge = new MaimaiJudgeEngine(this.chart);

    await this.screenRenderer.loadAssets(entry.jacketUrl);
    if (myLoadSeq !== this.loadSeq) return entry;
    this.resetSimulation();
    return entry;
  }

  /** Unlock Web Audio synchronously inside a user click gesture before async chart loading. */
  unlockAudio(): void {
    this.audio?.unlock();
  }

  async loadMajdataChart(payload: MajdataChartPayload): Promise<SongCatalogEntry> {
    const myLoadSeq = ++this.loadSeq;
    this.playSeq++;
    this.startingPlay = false;
    this.playing = false;
    this.audio?.pause();
    this.revokeOwnedObjectUrls();

    // Prefetch audio in parallel with maidata.txt download for minimal startup delay
    if (!this.audio) {
      this.audio = new MaimaiAudioEngine(payload.audioUrl);
    } else {
      this.audio.loadAudio(payload.audioUrl);
    }
    this.audio.setPlaybackRate(this.playbackRate);

    const chartRes = await fetch(payload.chartUrl);
    if (!chartRes.ok) {
      throw new Error(`Majdata.Net 谱面下载失败 (HTTP ${chartRes.status})`);
    }
    const chartText = await chartRes.text();
    if (myLoadSeq !== this.loadSeq) return this.currentEntry;

    const meta = inspectSimaiMaidata(chartText);
    if (meta.difficulties.length === 0) {
      throw new Error('该 Majdata.Net 谱面未包含有效的 &inote 谱面数据');
    }

    let chosen = payload.diffIndex
      ? meta.difficulties.find((d) => d.diffIndex === payload.diffIndex)
      : undefined;
    if (!chosen) {
      for (const pref of [6, 5, 7, 4, 3, 2, 1]) {
        const match = meta.difficulties.find((d) => d.diffIndex === pref);
        if (match) {
          chosen = match;
          break;
        }
      }
      chosen = chosen ?? meta.difficulties[meta.difficulties.length - 1];
    }

    const title = payload.title?.trim() || meta.title;
    const artist = payload.artist?.trim() || meta.artist || 'Majdata.Net';
    const level =
      (payload.diffIndex === chosen.diffIndex ? payload.level?.trim() : '') ||
      (chosen.level && chosen.level !== '?' ? chosen.level : '') ||
      '?';

    // Preserve maidata.txt &first= offset by omitting audioOffsetSec override
    const parsed = parseSimaiChart(chartText, chosen.diffIndex, {
      title,
      artist,
      difficulty: chosen.difficulty,
      level,
    });
    if (parsed.notes.length === 0) {
      throw new Error(`该难度 (${chosen.difficulty}) 中未解析出有效音符`);
    }

    const key = `majdata_${payload.chartId}_${chosen.diffIndex}`;
    const profile: SongMotionProfile = {
      songId: key,
      title: parsed.title,
      artist: parsed.artist || artist,
      difficulty: chosen.difficulty,
      level,
      chartUrl: payload.chartUrl,
      audioUrl: payload.audioUrl,
      jacketUrl: payload.jacketUrl,
      audioOffsetSec: parsed.audioOffsetSec,
      hoverZ: 0.036,
      fastHoverZ: 0.016,
      pressDepth: 0.0045,
      touchSkinZ: 0.0025,
      tapDwellSec: 0.013,
      handOverrides: {},
      timingOverrides: {},
      slideWindowOverrides: {},
    };

    const entry: SongCatalogEntry = {
      key,
      shortId: payload.chartId.slice(0, 8),
      title: parsed.title,
      artist: parsed.artist || artist,
      designer: payload.designer || chosen.designer,
      chartType: chosen.difficulty === 'UTAGE' ? 'UTAGE' : 'DX',
      difficulty: chosen.difficulty,
      diffIndex: chosen.diffIndex,
      constant: level,
      constantNum: parseFloat(level) || 0,
      level,
      chartFormat: 'simai',
      chartUrl: payload.chartUrl,
      audioUrl: payload.audioUrl,
      jacketUrl: payload.jacketUrl,
      audioOffsetSec: parsed.audioOffsetSec,
      refBvid: '',
      source: 'majdata',
      profile,
    };

    const verified = buildVerifiedChoreography(parsed, profile, {
      pureInnerScreen: this.innerScreenOnly,
    });
    if (myLoadSeq !== this.loadSeq) return entry;

    this.currentEntry = entry;
    this.profile = profile;
    this.chart = parsed;
    this.plan = verified.plan;
    this.diagnostics = verified.diagnostics;
    this.choreographyMode = 'auto';
    this.authoredFileName = null;
    this.judge = new MaimaiJudgeEngine(this.chart);

    await this.screenRenderer.loadAssets(payload.jacketUrl);
    if (myLoadSeq !== this.loadSeq) return entry;
    this.resetSimulation();
    if (payload.autoPlay) {
      void this.play();
    }
    return entry;
  }

  async loadLocalChart(payload: LocalChartPayload): Promise<SongCatalogEntry> {
    const myLoadSeq = ++this.loadSeq;
    this.playSeq++;
    this.startingPlay = false;
    this.playing = false;
    this.audio?.pause();

    const prevUrls = [...this.ownedObjectUrls];
    const nextUrls: string[] = [];
    const audioUrl = payload.audioFile ? URL.createObjectURL(payload.audioFile) : '';
    const jacketUrl = payload.jacketFile ? URL.createObjectURL(payload.jacketFile) : '';
    if (audioUrl) nextUrls.push(audioUrl);
    if (jacketUrl) nextUrls.push(jacketUrl);

    try {
      const diffIndex = payload.diffIndex ?? 5;
      const difficulty: SongDifficultyName =
        payload.difficulty ??
        (diffIndex === 6
          ? 'Re:MASTER'
          : diffIndex === 5
            ? 'MASTER'
            : diffIndex === 4
              ? 'EXPERT'
              : diffIndex === 3
                ? 'ADVANCED'
                : diffIndex === 2
                  ? 'BASIC'
                  : 'UTAGE');
      const fallbackTitle = payload.fileName.replace(/\.[^.]+$/, '') || 'Local Chart';
      const audioOffsetSec =
        payload.audioOffsetSec !== undefined && Number.isFinite(payload.audioOffsetSec)
          ? payload.audioOffsetSec
          : payload.format === 'ma2'
            ? 0.0333
            : 0;

      const parsed =
        payload.format === 'ma2'
          ? parseMa2Chart(payload.chartText, {
              title: payload.title || fallbackTitle,
              artist: payload.artist || '本地谱面',
              difficulty,
              level: payload.level || '?',
              audioOffsetSec,
            })
          : parseSimaiChart(payload.chartText, diffIndex, {
              title: payload.title || undefined,
              artist: payload.artist || undefined,
              difficulty,
              level: payload.level || undefined,
              audioOffsetSec: payload.audioOffsetSec,
            });

      if (parsed.notes.length === 0) {
        throw new Error('谱面中未解析出有效音符，请检查格式或难度槽位');
      }

      const key = `local_${Date.now()}`;
      const level = parsed.level || payload.level || '?';
      const profile: SongMotionProfile = {
        songId: key,
        title: parsed.title,
        artist: parsed.artist || '本地谱面',
        difficulty: parsed.difficulty,
        level,
        chartUrl: payload.fileName,
        audioUrl,
        jacketUrl,
        audioOffsetSec: parsed.audioOffsetSec,
        hoverZ: 0.036,
        fastHoverZ: 0.016,
        pressDepth: 0.0045,
        touchSkinZ: 0.0025,
        tapDwellSec: 0.013,
        handOverrides: {},
        timingOverrides: {},
        slideWindowOverrides: {},
      };

      const entry: SongCatalogEntry = {
        key,
        shortId: 'LOCAL',
        title: parsed.title,
        artist: parsed.artist || '本地谱面',
        chartType: 'DX',
        difficulty,
        diffIndex,
        constant: level,
        constantNum: parseFloat(level) || 0,
        level,
        chartFormat: payload.format,
        chartUrl: payload.fileName,
        audioUrl,
        jacketUrl,
        audioOffsetSec: parsed.audioOffsetSec,
        refBvid: '',
        source: 'builtin',
        profile,
      };

      const resolved = resolveLocalChoreography(parsed, profile, {
        chartSha256: payload.chartSha256,
        authoredChoreographyRaw: payload.authoredChoreographyRaw,
        speedCap: payload.speedCap ?? 4.5,
        pureInnerScreen: this.innerScreenOnly,
      });
      if (myLoadSeq !== this.loadSeq) {
        for (const u of nextUrls) URL.revokeObjectURL(u);
        return entry;
      }

      if (!this.audio) {
        this.audio = new MaimaiAudioEngine(audioUrl);
      } else {
        this.audio.loadAudio(audioUrl);
      }
      this.audio.setPlaybackRate(this.playbackRate);

      this.currentEntry = entry;
      this.profile = profile;
      this.chart = parsed;
      this.plan = resolved.plan;
      this.diagnostics = resolved.diagnostics;
      this.choreographyMode = resolved.mode;
      this.authoredFileName =
        resolved.mode === 'authored'
          ? payload.authoredChoreographyFileName || 'choreography.json'
          : null;
      this.judge = new MaimaiJudgeEngine(this.chart);

      await this.screenRenderer.loadAssets(jacketUrl);
      if (myLoadSeq !== this.loadSeq) {
        for (const u of nextUrls) URL.revokeObjectURL(u);
        return entry;
      }

      this.ownedObjectUrls = nextUrls;
      for (const u of prevUrls) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // Ignore
        }
      }

      this.resetSimulation();
      return entry;
    } catch (err) {
      for (const u of nextUrls) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // Ignore
        }
      }
      throw err;
    }
  }

  getDurationSec(): number {
    return this.chart ? this.chart.durationSec : 0;
  }

  setCameraPreset(preset: CameraPreset): void {
    this.currentPreset = preset;
    this.applyCharacterModel();
    if (this.cabinet) this.cabinet.root.visible = preset !== 'frontFace';
    const aspect = this.container.clientWidth / Math.max(1, this.container.clientHeight);

    if (preset === 'firstPerson') {
      // Authentic eye-level arcade player POV right in front of the shoulders:
      // frames the full 8-button ring + bezel while forearms & white gloves enter naturally from bottom sides
      const isPortrait = aspect < 0.85;
      this.camera.fov = isPortrait ? 83 : 88;
      this.camera.updateProjectionMatrix();
      const baseZ = isPortrait
        ? 0.46 * Math.min(1.62, 0.84 / Math.max(0.45, aspect))
        : 0.46;
      const standShiftZ = this.perturbation.standOffsetZ;
      this.fpAnchorPos.set(0, 1.41, baseZ + standShiftZ);
      this.fpAnchorTarget.set(0, 1.22, 0.0);
      this.fpHeadOffset.set(0, 0, standShiftZ);
      this.camera.position.copy(this.fpAnchorPos);
      this.controls.target.copy(this.fpAnchorTarget);
      this.controls.update();
      return;
    }

    // Pull camera back gracefully on portrait phones so the full cabinet & Naiwa fit nicely!
    const distScale = aspect < 0.85 ? Math.min(1.75, 0.95 / Math.max(0.42, aspect)) : 1.0;
    this.camera.fov = aspect < 0.85 ? 54 : 46;
    this.camera.updateProjectionMatrix();

    const applyScaled = (pos: [number, number, number], tgt: [number, number, number]) => {
      const dx = (pos[0] - tgt[0]) * distScale;
      const dy = (pos[1] - tgt[1]) * distScale;
      const dz = (pos[2] - tgt[2]) * distScale;
      this.camera.position.set(tgt[0] + dx, tgt[1] + dy, tgt[2] + dz);
      this.controls.target.set(tgt[0], tgt[1], tgt[2]);
    };

    if (preset === 'angle45') {
      applyScaled([1.48, 1.62, 1.72], [0, 1.24, 0.12]);
    } else if (preset === 'overShoulder') {
      applyScaled([0.36, 1.72, 1.38], [0, 1.24, 0.0]);
    } else if (preset === 'sideCheck') {
      applyScaled([1.08, 1.24, 0.28], [0, 1.18, 0.16]);
    } else if (preset === 'frontFace') {
      applyScaled([-0.19, 1.42, -0.34], [0, 1.29, 0.32]);
    }
    this.controls.update();
  }

  setPerturbation(partial: Partial<PerturbationConfig>): void {
    this.perturbation = { ...this.perturbation, ...partial };
  }

  getPerturbation(): PerturbationConfig {
    return { ...this.perturbation };
  }

  setShowSensors(v: boolean): void {
    this.screenRenderer.setShowSensors(v);
  }

  /** Original maimai option: TAP SPEED (Tap/Hold/Star/Slide/Break) and TOUCH SPEED (Touch/TouchHold), visual only. */
  setNoteSpeeds(tapSpeed: NoteSpeedValue, touchSpeed: NoteSpeedValue): void {
    this.screenRenderer.setNoteSpeeds(tapSpeed, touchSpeed);
  }

  setSfxEnabled(v: boolean): void {
    this.audio?.setSfxEnabled(v);
  }

  setPlaybackRate(rate: number): void {
    this.playbackRate = rate;
    this.audio?.setPlaybackRate(rate);
  }

  setCelebrationEnabled(v: boolean): void {
    this.celebrationEnabled = v;
    if (!v) {
      this.audio?.stopNaiwaLaugh();
      this.celebrationLaughPlayed = false;
    }
  }

  private activeCharacterRig(): NaiwaRig {
    return this.characterModel === 'stick' ? this.stick : this.naiwa;
  }

  private applyCharacterModel(): void {
    if (!this.naiwa || !this.stick) return;
    const fp = this.currentPreset === 'firstPerson';
    this.naiwa.root.visible = this.characterModel === 'naiwa';
    this.stick.root.visible = this.characterModel === 'stick';
    this.naiwa.setFirstPersonMode(fp);
    this.stick.setFirstPersonMode(fp);
    if (this.latestPose) {
      this.activeCharacterRig().updatePose(this.latestPose);
      this.applyCelebrationRigTransform();
    }
  }

  /** Switch the rendered player rig without changing physics, chart or judgements. */
  setCharacterModel(model: 'naiwa' | 'stick'): void {
    this.characterModel = model;
    this.applyCharacterModel();
  }

  getCharacterModel(): 'naiwa' | 'stick' {
    return this.characterModel;
  }

  /**
   * Pure inner-screen mode: auto choreography uses inner A-zone touches everywhere,
   * automatically falling back to outer buttons only where inner-only would lose score.
   */
  setInnerScreenOnly(enabled: boolean): void {
    if (this.innerScreenOnly === enabled) return;
    this.innerScreenOnly = enabled;
    if (!this.chart || this.choreographyMode === 'authored') {
      this.emitHud();
      return;
    }
    const wasPlaying = this.playing || this.startingPlay;
    const targetTime = this.simTime;
    this.playSeq++;
    this.startingPlay = false;
    this.playing = false;
    this.celebrationLaughPlayed = false;
    this.audio?.pause();
    this.audio?.stopNaiwaLaugh();

    const verified = buildVerifiedChoreography(this.chart, this.profile, {
      pureInnerScreen: enabled,
    });
    this.plan = verified.plan;
    this.diagnostics = verified.diagnostics;
    this.choreographyMode = 'auto';
    this.judge = new MaimaiJudgeEngine(this.chart);

    const clamped = Math.max(0, Math.min(this.chart.durationSec, targetTime));
    this.fastForwardPhysicsTo(clamped);
    this.audio?.seek(this.simTime);
    this.updateVisualFrame(true);
    this.emitHud();
    if (wasPlaying) void this.play();
  }

  isInnerScreenOnly(): boolean {
    return this.innerScreenOnly;
  }

  getDiagnostics(): PlanDiagnostics {
    return this.diagnostics;
  }

  getChoreographyMode(): ChoreographySourceMode {
    return this.choreographyMode;
  }

  getAuthoredFileName(): string | null {
    return this.authoredFileName;
  }

  exportDiagnosticsJson(): string {
    return JSON.stringify(
      {
        songKey: this.currentEntry.key,
        title: this.currentEntry.title,
        difficulty: this.currentEntry.difficulty,
        constant: this.currentEntry.constant,
        choreographyMode: this.choreographyMode,
        authoredFileName: this.authoredFileName,
        generatedAt: new Date().toISOString(),
        diagnostics: this.diagnostics,
      },
      null,
      2
    );
  }

  async play(): Promise<void> {
    if (this.startingPlay) return;
    if (this.simTime >= this.chart.durationSec) {
      this.resetSimulation();
    }
    const mySeq = ++this.playSeq;
    this.startingPlay = true;
    this.emitHud();

    // Wait for audio to actually start playing (including first-time HDD transcode)
    // BEFORE advancing simTime, so notes never run ahead of audio!
    const started = await this.audio.playFrom(this.simTime);
    if (mySeq !== this.playSeq) return;
    this.startingPlay = false;
    this.playing = started || this.audio.hasFailed();
    this.lastRafMs = performance.now();
    this.emitHud();
  }

  pause(): void {
    this.playSeq++;
    this.startingPlay = false;
    this.playing = false;
    this.audio.pause();
    this.audio.stopNaiwaLaugh();
    this.celebrationLaughPlayed = false;
    this.emitHud();
  }

  togglePlay(): void {
    if (this.playing || this.startingPlay) this.pause();
    else void this.play();
  }

  resetSimulation(): void {
    this.playSeq++;
    this.startingPlay = false;
    this.simTime = 0;
    this.recentBreak = 0;
    this.sensors.reset();
    this.judge.reset();
    this.bio.reset();
    this.screenRenderer.resetEffects();
    this.sfxTriggeredHoldHeads.clear();
    this.sfxTriggeredSlideStarts.clear();
    this.celebrationLaughPlayed = false;
    this.audio?.stopNaiwaLaugh();
    this.audio?.pause();
    this.audio?.seek(0);
    this.stepPhysicsOnce(0, false);
    this.updateVisualFrame(true);
    this.emitHud();
  }

  private fastForwardPhysicsTo(targetSec: number): void {
    const clamped = Math.max(0, Math.min(this.chart.durationSec, targetSec));
    this.sensors.reset();
    this.judge.reset();
    this.bio.reset();
    this.screenRenderer.resetEffects();
    this.sfxTriggeredHoldHeads.clear();
    this.sfxTriggeredSlideStarts.clear();
    this.recentBreak = 0;

    const steps = Math.floor(clamped / this.fixedDt);
    for (let i = 0; i <= steps; i++) {
      this.stepPhysicsOnce(i * this.fixedDt, false);
    }
    this.simTime = steps * this.fixedDt;
  }

  /**
   * Authentically fast-forward physics simulation from t=0 up to `targetSec`
   * so score, combo, judgements, and biomechanics audit remain 100% genuine!
   */
  seekTo(targetSec: number): void {
    const wasPlaying = this.playing || this.startingPlay;
    this.playSeq++;
    this.startingPlay = false;
    this.playing = false;
    this.celebrationLaughPlayed = false;
    this.audio.stopNaiwaLaugh();
    this.audio.pause();

    this.fastForwardPhysicsTo(targetSec);
    this.audio.seek(this.simTime);
    this.updateVisualFrame(true);
    this.emitHud();

    if (wasPlaying) {
      void this.play();
    }
  }

  private currentBpm(t: number): number {
    let bpm = this.chart.bpms[0]?.bpm ?? 180;
    for (const b of this.chart.bpms) {
      if (b.time <= t) bpm = b.bpm;
      else break;
    }
    return bpm;
  }

  private getCelebrationStartTime(sc: ScoreSnapshot): number | null {
    if (!this.chart || !this.plan) return null;
    if (this.choreographyMode !== 'auto' || !this.celebrationEnabled) return null;
    if (sc.counts.miss > 0 || sc.judgedCount < sc.totalNotes) return null;
    let lastEnd = 0;
    for (const tl of [this.plan.left, this.plan.right]) {
      const last = tl.tasks[tl.tasks.length - 1];
      if (last) lastEnd = Math.max(lastEnd, last.endTime);
    }
    if (lastEnd <= 0) return null;
    return lastEnd + 0.20;
  }

  /** Rotate the character around its standing axis: back to cabinet, belly laughing with a small shake. */
  private applyCelebrationRigTransform(): void {
    const rig = this.activeCharacterRig();
    rig.root.position.set(0, 0, 0);
    rig.root.quaternion.identity();
    if (!this.chart || !this.plan || !this.judge) return;
    const celStart = this.getCelebrationStartTime(this.judge.getScore());
    if (celStart === null || this.simTime < celStart) return;

    const since = this.simTime - celStart;
    const turnU = Math.min(1, Math.max(0, (since - 0.04) / 0.66));
    const turnEase = turnU * turnU * (3 - 2 * turnU);
    const angle = Math.PI * turnEase;
    const laughT = Math.max(0, since - 0.50);
    const laughEnv = Math.min(1, laughT / 0.28);
    const wave = Math.sin(laughT * Math.PI * 2 * 3.2) * laughEnv;
    const wobble = wave * 0.06;
    const bob = Math.abs(Math.sin(laughT * Math.PI * 2 * 3.2)) * 0.018 * laughEnv;

    const pivotX = this.perturbation.standOffsetX;
    const pivotZ = NAIWA_BODY.STAND_Z + this.perturbation.standOffsetZ;
    this.celQuatY.setFromAxisAngle(this.celAxisY, angle);
    this.celQuatX.setFromAxisAngle(this.celAxisX, wobble * 0.55);
    this.celQuatZ.setFromAxisAngle(this.celAxisZ, wobble);
    this.celQuat.copy(this.celQuatY).multiply(this.celQuatX).multiply(this.celQuatZ);
    rig.root.quaternion.copy(this.celQuat);
    this.celPivot.set(pivotX, 0, pivotZ);
    this.celPivotRotated.copy(this.celPivot).applyQuaternion(this.celQuat);
    rig.root.position.set(
      pivotX - this.celPivotRotated.x,
      -this.celPivotRotated.y + bob,
      pivotZ - this.celPivotRotated.z
    );
  }

  private stepPhysicsOnce(now: number, emitAudioAndPopups: boolean): void {
    const planTime = now - this.perturbation.timingBiasMs / 1000;
    const sc = this.judge.getScore();
    const celebrationStart = this.getCelebrationStartTime(sc);
    const celebrationActive = celebrationStart !== null && now >= celebrationStart;
    let targetL = evaluateHandTarget(this.plan.left, planTime, this.profile);
    let targetR = evaluateHandTarget(this.plan.right, planTime, this.profile);

    if (celebrationActive && celebrationStart !== null) {
      const since = now - celebrationStart;
      const grabU = Math.min(1, Math.max(0, since / 0.45));
      const ease = grabU * grabU * (3 - 2 * grabU);
      const standX = this.perturbation.standOffsetX;
      const standZ = NAIWA_BODY.STAND_Z + this.perturbation.standOffsetZ;
      const laughT = Math.max(0, since - 0.50);
      const env = Math.min(1, laughT / 0.25);
      const wave = Math.sin(laughT * Math.PI * 2 * 3.2) * env;
      const squeeze = wave * 0.007;
      const bellyY = NAIWA_BODY.PELVIS_Y + 0.16;
      const frontZ = standZ - 0.03 - (NAIWA_BODY.TORSO_RZ + 0.02);
      const leftHold = { x: standX - 0.118 + squeeze, y: bellyY + 0.015, z: frontZ };
      const rightHold = { x: standX + 0.118 - squeeze, y: bellyY + 0.015, z: frontZ };
      const mix = (a: number, b: number) => a + (b - a) * ease;
      targetL = {
        ...targetL,
        pos: {
          x: mix(targetL.pos.x, leftHold.x),
          y: mix(targetL.pos.y, leftHold.y),
          z: mix(targetL.pos.z, leftHold.z),
        },
        spreadRadius: mix(targetL.spreadRadius, 0.062),
        pressing: false,
        technique: 'celebration',
        handShape: 'palm',
      };
      targetR = {
        ...targetR,
        pos: {
          x: mix(targetR.pos.x, rightHold.x),
          y: mix(targetR.pos.y, rightHold.y),
          z: mix(targetR.pos.z, rightHold.z),
        },
        spreadRadius: mix(targetR.spreadRadius, 0.062),
        pressing: false,
        technique: 'celebration',
        handShape: 'palm',
      };
      if (emitAudioAndPopups && !this.celebrationLaughPlayed) {
        this.celebrationLaughPlayed = true;
        this.audio.playNaiwaLaugh();
      }
    }

    const fmtTech = (t?: HandPoseTarget): string => {
      if (!t?.technique) return '待机归位';
      const tech = TECHNIQUE_LABELS[t.technique] ?? t.technique;
      if (!t.pressing) return '移位 → ' + tech;
      const shape = t.handShape ? HAND_SHAPE_LABELS[t.handShape] : '';
      return shape ? `${tech} · ${shape}` : tech;
    };
    this.leftTechniqueLabel = fmtTech(targetL);
    this.rightTechniqueLabel = fmtTech(targetR);

    const isFinishedAP =
      now >= this.chart.durationSec - 2.5 &&
      sc.counts.miss === 0 &&
      sc.counts.good === 0 &&
      sc.counts.great === 0;

    const pose = this.bio.solve(now, this.fixedDt, targetL, targetR, this.perturbation, {
      combo: sc.combo,
      recentBreak: this.recentBreak,
      isLaughing: celebrationActive || isFinishedAP || this.recentBreak > 0.55,
    });

    const hw = this.sensors.update(
      {
        palmWorld: pose.leftPalm,
        spreadRadius: pose.leftSpread,
        active: !this.perturbation.disableLeftHand,
      },
      {
        palmWorld: pose.rightPalm,
        spreadRadius: pose.rightSpread,
        active: !this.perturbation.disableRightHand,
      }
    );

    const events = this.judge.step(now, this.fixedDt, hw);
    this.recentBreak = Math.max(0, this.recentBreak - this.fixedDt * 2.4);
    for (const ev of events) {
      if (ev.isBreak && ev.grade === 'CRITICAL') {
        this.recentBreak = 1.0;
      }
    }

    if (emitAudioAndPopups && events.length > 0) {
      this.screenRenderer.pushEvents(events);
      this.audio.triggerJudgeSfx(events);
    }

    // Track Hold head hits, TouchHold charge riser & Slide launches for authentic
    // maimai DX real-time SFX (and pre-mark during seek fast-forward!)
    let touchHoldRising = false;
    for (const n of this.chart.notes) {
      if (n.time > now + 0.25) break;
      if (n.kind === 'hold' || n.kind === 'touchHold') {
        const st = this.judge.getRuntimeState(n.id);
        if (!this.sfxTriggeredHoldHeads.has(n.id) && st?.headHit) {
          this.sfxTriggeredHoldHeads.add(n.id);
          if (emitAudioAndPopups) this.audio.triggerHoldHeadSfx(n);
        }
        if (
          n.kind === 'touchHold' &&
          st?.headHit &&
          !st.judged &&
          now < n.time + n.duration
        ) {
          touchHoldRising = true;
        }
      } else if (n.kind === 'slide') {
        if (!this.sfxTriggeredSlideStarts.has(n.id)) {
          const waitT = n.slideWaitTime ?? n.time;
          if (now >= waitT) {
            this.sfxTriggeredSlideStarts.add(n.id);
            const st = this.judge.getRuntimeState(n.id);
            if (emitAudioAndPopups && !st?.judged) {
              this.audio.triggerSlideStartSfx(n);
            }
          }
        }
      }
    }
    if (emitAudioAndPopups) this.audio.setTouchHoldRiser(touchHoldRising);

    this.latestHw = hw;
    this.latestPose = pose;
  }

  private topFrameCounter = 0;

  private updateVisualFrame(forceTop = false): void {
    // A paused seek replays physics silently. Show the final pose, not the pre-seek one.
    if (this.latestPose) this.activeCharacterRig().updatePose(this.latestPose);
    this.applyCelebrationRigTransform();
    const sc = this.judge.getScore();
    const bpm = this.currentBpm(this.simTime);
    this.screenRenderer.renderMainScreen(this.simTime, this.chart, this.judge, this.latestHw, sc);
    this.topFrameCounter++;
    if (forceTop || !this.isMobile || this.topFrameCounter % 4 === 0) {
      this.screenRenderer.renderTopScreen(this.simTime, this.chart, sc);
      this.cabinet.topTexture.needsUpdate = true;
    }
    this.cabinet.updateVisuals(this.latestHw, this.simTime, bpm);
  }

  private emitHud(): void {
    if (!this.onHudUpdate || !this.chart) return;
    this.onHudUpdate({
      songKey: this.currentEntry.key,
      songTitle: this.currentEntry.title,
      songDifficulty: this.currentEntry.difficulty,
      songConstant: this.currentEntry.constant,
      choreographyMode: this.choreographyMode,
      authoredFileName: this.authoredFileName,
      timeSec: this.simTime,
      durationSec: this.chart.durationSec,
      bpm: this.currentBpm(this.simTime),
      playing: this.playing,
      audioBuffering: this.startingPlay || (this.playing && this.audio.isBuffering()),
      playbackRate: this.playbackRate,
      innerScreenOnly: this.innerScreenOnly,
      score: this.judge.getScore(),
      bio: this.bio.getMetrics(),
      buttons: this.latestHw ? [...this.latestHw.buttons] : Array(8).fill(false),
      leftTechnique: this.leftTechniqueLabel,
      rightTechnique: this.rightTechniqueLabel,
      diagnostics: this.diagnostics,
    });
  }

  private animate = (rafMs: number): void => {
    requestAnimationFrame(this.animate);
    const frameDt = Math.min(0.05, Math.max(0, (rafMs - this.lastRafMs) / 1000));
    this.lastRafMs = rafMs;

    if (this.playing) {
      // Strictly lock simulation to the live audio clock whenever audio is active.
      // Never advance simTime while audio is still buffering/decoding on first load!
      let targetTime: number | null = null;
      if (this.audio.isClockActive()) {
        const audioT = this.audio.getCurrentTime();
        if (audioT < this.simTime - 0.25) {
          // Audio restarted or jumped behind simTime -> resync physics in-place without pausing audio
          this.fastForwardPhysicsTo(audioT);
          this.updateVisualFrame(true);
          targetTime = null;
        } else if (audioT > this.simTime + 0.45) {
          // Audio jumped far ahead (e.g. tab resumed from background) -> fast-forward cleanly
          this.fastForwardPhysicsTo(audioT);
          this.updateVisualFrame(true);
          targetTime = null;
        } else {
          targetTime = Math.max(this.simTime, audioT);
        }
      } else if (this.audio.isEnded() || this.audio.hasFailed()) {
        targetTime = this.simTime + frameDt * this.playbackRate;
      } else if (this.audio.isPaused()) {
        // Autoplay rejected or external pause -> fallback smoothly if audio failed, otherwise stay paused
        targetTime = null;
      }

      if (targetTime !== null) {
        let stepsRun = 0;
        while (this.simTime + this.fixedDt <= targetTime && stepsRun < 32) {
          this.simTime += this.fixedDt;
          this.stepPhysicsOnce(this.simTime, true);
          stepsRun++;
        }

        if (this.simTime >= this.chart.durationSec) {
          this.playing = false;
          this.audio.pause();
        }
        this.updateVisualFrame();
      }
    }

    if (this.currentPreset === 'firstPerson' && this.latestPose) {
      // Gentle eye-level sway synced with Naiwa's torso/head & standOffsetZ perturbation (no motion sickness)
      const head = this.latestPose.head;
      const desiredX = head.x * 0.22;
      const desiredY = (head.y - 1.44) * 0.18;
      const desiredZ = this.perturbation.standOffsetZ;
      const prevX = this.fpHeadOffset.x;
      const prevY = this.fpHeadOffset.y;
      const prevZ = this.fpHeadOffset.z;
      const alpha = Math.min(1, frameDt * 10);
      this.fpHeadOffset.x += (desiredX - prevX) * alpha;
      this.fpHeadOffset.y += (desiredY - prevY) * alpha;
      this.fpHeadOffset.z += (desiredZ - prevZ) * alpha;
      this.camera.position.x += this.fpHeadOffset.x - prevX;
      this.camera.position.y += this.fpHeadOffset.y - prevY;
      this.camera.position.z += this.fpHeadOffset.z - prevZ;
    }

    this.controls.update();
    this.renderer.render(this.scene, this.camera);

    this.hudThrottleCounter++;
    if (this.hudThrottleCounter % 3 === 0) {
      this.emitHud();
    }
  };

  private handleResize = (): void => {
    const w = this.container.clientWidth;
    const h = Math.max(1, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.renderer.setSize(w, h);
    this.setCameraPreset(this.currentPreset);
  };
}
