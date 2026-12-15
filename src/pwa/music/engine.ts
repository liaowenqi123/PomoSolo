/**
 * PWA 浏览器音频引擎（替代桌面端 Rust rodio 播放）
 *
 * 用单个 HTMLAudioElement 承担播放，向应用内事件总线 emit 与桌面端完全一致的事件
 * （music-ready / music-track-change / music-play-state / music-progress /
 *  music-volume-change / music-play-mode / music-playlist / music-no-music /
 *  music-play-error），复用的 MusicPlayer.vue + music store 的事件处理零改动消费。
 *
 * 模式语义：
 * - shuffle：自动播完随机下一首
 * - order：自动播完按顺序下一首（末尾回到第一首）
 * - loop：自动播完重复当前曲
 * - 手动 上一首/下一首 始终推进（shuffle 随机，其余顺序/回绕）
 *
 * 部门：PWA部门 —— 2026-08 PWA 第一版
 */

import { emit as busEmit } from "../eventBus";
import type { ManifestSong } from "./types";
import { normalizeManifestSongTag } from "./manifest";
import { songUrl } from "./sources";
import { idbGetBlob } from "./idb";
import { rememberSong, forgetSong } from "./library";
import { loadMusicMeta } from "../storage";

/** 播放会话快照 localStorage 键（进程被杀/切后台后重启可恢复"哪首歌、播到哪、是否在播"） */
export const SESSION_KEY = "pomo-pwa:session";
/** 会话快照节流：timeupdate 每 N ms 落一次盘（写 localStorage 不频繁） */
const SESSION_SAVE_THROTTLE_MS = 4000;
/** 媒体按键 seek 的步长（秒） */
const MEDIA_SEEK_STEP_S = 10;

export type PlayMode = "shuffle" | "order" | "loop";

const PROGRESS_THROTTLE_MS = 250;

class BrowserAudioEngine {
  private audio = new Audio();
  /** 歌名 → 歌曲信息 */
  private songInfo = new Map<string, ManifestSong>();
  /** 播放列表（歌名顺序） */
  private order: string[] = [];
  /** 当前播放下标（全库 order 下标；与桌面端 current_song_index 语义一致） */
  private index = -1;
  /**
   * 播放集合（active queue，与桌面端 audio_player.rs 的 active_list 对齐）：
   * - null：未启用 → 全库播放；
   * - 非空数组：只在该集合内切歌（去重保序）；
   * - 空数组：已清空 → 自动播完停止自动切歌，手动上一首/下一首回落全库。
   * 与桌面端一样只存在于内存，刷新后回到全库。
   */
  private activeList: string[] | null = null;
  private mode: PlayMode = "shuffle";
  private autoNextEnabled = true;
  /** P2P/本地收到的歌曲 object URL（IDB blob） */
  private localUrls = new Map<string, string>();
  /** 已加载曲名（避免同一首歌重复发 track-change） */
  private loadedName = "";
  /** 最近一次赋给 audio 的 src（判断"同一首歌重定位"） */
  private lastSrc = "";
  /** 自动播放被拦截后，是否已挂"点击续播"手势监听 */
  private gestureRetryBound = false;
  private lastProgressAt = 0;
  private pendingStartSec = 0;
  /** 用户自定义标签覆盖（歌名 → { name, color } | null） */
  private tagOverrides = new Map<string, { name: string; color: string | null }>();
  /** 是否锁定系统媒体按键（同步听歌听众：DJ 控制，锁屏按钮应禁用） */
  private controlsLocked = false;
  /** 播放会话快照最近落盘时间 */
  private lastSessionSaveAt = 0;
  /** 浏览器是否支持 Media Session（锁屏媒体控制） */
  private readonly hasMediaSession =
    typeof navigator !== "undefined" && "mediaSession" in navigator;
  /** Media Session 动作处理器引用（锁定时移除、解锁时恢复） */
  private mediaHandlers: Partial<Record<MediaSessionAction, () => void>> = {};

  constructor() {
    const a = this.audio;
    a.preload = "auto";

    a.addEventListener("loadedmetadata", () => {
      const name = this.order[this.index];
      if (!name) return;
      this.loadedName = name;
      const dur = Number.isFinite(a.duration) ? Math.round(a.duration) : 0;
      busEmit("music-track-change", {
        name,
        duration: dur,
        has_prev: this.index > 0,
      });
      // 锁屏媒体卡同步曲名（Media Session）
      this.updateMediaSession();
      this.persistSession();
      // startSec > 0：加载完成后立即 seek 到目标（替代桌面 skip_duration）
      if (this.pendingStartSec > 0) {
        const target = Math.min(this.pendingStartSec, dur || this.pendingStartSec);
        this.pendingStartSec = 0;
        try {
          a.currentTime = target;
        } catch {
          /* 忽略 */
        }
      }
    });

    a.addEventListener("timeupdate", () => {
      const now = Date.now();
      if (now - this.lastProgressAt < PROGRESS_THROTTLE_MS) return;
      this.lastProgressAt = now;
      const name = this.order[this.index];
      const dur = Number.isFinite(a.duration) ? Math.round(a.duration) : 0;
      busEmit("music-progress", {
        name: name || undefined,
        current: Math.floor(a.currentTime || 0),
        duration: dur,
      });
      this.persistSession();
    });

    a.addEventListener("play", () => {
      busEmit("music-play-state", { playing: true });
      this.setPlaybackState("playing");
      this.persistSession();
    });
    a.addEventListener("pause", () => {
      busEmit("music-play-state", { playing: false });
      this.setPlaybackState("paused");
      this.persistSession();
    });

    a.addEventListener("ended", () => {
      busEmit("music-play-state", { playing: false });
      this.setPlaybackState("paused");
      this.persistSession();
      if (this.autoNextEnabled) {
        void this.advance();
      }
      // autoNext 关闭（同步听歌听众）：播完保持等待，由 DJ sync_state 驱动
    });

    a.addEventListener("error", () => {
      busEmit("music-play-error", { message: `无法播放《${this.order[this.index] ?? ""}》` });
    });

    // 进程可能被系统随时冻结/杀掉：切后台瞬间落盘会话快照，重启后可恢复
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => this.persistSession());
      window.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") this.persistSession();
      });
    }

    this.initMediaSession();
  }

  // ===== 播放会话快照持久化（进程被杀/切后台重启恢复） =====

  /** 当前播放快照（供恢复用） */
  private currentSnapshot(): { name: string; current: number; playing: boolean } | null {
    if (this.index < 0) return null;
    return {
      name: this.order[this.index],
      current: Math.floor(this.audio.currentTime || 0),
      playing: !this.audio.paused && !!this.audio.src,
    };
  }

  /** 节流落盘播放会话（至多每 SESSION_SAVE_THROTTLE_MS 一次；关键时机用 persistNow 强制） */
  private persistSession(): void {
    const snap = this.currentSnapshot();
    if (!snap) return;
    const now = Date.now();
    if (now - this.lastSessionSaveAt < SESSION_SAVE_THROTTLE_MS) return;
    this.lastSessionSaveAt = now;
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ ...snap, ts: now }));
    } catch {
      /* 忽略 */
    }
  }

  /** 读取最近一次播放会话快照（App 启动时决定是否恢复/续播） */
  restoreSession(): { name: string; current: number; playing: boolean } | null {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw) as { name?: string; current?: number; playing?: boolean };
      if (!s.name || !this.songInfo.has(s.name)) return null;
      return {
        name: s.name,
        current: Math.max(0, Math.floor(Number(s.current) || 0)),
        playing: !!s.playing,
      };
    } catch {
      return null;
    }
  }

  /** 立即强制落盘一次播放会话（visibility 恢复 / 关键时机调用，绕过节流） */
  persistNow(): void {
    this.lastSessionSaveAt = 0;
    this.persistSession();
  }

  /** 丢弃播放会话快照（用户显式停止/切歌后可留，重启恢复最近状态） */

  // ===== Media Session（锁屏/系统媒体控制） =====

  /** 初始化动作处理器（播放/暂停/上一首/下一首/前后跳 10s） */
  private initMediaSession(): void {
    if (!this.hasMediaSession) return;
    this.bindMediaControl("play", () => void this.toggle());
    this.bindMediaControl("pause", () => void this.toggle());
    this.bindMediaControl("previoustrack", () => void this.prev());
    this.bindMediaControl("nexttrack", () => void this.next());
    this.bindMediaControl("seekbackward", () => {
      void this.seek(Math.max(0, this.audio.currentTime - MEDIA_SEEK_STEP_S));
    });
    this.bindMediaControl("seekforward", () => {
      void this.seek(this.audio.currentTime + MEDIA_SEEK_STEP_S);
    });
    this.applyControlLock();
  }

  /** 注册一个 Media Session 动作处理器（保留引用，供锁定时移除/恢复） */
  private bindMediaControl(action: MediaSessionAction, handler: () => void): void {
    this.mediaHandlers[action] = handler;
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      /* 某些浏览器不支持该动作 */
    }
  }

  /**
   * 锁定/解锁系统媒体控制键。
   * 同步听歌听众模式（DJ 控制）下置为 locked=true：移除 previoustrack/nexttrack/
   * play/pause 处理器 → 锁屏与系统媒体通知栏的"上一首/下一首/播放"按钮被禁用，
   * 避免听众误触导致与 DJ 不一致。seek 类动作保留无妨（不破坏同步）。
   */
  setControlLocked(locked: boolean): void {
    if (this.controlsLocked === locked) return;
    this.controlsLocked = locked;
    this.applyControlLock();
    if (locked) this.updateMediaSession();
  }

  /** 锁定时置空控制类动作（平台显示禁用）；解锁时按引用恢复处理器 */
  private applyControlLock(): void {
    if (!this.hasMediaSession) return;
    const controlActions: MediaSessionAction[] = ["play", "pause", "previoustrack", "nexttrack"];
    for (const action of controlActions) {
      try {
        if (this.controlsLocked) {
          navigator.mediaSession.setActionHandler(action, null);
        } else if (this.mediaHandlers[action]) {
          navigator.mediaSession.setActionHandler(action, this.mediaHandlers[action]!);
        }
      } catch {
        /* 忽略 */
      }
    }
  }

  /** 同步锁屏媒体卡元数据（曲名 + 播放状态） */
  updateMediaSession(): void {
    if (!this.hasMediaSession) return;
    try {
      const ms = navigator.mediaSession;
      const name = this.index >= 0 ? this.order[this.index] : "";
      if (name && typeof MediaMetadata !== "undefined") {
        const title = name.replace(/\.[^/.]+$/, "");
        ms.metadata = new MediaMetadata({
          title,
          artist: "PomoSolo 番茄钟",
          album: "专注音乐",
        });
      }
      ms.playbackState = !this.audio.paused && !!this.audio.src ? "playing" : "paused";
    } catch {
      /* 忽略 */
    }
  }

  /** 推送播放状态到 Media Session（play/pause 事件触发） */
  private setPlaybackState(state: MediaSessionPlaybackState): void {
    if (!this.hasMediaSession) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      /* 忽略 */
    }
  }

  // ===== 播放列表 =====

  /**
   * 设置歌单（manifest）并重建播放列表。
   * 与桌面 refresh_playlist 对齐：播放集合里已不存在的歌自动剔除（保留"已清空"标记），
   * 当前曲目按曲名重新定位（删除/刷新后下标不会串到别的歌）。
   */
  setPlaylist(songs: ManifestSong[]): void {
    const currentName = this.currentName;
    this.songInfo.clear();
    this.order = [];
    for (const s of songs) {
      if (!s.name) continue;
      this.songInfo.set(s.name, s);
      this.order.push(s.name);
    }
    if (this.activeList !== null) {
      this.activeList = this.activeList.filter((name) => this.songInfo.has(name));
    }
    this.index = currentName ? this.order.indexOf(currentName) : -1;
    this.emitPlaylist();
    if (this.order.length === 0) {
      busEmit("music-no-music", undefined);
    }
  }

  get songCount(): number {
    return this.order.length;
  }

  get currentName(): string | null {
    return this.index >= 0 ? this.order[this.index] : null;
  }

  /** 查询歌曲信息（供分片读取等命令用） */
  getSongInfo(name: string): ManifestSong | undefined {
    return this.songInfo.get(name);
  }

  /** 当前歌单全部曲名（快照；供目录重命名/删除等命令按引擎路径收敛） */
  getSongNames(): string[] {
    return [...this.order];
  }

  /**
   * 设置播放集合（active queue）：去重保序，只保留当前歌单里存在的歌。
   * 集合内没有有效歌曲时等价于"已清空"（自动播完停止，手动切歌回落全库）。
   */
  setPlayQueue(songs: string[]): void {
    const seen = new Set<string>();
    const next: string[] = [];
    for (const raw of songs) {
      const name = String(raw ?? "");
      if (!name || seen.has(name)) continue;
      seen.add(name);
      if (this.songInfo.has(name)) next.push(name);
    }
    this.activeList = next;
    busEmit("music-queue", { songs: [...next], active: true });
  }

  /** 清空播放集合：手动切歌回落全库，自动播完停止（与桌面 clear_play_list 对齐） */
  clearPlayQueue(): void {
    this.activeList = [];
    busEmit("music-queue", { songs: [], active: true });
  }

  /** 当前播放集合快照：null=未启用（全库），[]=已清空，非空=集合曲名 */
  getActiveQueue(): string[] | null {
    return this.activeList === null ? null : [...this.activeList];
  }

  /** 当前播放范围：集合非空 → 集合；否则全库（含"集合已清空"时的回落） */
  private workingList(): string[] {
    return this.activeList && this.activeList.length > 0 ? this.activeList : this.order;
  }

  /** 集合是否处于"已清空"状态（Some(空)）：自动切歌应停止，手动切歌回落全库 */
  private isActiveListCleared(): boolean {
    return this.activeList !== null && this.activeList.length === 0;
  }

  /** 设置用户自定义标签覆盖（music_update_tag 时调用） */
  setTagOverride(name: string, tag: { name: string; color: string | null } | null): void {
    if (tag) this.tagOverrides.set(name, tag);
    else this.tagOverrides.delete(name);
    this.emitPlaylist();
  }

  /** 解析可播放 URL：优先本地 IDB blob object URL，其次 manifest 来源 */
  private async resolveUrl(name: string): Promise<string> {
    const local = this.localUrls.get(name);
    if (local) return local;
    const info = this.songInfo.get(name);
    if (!info) throw new Error(`歌曲不存在: ${name}`);
    // P2P 收到的歌已落盘到 IDB → 用 blob URL
    const blob = await idbGetBlob(name);
    if (blob) {
      const url = URL.createObjectURL(blob);
      this.localUrls.set(name, url);
      return url;
    }
    return songUrl(name, info.source);
  }

  // ===== 播放控制 =====

  /**
   * 播放歌曲。startSec > 0 时"先定位后播放"（等价桌面端 skip_duration）：
   * - 同一首歌重定位（src 未变，loadedmetadata 不会重触发）→ 直接 seek 后播放；
   * - 换新歌 → 设置 pendingStartSec，等 loadedmetadata（其 handler 写入 currentTime）
   *   就绪后再 play()，杜绝"先播 0 再跳"（同步听歌校准的关键时序）。
   */
  async play(name: string, startSec = 0): Promise<void> {
    const idx = this.order.indexOf(name);
    if (idx < 0) throw new Error(`歌曲不在歌单中: ${name}`);
    this.index = idx;
    const url = await this.resolveUrl(name);
    const a = this.audio;
    const start = Math.max(0, startSec);
    const sameSource = this.lastSrc === url;

    if (start > 0 && sameSource) {
      // 同一首歌重定位：src 不变不会重新触发 loadedmetadata，直接 seek 后播放
      const dur = Number.isFinite(a.duration) ? a.duration : 0;
      a.currentTime = dur > 0 ? Math.min(start, dur) : start;
      await this.playNow();
      return;
    }

    this.pendingStartSec = start;
    this.lastSrc = url;
    a.src = url;
    if (start > 0) {
      // 未加载：等 metadata 就绪（loadedmetadata handler 已把 pendingStartSec 写入 currentTime）
      await this.waitForMetadata();
    }
    await this.playNow();
  }

  /** 播放（浏览器自动播放策略拦截时统一上报并抛错） */
  private async playNow(): Promise<void> {
    try {
      await this.audio.play();
    } catch (e) {
      // 自动播放策略：无用户手势的播放（如同步听歌 DJ 驱动）被浏览器拒绝。
      // 提示用户点击，并挂一次性手势监听——点击后自动续播（否则"点了也没用"）。
      if (e instanceof DOMException && e.name === "NotAllowedError") {
        busEmit("music-play-error", {
          message: "浏览器阻止了自动播放，请点击页面任意位置（点击后会自动继续）",
        });
        this.retryPlayOnGesture();
      } else {
        busEmit("music-play-error", { message: `播放失败: ${e instanceof Error ? e.message : String(e)}` });
      }
      throw e;
    }
  }

  /** 挂一次性用户手势监听：首次点击/按键后自动续播被拦截的播放 */
  private retryPlayOnGesture(): void {
    if (this.gestureRetryBound) return;
    this.gestureRetryBound = true;
    const tryResume = () => {
      this.gestureRetryBound = false;
      window.removeEventListener("pointerdown", tryResume);
      window.removeEventListener("keydown", tryResume);
      // 用户已交互 → 自动播放策略放行，续播（位置偏差由后续 sync_state 的 seekIfFar 精调）
      void this.audio.play().catch(() => {});
    };
    window.addEventListener("pointerdown", tryResume, { passive: true });
    window.addEventListener("keydown", tryResume);
  }

  /** 等待 metadata 就绪（loadedmetadata / readyState>=1 / 15s 超时兜底） */
  private waitForMetadata(timeoutMs = 15_000): Promise<void> {
    const a = this.audio;
    return new Promise((resolve) => {
      if (a.readyState >= 1) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        // 超时兜底：继续播放（位置可能从 0 起，store 的 seekIfFar 会精调对齐）
        resolve();
      }, timeoutMs);
      const onMeta = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        clearTimeout(timer);
        a.removeEventListener("loadedmetadata", onMeta);
        a.removeEventListener("error", onErr);
      };
      a.addEventListener("loadedmetadata", onMeta);
      a.addEventListener("error", onErr);
    });
  }

  async toggle(): Promise<void> {
    if (this.audio.paused) {
      if (!this.audio.src && this.order.length > 0) {
        // 首次播放从当前播放范围的第一首起播（有播放集合时不能落到集合外）
        const first = this.workingList()[0] ?? this.order[0];
        await this.play(first);
      } else {
        await this.audio.play();
      }
    } else {
      this.audio.pause();
    }
  }

  /** 切到全库 order 的指定下标并播放（next/prev/advance 共用） */
  private async switchToIndex(index: number): Promise<void> {
    if (index < 0 || index >= this.order.length) return;
    this.index = index;
    const name = this.order[index];
    const url = await this.resolveUrl(name);
    this.pendingStartSec = 0;
    this.lastSrc = url;
    this.audio.src = url;
    try {
      await this.audio.play();
    } catch {
      /* 自动播放被拦截时保持加载态 */
    }
  }

  async next(): Promise<void> {
    if (this.order.length === 0) return;
    const nextIdx = this.pickNextIndex(false);
    if (nextIdx < 0) return;
    await this.switchToIndex(nextIdx);
  }

  async prev(): Promise<void> {
    if (this.order.length === 0) return;
    // 播放超过 3s 时"上一首"回到本曲开头
    if (this.audio.currentTime > 3) {
      this.audio.currentTime = 0;
      return;
    }
    const prevIdx = this.pickPrevIndex();
    if (prevIdx < 0) return;
    await this.switchToIndex(prevIdx);
  }

  async seek(seconds: number): Promise<void> {
    const dur = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
    const target = dur > 0 ? Math.min(Math.max(seconds, 0), dur) : Math.max(seconds, 0);
    this.audio.currentTime = target;
  }

  setVolume(v: number): void {
    const vol = Math.min(Math.max(v, 0), 1);
    this.audio.volume = vol;
    busEmit("music-volume-change", { volume: vol });
  }

  setPlayMode(mode: PlayMode): void {
    this.mode = mode;
    busEmit("music-play-mode", { mode });
  }

  setAutoNext(enabled: boolean): void {
    this.autoNextEnabled = enabled;
  }

  /** 自动播完推进：按模式选下一首 */
  private async advance(): Promise<void> {
    if (this.order.length === 0) return;
    const nextIdx = this.pickNextIndex(true);
    // 播放集合已清空：播完当前歌即停（不自动切歌）
    if (nextIdx < 0) return;
    await this.switchToIndex(nextIdx);
  }

  /**
   * 选下一首（返回全库 order 下标；-1 = 不切歌）。
   * 优先在播放集合（active queue）内选歌；集合为空/未启用时回落全库。
   * auto=true 遵循模式（loop 重播当前、集合已清空则停止）；auto=false（手动切歌）恒推进。
   */
  private pickNextIndex(auto: boolean): number {
    if (this.order.length === 0) return -1;
    // 集合已清空：自然播完停止自动切歌；手动切歌回落全库（与桌面 get_next_song 对齐）
    if (auto && this.isActiveListCleared()) return -1;
    const working = this.workingList();
    if (working.length === 0) return -1;
    const current = this.currentName;
    const curPos = current ? working.indexOf(current) : -1;
    const toOrderIndex = (name: string): number => this.order.indexOf(name);

    if (this.mode === "loop" && auto) {
      // 单曲循环：重播当前歌；当前歌不在播放范围（切了集合/播了集合外的歌）→ 集合第一首
      return toOrderIndex(curPos >= 0 ? working[curPos] : working[0]);
    }
    if (this.mode === "shuffle") {
      if (working.length === 1) return toOrderIndex(working[0]);
      let n = curPos;
      while (n === curPos) n = Math.floor(Math.random() * working.length);
      return toOrderIndex(working[n]);
    }
    // 顺序/列表循环（以及 loop 模式下的手动切歌）：在播放范围内按当前歌定位并回绕；
    // 当前歌不在范围内 → 从播放范围第一首开始
    const nextPos = curPos < 0 ? 0 : (curPos + 1) % working.length;
    return toOrderIndex(working[nextPos]);
  }

  /**
   * 选上一首（返回全库 order 下标；-1 = 不切歌）。
   * 优先在播放集合内回退；集合已清空/未启用时回落全库（与桌面 get_prev_song 对齐）。
   */
  private pickPrevIndex(): number {
    if (this.order.length === 0) return -1;
    const working = this.workingList();
    if (working.length === 0) return -1;
    const current = this.currentName;
    const curPos = current ? working.indexOf(current) : -1;
    const toOrderIndex = (name: string): number => this.order.indexOf(name);

    if (this.mode === "shuffle") {
      if (working.length === 1) return toOrderIndex(working[0]);
      let n = curPos;
      while (n === curPos) n = Math.floor(Math.random() * working.length);
      return toOrderIndex(working[n]);
    }
    // 顺序/循环：当前歌在范围内取上一首并回绕；不在范围内 → 集合最后一首（与桌面对齐）
    const prevPos = curPos <= 0 ? working.length - 1 : curPos - 1;
    return toOrderIndex(working[prevPos]);
  }

  // ===== 查询（fire-and-forget，通过事件回传） =====

  emitStatus(): void {
    const name = this.index >= 0 ? this.order[this.index] : "";
    const dur = Number.isFinite(this.audio.duration) ? Math.round(this.audio.duration) : 0;
    busEmit("music-status", {
      playing: !this.audio.paused && !!this.audio.src,
      name,
      current: Math.floor(this.audio.currentTime || 0),
      duration: dur,
      has_prev: this.index > 0,
      play_mode: this.mode,
      volume: this.audio.volume,
    });
  }

  emitPlaylist(): void {
    const meta = loadMusicMeta();
    const hasOwn = (obj: Record<string, unknown> | undefined, key: string): boolean =>
      !!obj && Object.prototype.hasOwnProperty.call(obj, key);
    const songs = this.order.map((name) => {
      const info = this.songInfo.get(name);
      const override = this.tagOverrides.get(name);
      const manifest = normalizeManifestSongTag(info);
      const metaTag = meta.tags?.[name];
      const metaTagName =
        metaTag && typeof metaTag.name === "string" && metaTag.name ? metaTag.name : null;
      // 主标签优先反映本地元数据/覆盖（music_set_song_tags / music_update_tag 写入），
      // 刷新后重读 localStorage 的 meta.tags，不会回退到 manifest 的旧标签。
      const tag = override ? override.name : (metaTagName ?? manifest.tag);
      const tagColor = override
        ? (override.color ?? meta.customTags?.[override.name] ?? null)
        : metaTagName
          ? (metaTag?.color ?? meta.customTags?.[metaTagName] ?? null)
          : manifest.color;
      // 目录/多值标签：本地元数据显式写过（含空值）优先，否则回落到清单（tags.json 归一化结果）
      const path = hasOwn(meta.paths as Record<string, unknown> | undefined, name)
        ? (meta.paths[name] ?? "")
        : (info?.path ?? "");
      const metaTags = hasOwn(meta.multiTags as Record<string, unknown> | undefined, name)
        ? meta.multiTags[name]
        : undefined;
      const tags = Array.isArray(metaTags)
        ? metaTags.filter((t): t is string => typeof t === "string" && t.length > 0)
        : manifest.tags;
      return {
        name,
        tag: tag ?? null,
        tagColor: tagColor ?? null,
        // 与桌面端 PlaylistSong 对齐：目录/多值标签/来源（PWA 从 localStorage 元数据取）
        path,
        tags,
        source: info?.source ?? "",
      };
    });
    const current = this.index >= 0 ? this.order[this.index] : undefined;
    busEmit("music-playlist", {
      songs,
      current_song: current,
      dirs: meta.dirs ?? [],
    });
  }

  /** 删除歌曲：清理本地缓存/IDB/object URL 并刷新歌单（服务器曲库文件本身不受影响） */
  async deleteSong(name: string): Promise<boolean> {
    const idx = this.order.indexOf(name);
    if (idx < 0) return false;
    // 先停止播放并摘除 src，再回收 URL——顺序颠倒会"正在播放的 blob URL 被 revoke"→ no supported source
    if (idx === this.index) {
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.index = -1;
    } else if (idx < this.index) {
      this.index--;
    }
    const { idbDeleteSong } = await import("./idb");
    await idbDeleteSong(name).catch(() => {});
    const { uncacheSong } = await import("./sources");
    const info = this.songInfo.get(name);
    if (info) await uncacheSong(songUrl(name, info.source)).catch(() => {});
    forgetSong(name);
    const local = this.localUrls.get(name);
    if (local) URL.revokeObjectURL(local);
    this.localUrls.delete(name);

    this.order.splice(idx, 1);
    this.songInfo.delete(name);
    // 播放集合同步剔除已删歌（集合被剔空后保持"已清空"语义：自动播完停止）
    if (this.activeList !== null) {
      this.activeList = this.activeList.filter((n) => n !== name);
    }
    this.emitPlaylist();
    return true;
  }

  /** 注册一首 P2P 收到的歌的本地 blob（finalize 后调用）：
   *  同时登记到歌曲信息与歌单——否则这首歌无法被 musicReadSongChunk
   *  （DJ 端给其他人传这首歌）读取，也无法在播放列表/删除中管理。 */
  registerLocalSong(name: string, blob: Blob): void {
    const old = this.localUrls.get(name);
    const url = URL.createObjectURL(blob);
    this.localUrls.set(name, url);
    // 只回收"当前不在用"的旧 URL：音频元素正在用旧 blob URL 加载/播放时 revoke
    // 会立刻报 MEDIA_ERR_SRC_NOT_SUPPORTED（"no supported source"），
    // 这正是"传歌成功后播放报错"的根因（同一首歌被重复传输/登记时触发）
    if (old && this.audio.src !== old) URL.revokeObjectURL(old);
    if (!this.songInfo.has(name)) {
      this.songInfo.set(name, { name, source: "local" });
      if (!this.order.includes(name)) this.order.push(name);
      this.emitPlaylist();
    }
    // 持久化"我的歌"索引：P2P 收到的歌即使刷新/更新也不会从列表消失（字节在 IDB）
    rememberSong(name, "local");
  }
}

export const audioEngine = new BrowserAudioEngine();
