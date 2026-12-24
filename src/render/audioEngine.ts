import type { ChartNote, JudgeEvent } from '../core/types';

type SfxKey =
  | 'answer'
  | 'judge'
  | 'judge_break'
  | 'break'
  | 'judge_ex'
  | 'slide'
  | 'break_slide_start'
  | 'break_slide'
  | 'judge_break_slide'
  | 'touch'
  | 'hanabi'
  | 'touchHold_riser'
  | 'laugh';

const SFX_FILES: Record<SfxKey, string> = {
  answer: '/assets/sfx/answer.wav',
  judge: '/assets/sfx/judge.wav',
  judge_break: '/assets/sfx/judge_break.wav',
  break: '/assets/sfx/break.wav',
  judge_ex: '/assets/sfx/judge_ex.wav',
  slide: '/assets/sfx/slide.wav',
  break_slide_start: '/assets/sfx/break_slide_start.wav',
  break_slide: '/assets/sfx/break_slide.wav',
  judge_break_slide: '/assets/sfx/judge_break_slide.wav',
  touch: '/assets/sfx/touch.wav',
  hanabi: '/assets/sfx/hanabi.wav',
  touchHold_riser: '/assets/sfx/touchHold_riser.wav',
  laugh: '/assets/sfx/naiwa_laugh.wav',
};

const BGM_VOLUME = 0.72;
const START_LOOKAHEAD_SEC = 0.015;

/**
 * Unified Web Audio BGM + authentic SEGA maimai DX arcade hit SFX engine.
 * - Decodes BGM into an in-memory AudioBuffer and plays it on the same AudioContext
 *   hardware clock as hit SFX, eliminating HTMLAudioElement first-play cold-start desync.
 * - Falls back to HTMLAudioElement (with explicit seeked synchronization) only if
 *   fetching or decoding into Web Audio fails.
 */
export class MaimaiAudioEngine {
  private ctx: AudioContext | null = null;
  private bgmGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private sfxEnabled = true;

  private rawBuffers = new Map<SfxKey, ArrayBuffer>();
  private decodedBuffers = new Map<SfxKey, AudioBuffer>();
  private sfxFetchPromise: Promise<void>;
  private sfxDecodePromises = new Map<SfxKey, Promise<void>>();
  private lastPlayedAt = new Map<SfxKey, number>();
  private laughSource: AudioBufferSourceNode | null = null;
  private laughGain: GainNode | null = null;
  private touchHoldRiserSource: AudioBufferSourceNode | null = null;
  private touchHoldRiserGain: GainNode | null = null;

  // Unified Web Audio BGM state
  private bgmUrl = '';
  private bgmBuffer: AudioBuffer | null = null;
  private bgmRawBuffer: ArrayBuffer | null = null;
  private bgmRawPromise: Promise<ArrayBuffer | null> | null = null;
  private bgmDecodePromise: Promise<AudioBuffer | null> | null = null;
  private bgmFetchAbort: AbortController | null = null;
  private bgmSource: AudioBufferSourceNode | null = null;
  private playbackRate = 1.0;
  private anchorCtxTime = 0;
  private anchorSongSec = 0;
  private songPositionSec = 0;
  private paused = true;
  private ended = false;

  // Fallback HTMLAudioElement (used only if Web Audio decode fails)
  private bgmEl: HTMLAudioElement;
  private useFallbackEl = false;
  private fallbackLoadedUrl = '';

  private loadGeneration = 0;
  private startGeneration = 0;
  private buffering = false;
  private audioFailed = false;
  private silentMode = false;

  constructor(audioUrl: string) {
    this.bgmEl = new Audio();
    this.bgmEl.preload = 'auto';
    this.bgmEl.volume = BGM_VOLUME;
    this.bgmEl.setAttribute('playsinline', 'true');
    this.bgmEl.setAttribute('webkit-playsinline', 'true');

    this.bgmEl.addEventListener('canplay', () => {
      if (this.useFallbackEl) this.buffering = false;
    });
    this.bgmEl.addEventListener('playing', () => {
      if (this.useFallbackEl) this.buffering = false;
    });
    this.bgmEl.addEventListener('waiting', () => {
      if (this.useFallbackEl) this.buffering = true;
    });
    this.bgmEl.addEventListener('stalled', () => {
      if (this.useFallbackEl && !this.bgmEl.paused && this.bgmEl.readyState < 3) {
        this.buffering = true;
      }
    });
    this.bgmEl.addEventListener('pause', () => {
      if (this.useFallbackEl) this.buffering = false;
    });
    this.bgmEl.addEventListener('ended', () => {
      if (this.useFallbackEl) this.buffering = false;
    });
    this.bgmEl.addEventListener('error', () => {
      if (this.useFallbackEl) {
        this.buffering = false;
        this.audioFailed = true;
      }
    });

    this.sfxFetchPromise = this.prefetchRawSfx();
    this.loadAudio(audioUrl);
  }

  private async prefetchRawSfx(): Promise<void> {
    const entries = Object.entries(SFX_FILES) as [SfxKey, string][];
    await Promise.allSettled(
      entries.map(async ([key, url]) => {
        const res = await fetch(url);
        if (!res.ok) return;
        const ab = await res.arrayBuffer();
        this.rawBuffers.set(key, ab);
        if (this.ctx && !this.decodedBuffers.has(key)) {
          void this.decodeOneSfx(this.ctx, key, ab);
        }
      })
    );
  }

  private decodeOneSfx(ctx: AudioContext, key: SfxKey, raw: ArrayBuffer): Promise<void> {
    const existing = this.sfxDecodePromises.get(key);
    if (existing) return existing;
    const p = (async () => {
      try {
        const audioBuf = await ctx.decodeAudioData(raw.slice(0));
        this.decodedBuffers.set(key, audioBuf);
      } catch {
        // Ignore individual SFX decode failure
      }
    })();
    this.sfxDecodePromises.set(key, p);
    return p;
  }

  private async ensureSfxDecoded(ctx: AudioContext): Promise<void> {
    await this.sfxFetchPromise;
    const tasks: Promise<void>[] = [];
    for (const [key, ab] of this.rawBuffers.entries()) {
      if (!this.decodedBuffers.has(key)) {
        tasks.push(this.decodeOneSfx(ctx, key, ab));
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  private ensureAudioContext(): AudioContext | null {
    try {
      if (!this.ctx) {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx();

        this.bgmGain = this.ctx.createGain();
        this.bgmGain.gain.value = BGM_VOLUME;
        this.bgmGain.connect(this.ctx.destination);

        const comp = this.ctx.createDynamicsCompressor();
        comp.threshold.value = -10;
        comp.knee.value = 12;
        comp.ratio.value = 6;
        comp.attack.value = 0.002;
        comp.release.value = 0.08;

        this.sfxGain = this.ctx.createGain();
        this.sfxGain.gain.value = 0.62;
        this.sfxGain.connect(comp);
        comp.connect(this.ctx.destination);
      }
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      for (const [key, ab] of this.rawBuffers.entries()) {
        if (!this.decodedBuffers.has(key)) {
          void this.decodeOneSfx(this.ctx, key, ab);
        }
      }
      return this.ctx;
    } catch {
      return null;
    }
  }

  /** Unlock audio synchronously inside a user tap/click handler (required on iOS Safari). */
  unlock(): void {
    const ctx = this.ensureAudioContext();
    if (ctx) {
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
    }
  }

  private stopBgmSource(): void {
    const src = this.bgmSource;
    this.bgmSource = null;
    if (src) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // Already stopped
      }
      try {
        src.disconnect();
      } catch {
        // Ignore
      }
    }
  }

  private startPrefetchBgm(audioUrl: string, loadGen: number): void {
    const abort = new AbortController();
    this.bgmFetchAbort = abort;

    const rawPromise = (async (): Promise<ArrayBuffer | null> => {
      try {
        const res = await fetch(audioUrl, { signal: abort.signal });
        if (!res.ok) return null;
        const ab = await res.arrayBuffer();
        if (loadGen !== this.loadGeneration) return null;
        this.bgmRawBuffer = ab;
        if (this.ctx && !this.bgmBuffer && !this.bgmDecodePromise) {
          void this.ensureBgmDecoded(loadGen);
        }
        return ab;
      } catch {
        return null;
      }
    })();

    this.bgmRawPromise = rawPromise;
  }

  private async ensureBgmDecoded(loadGen: number): Promise<AudioBuffer | null> {
    if (loadGen !== this.loadGeneration) return null;
    if (this.bgmBuffer) return this.bgmBuffer;
    if (this.bgmDecodePromise) return this.bgmDecodePromise;

    const ctx = this.ensureAudioContext();
    if (!ctx) return null;

    const decodeTask = (async (): Promise<AudioBuffer | null> => {
      const raw = this.bgmRawBuffer ?? (this.bgmRawPromise ? await this.bgmRawPromise : null);
      if (loadGen !== this.loadGeneration || !raw) return null;
      try {
        const decoded = await ctx.decodeAudioData(raw.slice(0));
        if (loadGen !== this.loadGeneration) return null;
        this.bgmBuffer = decoded;
        // Release raw compressed bytes once decoded to avoid doubling memory footprint
        this.bgmRawBuffer = null;
        return decoded;
      } catch {
        return null;
      } finally {
        if (loadGen === this.loadGeneration) {
          this.bgmDecodePromise = null;
        }
      }
    })();

    this.bgmDecodePromise = decodeTask;
    return decodeTask;
  }

  private getWebAudioTime(): number {
    if (this.paused || !this.bgmSource || !this.ctx) {
      return this.songPositionSec;
    }
    const elapsedCtx = Math.max(0, this.ctx.currentTime - this.anchorCtxTime);
    const t = this.anchorSongSec + elapsedCtx * this.playbackRate;
    const duration = this.bgmBuffer?.duration ?? Infinity;
    return Math.max(0, Math.min(duration, t));
  }

  loadAudio(audioUrl: string): void {
    const loadGen = ++this.loadGeneration;
    this.startGeneration++;
    this.bgmFetchAbort?.abort();
    this.bgmFetchAbort = null;

    this.stopBgmSource();
    this.stopTouchHoldRiser();
    this.bgmEl.pause();
    this.bgmEl.muted = false;

    this.bgmUrl = audioUrl;
    this.bgmBuffer = null;
    this.bgmRawBuffer = null;
    this.bgmRawPromise = null;
    this.bgmDecodePromise = null;
    this.useFallbackEl = false;
    this.fallbackLoadedUrl = '';
    this.songPositionSec = 0;
    this.anchorSongSec = 0;
    this.anchorCtxTime = 0;
    this.paused = true;
    this.ended = false;
    this.buffering = false;

    if (!audioUrl) {
      this.silentMode = true;
      this.audioFailed = true;
      this.bgmEl.removeAttribute('src');
      this.bgmEl.load();
      return;
    }

    this.silentMode = false;
    this.audioFailed = false;
    this.startPrefetchBgm(audioUrl, loadGen);
  }

  setSfxEnabled(v: boolean): void {
    this.sfxEnabled = v;
    if (!v) this.stopTouchHoldRiser();
  }

  setPlaybackRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    if (!this.useFallbackEl && !this.paused && this.bgmSource && this.ctx) {
      const now = this.ctx.currentTime;
      this.anchorSongSec = this.getWebAudioTime();
      this.anchorCtxTime = Math.max(this.anchorCtxTime, now);
      this.bgmSource.playbackRate.setValueAtTime(rate, this.anchorCtxTime);
    }
    this.playbackRate = rate;
    this.bgmEl.defaultPlaybackRate = rate;
    this.bgmEl.playbackRate = rate;
  }

  private async seekFallbackElAndWait(sec: number, generation: number): Promise<void> {
    const el = this.bgmEl;
    if (el.readyState < 1) {
      await new Promise<void>((resolve) => {
        const onReady = () => {
          cleanup();
          resolve();
        };
        const timer = window.setTimeout(onReady, 8000);
        const cleanup = () => {
          window.clearTimeout(timer);
          el.removeEventListener('loadedmetadata', onReady);
          el.removeEventListener('error', onReady);
        };
        el.addEventListener('loadedmetadata', onReady, { once: true });
        el.addEventListener('error', onReady, { once: true });
      });
      if (generation !== this.startGeneration || el.readyState < 1) return;
    }

    const duration = el.duration;
    const clamped = Math.max(0, Number.isFinite(duration) ? Math.min(sec, duration) : sec);
    if (Math.abs(el.currentTime - clamped) <= 1 / 120 && !el.seeking) return;

    await new Promise<void>((resolve) => {
      const onDone = () => {
        cleanup();
        resolve();
      };
      const timer = window.setTimeout(onDone, 3000);
      const cleanup = () => {
        window.clearTimeout(timer);
        el.removeEventListener('seeked', onDone);
        el.removeEventListener('error', onDone);
      };
      el.addEventListener('seeked', onDone, { once: true });
      el.addEventListener('error', onDone, { once: true });
      el.currentTime = clamped;
    });
  }

  private async playFallbackFrom(sec: number, generation: number): Promise<boolean> {
    const el = this.bgmEl;
    if (this.fallbackLoadedUrl !== this.bgmUrl) {
      this.fallbackLoadedUrl = this.bgmUrl;
      el.src = this.bgmUrl;
      el.defaultPlaybackRate = this.playbackRate;
      el.playbackRate = this.playbackRate;
      el.load();
    }
    if (el.error) {
      this.audioFailed = true;
      this.buffering = false;
      return false;
    }
    try {
      await this.seekFallbackElAndWait(sec, generation);
      if (generation !== this.startGeneration) return false;
      await el.play();
      if (generation !== this.startGeneration) return false;
      this.buffering = el.readyState < 2 || el.seeking;
      this.paused = el.paused;
      this.ended = el.ended;
      return !el.paused;
    } catch {
      if (generation === this.startGeneration) {
        this.buffering = false;
        this.audioFailed = true;
      }
      return false;
    }
  }

  async playFrom(sec: number): Promise<boolean> {
    this.unlock();
    if (this.silentMode) {
      this.buffering = false;
      this.audioFailed = true;
      return true;
    }

    const generation = ++this.startGeneration;
    const loadGen = this.loadGeneration;
    this.stopBgmSource();
    this.bgmEl.pause();
    this.paused = true;
    this.ended = false;
    this.buffering = true;

    const ctx = this.ensureAudioContext();
    if (!ctx || !this.bgmGain || this.useFallbackEl) {
      this.useFallbackEl = true;
      return this.playFallbackFrom(sec, generation);
    }

    try {
      const [buffer] = await Promise.all([
        this.ensureBgmDecoded(loadGen),
        ctx.state !== 'running' ? ctx.resume().catch(() => undefined) : Promise.resolve(),
        this.ensureSfxDecoded(ctx),
      ]);
      if (generation !== this.startGeneration || loadGen !== this.loadGeneration) {
        return false;
      }

      if (!buffer) {
        this.useFallbackEl = true;
        return this.playFallbackFrom(sec, generation);
      }

      if (ctx.state !== 'running') {
        await ctx.resume();
        if (generation !== this.startGeneration || loadGen !== this.loadGeneration) {
          return false;
        }
      }

      const clampedSec = Math.max(0, Math.min(buffer.duration, sec));
      if (clampedSec >= buffer.duration - 0.01) {
        this.songPositionSec = buffer.duration;
        this.paused = true;
        this.ended = true;
        this.buffering = false;
        return false;
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = this.playbackRate;
      source.connect(this.bgmGain);

      const startAt = ctx.currentTime + START_LOOKAHEAD_SEC;
      this.anchorCtxTime = startAt;
      this.anchorSongSec = clampedSec;
      this.songPositionSec = clampedSec;
      this.bgmSource = source;
      this.paused = false;
      this.ended = false;
      this.buffering = false;

      source.onended = () => {
        if (this.bgmSource === source) {
          this.bgmSource = null;
          this.songPositionSec = buffer.duration;
          this.paused = true;
          this.ended = true;
        }
      };

      source.start(startAt, clampedSec);
      return true;
    } catch {
      if (generation !== this.startGeneration || loadGen !== this.loadGeneration) {
        return false;
      }
      this.useFallbackEl = true;
      return this.playFallbackFrom(sec, generation);
    }
  }

  seek(sec: number): void {
    this.stopTouchHoldRiser();
    if (this.silentMode) return;
    if (this.useFallbackEl) {
      if (this.bgmEl.readyState < 1) return;
      const duration = this.bgmEl.duration;
      this.bgmEl.currentTime = Math.max(
        0,
        Number.isFinite(duration) ? Math.min(sec, duration) : sec
      );
      return;
    }
    const duration = this.bgmBuffer?.duration;
    const clamped = Math.max(0, duration !== undefined ? Math.min(sec, duration) : sec);
    this.songPositionSec = clamped;
    this.anchorSongSec = clamped;
    this.ended = duration !== undefined && clamped >= duration - 0.01;
    if (!this.paused) {
      void this.playFrom(clamped);
    }
  }

  pause(): void {
    this.startGeneration++;
    this.buffering = false;
    this.stopTouchHoldRiser();
    if (this.useFallbackEl) {
      this.bgmEl.pause();
      this.bgmEl.muted = false;
      this.paused = true;
      return;
    }
    if (!this.paused) {
      this.songPositionSec = this.getWebAudioTime();
    }
    this.stopBgmSource();
    this.paused = true;
  }

  getCurrentTime(): number {
    if (this.useFallbackEl) {
      return this.bgmEl.currentTime;
    }
    return this.getWebAudioTime();
  }

  isPaused(): boolean {
    if (this.useFallbackEl) {
      return this.bgmEl.paused;
    }
    return this.paused;
  }

  /** True only when audio is actively advancing playback and safe to use as master clock. */
  isClockActive(): boolean {
    if (this.useFallbackEl) {
      return (
        !this.bgmEl.paused &&
        !this.bgmEl.ended &&
        !this.bgmEl.seeking &&
        !this.buffering &&
        this.bgmEl.readyState >= 2
      );
    }
    return (
      !this.paused &&
      !this.ended &&
      !this.buffering &&
      this.bgmSource !== null &&
      this.ctx !== null &&
      this.ctx.state === 'running'
    );
  }

  isBuffering(): boolean {
    return this.buffering;
  }

  isEnded(): boolean {
    if (this.useFallbackEl) {
      return (
        this.bgmEl.ended ||
        (Number.isFinite(this.bgmEl.duration) &&
          this.bgmEl.duration > 0 &&
          this.bgmEl.currentTime >= this.bgmEl.duration - 0.05)
      );
    }
    if (this.ended) return true;
    const duration = this.bgmBuffer?.duration;
    return (
      duration !== undefined &&
      duration > 0 &&
      this.getWebAudioTime() >= duration - 0.05
    );
  }

  hasFailed(): boolean {
    return this.audioFailed;
  }

  private playSample(key: SfxKey, volume = 1.0, minGapSec = 0.014): void {
    if (!this.sfxEnabled || !this.ctx || !this.sfxGain) return;
    if (this.ctx.state !== 'running') return;
    const buf = this.decodedBuffers.get(key);
    if (!buf) return;

    const now = this.ctx.currentTime;
    const prev = this.lastPlayedAt.get(key) ?? -10;
    if (now - prev < minGapSec) return;
    this.lastPlayedAt.set(key, now);

    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.value = volume;
    src.connect(g);
    g.connect(this.sfxGain);
    src.start(now);
  }

  /** Trigger authentic SEGA default Hold / TouchHold head-hit sound. */
  triggerHoldHeadSfx(note: ChartNote): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    if (note.kind === 'touchHold') {
      // TouchHold press: touch onset only. The firework burst is the completion
      // sound (played in triggerJudgeSfx), and the charge riser runs while held.
      this.playSample('answer', 0.55);
      this.playSample('touch', 0.90);
    } else {
      this.playSample('answer', 0.65);
      if (note.isBreak) {
        this.playSample('judge_break', 0.95);
        this.playSample('break', 0.85, 0.03);
      } else if (note.isEx) {
        this.playSample('judge_ex', 0.88);
      } else {
        this.playSample('judge', 0.82);
      }
    }
  }

  /** Play the original Naiwa belly-laugh clip once for the finale celebration. */
  playNaiwaLaugh(): void {
    if (!this.sfxEnabled || !this.ctx || !this.sfxGain) return;
    if (this.ctx.state !== 'running') return;
    const buf = this.decodedBuffers.get('laugh');
    if (!buf) return;
    this.stopNaiwaLaugh();
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const g = this.ctx.createGain();
    g.gain.value = 0.95;
    src.connect(g);
    g.connect(this.sfxGain);
    this.laughSource = src;
    this.laughGain = g;
    src.onended = () => {
      if (this.laughSource === src) {
        this.laughSource = null;
        this.laughGain = null;
      }
    };
    src.start(this.ctx.currentTime);
  }

  stopNaiwaLaugh(): void {
    const src = this.laughSource;
    const g = this.laughGain;
    this.laughSource = null;
    this.laughGain = null;
    if (src) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // Already stopped
      }
      try {
        src.disconnect();
      } catch {
        // Ignore
      }
    }
    if (g) {
      try {
        g.disconnect();
      } catch {
        // Ignore
      }
    }
  }

  /** Start/stop the looping TouchHold charge riser while a TouchHold is held. */
  setTouchHoldRiser(active: boolean): void {
    if (!active) {
      this.stopTouchHoldRiser();
      return;
    }
    if (!this.sfxEnabled || !this.ctx || !this.sfxGain || this.ctx.state !== 'running') return;
    if (this.touchHoldRiserSource) return;
    const buf = this.decodedBuffers.get('touchHold_riser');
    if (!buf) return;

    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.5, now + 0.04);
    src.connect(g);
    g.connect(this.sfxGain);
    src.start(now);
    this.touchHoldRiserSource = src;
    this.touchHoldRiserGain = g;
  }

  stopTouchHoldRiser(): void {
    const src = this.touchHoldRiserSource;
    const g = this.touchHoldRiserGain;
    this.touchHoldRiserSource = null;
    this.touchHoldRiserGain = null;
    if (!src) return;
    const now = this.ctx?.currentTime ?? 0;
    if (g && this.ctx) {
      try {
        g.gain.cancelScheduledValues(now);
        g.gain.setValueAtTime(Math.max(0.0001, g.gain.value), now);
        g.gain.exponentialRampToValueAtTime(0.0001, now + 0.06);
      } catch {
        // Ignore gain automation failure
      }
    }
    try {
      src.stop(now + 0.07);
    } catch {
      try {
        src.stop();
      } catch {
        // Already stopped
      }
    }
    src.onended = () => {
      try {
        g?.disconnect();
      } catch {
        // Ignore
      }
    };
  }

  /** Trigger authentic SEGA default slide swoosh right when a slide launches! */
  triggerSlideStartSfx(note: ChartNote): void {
    if (!this.sfxEnabled || !this.ctx || this.ctx.state !== 'running') return;
    if (note.isBreak) {
      this.playSample('break_slide_start', 0.85, 0.04);
    } else {
      this.playSample('slide', 0.72, 0.04);
    }
  }

  /** Trigger authentic SEGA default maimai DX judgement SFX on finalized JudgeEvents. */
  triggerJudgeSfx(events: JudgeEvent[]): void {
    if (!this.sfxEnabled || !this.ctx || !this.sfxGain || events.length === 0) return;
    if (this.ctx.state !== 'running') return;

    for (const ev of events) {
      if (ev.grade === 'MISS') continue;

      if (ev.kind === 'slide') {
        if (ev.isBreak) {
          this.playSample('judge_break_slide', 0.88, 0.03);
          if (ev.grade === 'CRITICAL') {
            this.playSample('break_slide', 0.85, 0.035);
          }
        }
        continue;
      }

      if (ev.kind === 'touch') {
        this.playSample('answer', 0.52);
        this.playSample('touch', 0.90);
        if (ev.hasFirework) {
          this.playSample('hanabi', 0.72, 0.05);
        }
        continue;
      }

      if (ev.kind === 'touchHold') {
        this.playSample('answer', 0.45);
        if (ev.hasFirework) {
          this.playSample('hanabi', 0.72, 0.05);
        }
        continue;
      }

      if (ev.kind === 'hold') {
        this.playSample('answer', 0.52);
        if (ev.isBreak && ev.grade === 'CRITICAL') {
          this.playSample('break', 0.75, 0.035);
        }
        continue;
      }

      // Tap & Star hits (SEGA default: answer + judge / judge_break + break / judge_ex)
      this.playSample('answer', 0.65);
      if (ev.isBreak) {
        this.playSample('judge_break', 0.95);
        if (ev.grade === 'CRITICAL') {
          this.playSample('break', 0.88, 0.03);
        }
      } else if (ev.isEx) {
        this.playSample('judge_ex', 0.88);
      } else if (ev.grade === 'CRITICAL' || ev.grade === 'PERFECT_HIGH' || ev.grade === 'PERFECT_LOW') {
        this.playSample('judge', 0.82);
      } else if (ev.grade === 'GREAT_HIGH' || ev.grade === 'GREAT_MID' || ev.grade === 'GREAT_LOW') {
        this.playSample('judge', 0.60);
      } else {
        this.playSample('judge', 0.42);
      }
    }
  }
}
