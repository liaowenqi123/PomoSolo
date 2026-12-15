/**
 * 音乐播放器 Pinia Store
 *
 * 迁移自 deprecated/electron/src/scripts/modules/musicPlayer.js 的状态管理部分。
 * 维护播放器运行时状态，所有播放操作通过 src/api/music.ts 调用 Rust 后端
 * （纯 Rust：rodio + symphonia，无 Python 子进程），前端只管 UI。
 *
 * 事件监听由 MusicPlayer.vue 组件通过 useTauriEvent 注册，调用 store 的
 * handle* 方法更新状态，确保组件卸载时自动取消监听。
 */
import { defineStore, acceptHMRUpdate } from "pinia";
import { ref, computed } from "vue";
import {
  musicTogglePlay,
  musicNext,
  musicPeekNext,
  musicPrev,
  musicSeek,
  musicSetVolume,
  musicSetAutoNext,
  musicSetPlayMode,
  musicGetStatus,
  musicGetPlaylist,
  musicGetDevices,
  musicSetDevice,
  musicPlaySong,
  musicPlaySongAt,
  musicDeleteSong,
  musicGetCustomTags,
  musicAddCustomTag,
  musicDeleteCustomTag,
  musicSetPlaylist,
  musicClearPlaylist,
  musicMoveSong,
  musicMoveSongs,
  musicMoveSongIfDefault,
  musicSetSongTags,
  musicRenameDir,
  musicCreateDir,
  musicDeleteDir,
  musicReadSongChunk,
  musicReceiveSongChunk,
  musicFinalizeSong,
  type PlayMode,
  type MusicDevice,
  type PlaylistSong,
  type MusicReadyPayload,
  type MusicStatus,
  type MusicPlayStatePayload,
  type MusicProgressPayload,
  type MusicDevicesPayload,
  type MusicVolumePayload,
  type MusicPlayModePayload,
  type MusicPlayErrorPayload,
  type MusicSongMissingPayload,
  type PlaylistData,
} from "@/api/music";
import {
  musicSyncPlay,
  musicSyncPause,
  musicSyncSeek,
  musicSyncNext,
  musicSyncRequestDj,
  musicSyncState,
  musicSyncRequestSong,
  musicSyncOfferSong,
  musicSyncTransferDone,
  musicSyncTransferFailed,
  musicSyncSetConfig,
  musicSyncRequestState,
  musicSyncMeasureTimeOffset,
  musicSyncReverseRequest,
  musicReadSongChunkBin,
  musicReceiveSongChunkBin,
} from "@/api/musicSync";
import { useAuthStore } from "@/stores/auth";
import { useSettingsStore } from "@/stores/settings";
import { readData, writeData } from "@/api/data";
import { p2pTestResult } from "@/api/p2pTest";
import { serveInstaller, serveReverseInstaller } from "@/seed";
import {
  dispatchP2PTestResult,
  handlePeerSignal,
  p2pReceive,
  p2pSend,
  type P2PHandle,
} from "@/p2p";
import {
  buildDirTree,
  collectDirPaths,
  isInDir,
  renameDirPath,
  songDisplayName,
  type DirNode,
  type SongMeta,
} from "@/utils/musicLibrary";

// ===== 工具函数 =====

/** 格式化时间（不显示分钟前导零），例如 1:05 */
function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

// ===== Store =====

export const useMusicStore = defineStore("music", () => {
  // ===== State =====
  const playing = ref(false);
  const trackName = ref("");
  const currentTime = ref(0);
  const duration = ref(0);
  const volume = ref(1.0);
  const playMode = ref<PlayMode>("shuffle");
  const hasMusic = ref(true);
  const hasPrev = ref(false);
  const playError = ref<string | null>(null);
  /**
   * 同步听歌场景下，DJ 播放的歌曲本地不存在
   * （非空时播放器曲名位置显示"无这首歌"提示；P2P 传输方案见 docs/）
   */
  const missingSongName = ref<string | null>(null);

  const devices = ref<MusicDevice[]>([]);
  const currentDeviceId = ref<number | null>(null);

  const playlist = ref<string[]>([]);
  const playlistTags = ref<Record<string, { name: string; color: string | null }>>({});
  const customTags = ref<Record<string, string>>({});

  // ===== 音乐库管理（目录树 / 标签筛选 / 播放集合 Set） =====
  /** 歌曲 v2 元数据（path/tags/source），由 music-playlist 事件填充 */
  const songMeta = ref<Record<string, SongMeta>>({});
  /** 空目录注册表（新建但还没有歌的目录；由 music-playlist 事件填充） */
  const emptyDirs = ref<string[]>([]);
  /** 当前目录筛选：null=全部，""=未分类，其他=目录路径 */
  const activeDir = ref<string | null>(null);
  /** 多选标签（AND 叠加） */
  const selectedTags = ref<Set<string>>(new Set());
  /** 名称搜索 */
  const searchQuery = ref("");
  /** 批量选择 */
  const selection = ref<Set<string>>(new Set());
  /** 播放集合（Set 语义，去重） */
  const playSet = ref<Set<string>>(new Set());
  /** 播放集合来源标注（如 "目录 · 导入/周杰伦" / "标签 · 学习"） */
  const playSetSource = ref("");
  /** 是否已启用自定义播放集合 */
  const playSetActive = ref(false);

  const isDragging = ref(false);
  const isCollapsed = ref(false);

  // ===== 同步听歌状态（自习室房间内） =====
  /** 是否开启同步听歌 */
  const syncEnabled = ref(false);
  /** 我是否为当前 DJ */
  const isDj = ref(false);
  /** 当前 DJ 用户名（空 = 无 DJ） */
  const djName = ref("");
  /** 当前 DJ 用户 id */
  const djUserId = ref<string | null>(null);
  /** 当前房间 DJ 使用的传歌方案（immediate 边下边播 / wait_all 全员就绪统一播） */
  const transferMode = ref<"immediate" | "wait_all">("immediate");
  /** wait_all 模式下：服务器通知"等待其他用户下载歌曲"（DJ 与听众共用提示） */
  const waitingForSongs = ref(false);

  /** P2P 传歌进度状态（听众侧） */
  interface SongTransferState {
    state: "idle" | "requesting" | "downloading" | "failed";
    songName: string;
    received: number;
    total: number;
    /** 最近一次发出 request_song 的时间（用于超时重发） */
    startedAt: number;
    /** 已自动重试次数（0 起，UI 展示"第 n/m 次重试"） */
    retryCount: number;
    /** 实际传输通道（v4.6.0 可观察性）："p2p"=WebRTC 直连 / "server"=服务器中转 / null=未确定 */
    channel: "p2p" | "server" | null;
  }
  const songTransfer = ref<SongTransferState>({
    state: "idle",
    songName: "",
    received: 0,
    total: 0,
    startedAt: 0,
    retryCount: 0,
    channel: null,
  });
  /**
   * v4.12：正在**预取**的歌（听众侧）。
   *
   * 预取 = 提前把"下一首"拿到本地，使 DJ 切歌瞬间即可播放（不再"获取歌曲中 x%"）。
   * 非 null 时 `finalizeTransfer` **不触发播放** —— 这只是备好，不是当前要放的歌；
   * 但若期间 DJ 真的切到了它（`missingSongName`/`trackName`/`pendingSyncRaw` 指向它），
   * 就必须正常播放（见 finalizeTransfer 里的 someoneWaiting 判定）。
   */
  const prefetchingSongId = ref<string | null>(null);
  /**
   * 传输会话代次：每次开始/中断/复位传输都 +1。
   * P2P / reverse / 请求等异步回调都捕获自己所属的代次，代次不符一律丢弃——
   * 防止 DJ 切歌后旧会话的 onChunk/onComplete/onError 继续改新传输状态、finalize
   * 或抢播旧歌（v4.12 审计问题：旧回调污染新传输）。
   */
  let transferSession = 0;
  function bumpTransferSession(): void {
    transferSession += 1;
  }
  /** 传歌状态重置为 idle（各中断/完成路径统一复位，含 channel 清空） */
  function resetSongTransfer(): void {
    bumpTransferSession();
    songTransfer.value = {
      state: "idle",
      songName: "",
      received: 0,
      total: 0,
      startedAt: 0,
      retryCount: 0,
      channel: null,
    };
  }
  /** 传歌期间暂存的 DJ 播放进度（秒），合并完成后用于立即 seek 校准 */
  let pendingSyncPosition = 0;
  /** 传歌期间暂存的最近一次 DJ 广播原始数据（v4.7.6 下载完成即播优化）：
   * 合并完成时无需再等一次 sync_state 网络往返（4 段网络链路），直接用该原始
   * 数据按 dj_server_time 重算 DJ 当前进度（position_ms + 已流逝时间）立即起播，
   * 使"下载后播放"的同步延迟与"无需下载"一致，与下载时长完全无关。 */
  let pendingSyncRaw: {
    songId: string;
    positionMs: number;
    djServerTime: number;
    ts: number;
    playing: boolean;
  } | null = null;
  /** 未开启同步时缓存的最近一次 music:sync_state（开启同步后立即应用，解决"加入已有 DJ 的同步没反应"） */
  let lastSyncState: Record<string, unknown> | null = null;
  /** DJ/持有者侧：正在传输中的歌曲集合（防止并发 song_requested 开多个循环） */
  /** 持有端正在服务的传输（key = `${songId}|${requesterUserId}`，按"歌+请求者"去重：
   *  同一听众重复请求同一首歌只开一个循环，不同听众请求同一首歌可并发服务——否则
   *  自习室里多人同时缺同一首歌时，只有第一个请求者能拿到，其余人一直缺歌） */
  const activeTransfers = new Set<string>();
  /** 听众侧：最近一次成功保存分片的时间（用于下载超时兜底重试） */
  let lastChunkAt = 0;
  /** 听众侧：当前挂起的 WebRTC P2P 接收（Phase 1，DJ 直连传歌；失败/切路径时关闭） */
  let activeP2PReceive: P2PHandle | null = null;
  /** 下载完成后的 3s 本地兜底定时器（播放失败/服务器不回状态时起播）；切歌/中断时必须取消 */
  let finalizeFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  /** 3s 兜底定时器对应的歌曲（用于判断是否需要取消） */
  let finalizeFallbackSong: string | null = null;
  /**
   * 最近一次同步广播指向的 DJ 目标歌（null = 尚未收到/已退出同步；"" = DJ 无当前歌）。
   * finalizeTransfer 在 await 合并/刷新歌单后用它校验：DJ 已切到别的歌时不得再起播旧歌。
   */
  let lastDjTargetSongId: string | null = null;
  /** DJ 侧：reverse 反向服务挂起的连接（key = `${songId}|${requesterId}`），切歌/退出同步时统一关闭 */
  const reverseServeHandles = new Map<string, P2PHandle[]>();
  /** 听众侧：P2P 直连不稳定重试上限（v4.7.5：P2P 曾成功建连但传输中断时多给几次机会，而非立即回退服务器中转） */
  const P2P_RETRY_LIMIT = 3;
  /** 听众侧：本次传输会话已 P2P 重试次数 */
  let p2pRetryCount = 0;
  /** 听众侧：本会话是否曾 P2P 建连成功（onOpen 触发过）——仅"曾成功但中断"才值得重试；从未成功直接回退 */
  let p2pHadConnected = false;
  /** 听众侧：本会话是否已尝试过 reverse 反向打洞（正常方向从未建连成功时，本机作 offerer 反打一次，v4.7.5） */
  let p2pReverseTried = false;
  /** 听众侧：当前歌曲传输已重试次数（每次超时重新下载 +1，耗尽后降级"无这首歌"） */
  let transferRetry = 0;
  /** 传输无进展超时阈值（ms）：卡住超过该时长立即断点续传（3s 足够判定"卡死"，越等越卡） */
  const TRANSFER_TIMEOUT_MS = 3_000;
  /** 传输最大续传次数：次数放宽（每次从已保存分片续传，成本低），耗尽后才降级"无这首歌" */
  const TRANSFER_MAX_RETRY = 10;
  /**
   * 等待 DJ 身份就绪的上限（ms）。见 waitForDjIdentity 的说明：
   * 服务器「加入房间快照」顺序是 music:state → music:sync_state → music:dj_changed，
   * 首个"缺歌"广播到达时 djUserId 往往还是 null；必须等 dj_changed 才能带 p2p 标志。
   * 取值需 < TRANSFER_TIMEOUT_MS（3s），避免等待期间被看门狗当成"卡住"重发请求。
   */
  const DJ_IDENTITY_WAIT_MS = 1_500;
  /** 正在等待 DJ 身份就绪的挂起者（dj_changed 到达时唤醒） */
  let djIdentityWaiters: Array<() => void> = [];
  /**
   * 同步进度校准容忍度（秒）：|本地进度 - DJ 进度| 在该范围内不 seek。
   * 避免 DJ 广播 sync_state 较频繁时（切歌/传歌期间 5s 一次）反复 seek 导致
   * 播放"回跳"（听到 AABCD 重复开头）；超过 2s 才校准对齐。
   */
  const SYNC_SEEK_TOLERANCE_S = 2;
  /** 传输兜底检查定时器：requesting/downloading 超时无进展 → 自动重新下载（最多 N 次） */
  let transferWatchTimer: ReturnType<typeof setInterval> | null = null;
  /** 本地已确认存在的歌曲集合（P2P 合并成功 / playSong 成功后加入）。
   * 解决：传输完成后歌单刷新有延迟，期间 DJ 再广播 sync_state 会被误判"缺歌"
   * 而重新触发 P2P（表现为 DJ 暂停时显示"获取歌曲中 2%"，DJ 恢复才切回标题）。
   */
  const localHasSongs = new Set<string>();

  /**
   * 最近一次应用的同步广播时间戳（timestamp_server，服务器转发时附加，毫秒）。
   * 用于广播新旧判定：时间戳更小的迟到旧广播直接忽略（旧状态不覆盖新状态）；
   * 与进度位置无关——DJ 手动回退/前进都是"新广播"（ts 更大），都能正常应用。
   */
  let lastSyncTs = 0;

  // ===== 客户端-服务器时钟对齐（v4.6.6 延迟对齐） =====
  //
  // 进度校准 `pos = position_ms + (serverNow - timestamp_server)` 依赖本地时钟与
  // 服务器一致，但本地时间可能偏差几百 ms（电话哼歌能听出不同步）。
  // 开启同步时用 ping→pong（server_time）测偏移，之后 serverNow() 即为对齐后的服务器时间。
  let serverClockOffsetMs = 0;
  /** 时钟偏移是否已测好：未就绪时 DJ 广播不带 dj_server_time（退回服务器时间戳校准） */
  let clockOffsetReady = false;
  /** 对齐后的"服务器当前时间"（毫秒）：本地时间 + 测得的时钟偏移 */
  function serverNow(): number {
    return Date.now() + serverClockOffsetMs;
  }
  /** 测量与服务器的时钟偏移（开启同步时调用，失败不影响同步，退回原校准） */
  function measureClockOffset(): void {
    void Promise.resolve(musicSyncMeasureTimeOffset())
      .then((offset) => {
        if (typeof offset !== "number") return; // 测试 mock 等异常返回直接跳过
        serverClockOffsetMs = offset;
        clockOffsetReady = true;
        console.log(`[MusicStore] 时钟偏移已对齐: ${offset}ms（本地时间 + ${offset} ≈ 服务器时间）`);
      })
      .catch(() => {
        console.warn("[MusicStore] 测量服务器时钟偏移失败，进度校准退回原逻辑");
      });
  }

  // ===== DJ 操作串行队列（"原子锁"） =====
  //
  // 所有"播放器副作用"（切歌 playSong / 播放暂停 togglePlay / 进度校准 seek）
  // 统一经此队列串行执行，杜绝多条 DJ 信息同时进入时交错执行导致状态错乱：
  // - 带时间戳：ts <= 已处理最新时间戳的操作直接丢弃（迟到的旧操作不执行）
  // - 一次只做一个操作（锁）；执行中到达的新操作堆积为"最新操作"
  //   （只保留 ts 最大的，中间操作舍去）
  // - 执行完记录已完成时间戳：队列中若有更新操作（ts > 已处理）继续执行，否则整队丢弃
  let djOpBusy = false;
  let djOpQueued: { ts: number; run: () => Promise<void> | void } | null = null;
  let djOpLastTs = 0;

  function runDjOp(ts: number, run: () => Promise<void> | void): void {
    // 旧操作（已被更新操作覆盖/已完成）：直接丢弃。ts<=0（如 -1 的 seek 校准）
    // 不参与新旧判定，仅要求串行执行
    if (ts > 0 && ts <= djOpLastTs) return;
    if (djOpBusy) {
      // 在途：堆积为最新操作（ts 大者覆盖，中间操作舍去；ts 相等时后到覆盖）
      if (!djOpQueued || ts >= djOpQueued.ts) djOpQueued = { ts, run };
      return;
    }
    djOpBusy = true;
    if (ts > djOpLastTs) djOpLastTs = ts;
    void (async () => {
      try {
        await run();
      } catch (e) {
        console.warn("[MusicStore] DJ 操作执行失败:", e);
      } finally {
        djOpBusy = false;
        // 队列中最新操作比已完成的更新 → 继续执行，否则整队丢弃
        if (djOpQueued && (djOpQueued.ts <= 0 || djOpQueued.ts > djOpLastTs)) {
          const next = djOpQueued;
          djOpQueued = null;
          runDjOp(next.ts, next.run);
        } else {
          djOpQueued = null;
        }
      }
    })();
  }

  /**
   * 播放列表是否已加载完成（handlePlaylist 收到过歌单）。
   * 同步广播可能先于歌单加载到达：歌单未加载时 playlist 为空数组，
   * 不能据此判定"缺歌"触发 P2P 下载——本地可能其实有这首歌（用户明确已有的歌被误下载）。
   */
  let playlistLoaded = false;

  function ensureTransferWatch() {
    if (transferWatchTimer) return;
    transferWatchTimer = setInterval(() => {
      const t = songTransfer.value;
      const now = Date.now();
      if (t.state === "idle") return;
      // v4.7.7：P2P 直连期间（channel==="p2p"）不触发断点续传看门狗——慢速反向/跨网
      // 传歌每片间隔可能超 3s，3s 看门狗会把"能通但慢"的 P2P 掐断（断点续传 from_chunk>0
      // 时 DJ 直接走服务器中转，实测反向传歌 2-5% 就"变服务器中转"的根因之一）。
      // 死链改由 p2p 层 15s 无进展超时判定，走重试/反向打洞/服务器中转的完整链。
      if (t.channel === "p2p") return;
      const stuck =
        t.state === "requesting"
          ? now - t.startedAt > TRANSFER_TIMEOUT_MS
          : t.state === "downloading" && lastChunkAt > 0 && now - lastChunkAt > TRANSFER_TIMEOUT_MS;
      if (!stuck) return;
      if (transferRetry < TRANSFER_MAX_RETRY) {
        // 超时自动续传：从已成功保存的分片序号继续请求（断点续传），
        // 避免"完全重传"从 0 开始再次卡在同一位置（每次机会阈值低，不干等）
        transferRetry += 1;
        console.warn(
          `[MusicStore] 传歌卡住超时，从第 ${t.received} 片续传 ${transferRetry}/${TRANSFER_MAX_RETRY}:`,
          t.songName,
        );
        const songId = t.songName;
        const fromChunk = t.received; // 已成功保存的分片数 = 续传起点
        // 旧会话（含挂起中的 P2P 接收）立即作废：续传只走服务器中转，旧 P2P 回调不得再改状态
        closeActiveP2PReceive();
        clearFinalizeFallback();
        bumpTransferSession();
        lastChunkAt = 0;
        songTransfer.value = {
          state: "requesting",
          songName: songId,
          received: fromChunk,
          total: 0,
          startedAt: now,
          retryCount: transferRetry,
          channel: null,
        };
        void musicSyncRequestSong(songId, fromChunk).catch((e) => {
          console.warn("[MusicStore] 续传请求失败:", e);
        });
      } else {
        /*
         * 重试耗尽 → 降级为"无这首歌"（不再卡住曲名）。
         *
         * ★ 但**不能无条件设**：这个看门狗只看 `songTransfer`，不区分"这是当前歌还是后台预取"。
         * 有了预取之后，**预取失败会把正在播放的歌的曲名位置占成"无这首歌"** ——
         * 实测现象：歌在正常播放、进度条在走，曲名却显示 `⚠️ 无这首歌：《<预取目标>》`。
         *
         * 所以只在这首歌**确实是我们正在等的**（当前歌 / 已被标记缺歌 / DJ 状态指向它）时才提示；
         * 后台预取失败必须静默（它本来就不是用户此刻要听的那首）。
         */
        const songId = t.songName;
        const stillWanted =
          songId === trackName.value ||
          missingSongName.value === songId ||
          pendingSyncRaw?.songId === songId;
        console.warn("[MusicStore] 传歌多次重试失败，降级为无这首歌:", t.songName,
          stillWanted ? "" : "（后台预取，静默）");
        // 预取失败也要清标记，否则那首歌在本次会话里再也不会被预取
        if (prefetchingSongId.value === songId) prefetchingSongId.value = null;
        closeActiveP2PReceive();
        clearFinalizeFallback();
        resetSongTransfer();
        lastChunkAt = 0;
        transferRetry = 0;
        if (songId && stillWanted) missingSongName.value = songId;
      }
    }, 1_000);
  }

  function stopTransferWatch() {
    if (transferWatchTimer) {
      clearInterval(transferWatchTimer);
      transferWatchTimer = null;
    }
  }

  // ===== Getters =====
  const progress = computed(() => {
    if (duration.value <= 0) return 0;
    // 钳制到 100：currentTime 防御性 clamp 后仍可能有极小越界（浮点/上报顺序）
    return Math.min(100, (currentTime.value / duration.value) * 100);
  });

  const currentTimeText = computed(() => formatTime(currentTime.value));
  const durationText = computed(() => formatTime(duration.value));

  const volumeIcon = computed(() => {
    if (volume.value === 0) return "🔇";
    if (volume.value < 0.3) return "🔈";
    if (volume.value < 0.7) return "🔉";
    return "🔊";
  });

  const playModeIcon = computed(() => {
    if (playMode.value === "shuffle") return "🔀";
    if (playMode.value === "order") return "🔁";
    return "🔂";
  });

  const playModeTitle = computed(() => {
    if (playMode.value === "shuffle") return "随机播放（点击切换顺序）";
    if (playMode.value === "order") return "顺序播放（点击切换单曲循环）";
    return "单曲循环（点击切换随机播放）";
  });

  // ===== 音乐库查询（表 + 树投影） =====

  /**
   * 目录树（实时由记录派生，不落盘）。
   * - 歌曲：key=歌名 → 同一目录下多首歌都计数（修"内置只显示 1 首"）
   * - 空目录：path 作为 key，只贡献节点、不贡献计数
   * - 已由歌曲路径派生出的目录（含祖先）不再叠加空目录条目：`_dirs` 里若有同名残留
   *   （旧版本新建同名目录 / 外部写入），否则同一 path 会被重复计数（"N 首"变 N+1）。
   */
  const dirTree = computed<DirNode[]>(() => {
    const songEntries = playlist.value.map((n) => ({ path: songMeta.value[n]?.path ?? "", key: n }));
    const derivedDirs = new Set(collectDirPaths(buildDirTree(songEntries)));
    const emptyEntries = emptyDirs.value
      .filter((p) => !derivedDirs.has(p))
      .map((p) => ({ path: p, key: `__empty__:${p}`, empty: true }));
    return buildDirTree([...songEntries, ...emptyEntries]);
  });

  /** 全部标签及计数 */
  const allTags = computed<{ name: string; count: number }[]>(() => {
    const map = new Map<string, number>();
    for (const n of playlist.value) {
      for (const t of songMeta.value[n]?.tags ?? []) {
        map.set(t, (map.get(t) ?? 0) + 1);
      }
    }
    return [...map.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh"));
  });

  /** 当前查询结果：目录（含子目录）+ 多标签 AND + 名称搜索 叠加 */
  const filteredSongs = computed<string[]>(() =>
    playlist.value.filter((n) => {
      const meta = songMeta.value[n];
      const path = meta?.path ?? "";
      if (!isInDir(path, activeDir.value)) return false;
      if (selectedTags.value.size > 0) {
        const tags = meta?.tags ?? [];
        for (const t of selectedTags.value) {
          if (!tags.includes(t)) return false;
        }
      }
      const q = searchQuery.value.trim().toLowerCase();
      if (q && !songDisplayName(n).toLowerCase().includes(q)) return false;
      return true;
    }),
  );

  const filteredCount = computed(() => filteredSongs.value.length);

  /** 是否有活跃筛选（目录/标签/搜索） */
  const hasFilter = computed(
    () =>
      activeDir.value !== null ||
      selectedTags.value.size > 0 ||
      searchQuery.value.trim().length > 0,
  );

  // ===== Actions =====

  /** DJ 模式：把播放动作广播到房间（仅 DJ 且已开启同步时生效） */
  async function broadcastDjAction(
    action: "play" | "pause" | "seek" | "next",
    params: Record<string, unknown> = {},
  ) {
    if (!syncEnabled.value || !isDj.value) return;
    try {
      switch (action) {
        case "play":
          await musicSyncPlay(String(params.songId ?? ""), Number(params.positionMs ?? 0));
          break;
        case "pause":
          await musicSyncPause(Number(params.positionMs ?? 0));
          break;
        case "seek":
          await musicSyncSeek(Number(params.positionMs ?? 0));
          break;
        case "next":
          await musicSyncNext(String(params.songId ?? ""));
          break;
      }
    } catch (e) {
      console.warn("[MusicStore] DJ 广播失败:", e);
    }
  }

  /**
   * v4.12：下一首的提示（供听众预取）。
   *
   * ★ 为什么用缓存而不是每次广播都查：
   * `musicPeekNext` 是 Tauri IPC，Rust 侧要**抢播放器锁**；而 `broadcastSyncState`
   * 在每次播放/暂停/seek/切歌都会跑（传歌期间还有 5s 心跳）。让广播去等一次取锁，
   * 会拖慢同步本身 —— 一个"可选的预取提示"不该有这个代价。
   *
   * 所以：异步刷新、广播同步读取；且**只认 `forTrack` 与当前歌一致**的提示 ——
   * 刚切歌还没刷新完就不带（听众这一轮不预取），**绝不用过期的值去猜**（预取错歌是白费带宽）。
   */
  const nextSongHint = ref<{ forTrack: string; songId: string | null }>({ forTrack: "", songId: null });
  let nextHintRefreshing = false;
  /** 失效代数：invalidate 后，在途 peek 的回包必须丢弃（否则模式切换后会把旧 next_song_id 写回缓存） */
  let nextHintEpoch = 0;
  /** 刷新"下一首"提示（异步、去重；失败就置空，不影响任何同步逻辑） */
  async function refreshNextSongHint(): Promise<void> {
    if (nextHintRefreshing) return;
    nextHintRefreshing = true;
    const forTrack = trackName.value;
    const epoch = nextHintEpoch;
    try {
      const songId = (await musicPeekNext()) ?? null;
      // 回包期间模式/集合/歌单发生变化 → 该提示已失效，丢弃
      if (epoch === nextHintEpoch) nextSongHint.value = { forTrack, songId };
    } catch {
      if (epoch === nextHintEpoch) nextSongHint.value = { forTrack, songId: null };
    } finally {
      nextHintRefreshing = false;
    }
  }
  /**
   * 作废缓存的"下一首"提示。
   * 下一首不只取决于当前歌名，还取决于播放模式（随机预摇 / 顺序 / 单曲循环）和播放集合；
   * 模式切换、集合增删、歌单中下一首被删除后，旧提示必须失效，否则广播会带错 next_song_id，
   * 听众据此预取错歌（真正切歌时仍要现场下载）。
   */
  function invalidateNextSongHint(): void {
    nextHintEpoch += 1;
    nextSongHint.value = { forTrack: "", songId: null };
  }

  /**
   * DJ 模式：广播全量状态快照（music:sync_state）
   *
   * 取代旧的动作消息，携带完整状态：song_id + playing + position_ms + volume + transfer_mode。
   * 听众端据此应用完整状态（切歌/暂停/进度校准/传歌方案），新听众加入也能立即对齐。
   * 服务器需将 music:sync_state 广播给房间全体（见 server-planning/API-implementation.md）。
   *
   * v4.12：额外附 `nextSongId`（下一首），让听众能**提前预取** —— 切歌瞬间可播，
   * 不再出现"获取歌曲中 x%"。值来自纯函数 `musicPeekNext()`（**不推进播放历史**；
   * 绝不能用 `musicNext`/`get_next_song` 偷看，那会让"上一首"重播当前歌）。
   */
  async function broadcastSyncState() {
    if (!syncEnabled.value || !isDj.value) return;
    const settingsStore = useSettingsStore();
    /*
     * 提示：缓存与当前歌不一致（= 刚切歌，还没刷新完）→ **等一次**刷新；
     * 一致则直接同步读取，不给广播增加任何 IPC / 取锁开销。
     * 于是"每首歌只多一次 peek"，而每次播放/暂停/seek 的广播都不受影响。
     */
    if (nextSongHint.value.forTrack !== trackName.value) {
      await refreshNextSongHint();
    }
    const hint = nextSongHint.value;
    const nextSongId =
      hint.forTrack === trackName.value && hint.songId && hint.songId !== trackName.value
        ? hint.songId
        : undefined;
    try {
      await musicSyncState({
        songId: trackName.value || "",
        playing: playing.value,
        positionMs: Math.floor(currentTime.value * 1000),
        volume: volume.value,
        transferMode: settingsStore.settings.syncTransferMode,
        // v4.6.6：时钟对齐就绪后才附 DJ 服务器时间戳（否则退回服务器时间戳校准）
        djServerTime: clockOffsetReady ? serverNow() : undefined,
        // v4.12：下一首（供听众预取）；拿不到/已过期就不带
        nextSongId,
      });
    } catch (e) {
      console.warn("[MusicStore] DJ 全量状态广播失败:", e);
    }
  }

  /** DJ 切换传歌方案并广播（immediate / wait_all） */
  async function setTransferMode(mode: "immediate" | "wait_all") {
    const settingsStore = useSettingsStore();
    await settingsStore.update("syncTransferMode", mode);
    transferMode.value = mode;
    if (syncEnabled.value && isDj.value) {
      try {
        await musicSyncSetConfig(mode);
      } catch (e) {
        console.warn("[MusicStore] 广播传歌方案失败:", e);
      }
    }
  }

  /** 切换播放/暂停 */
  async function togglePlay() {
    try {
      await musicTogglePlay();
      // 等待本地状态事件回传后广播全量状态（播放状态 + 进度）
      if (syncEnabled.value && isDj.value) {
        window.setTimeout(() => void broadcastSyncState(), 150);
      }
    } catch (e) {
      console.error("[MusicStore] togglePlay error:", e);
    }
  }

  /** 下一首 */
  async function next() {
    try {
      await musicNext();
      if (syncEnabled.value && isDj.value) {
        window.setTimeout(() => void broadcastSyncState(), 250);
      }
    } catch (e) {
      console.error("[MusicStore] next error:", e);
    }
  }

  /** 上一首 */
  async function prev() {
    try {
      await musicPrev();
      if (syncEnabled.value && isDj.value) {
        window.setTimeout(() => void broadcastSyncState(), 250);
      }
    } catch (e) {
      console.error("[MusicStore] prev error:", e);
    }
  }

  /** 跳转到指定时间 */
  async function seek(seconds: number) {
    // 目标钳制到 [0, 当前歌曲时长]：DJ 广播/下载校准的目标可能超出当前歌曲
    // 时长（旧歌信息覆盖新歌/信息堆积），超界 seek 会导致进度条超出最大值
    const dur = duration.value;
    if (dur > 0) {
      seconds = Math.min(Math.max(seconds, 0), dur);
    }
    try {
      await musicSeek(seconds);
      if (syncEnabled.value && isDj.value) {
        // seek fallback 可能重建 sink 并重摇随机下一首 → 旧 nextSongHint 可能失效
        invalidateNextSongHint();
        window.setTimeout(() => void broadcastSyncState(), 250);
      }
    } catch (e) {
      console.error("[MusicStore] seek error:", e);
    }
  }

  /**
   * 同步校准 seek（带容忍度）：|本地进度 - 目标| 超过 SYNC_SEEK_TOLERANCE_S 才跳转。
   * 用于听众端应用 DJ sync_state / music:state 时的进度对齐，
   * 避免广播频繁时反复 seek 造成播放回跳（如听到 AABCD 重复开头）。
   *
   * 走 DJ 操作串行队列：校准 seek 与切歌/播放暂停互斥（一次只做一个播放器操作），
   * 多条 DJ 信息同时进入时按"最新优先"串行执行，不会交错。
   */
  function seekIfFar(targetSec: number): void {
    // ts=-1：只参与串行执行、不参与新旧判定——校准目标的新鲜度由调用方
    // （applySyncState/applyMusicState 的 lastSyncTs 过滤 + DJ 操作 ts）保证，
    // 避免本地 Date.now() 与服务器时间戳偏差导致 DJ 广播被误判为"旧操作"丢弃
    runDjOp(-1, async () => {
      // 目标超界（DJ 位置超过当前歌曲时长）→ 视为旧歌信息覆盖新歌/信息堆积，
      // 直接忽略不跳转（DJ 信息跳转的原子防护：新歌刚加载时旧广播不干扰）
      if (duration.value > 0 && targetSec > duration.value) return;
      if (Math.abs(currentTime.value - targetSec) > SYNC_SEEK_TOLERANCE_S) {
        await seek(targetSec);
      }
    });
  }

  /** 设置音量（0-1）。音量纯本地，不同步到房间（DJ 不控制听众音量） */
  async function setVolume(v: number) {
    volume.value = v;
    try {
      await musicSetVolume(v);
      await saveVolume(v);
    } catch (e) {
      console.error("[MusicStore] setVolume error:", e);
    }
  }

  /** 循环切换播放模式：shuffle -> order -> loop -> shuffle */
  async function cyclePlayMode() {
    const nextMode: PlayMode =
      playMode.value === "shuffle" ? "order" : playMode.value === "order" ? "loop" : "shuffle";
    try {
      await musicSetPlayMode(nextMode);
      // 播放模式变化会改变"下一首"（随机重摇/顺序/单曲循环）→ 作废旧提示
      invalidateNextSongHint();
    } catch (e) {
      console.error("[MusicStore] cyclePlayMode error:", e);
    }
  }

  /** 请求初始状态 */
  async function requestStatus() {
    try {
      await musicGetStatus();
    } catch (e) {
      console.error("[MusicStore] requestStatus error:", e);
    }
  }

  /** 请求设备列表 */
  async function requestDevices() {
    try {
      await musicGetDevices();
    } catch (e) {
      console.error("[MusicStore] requestDevices error:", e);
    }
  }

  /** 请求播放列表 */
  async function requestPlaylist() {
    try {
      await musicGetPlaylist();
    } catch (e) {
      console.error("[MusicStore] requestPlaylist error:", e);
    }
  }

  /** 设置输出设备 */
  async function setDevice(deviceId: number) {
    currentDeviceId.value = deviceId;
    try {
      await musicSetDevice(deviceId);
    } catch (e) {
      console.error("[MusicStore] setDevice error:", e);
    }
  }

  /**
   * 播放指定歌曲。
   * @param startSec >0 时从指定位置直接起播（v4.7.6 下载完成即播：
   * 用 play_song 的 skip_duration 跳过前 N 秒样本，无"从头播再 seek"的爆音）。
   */
  async function playSong(songName: string, startSec = 0) {
    if (songName === trackName.value) return;
    try {
      if (startSec > 0) {
        await musicPlaySongAt(songName, startSec);
      } else {
        await musicPlaySong(songName);
      }
      // 播放成功：本地已确认有这首歌，清除"无这首歌"提示
      localHasSongs.add(songName);
      missingSongName.value = null;
      if (syncEnabled.value && isDj.value) {
        window.setTimeout(() => void broadcastSyncState(), 250);
      }
    } catch (e) {
      console.error("[MusicStore] playSong error:", e);
      // 不再自动触发 P2P 下载：本地缺歌场景由 applySyncState / applyMusicState 的
      // 缺歌分支驱动 startSongTransfer。这里误触发会删掉 localHasSongs 的"本地已有"
      // 标记，导致"刚下载完的歌"在 DJ 暂停时被重新判为缺歌（显示"获取歌曲中 2%"）。
      // 文件刚合并/播放器未就绪导致的播放失败应保持已有标记，等下次 sync_state 驱动重播。
    }
  }

  // ===== P2P 传歌（听众侧下载 / DJ 侧上传，服务器中转分片） =====

  /** 关闭当前挂起的 P2P 接收/反向连接句柄（不改传输状态与代次，由调用方决定） */
  function closeActiveP2PReceive(): void {
    const handle = activeP2PReceive;
    activeP2PReceive = null;
    handle?.close();
  }

  /** 取消下载完成后的 3s 本地兜底定时器（切歌/中断/新一轮 finalize 时调用） */
  function clearFinalizeFallback(): void {
    if (finalizeFallbackTimer !== null) {
      clearTimeout(finalizeFallbackTimer);
      finalizeFallbackTimer = null;
    }
    finalizeFallbackSong = null;
  }

  /** 切到别的歌时取消"属于其它歌"的兜底定时器；同一首歌的兜底保持有效 */
  function clearFinalizeFallbackForOtherSong(songId: string): void {
    if (finalizeFallbackSong && finalizeFallbackSong !== songId) clearFinalizeFallback();
  }

  /** 异步回调是否仍属于当前有效传输（同歌 + 同一会话代次 + 非 idle） */
  function isCurrentTransfer(songId: string, session: number): boolean {
    return (
      session === transferSession &&
      songTransfer.value.songName === songId &&
      songTransfer.value.state !== "idle"
    );
  }

  /** 关闭 DJ 侧所有 reverse 反向服务连接（DJ 切歌/退出同步/无音乐时） */
  function closeReverseServes(): void {
    for (const handles of reverseServeHandles.values()) handles.forEach((h) => h.close());
    reverseServeHandles.clear();
  }

  /** 中断当前 P2P 传输并复位全部传输状态（DJ 切歌/主动取消时调用） */
  function abortCurrentTransfer(): void {
    /*
     * v4.12：若中断的正是"预取"，必须清掉预取标记。
     * 否则该标记会永久留着（只在预取完成 / startSongTransfer 抛错时才会清），
     * 后果是 **这首歌在本次会话里再也不会被预取**（maybePrefetchNext 里
     * `if (prefetchingSongId.value === next) return;` 会一直挡掉）。
     * 典型触发：预取下一首的途中 DJ 切了歌 → startSongTransfer(新歌) 中断旧传输。
     */
    if (prefetchingSongId.value && prefetchingSongId.value === songTransfer.value.songName) {
      prefetchingSongId.value = null;
    }
    closeActiveP2PReceive();
    clearFinalizeFallback();
    resetSongTransfer();
    lastChunkAt = 0;
    transferRetry = 0;
  }

  /**
   * 听众侧：请求拉取 DJ 正在播放但本地缺失的歌曲
   *
   * @param fromChunk 断点续传：从该分片序号继续请求（0 = 从头传输）。
   * 超时重试时传入已成功保存的分片数，避免"完全重传"再次卡在同一位置。
   *
   * 幂等：同一首歌的传输已在进行时不重复请求；
   * DJ 切歌后目标变了，若旧歌传输还挂着（中断/卡住），直接中断旧传输启动新歌下载，
   * 避免"DJ 切歌后这边没反应"。
   */
  /**
   * 听众侧：挂起 WebRTC P2P 接收（DJ 直连传歌）。
   * v4.7.5：P2P 曾建连成功但传输中断（通道不稳定）时自动重试——重新请求 DJ 发起
   * 直连（上限 P2P_RETRY_LIMIT 次），而非立即回退服务器中转；已被服务器中转接管
   * （channel==="server"）或从未成功建连则放弃重试直接回退。
   */
  function setupP2PReceive(songId: string, session: number = transferSession): void {
    /** 旧会话（DJ 已切歌 / 已被新传输取代 / 已回退服务器）的回调一律静默丢弃 */
    const current = (): boolean => isCurrentTransfer(songId, session);
    activeP2PReceive?.close();
    activeP2PReceive = p2pReceive({
      peerId: djUserId.value as string,
      role: "answerer",
      timeoutMs: 8_000,
      // v4.7.7：P2P 直连期间看门狗（3s）不介入，由本层无进展超时判定死链后
      // 走重试/反向/服务器；15s 足够区分"慢速但有进展"与"链路已死"
      progressTimeoutMs: 15_000,
      onChunk: async (chunk, index, totalChunks) => {
        // 旧会话分片：抛错让 p2p 层关闭这条已过期的连接，不碰当前传输状态
        if (!current()) throw new Error("stale_transfer");
        const res = await musicReceiveSongChunkBin(songId, index, totalChunks, Array.from(chunk));
        if (!res.success) throw new Error(res.error ?? "分片落盘失败");
        if (!current()) throw new Error("stale_transfer");
        songTransfer.value.state = "downloading";
        songTransfer.value.total = totalChunks;
        // 钳制到 total：防止跨会话 received 累积越界（百分比 >100%）
        songTransfer.value.received = Math.min(songTransfer.value.received + 1, totalChunks);
        lastChunkAt = Date.now();
      },
      callbacks: {
        // v4.6.0：WebRTC 建连成功 → 标记"P2P 直连中"，前端可明确观察到通道
        onOpen: () => {
          if (!current()) return;
          p2pHadConnected = true;
          songTransfer.value.channel = "p2p";
        },
        onComplete: () => {
          if (!current()) return;
          // 直连收齐 → 关闭挂起 + 直接合并（不经服务器 transfer_done）
          const total = songTransfer.value.total;
          activeP2PReceive = null;
          void finalizeTransfer(songId, total).catch(() => {});
        },
        onError: (err) => {
          if (!current()) return;
          activeP2PReceive = null;
          // v4.7.5：P2P 曾成功建连但传输中断（不稳定）→ 重新请求 DJ 直连再试，
          // 上限内不立即回退服务器中转；已被服务器中转接管（channel==="server"）则放弃重试。
          if (p2pHadConnected && p2pRetryCount < P2P_RETRY_LIMIT && songTransfer.value.channel !== "server") {
            p2pRetryCount++;
            songTransfer.value.channel = null;
            songTransfer.value.received = 0;
            songTransfer.value.total = 0;
            console.warn(`[MusicStore] P2P 直连中断，第 ${p2pRetryCount}/${P2P_RETRY_LIMIT} 次重试:`, err);
            void musicSyncRequestSong(songId, 0, true)
              .then(() => {
                // 重试挂起期间服务器中转已接管则不再挂 P2P，避免双通道竞态
                if (current() && songTransfer.value.channel !== "server") setupP2PReceive(songId, session);
              })
              .catch(() => {
                if (current()) {
                  songTransfer.value.channel = "server";
                  // 重试请求失败：放弃旧会话，迟到回调一律忽略
                  bumpTransferSession();
                }
              });
            return;
          }
          // 从未成功建连 → reverse 反向打洞一次（本机作 offerer，DJ 作 answerer 发数据，
          // v4.7.5）：打洞哪边容易哪边发起——正常方向（DJ offerer）打不通时，本机发起往往能通。
          if (!p2pHadConnected && !p2pReverseTried && songTransfer.value.channel !== "server") {
            p2pReverseTried = true;
            console.warn("[MusicStore] P2P 正常方向建连失败，尝试 reverse 反向打洞:", err);
            void tryReverseReceive(songId, 2, session);
            return;
          }
          // 从未成功建连 / 重试耗尽 / 已回退 → 服务器中转（现有请求已在途，music:song_chunk 会继续）
          // 重新计片：服务器从头重发分片，received/total 归零避免跨通道累计（>100% 的根因之一）
          songTransfer.value.received = 0;
          songTransfer.value.total = 0;
          songTransfer.value.channel = "server";
          // 放弃 P2P：代次 +1，此后这条旧连接/旧会话的迟到回调一律失效
          bumpTransferSession();
          console.warn("[MusicStore] P2P 直连失败，回退服务器中转:", err);
        },
      },
    });
  }

  /**
   * 听众侧：reverse 反向打洞接收（v4.7.5）。
   * 正常方向（DJ 作 offerer）建连失败后调用：通知 DJ 挂起 answerer+sender，
   * 本机作 offerer 发起协商（DataChannel 全双工，DJ 在收到的 channel 上发数据）。
   *
   * v4.7.7 多连接并行（默认 parallel=2）：建 K 条并行连接（tag p0..pK-1），DJ 按段
   * 在各自连接上发数据——每条连接独立 SCTP 流控窗口，绕开"单连接窗口限制"导致的
   * 反向慢速。任一条失败 → 关闭全部并回退单连接 reverse（旧持有端/单段场景兼容）。
   */
  async function tryReverseReceive(
    songId: string,
    parallel = 2,
    session: number = transferSession,
  ): Promise<void> {
    /** 旧会话（DJ 切歌 / 已被新传输取代 / 已回退服务器）的回调一律静默丢弃 */
    const current = (): boolean => isCurrentTransfer(songId, session);
    if (!current()) return;
    if (!djUserId.value) {
      songTransfer.value.channel = "server";
      bumpTransferSession();
      return;
    }
    const K = Math.min(Math.max(parallel, 1), 4);
    try {
      // parallel 声明连接数：持有端 4.7.7 按段挂多条；旧持有端忽略 → 本端并行 offer
      // 超时后由 onError 回退单连接（不带 parallel 再请求一次）。
      await musicSyncReverseRequest(djUserId.value, songId, undefined, K);
    } catch (e) {
      console.warn("[MusicStore] reverse 请求失败，回退服务器中转:", e);
      if (current()) {
        songTransfer.value.channel = "server";
        bumpTransferSession();
      }
      return;
    }
    // 等待通知期间：传输被中断 / DJ 切歌 / 服务器中转已接管 → 不再发起
    if (!current() || songTransfer.value.channel === "server") return;
    const handles: P2PHandle[] = [];
    let doneCount = 0;
    let failedCount = 0;
    let settled = false;
    // 全局 totalChunks 未知（各段 meta 只带段数）→ 收片时取各段全局上界（base+段数）的最大值
    let globalTotal = 0;
    // 组合句柄：切歌/中断时一次关掉所有并行连接（原实现只存 handles[0]，p1.. 句柄关不掉）
    const composite: P2PHandle = { close: () => handles.forEach((h) => h.close()) };
    activeP2PReceive?.close();
    activeP2PReceive = composite;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      composite.close();
      if (activeP2PReceive === composite) activeP2PReceive = null;
      // 会话已过期：只清理连接，不 finalize、不重试、不改状态（避免旧歌抢播/污染新传输）
      if (!current()) return;
      if (ok) {
        void finalizeTransfer(songId, globalTotal).catch(() => {});
      } else if (K > 1) {
        // 并行连接失败（持有端可能为旧版/未按段挂多条）→ 回退单连接 reverse 再试一次
        console.warn("[MusicStore] reverse 并行传输失败，回退单连接 reverse");
        songTransfer.value.received = 0;
        songTransfer.value.total = 0;
        void tryReverseReceive(songId, 1, session);
      } else {
        console.warn("[MusicStore] reverse P2P 失败，回退服务器中转:", "并行或单连接均失败");
        songTransfer.value.received = 0;
        songTransfer.value.total = 0;
        songTransfer.value.channel = "server";
        // 放弃 P2P：代次 +1，此后旧会话的迟到回调一律失效
        bumpTransferSession();
      }
    };
    // 已收齐全部全局分片（received 已覆盖 globalTotal）→ 立即完成。
    // 关键修复（v4.7.7 实测"传到一半卡住→标签消失→从0重传"的根因）：
    // 并行任一条连接超时/失败不得把已完成的数据拖垮——数据收齐即为完成，
    // 死连接的迟到 onError/onComplete 被 settled 守卫忽略。
    const tryComplete = () => {
      if (!current() || settled) return;
      if (globalTotal > 0 && songTransfer.value.received >= globalTotal) finish(true);
    };
    for (let k = 0; k < K; k++) {
      if (!current()) {
        finish(false);
        return;
      }
      const tag = K > 1 ? `p${k}` : undefined;
      const handle = p2pSend({
        peerId: djUserId.value,
        role: "offerer",
        sender: "answerer", // reverse：本机作 offerer 打洞，DJ（answerer）在 channel 上发数据
        tag,
        timeoutMs: 10_000,
        // v4.7.7：反向打洞能打通但慢速（每片间隔可能超 3s）→ 无进展超时放宽到 15s，
        // 避免 3s 看门狗把"能通的慢速反向"误判卡死、掐断转服务器中转
        progressTimeoutMs: 15_000,
        onChunk: async (chunk, index, totalChunks, baseChunk, globalChunks) => {
          if (!current()) throw new Error("stale_transfer");
          // 并行：帧 index 为段内局部序号 → 全局 index = base + index（part 文件按全局 index 写）
          const globalIndex = (baseChunk ?? 0) + index;
          // Rust 校验 total_chunks（chunk_index < total_chunks）→ 传全局上界，全局 index 必过
          const totalForVerify = (baseChunk ?? 0) + totalChunks;
          // 持有端 4.7.8+ 在 meta 声明文件全局分片总数（权威，启动阶段即知，杜绝段间
          // meta 时序差异导致的提前合并）；旧持有端不携带 → 取各段全局上界最大值
          if (typeof globalChunks === "number" && globalChunks > 0) {
            globalTotal = globalChunks;
          } else {
            globalTotal = Math.max(globalTotal, totalForVerify);
          }
          const res = await musicReceiveSongChunkBin(songId, globalIndex, totalForVerify, Array.from(chunk));
          if (!res.success) throw new Error(res.error ?? "分片落盘失败");
          if (!current()) throw new Error("stale_transfer");
          songTransfer.value.state = "downloading";
          songTransfer.value.total = Math.max(songTransfer.value.total, globalTotal);
          // received 钳制到全局上界：跨会话/跨通道切换时防止累计越界（百分比 >100% 的根因之一）
          const cap = Math.max(songTransfer.value.total, globalTotal);
          songTransfer.value.received = cap > 0 ? Math.min(songTransfer.value.received + 1, cap) : songTransfer.value.received + 1;
          lastChunkAt = Date.now();
          tryComplete();
        },
        callbacks: {
          onOpen: () => {
            if (!current()) return;
            p2pHadConnected = true;
            songTransfer.value.channel = "p2p";
          },
          onComplete: () => {
            if (!current()) {
              finish(false);
              return;
            }
            doneCount += 1;
            tryComplete();
            // 全部连接都已结束（完成+失败）但分片未收齐 → 部分段缺失，回退
            if (!settled && doneCount + failedCount >= K && songTransfer.value.received < globalTotal) {
              finish(false);
            }
          },
          onError: (err) => {
            console.warn("[MusicStore] reverse 连接失败:", err);
            if (!current()) {
              finish(false);
              return;
            }
            failedCount += 1;
            tryComplete();
            // 单条失败不立即放弃（其余连接可能仍在推进）；全部失败或已无可推进连接时才回退
            if (!settled && (failedCount >= K || (doneCount + failedCount >= K && songTransfer.value.received < globalTotal))) {
              finish(false);
            }
          },
        },
      });
      handles.push(handle);
    }
  }

  /**
   * DJ/持有端：响应 reverse 反向打洞（v4.7.5）。
   * 收到下载端 p2p:reverse_transfer_request 后挂起 answerer+sender——
   * 下载端作 offerer 发起协商，本机在收到的 DataChannel 上发数据。
   *
   * v4.7.7 多连接并行（parallel>1）：文件按分片均分 K 段，挂 K 条连接（tag p0..pK-1），
   * 各自独立 SCTP 流控窗口 → 绕开"单连接窗口限制"导致的反向慢速。K=1 = 旧单连接行为。
   */
  async function setupReverseServe(songId: string, requesterId: string, parallel = 1): Promise<void> {
    if (songId !== trackName.value) return; // 已切歌则不再响应
    const serveKey = `${songId}|${requesterId}`;
    try {
      const first = await musicReadSongChunkBin(songId, 0);
      // await 期间可能已切歌：切歌后旧 reverse 服务不能再挂起/推送
      if (songId !== trackName.value) return;
      if (!first.success || !first.total_chunks || !first.chunk_size) return;
      const totalChunks = first.total_chunks;
      const chunkSize = first.chunk_size;
      const settingsStore = useSettingsStore();
      const K = Math.min(Math.max(parallel, 1), 4);
      const segChunks = K > 1 ? Math.ceil(totalChunks / K) : totalChunks;
      const handles: P2PHandle[] = [];
      // 记录已成功建连的句柄：15s 兜底只允许关闭仍在等 offer 的挂起，
      // 不能掐断已经建连的慢速传输（p2pReceive.close() 现在会真关 live 连接）。
      const opened = new Set<P2PHandle>();
      // 同一请求者重复请求同一首歌：先关掉旧挂起（p2pReceive 同 peer/tag 会互相覆盖）
      const prev = reverseServeHandles.get(serveKey);
      if (prev) {
        prev.forEach((h) => h.close());
        reverseServeHandles.delete(serveKey);
      }
      let doneCount = 0;
      let actualK = 0;
      // 全部段发出后才通知服务器传输完成（防提前清理 wait_all 状态）
      const reportDone = () => {
        doneCount += 1;
        if (doneCount >= actualK) void musicSyncTransferDone(songId).catch(() => {});
      };
      for (let k = 0; k < K; k++) {
        const base = k * segChunks;
        const segCount = Math.min(segChunks, totalChunks - base);
        if (segCount <= 0) break;
        const tag = K > 1 ? `p${k}` : undefined;
        let handle!: P2PHandle;
        handle = p2pReceive({
          peerId: requesterId,
          role: "answerer",
          sender: "answerer", // reverse：本机（持有端）作 answerer 发数据
          tag,
          baseChunk: base,
          // 声明文件全局分片总数：各段 meta 携带同一值，下载端据此"收齐即完成"（4.7.8）
          globalChunks: totalChunks,
          totalBytes: segCount * chunkSize, // 估算：最后一段不满，接收端按段 totalChunks 判定收齐
          chunkSize,
          timeoutMs: 10_000,
          compress: settingsStore.settings.p2pCompress,
          sendChunk: async (index) => {
            if (songId !== trackName.value) throw new Error("DJ 已切歌");
            const res = await musicReadSongChunkBin(songId, base + index);
            if (!res.success || !res.data) throw new Error(res.error ?? "读取分片失败");
            return new Uint8Array(res.data);
          },
          callbacks: {
            onOpen: () => opened.add(handle),
            onComplete: reportDone,
            onError: (err) => {
              console.warn("[MusicStore] reverse 直传失败，走服务器中转:", err);
            },
          },
        });
        handles.push(handle);
        actualK += 1;
      }
      reverseServeHandles.set(serveKey, handles);
      // 兜底：offer 一直不来则关闭挂起（防残留）
      window.setTimeout(() => {
        const anyOpened = handles.some((h) => opened.has(h));
        handles.forEach((h) => {
          if (!opened.has(h)) h.close();
        });
        // 只要还有已建连的传输，就保留句柄表供切歌/退出时统一关闭
        if (!anyOpened && reverseServeHandles.get(serveKey) === handles) {
          reverseServeHandles.delete(serveKey);
        }
      }, 15_000);
    } catch (e) {
      console.warn("[MusicStore] reverse 服务初始化失败:", e);
    }
  }

  /**
   * 等待 DJ 身份（`djUserId`）就绪，最多 `DJ_IDENTITY_WAIT_MS`。
   *
   * ⚠️ 为什么需要它（PWA 部门 2026-10 定位的"传歌永远走服务器中转"根因）：
   * 服务器 `handle_room_join` 给新成员的补发顺序是
   *   `music:state`（DJ 正在播的歌）→ `music:sync_state`（全量快照）→ `music:dj_changed`（DJ 身份）
   * —— **DJ 身份是最后一跳**（线上 `ws_server.py` 逐行核实）。
   * 因此听众在加入房间（含 WS 断线后自动重连重新 join）时，会先收到"DJ 正在播这首歌"，
   * 此刻 `djUserId` 仍是 null。若就地以 `p2p:false` 发出 `music:request_song`，
   * 持有端不会尝试直连，而且这个决定会被**永久锁死**：
   *   · 续传重试 `from_chunk>0` 一律不走 P2P（设计使然）；
   *   · 同一首歌的重复触发被 `startSongTransfer` 的"同一首歌已在传输"守卫挡掉；
   *   · 持有端 `handleSongRequested` 按 `songId|requesterId` 去重，补发的请求会被忽略。
   * 所以必须在**首次发请求之前**等身份就绪（或超时降级），而不是事后补救。
   *
   * 等待期间会主动补一次 `music:request_state`：服务器对该请求会**定向补发
   * `music:dj_changed`**，因此正常情况下一个 RTT 内即被唤醒，无需干等超时。
   *
   * @returns 是否拿到了 DJ 身份（false = 超时降级为服务器中转）
   */
  function waitForDjIdentity(timeoutMs = DJ_IDENTITY_WAIT_MS): Promise<boolean> {
    if (djUserId.value) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const wake = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        djIdentityWaiters = djIdentityWaiters.filter((w) => w !== wake);
        resolve(true);
      };
      djIdentityWaiters.push(wake);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        djIdentityWaiters = djIdentityWaiters.filter((w) => w !== wake);
        resolve(false);
      }, timeoutMs);
    });
  }

  async function startSongTransfer(songId: string, fromChunk = 0) {
    // 再次传输 = 视为本地暂时缺失（若之前合并过，先移除本地已有标记）
    localHasSongs.delete(songId);
    const t = songTransfer.value;
    if (t.state !== "idle") {
      if (t.songName === songId && t.state !== "failed") return; // 同一首歌已在传输
      if (t.songName === songId) {
        // 上次本地请求失败（state=failed）：允许同歌重试；清旧句柄/状态，但保留预取标记
        closeActiveP2PReceive();
        clearFinalizeFallback();
        resetSongTransfer();
        lastChunkAt = 0;
        transferRetry = 0;
      } else {
        // 目标歌已变：中断旧传输（残留分片由 Rust finalize 清理，同名覆盖），启动新的
        console.warn("[MusicStore] DJ 已切歌，中断旧传输:", t.songName, "→", songId);
        abortCurrentTransfer();
      }
    }
    transferRetry = 0;
    p2pRetryCount = 0;
    p2pHadConnected = false;
    p2pReverseTried = false;
    bumpTransferSession();
    const session = transferSession;
    songTransfer.value = {
      state: "requesting",
      songName: songId,
      received: fromChunk,
      total: 0,
      startedAt: Date.now(),
      retryCount: 0,
      channel: null,
    };
    // Phase 1：首次传输（非续传）且知道 DJ 身份 → 挂起 WebRTC 直连接收。
    // DJ 侧收到 p2p 标志后优先尝试直传；失败自动回退服务器中转（music:song_chunk 路径照常）。
    let canP2P = fromChunk === 0 && !!djUserId.value;
    if (fromChunk === 0 && !canP2P && syncEnabled.value && !isDj.value) {
      // 身份未就绪（加入房间快照里 dj_changed 排在最后）→ 先等身份，避免把整条传输
      // 锁死为服务器中转（详见 waitForDjIdentity 注释）。
      // 主动补一次 request_state：服务器会定向补发 music:dj_changed，一个 RTT 内唤醒。
      void musicSyncRequestState().catch(() => {});
      canP2P = await waitForDjIdentity();
      // 等待期间歌已切换 / 传输被中断（abortCurrentTransfer / resetSongTransfer）→ 本次请求作废
      const cur = songTransfer.value;
      if (session !== transferSession || cur.state === "idle" || cur.songName !== songId) return;
      // 看门狗以 startedAt 判定"请求发出后卡住多久"：等待消耗的时间不应计入
      cur.startedAt = Date.now();
    }
    if (canP2P) {
      setupP2PReceive(songId, session);
    }
    try {
      await musicSyncRequestSong(songId, fromChunk, canP2P);
      // 等待服务器分配持有者：DJ 走 P2P 直传（DataChannel 分片）或服务器中转（music:song_chunk）
    } catch (e) {
      console.warn("[MusicStore] 请求传歌失败:", e);
      // 请求在途期间已被中断/替换（DJ 切歌、新传输开始）：旧请求失败不得覆盖新传输状态
      if (!isCurrentTransfer(songId, session)) return;
      // 预取失败清标记，允许之后的广播再次预取
      if (prefetchingSongId.value === songId) prefetchingSongId.value = null;
      closeActiveP2PReceive();
      clearFinalizeFallback();
      resetSongTransfer();
      lastChunkAt = 0;
      transferRetry = 0;
      songTransfer.value = { state: "failed", songName: songId, received: 0, total: 0, startedAt: 0, retryCount: 0, channel: null };
    }
  }

  /** 听众侧：保存服务器转发来的歌曲分片（单片失败自动重试一次，避免永久卡进度） */
  async function handleSongChunk(evt: Record<string, unknown>) {
    const songId = typeof evt.song_id === "string" ? evt.song_id : "";
    // 先校验目标歌：旧歌迟到分片绝不能关掉当前新传输的 P2P 接收
    if (!songId || songId !== songTransfer.value.songName) return;
    // 当前歌收到服务器中转分片 → DJ 走的是服务器路径（或 P2P 失败已回退）→ 关闭挂起的 P2P 接收
    if (activeP2PReceive) {
      activeP2PReceive.close();
      activeP2PReceive = null;
      // 通道切换：旧 P2P 会话作废，迟到回调不得再改状态
      bumpTransferSession();
    }
    // v4.6.0：收到服务器分片 → 明确标记"服务器中转"通道（前端可观察）
    songTransfer.value.channel = "server";
    const chunkIndex = Number(evt.chunk_index ?? 0);
    const totalChunks = Number(evt.total_chunks ?? 0);
    const dataBase64 = typeof evt.data_base64 === "string" ? evt.data_base64 : "";
    if (!dataBase64 || totalChunks <= 0) return;
    const saveOnce = async (): Promise<boolean> => {
      try {
        const res = await musicReceiveSongChunk(songId, chunkIndex, totalChunks, dataBase64);
        return res.success;
      } catch (e) {
        console.warn("[MusicStore] 保存分片失败:", e);
        return false;
      }
    };
    let ok = await saveOnce();
    if (!ok) {
      // 单片失败重试一次
      ok = await saveOnce();
    }
    if (!ok) return;
    songTransfer.value.state = "downloading";
    songTransfer.value.total = totalChunks;
    // 钳制到 total：断点续传（received 起始=fromChunk）或跨通道切换后，防止 received 累计越界（>100%）
    songTransfer.value.received = Math.min(songTransfer.value.received + 1, totalChunks);
    lastChunkAt = Date.now();
  }

  /**
   * 听众侧：传输完成（服务器 transfer_done 或 P2P 直连收齐）→ 合并文件 → 播放
   *
   * @param songId 目标歌曲
   * @param totalChunks 分片总数（服务器 transfer_done 携带，缺失时用已记录值）
   */
  async function finalizeTransfer(songId: string, totalChunks: number): Promise<void> {
    /*
     * v4.12：先判断这是不是一次**纯预取**。
     * 必须在本函数开头的 resetSongTransfer() 之前读，且必须排除"DJ 真的切到了它"的情况：
     * 预取期间 DJ 切到这首 → 它就变成当前要放的歌，绝不能因为"标记为预取"而不播。
     */
    const wasPrefetchTarget = prefetchingSongId.value === songId;
    const someoneWaiting =
      missingSongName.value === songId ||
      trackName.value === songId ||
      (pendingSyncRaw != null && pendingSyncRaw.songId === songId);
    if (wasPrefetchTarget) prefetchingSongId.value = null;

    // 旧的兜底定时器属于上一轮 finalize，先取消
    clearFinalizeFallback();
    resetSongTransfer();
    lastChunkAt = 0;
    transferRetry = 0;
    try {
      const res = await musicFinalizeSong(songId, totalChunks);
      if (res.success) {
        missingSongName.value = null;
        // 本地已确认存在（歌单刷新有延迟，先记录避免误判缺歌重新触发 P2P）
        localHasSongs.add(songId);
        // 从 DJ 处下载的歌曲自动打上 DJ 名字标签（识别歌曲来源）
        if (djName.value) {
          void updateSongTag(songId, djName.value, null);
          // 自动归类：首次创建记录时归入「{用户名}传输」目录（用户已有目录则不覆盖）
          void markP2pSong(songId, djName.value);
        }
        await requestPlaylist();
        /*
         * 纯预取：数据已备好，但这不是当前要放的歌 → 到此为止，**不播放**。
         * 这一步的价值在于"切歌瞬间可播"：等 DJ 真切过来时文件已在本地，
         * 走的是"本地已有"的快速路径，不需要再传一遍。
         */
        if (wasPrefetchTarget && !someoneWaiting) {
          return;
        }
        /*
         * 合并/刷歌单期间 DJ 已切到别的歌（或退出同步）→ 只落盘并刷新歌单，
         * 绝不再起播这首旧歌（否则下载耗时长的用户会被旧歌抢回，覆盖 DJ 当前歌）。
         * 注意放在纯预取分支之后：后台预取完成时 DJ 目标本来就还是当前歌，不应误报/误判。
         */
        if (lastDjTargetSongId !== null && lastDjTargetSongId !== songId) {
          console.info("[MusicStore] 合并完成但 DJ 已切歌，放弃起播旧歌:", songId, "→", lastDjTargetSongId);
          return;
        }
        if (transferMode.value === "wait_all") {
          // wait_all：不立即播放，等待全员就绪（服务器广播 songs_ready → DJ 从头播放 → sync_state 驱动）
          waitingForSongs.value = true;
          return;
        }
        // immediate：下载与播放分离——
        // 合并完成后立即按"最近一次 DJ 广播重算的当前进度"直接起播
        // （playSongAt 用 skip_duration 跳过前 N 秒样本，无"从头播再 seek"的
        // 爆音与额外 seek 往返），同时并行请求一次最新 sync_state 精调。
        // 关键：起播不再依赖 sync_state 网络往返（旧实现串行等 DJ 回发才切歌，
        // 多出 4 段网络链路 + 播放器加载时间 → 下载后播放出现 1s+ 预期外延迟）。
        // 播放同步只取决于 seek 延迟，与下载时长完全无关——下载一年半也不影响。
        const raw = pendingSyncRaw && pendingSyncRaw.songId === songId ? pendingSyncRaw : null;
        pendingSyncRaw = null;
        let targetSec = 0;
        let djPlaying = true;
        if (raw) {
          // 重算 DJ 当前进度：广播时刻位置 + 已流逝时间（服务器时钟对齐校准）
          const base = raw.djServerTime > 0 ? raw.djServerTime : raw.ts;
          targetSec = Math.floor((raw.positionMs + (base > 0 ? Math.max(0, serverNow() - base) : 0)) / 1000);
          djPlaying = raw.playing;
        }
        runDjOp(-1, async () => {
          if (lastDjTargetSongId !== null && lastDjTargetSongId !== songId) return;
          if (songId !== trackName.value) {
            // 直接从 DJ 当前进度起播（>0 时 Rust 侧 skip_duration 跳过前 N 秒）
            await playSong(songId, targetSec);
          } else if (targetSec > 0) {
            seekIfFar(targetSec);
          }
          // 尊重 DJ 播放状态：DJ 暂停中则切歌后不播放
          if (!djPlaying && playing.value) await togglePlay();
        });
        // 并行请求最新状态：sync_state 到达后 applySyncState 同歌分支 seekIfFar 精调
        // （带 2s 容忍度，位置相近则不跳，无感）
        void musicSyncRequestState().catch(() => {});
        // 兜底：本地起播失败 / 服务器长时间不回 state（旧版不支持）→ 本地直接播放 + 校准
        // 注意：DJ 在 3s 内切到别的歌时这个定时器必须失效（原实现只判 trackName===songId，
        // 会把旧歌抢播回来，覆盖 DJ 当前歌）
        finalizeFallbackSong = songId;
        finalizeFallbackTimer = window.setTimeout(() => {
          finalizeFallbackTimer = null;
          finalizeFallbackSong = null;
          if (lastDjTargetSongId !== null && lastDjTargetSongId !== songId) return;
          if (trackName.value === songId) return; // 已由本地/DJ 状态驱动完成切歌
          runDjOp(-1, async () => {
            if (lastDjTargetSongId !== null && lastDjTargetSongId !== songId) return;
            if (songId !== trackName.value) await playSong(songId);
            if (pendingSyncPosition > 0) {
              const target = pendingSyncPosition;
              pendingSyncPosition = 0;
              seekIfFar(target);
            }
          });
        }, 3000);
      } else {
        // 目标已变化的迟到合并失败不应污染新歌提示
        if (lastDjTargetSongId === null || lastDjTargetSongId === songId) missingSongName.value = songId;
      }
    } catch (e) {
      console.warn("[MusicStore] 合并歌曲失败:", e);
      if (lastDjTargetSongId === null || lastDjTargetSongId === songId) missingSongName.value = songId;
    }
  }

  /** 听众侧：传输完成（服务器 transfer_done）→ 合并 → 播放 */
  async function handleTransferDone(evt: Record<string, unknown>) {
    const songId = typeof evt.song_id === "string" ? evt.song_id : "";
    if (!songId) return;
    // 切歌打断后的迟到 transfer_done（旧歌）：当前没有这首歌的传输 → 忽略。
    // 否则会在切歌后仍 finalize 并播放旧歌，导致被同步端切歌时间与 DJ 出现时差
    // （"下载完播放旧歌"与"首首歌被误下载"同根：下载相关事件都必须按当前目标歌特判）
    if (songTransfer.value.songName !== songId) return;
    // total_chunks 以服务器 transfer_done 携带为准，缺失时回退到已记录值
    const totalChunks =
      Number(evt.total_chunks) > 0
        ? Number(evt.total_chunks)
        : songTransfer.value.total;
    await finalizeTransfer(songId, totalChunks);
  }

  /** 听众侧：传输失败 → 降级为"无这首歌"提示（切歌打断后的旧歌迟到事件不污染当前状态） */
  function handleTransferFailed(evt: Record<string, unknown>) {
    const songId = typeof evt.song_id === "string" ? evt.song_id : "";
    const t = songTransfer.value;
    // 正在传输其他歌时收到旧歌的迟到 transfer_failed：不打断当前传输、不设缺歌提示
    if (t.state !== "idle") {
      if (t.songName !== songId) return;
      if (prefetchingSongId.value === songId) prefetchingSongId.value = null;
      closeActiveP2PReceive();
      clearFinalizeFallback();
      resetSongTransfer();
      lastChunkAt = 0;
      transferRetry = 0;
    }
    // 仅当失败的是当前曲目时才提示"无这首歌"（迟到的旧歌失败不污染提示）
    if (songId && songId === trackName.value) missingSongName.value = songId;
  }

  /** DJ/持有者侧：服务器要求传歌 → 逐片读取并回传（music:offer_song） */
  async function handleSongRequested(evt: Record<string, unknown>) {
    const songId = typeof evt.song_id === "string" ? evt.song_id : "";
    if (!songId) return;
    // 并发守卫：按"歌+请求者"去重——同一请求者重复请求只开一个循环；
    // 不同请求者请求同一首歌可并发服务（P2P 多连接 / 服务器中转多路），
    // 避免"房间里多人缺同一首歌时只有第一个拿到"的问题
    const requesterId = typeof evt.requester_user_id === "string" ? evt.requester_user_id : "";
    const transferKey = `${songId}|${requesterId}`;
    if (activeTransfers.has(transferKey)) return;
    activeTransfers.add(transferKey);
    // 传歌期间每 5s 广播一次 sync_state：听众下载可能耗时较久，
    // 若不广播，听众的 pendingSyncPosition 停留在下载开始时（seek 会回到旧位置，表现为"从头播放"）
    const progressSync = setInterval(() => void broadcastSyncState(), 5000);
    try {
      const fromChunk = Number(evt.from_chunk ?? 0);
      // Phase 1：请求方支持 P2P 且非续传 → 先尝试 WebRTC 直传（媒体数据不经服务器）。
      // 失败（建连超时/切歌/读片失败）自动回退下面的服务器中转循环。
      const requesterId = typeof evt.requester_user_id === "string" ? evt.requester_user_id : "";
      if (evt.p2p && requesterId && fromChunk === 0) {
        const p2pOk = await tryP2PTransfer(songId, requesterId);
        if (p2pOk) return; // 直传完成，服务器传输状态已由 transfer_done 清理
        console.warn("[MusicStore] P2P 直传失败，回退服务器中转:", songId);
      }
      // 断点续传：服务器重试 request_song 时可能带 from_chunk（听众已保存的分片数），
      // 从该片继续读取回传，避免完全重传（听众超时续传时使用）
      let idx = fromChunk;
      let totalChunks = 0;
      while (true) {
        // 可打断：DJ 已切歌（不再播放这首）→ 立即中断上传，让服务器清理传输状态。
        // 否则旧歌会继续传完整个文件，听众端一直收到旧歌分片（切歌被下载拖住）
        if (songId !== trackName.value) {
          console.warn("[MusicStore] DJ 已切歌，中断本地上传:", songId, "→", trackName.value);
          void musicSyncTransferFailed(songId).catch(() => {});
          return;
        }
        const res = await musicReadSongChunk(songId, idx);
        if (!res.success) {
          // 歌曲不存在/读取失败 → 通知服务器传输失败
          void musicSyncTransferFailed(songId).catch(() => {});
          return;
        }
        totalChunks = res.total_chunks ?? 0;
        await musicSyncOfferSong({
          songId,
          chunkIndex: idx,
          totalChunks,
          chunkSize: res.chunk_size ?? 0,
          dataBase64: res.data_base64 ?? "",
        });
        idx += 1;
        if (totalChunks === 0 || idx >= totalChunks) break;
        // 轻微节流，避免 170KB×N 的 WS 消息瞬时堆积（传输可被打断，节流可更小）
        await new Promise((r) => setTimeout(r, 5));
      }
      await musicSyncTransferDone(songId);
    } catch (e) {
      console.warn("[MusicStore] 传歌失败:", e);
      void musicSyncTransferFailed(songId).catch(() => {});
    } finally {
      clearInterval(progressSync);
      activeTransfers.delete(transferKey);
    }
  }

  /**
   * Phase 1：P2P 直传（WebRTC DataChannel，媒体数据不经服务器转发）。
   * 持有者作为 offerer 推送分片；成功返回 true。
   * 失败（建连超时/通道中断/切歌/读片失败）返回 false，由调用方回退服务器中转。
   */
  async function tryP2PTransfer(songId: string, requesterId: string): Promise<boolean> {
    return new Promise((resolve) => {
      let finished = false;
      const finish = (ok: boolean) => {
        if (!finished) {
          finished = true;
          resolve(ok);
        }
      };
      void (async () => {
        try {
          // 先读第一片拿 total_chunks / chunk_size，估算文件总字节数（供 meta 通知接收端）
          const first = await musicReadSongChunkBin(songId, 0);
          if (!first.success || !first.total_chunks || !first.chunk_size) {
            finish(false);
            return;
          }
          const totalChunks = first.total_chunks;
          const chunkSize = first.chunk_size;
          // v4.6.4：压缩传歌（发送端设置，DJ 生效）——开启后直传前 deflate-raw 压缩分片省流量，
          // 与对端自动协商（旧版客户端回退不压缩），压缩后更大（MP3 等）自动发原片
          const settingsStore = useSettingsStore();
          p2pSend({
            peerId: requesterId,
            role: "offerer",
            totalBytes: totalChunks * chunkSize, // 估算：最后一片不满，接收端按 totalChunks 判定收齐
            chunkSize,
            timeoutMs: 8_000,
            compress: settingsStore.settings.p2pCompress,
            sendChunk: async (index) => {
              // 中断守卫：DJ 已切歌 → 抛错中断（p2p 层触发 onError → 回退服务器中转）
              if (songId !== trackName.value) throw new Error("DJ 已切歌");
              const res = await musicReadSongChunkBin(songId, index);
              if (!res.success || !res.data) throw new Error(res.error ?? "读取分片失败");
              return new Uint8Array(res.data);
            },
            callbacks: {
              onComplete: () => {
                // 直传完成 → 通知服务器清理传输状态（含 wait_all 检查）
                void musicSyncTransferDone(songId).catch(() => {});
                finish(true);
              },
              onError: (err) => {
                console.warn("[MusicStore] P2P 直传失败:", err);
                finish(false);
              },
            },
          });
        } catch (e) {
          console.warn("[MusicStore] P2P 直传初始化失败:", e);
          finish(false);
        }
      })();
    });
  }

  /** wait_all 模式：服务器通知 DJ 有听众缺歌，DJ 暂停等待全员下载 */
  async function handleSongWaiting(evt: Record<string, unknown>) {
    waitingForSongs.value = true;
    // DJ 暂停播放（若正在播放），等全员就绪后统一从头播放
    if (playing.value) void togglePlay();
  }

  /** wait_all 模式：服务器通知全员就绪，DJ 从头播放并广播状态 */
  async function handleSongsReady(evt: Record<string, unknown>) {
    waitingForSongs.value = false;
    if (trackName.value && !playing.value) {
      void togglePlay();
      window.setTimeout(() => void seek(0), 300);
    }
    window.setTimeout(() => void broadcastSyncState(), 400);
  }

  /**
   * 从本地播放集合剔除已不存在的歌（删除歌曲 / 刷新歌单后调用）。
   * 集合被清空时同步复位激活态；后端 active_list 已由 Rust delete_song / refresh_playlist 清理。
   */
  function prunePlaySet(removed: Iterable<string>): void {
    if (playSet.value.size === 0) return;
    const removeSet = new Set(removed);
    const next = new Set([...playSet.value].filter((s) => !removeSet.has(s)));
    if (next.size === playSet.value.size) return;
    playSet.value = next;
    if (next.size === 0) {
      playSetActive.value = false;
      playSetSource.value = "";
    }
  }

  /** 歌单刷新后，把播放集合收敛到仍存在的歌曲（外部删文件 / 其他端更新） */
  function reconcilePlaySetWithPlaylist(): void {
    if (playSet.value.size === 0) return;
    const available = new Set(playlist.value);
    prunePlaySet([...playSet.value].filter((s) => !available.has(s)));
  }

  /** 删除歌曲 */
  async function deleteSong(songName: string): Promise<boolean> {
    try {
      const result = await musicDeleteSong(songName);
      if (result.success) {
        // 删除成功：本地已无该歌，下次 DJ 播放时需重新 P2P
        localHasSongs.delete(songName);
        // 播放集合同步剔除（否则集合里留下幽灵歌，之后集合操作会把它重新推回播放引擎）
        prunePlaySet([songName]);
        await requestPlaylist();
      }
      return result.success;
    } catch (e) {
      console.error("[MusicStore] deleteSong error:", e);
      return false;
    }
  }

  /** 加载自定义标签 */
  async function loadCustomTags() {
    try {
      const result = await musicGetCustomTags();
      if (result.success && result.customTags) {
        customTags.value = result.customTags;
      }
    } catch (e) {
      console.error("[MusicStore] loadCustomTags error:", e);
    }
  }

  /** 添加自定义标签 */
  async function addCustomTag(tagName: string, color: string): Promise<boolean> {
    try {
      const result = await musicAddCustomTag(tagName, color);
      if (result.success) {
        customTags.value[tagName] = color;
      }
      return result.success;
    } catch (e) {
      console.error("[MusicStore] addCustomTag error:", e);
      return false;
    }
  }

  /** 删除自定义标签 */
  async function deleteCustomTag(tagName: string): Promise<boolean> {
    try {
      const result = await musicDeleteCustomTag(tagName);
      if (result.success) {
        delete customTags.value[tagName];
      }
      return result.success;
    } catch (e) {
      console.error("[MusicStore] deleteCustomTag error:", e);
      return false;
    }
  }

  /** 更新歌曲标签 */
  async function updateSongTag(
    songName: string,
    tag: string,
    color: string | null,
  ): Promise<boolean> {
    try {
      /*
       * 必须走 v2 `music_set_song_tags`，不能走 v1 `music_update_tag`：
       * v1 会整条覆盖记录，把 path/source/多标签一起冲掉（历史 bug：
       * 改一次标签后歌曲从目录树里消失/标签只剩一个）。
       * 这里保留现有其它标签，只把"当前主标签"替换成新标签。
       */
      const meta = songMeta.value[songName] ?? { path: "", tags: [], source: "" };
      const oldPrimary = playlistTags.value[songName]?.name;
      const existingTags = (meta.tags ?? []).filter((t) => t);
      /*
       * 选中的 tag 已是这首歌的次要标签时，只是"把它提到首位当主标签"，
       * 其它标签（含旧主标签）必须全部保留；只有选了一个全新标签时才替换旧主标签。
       */
      const tagAlreadyPresent = existingTags.includes(tag);
      const nextTags = [
        tag,
        ...existingTags.filter((t) => t !== tag && (tagAlreadyPresent || t !== oldPrimary)),
      ];
      const result = await musicSetSongTags(songName, nextTags);
      if (result.success) {
        playlistTags.value[songName] = { name: tag, color };
        meta.tags = nextTags;
        songMeta.value[songName] = meta;
        void requestPlaylist();
      }
      return result.success;
    } catch (e) {
      console.error("[MusicStore] updateSongTag error:", e);
      return false;
    }
  }

  // ===== 音乐库管理动作（目录树 / 筛选 / 播放集合 / 批量） =====

  /** 切换目录筛选（再次点击同一目录 = 取消） */
  function toggleDir(dir: string | null) {
    activeDir.value = activeDir.value === dir ? null : dir;
  }

  /** 清空全部筛选 */
  function clearFilters() {
    activeDir.value = null;
    selectedTags.value = new Set();
    searchQuery.value = "";
  }

  /** 切换多选标签（AND 叠加） */
  function toggleTag(name: string) {
    const next = new Set(selectedTags.value);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    selectedTags.value = next;
  }

  /** 切换批量选择 */
  function toggleSelection(song: string) {
    const next = new Set(selection.value);
    if (next.has(song)) next.delete(song);
    else next.add(song);
    selection.value = next;
  }

  /** 整体替换批量选择（单选 / Shift 连续 / Ctrl 增减 / 框选等场景） */
  function replaceSelection(songs: string[]) {
    selection.value = new Set(songs);
  }

  /** 清空批量选择 */
  function clearSelection() {
    selection.value = new Set();
  }

  /** 当前视图描述（播放集合来源标注用） */
  function describeView(): string {
    if (activeDir.value === "") return "未分类";
    if (activeDir.value) return `目录 · ${activeDir.value}`;
    if (selectedTags.value.size > 0) return `标签 · ${[...selectedTags.value].join("+")}`;
    if (searchQuery.value.trim()) return "搜索结果";
    return "全部歌曲";
  }

  /**
   * 把若干歌曲加入播放集合（Set 语义：无序、去重）。
   * 集合未激活时自动激活并推给播放引擎；已激活则整集合重推（引擎集合快照同步）。
   * @returns 实际新增数量
   */
  async function addSongsToPlaylist(songs: string[]): Promise<number> {
    const next = new Set(playSet.value);
    let added = 0;
    for (const s of songs) {
      if (!next.has(s)) {
        next.add(s);
        added += 1;
      }
    }
    if (added === 0) return 0;
    playSet.value = next;
    playSetActive.value = true;
    if (!playSetSource.value) playSetSource.value = describeView();
    try {
      await musicSetPlaylist([...next]);
    } catch (e) {
      console.error("[MusicStore] 加入播放集合失败:", e);
    } finally {
      // 播放范围变化 → 下一首（随机预摇）可能已重摇
      invalidateNextSongHint();
    }
    return added;
  }

  /** 把当前浏览区查询结果全部加入播放集合（浏览不影响集合，只有这里才动集合） */
  async function addViewToPlaylist(): Promise<number> {
    return addSongsToPlaylist([...filteredSongs.value]);
  }

  /**
   * 播放集合（所有播放行为都发生在集合内）：
   * @param shuffle true = 引擎切随机模式并从集合随机抽一首；false = 按当前模式从集合第一首播
   */
  async function playCollection(shuffle: boolean): Promise<boolean> {
    const songs = [...playSet.value];
    if (songs.length === 0) return false;
    playSetActive.value = true;
    try {
      await musicSetPlaylist(songs);
      invalidateNextSongHint();
      if (shuffle) {
        await musicSetPlayMode("shuffle");
        playMode.value = "shuffle";
        invalidateNextSongHint();
        const pick = songs[Math.floor(Math.random() * songs.length)];
        await musicPlaySong(pick);
      } else {
        await musicPlaySong(songs[0]);
      }
      return true;
    } catch (e) {
      console.error("[MusicStore] 播放集合失败:", e);
      return false;
    }
  }

  /** 从播放集合移除单曲；集合清空时引擎停止自动切歌 */
  async function removeFromPlaylist(song: string): Promise<void> {
    const next = new Set(playSet.value);
    if (!next.delete(song)) return;
    playSet.value = next;
    if (next.size === 0) {
      playSetActive.value = false;
      playSetSource.value = "";
      try {
        await musicClearPlaylist();
      } catch (e) {
        console.error("[MusicStore] 清空播放集合失败:", e);
      } finally {
        invalidateNextSongHint();
      }
    } else {
      try {
        await musicSetPlaylist([...next]);
      } catch (e) {
        console.error("[MusicStore] 更新播放集合失败:", e);
      } finally {
        invalidateNextSongHint();
      }
    }
  }

  /** 清空播放集合（播完当前歌即停） */
  async function clearPlaylistSet() {
    playSet.value = new Set();
    playSetActive.value = false;
    playSetSource.value = "";
    try {
      await musicClearPlaylist();
    } catch (e) {
      console.error("[MusicStore] 清空播放集合失败:", e);
    } finally {
      invalidateNextSongHint();
    }
  }

  /** 移动歌曲到目录（单首/批量），成功后本地同步元数据 */
  async function moveSongsToDir(songs: string[], path: string): Promise<boolean> {
    if (songs.length === 0) return false;
    try {
      const result =
        songs.length === 1
          ? await musicMoveSong(songs[0], path)
          : await musicMoveSongs(songs, path);
      if (result.success) {
        for (const s of songs) {
          const meta = songMeta.value[s] ?? { path: "", tags: [], source: "" };
          meta.path = path;
          songMeta.value[s] = meta;
        }
        void requestPlaylist();
        return true;
      }
      return false;
    } catch (e) {
      console.error("[MusicStore] 移动目录失败:", e);
      return false;
    }
  }

  /** 设置多首歌曲标签（整体替换） */
  async function setSongsTags(songs: string[], tags: string[]): Promise<boolean> {
    let ok = true;
    for (const s of songs) {
      try {
        const result = await musicSetSongTags(s, tags);
        if (result.success) {
          const meta = songMeta.value[s] ?? { path: "", tags: [], source: "" };
          meta.tags = [...tags];
          songMeta.value[s] = meta;
        } else {
          ok = false;
        }
      } catch (e) {
        ok = false;
        console.error("[MusicStore] 设置标签失败:", e);
      }
    }
    if (ok) void requestPlaylist();
    return ok;
  }

  /** 一键标记到「喜欢」（特殊目录，不可删） */
  async function addToFavorites(song: string): Promise<boolean> {
    return moveSongsToDir([song], "喜欢");
  }

  /** P2P 收歌自动归类：仅当尚无目录归属时按来源用户名补「{用户名}传输」 */
  async function markP2pSong(song: string, username: string): Promise<void> {
    try {
      const result = await musicMoveSongIfDefault(song, `${username}传输`);
      if (result.set) void requestPlaylist();
    } catch (e) {
      console.warn("[MusicStore] P2P 自动归类失败:", e);
    }
  }

  /** 重命名目录（一级，含子目录迁移；系统目录拒绝） */
  async function renameDir(
    oldPath: string,
    newName: string,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const result = await musicRenameDir(oldPath, newName);
      if (result.success) {
        // 本地同步树投影（与 Rust 前缀替换一致）
        const newPath = renameDirPath(oldPath, newName);
        const prefix = `${oldPath}/`;
        for (const s of Object.keys(songMeta.value)) {
          const meta = songMeta.value[s];
          if (meta.path === oldPath) meta.path = newPath;
          else if (meta.path.startsWith(prefix)) {
            meta.path = `${newPath}${meta.path.slice(oldPath.length)}`;
          }
        }
        if (activeDir.value !== null && isInDir(activeDir.value, oldPath)) {
          activeDir.value =
            activeDir.value === oldPath
              ? newPath
              : `${newPath}${activeDir.value.slice(oldPath.length)}`;
        }
        // 空目录注册表同步迁移（与 Rust rename_dir 的 _dirs 前缀替换一致；空目录树/计数立刻一致）
        emptyDirs.value = emptyDirs.value.map((p) => {
          if (p === oldPath) return newPath;
          if (p.startsWith(prefix)) return `${newPath}${p.slice(oldPath.length)}`;
          return p;
        });
        void requestPlaylist();
        return { ok: true };
      }
      return { ok: false, error: result.error };
    } catch (e) {
      console.error("[MusicStore] 重命名目录失败:", e);
      return { ok: false, error: String(e) };
    }
  }

  /** 删除目录（该目录下歌曲归「未分类」，不删文件；系统目录拒绝） */
  async function deleteDir(path: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const result = await musicDeleteDir(path);
      if (result.success) {
        const prefix = `${path}/`;
        for (const s of Object.keys(songMeta.value)) {
          const meta = songMeta.value[s];
          if (meta.path === path || meta.path.startsWith(prefix)) meta.path = "";
        }
        if (activeDir.value !== null && isInDir(activeDir.value, path)) activeDir.value = null;
        // 空目录注册表同步剔除该目录及其子目录（与 Rust delete_dir 的 _dirs retain 一致）
        emptyDirs.value = emptyDirs.value.filter((p) => p !== path && !p.startsWith(prefix));
        void requestPlaylist();
        return { ok: true };
      }
      return { ok: false, error: result.error };
    } catch (e) {
      console.error("[MusicStore] 删除目录失败:", e);
      return { ok: false, error: String(e) };
    }
  }

  /** 新建空目录（字段模型；Rust 只登记 `_dirs`，不建 OS 文件夹） */
  async function createDir(path: string): Promise<{ ok: boolean; error?: string }> {
    const normalized = path.trim().replace(/^\/+|\/+$/g, "");
    if (!normalized) return { ok: false, error: "目录名不能为空" };
    /*
     * 同名目录已存在（由歌曲 path 派生或已登记空目录）→ 拒绝。
     * 若放行，`_dirs` 会多出一条与歌曲派生节点同 path 的记录，空目录条目会与
     * 歌曲条目重复计数（dirTree 的 "N 首" 变 N+1）。Rust 只校验系统目录与 `_dirs`，
     * 看不到"仅由歌曲 path 派生的目录"，所以必须在调用前拦下。
     */
    const alreadyExists =
      emptyDirs.value.includes(normalized) ||
      Object.values(songMeta.value).some(
        (m) => m.path === normalized || m.path.startsWith(`${normalized}/`),
      );
    if (alreadyExists) return { ok: false, error: `目录「${normalized}」已存在` };
    try {
      const result = await musicCreateDir(normalized);
      if (result.success) {
        if (!emptyDirs.value.includes(normalized)) {
          emptyDirs.value = [...emptyDirs.value, normalized].sort((a, b) => a.localeCompare(b, "zh"));
        }
        void requestPlaylist();
        return { ok: true };
      }
      return { ok: false, error: result.error };
    } catch (e) {
      console.error("[MusicStore] 新建目录失败:", e);
      return { ok: false, error: String(e) };
    }
  }

  /** 切换收起状态 */
  function toggleCollapse() {
    isCollapsed.value = !isCollapsed.value;
  }

  /** 从本地存储加载保存的音量 */
  async function loadSavedVolume() {
    try {
      const data = await readData();
      if (data && data.musicVolume !== undefined) {
        volume.value = data.musicVolume as number;
        await musicSetVolume(volume.value);
      }
    } catch (e) {
      console.error("[MusicStore] loadSavedVolume error:", e);
    }
  }

  /** 保存音量到本地存储 */
  async function saveVolume(v: number) {
    try {
      const data = await readData();
      if (data && data.musicVolume !== v) {
        data.musicVolume = v;
        await writeData(data);
      }
    } catch (e) {
      console.error("[MusicStore] saveVolume error:", e);
    }
  }

  // ===== 事件处理方法（由组件通过 useTauriEvent 注册后调用） =====

  function handleReady(payload: MusicReadyPayload) {
    trackName.value = payload.name;
    duration.value = payload.duration;
    currentTime.value = 0;
    playing.value = false;
    hasPrev.value = payload.has_prev ?? false;
    playError.value = null;
    missingSongName.value = null;
  }

  function handleStatus(payload: MusicStatus) {
    playing.value = payload.playing;
    trackName.value = payload.name;
    currentTime.value = payload.current;
    duration.value = payload.duration;
    if (payload.has_prev !== undefined) hasPrev.value = payload.has_prev;
    if (payload.play_mode !== undefined) playMode.value = payload.play_mode;
    // 音量 UI 跟随播放器实际音量：status 是真相源，避免前端持久化
    // 丢失/被覆盖时出现"实际音量是上次的、UI 却显示满格"不一致
    if (payload.volume !== undefined) volume.value = payload.volume;
    playError.value = null;
    missingSongName.value = null;
  }

  function handlePlayState(payload: MusicPlayStatePayload) {
    playing.value = payload.playing;
    if (payload.playing && playError.value) {
      playError.value = null;
    }
  }

  function handleProgress(payload: MusicProgressPayload) {
    if (isDragging.value) return;
    // 过滤切歌前的过期 progress 事件：若 payload 带了 name 且与当前曲目不符，跳过
    // （切歌时旧歌的 progress 可能比 track-change 晚到，会把进度条弹回旧位置）
    if (payload.name && trackName.value && payload.name !== trackName.value) {
      return;
    }
    currentTime.value = payload.current;
    duration.value = payload.duration;
    // 防御：播放位置不应超过当前歌曲时长（seek 乱序/旧信息堆积时可能越界）
    if (duration.value > 0 && currentTime.value > duration.value) {
      currentTime.value = duration.value;
    }
  }

  function handleDevices(payload: MusicDevicesPayload) {
    devices.value = payload.devices || [];
    currentDeviceId.value = payload.current;
  }

  function handleVolumeChange(payload: MusicVolumePayload) {
    volume.value = payload.volume;
  }

  function handlePlayModeChange(payload: MusicPlayModePayload) {
    playMode.value = payload.mode;
    // 模式变化会改变"下一首"（随机/顺序/单曲循环）→ 作废旧提示
    invalidateNextSongHint();
  }

  function handleTrackChange(payload: MusicReadyPayload) {
    trackName.value = payload.name;
    duration.value = payload.duration;
    currentTime.value = 0;
    if (payload.has_prev !== undefined) hasPrev.value = payload.has_prev;
    // DJ 切歌后旧的 reverse 服务连接不再有效，主动关闭（等 offer 的挂起也一并清掉）
    closeReverseServes();
    // DJ 模式下歌自然结束自动切歌 → 尽快广播全量状态（听众端跟随切歌，而非只同步动作；
    // 100ms：trackName/duration 已就绪，广播越快听众端切歌打断下载越及时，时差越小）
    if (syncEnabled.value && isDj.value) {
      window.setTimeout(() => void broadcastSyncState(), 100);
    }
  }

  function handleNoMusic() {
    hasMusic.value = false;
    playing.value = false;
    trackName.value = "";
    currentTime.value = 0;
    duration.value = 0;
    // 同步听歌无歌可播时复位 P2P 传输状态
    prefetchingSongId.value = null;
    closeActiveP2PReceive();
    clearFinalizeFallback();
    closeReverseServes();
    resetSongTransfer();
    lastChunkAt = 0;
    transferRetry = 0;
  }

  function handlePlayError(payload: MusicPlayErrorPayload) {
    playing.value = false;
    playError.value = payload.message || "播放失败";
  }

  function handlePlaylist(payload: PlaylistData) {
    const firstLoad = !playlistLoaded;
    playlistLoaded = true;
    const songs = payload.songs || [];
    if (songs.length > 0 && typeof songs[0] === "object") {
      const songObjs = songs as PlaylistSong[];
      playlist.value = songObjs.map((s) => s.name);
      playlistTags.value = {};
      songMeta.value = {};
      songObjs.forEach((s) => {
        if (s.name) {
          // 歌单 = 本地真实存在的歌曲：全部标记"本地已有"，
          // 避免应用重启后 localHasSongs 为空期间 DJ 播本地歌被误判缺歌触发下载
          localHasSongs.add(s.name);
          playlistTags.value[s.name] = {
            name: s.tag || "自定义",
            color: s.tagColor ?? null,
          };
          // v2 元数据：目录归属 / 多值标签 / 来源（旧数据缺省为空）
          songMeta.value[s.name] = {
            path: s.path ?? "",
            tags: s.tags ?? (s.tag && s.tag !== "自定义" ? [s.tag] : []),
            source: s.source ?? "",
          };
        }
      });
    } else {
      playlist.value = songs as string[];
      (songs as string[]).forEach((n) => localHasSongs.add(n));
    }
    // 空目录注册表（新建但还没有歌的目录）
    emptyDirs.value = Array.isArray(payload.dirs) ? [...payload.dirs] : [];

    if (payload.current_song !== undefined) {
      trackName.value = payload.current_song;
    }
    // 歌单刷新后，之前提示"无这首歌"的歌若已出现在歌单中则清除提示
    if (missingSongName.value && playlist.value.includes(missingSongName.value)) {
      missingSongName.value = null;
    }
    // 删除歌曲 / 外部删文件 / 其他端更新后：播放集合同步剔除已不在歌单里的歌，
    // 避免幽灵成员留在播放列表，也避免后续集合操作把已删歌重新推回播放引擎
    reconcilePlaySetWithPlaylist();
    // 缓存的"下一首"若已不在歌单里（被删除/改名）也要作废，广播前会重新 peek
    if (nextSongHint.value.songId && !playlist.value.includes(nextSongHint.value.songId)) {
      invalidateNextSongHint();
    }
    // 歌单首次加载完成：同步广播可能早于歌单到达而被守卫跳过（playlist 空数组
    // 会被误判"缺歌"触发 P2P 下载），主动重取 DJ 最新状态对齐
    if (firstLoad && syncEnabled.value && !isDj.value) {
      void musicSyncRequestState().catch(() => {});
    }
  }

  function handleSongMissing(payload: MusicSongMissingPayload) {
    playError.value = payload.message || "原歌曲已消失";
  }

  // ===== 同步听歌 =====

  /**
   * 应用"自动切歌"开关：同步听歌听众端（syncEnabled && !isDj）禁用——
   * 播完保持等待，由 DJ 的 sync_state 驱动切歌；DJ / 未开同步保持自动切歌。
   *
   * 状态转换安全说明：
   * - 听众播完等待中 → 退出同步（setSyncEnabled(false)）→ 恢复自动切歌，
   *   Rust 进度任务 200ms 内检测到"播完"自动切本地下一首，无缝接续
   * - 听众播完等待中 → 成为 DJ（dj_changed）→ 恢复自动切歌（DJ 需要自然切歌并广播）
   * - DJ → 听众（dj_changed 他人/空）→ 禁用自动切歌，回归等待
   */
  function applyAutoNext() {
    const enabled = !(syncEnabled.value && !isDj.value);
    void musicSetAutoNext(enabled).catch(() => {});
  }

  /** 开启/关闭同步听歌（由自习室面板控制） */
  function setSyncEnabled(enabled: boolean) {
    syncEnabled.value = enabled;
    if (enabled) {
      // 开启同步时应用本机设置的传歌方案，并启动传输兜底检查
      const settingsStore = useSettingsStore();
      transferMode.value = settingsStore.settings.syncTransferMode;
      ensureTransferWatch();
      // v4.6.6 时钟对齐：开启同步时测量与服务器的时钟偏移，进度校准更准
      measureClockOffset();
      // 提前加载本地歌单：同步广播可能早于歌单到达，playlist 空数组会被误判
      // "缺歌"触发 P2P 下载（本地明确有的歌也被误下载）
      void requestPlaylist();
      // 应用缓存的状态快照（若加入房间时服务器已补发过 sync_state）
      if (lastSyncState) {
        const snap = lastSyncState;
        lastSyncState = null;
        if (!isDj.value) applySyncState(snap);
      }
      // 主动向服务器请求当前同步状态（服务器需支持 music:request_state）
      void musicSyncRequestState().catch(() => {});
    } else {
      // 关闭后复位 DJ 状态（服务器 DJ 由新申请者接管）与 P2P 状态
      isDj.value = false;
      djName.value = "";
      djUserId.value = null;
      waitingForSongs.value = false;
      // v4.12：同步已关 → 预取失去意义，标记也一并清掉（否则重开同步后那首歌不会再被预取）
      prefetchingSongId.value = null;
      // 关闭同步后，DJ 目标与旧传输回调全部失效；同时关掉挂起连接与兜底定时器
      lastDjTargetSongId = null;
      closeActiveP2PReceive();
      clearFinalizeFallback();
      closeReverseServes();
      resetSongTransfer();
      lastChunkAt = 0;
      transferRetry = 0;
      stopTransferWatch();
    }
    // 自动切歌开关跟随同步状态：开启=听众等待 DJ；关闭=恢复本地自动播放
    applyAutoNext();
  }

  /** 申请成为 DJ */
  async function requestDj() {
    const t0 = performance.now();
    try {
      await musicSyncRequestDj();
      // 诊断打点：如果 UI 卡顿，这里耗时异常可定位到 Rust/WS 链路
      console.warn(`[MusicStore] requestDj invoke 耗时 ${(performance.now() - t0).toFixed(1)}ms`);
    } catch (e) {
      console.warn("[MusicStore] 申请 DJ 失败:", e);
    }
  }

  /** 应用服务器广播的播放动作（旧协议 music:state，听众端），含网络延迟校准 */
  function applyMusicState(evt: Record<string, unknown>) {
    const action = evt.action;
    const positionMs = Number(evt.position_ms ?? 0);
    const ts = Number(evt.timestamp_server ?? 0);
    const djServerTime = Number(evt.dj_server_time ?? 0);
    // 校准：DJ 发出/服务器转发时刻 + 已流逝时间 ≈ DJ 当前播放位置（v4.6.6 时钟对齐版）。
    // 优先 dj_server_time（DJ 对齐服务器时钟后发出的时间戳，覆盖 DJ→服务器→听众全链路延迟）；
    // 退回 timestamp_server（服务器转发时刻，缺 DJ→服务器那段）；时间基准为对齐后的服务器时钟。
    let pos = positionMs;
    if (djServerTime > 0) {
      pos += Math.max(0, serverNow() - djServerTime);
    } else if (ts > 0) {
      pos += Math.max(0, serverNow() - ts);
    }
    const posSec = Math.floor(pos / 1000);
    // 广播新旧判定：时间戳更小的迟到旧广播直接忽略（旧状态不覆盖新状态）。
    // 与进度方向无关——DJ 手动回退/前进都是新广播（ts 更大），都能正常应用
    if (ts > 0 && ts < lastSyncTs) return;
    if (ts > lastSyncTs) lastSyncTs = ts;

    if (action === "play") {
      const songId = evt.song_id;
      if (typeof songId === "string" && songId) {
        // 记录 DJ 目标歌（finalizeTransfer 的兜底定时器/起播用它判断是否已切歌）
        lastDjTargetSongId = songId;
      }
      if (typeof songId === "string" && songId && songId !== trackName.value) {
        // 切到别的歌：属于旧歌的 3s 兜底定时器立即取消（同歌兜底保留）
        clearFinalizeFallbackForOtherSong(songId);
        // DJ 切歌：若正在 P2P 传输旧歌，立即中断（避免误触/快速切歌时旧歌继续下载并播出来）
        if (songTransfer.value.state !== "idle" && songTransfer.value.songName !== songId) {
          console.warn("[MusicStore] DJ 切歌，中断旧歌传输:", songTransfer.value.songName, "→", songId);
          abortCurrentTransfer();
        }
        // 歌单未加载：playlist 为空数组，不能据此判定"缺歌"（本地明确有的歌会被
        // 误判触发 P2P 下载）。等歌单加载完成后由 handlePlaylist 重取状态/后续广播驱动。
        if (!playlistLoaded) return;
        // 本地歌单不含该歌 → 触发 P2P 拉取（服务器未支持时降级为"无这首歌"）
        // 传输中的歌始终视为"缺失"：歌单刷新可能在传输完成前把该歌加入
        // localHasSongs（本地其实还没有完整文件），此时不能放弃下载去播放
        const transferring =
          songTransfer.value.state !== "idle" && songTransfer.value.songName === songId;
        if (!playlist.value.includes(songId) && (!localHasSongs.has(songId) || transferring)) {
          pendingSyncPosition = posSec;
          // 暂存最近一次 DJ 广播原始数据：下载完成时据此重算 DJ 当前进度立即起播
          pendingSyncRaw = { songId, positionMs, djServerTime, ts, playing: true };
          missingSongName.value = songId;
          // 下载与播放分离：缺歌期间播放器只收"暂停"信号（保持无感），
          // 下载完成后由 handleTransferDone 请求 DJ 状态，一次性切歌 + 校准
          if (playing.value) void togglePlay();
          void startSongTransfer(songId);
          return;
        }
        pendingSyncPosition = 0;
        pendingSyncRaw = null;
        missingSongName.value = null;
        // 播放器副作用入队（串行）：切歌 → 稍后校准到 DJ 进度
        runDjOp(ts, async () => {
          await playSong(songId);
          // 播放器加载需要时间，稍后跳转到目标位置（带容忍度，避免小偏差回跳）
          window.setTimeout(() => seekIfFar(posSec), 800);
        });
      } else {
        runDjOp(ts, async () => {
          if (!playing.value) await togglePlay();
          seekIfFar(posSec);
        });
      }
    } else if (action === "pause") {
      runDjOp(ts, async () => {
        if (playing.value) await togglePlay();
        seekIfFar(posSec);
      });
    } else if (action === "seek") {
      seekIfFar(posSec);
    } else if (action === "next") {
      runDjOp(ts, async () => {
        await next();
      });
    }
  }

  /** 应用 DJ 全量状态（music:sync_state），听众端：切歌 + 播放状态 + 进度 + 音量 + 传歌方案 */
  function applySyncState(evt: Record<string, unknown>) {
    const songId = evt.song_id;
    const djPlaying = evt.playing === true;
    const positionMs = Number(evt.position_ms ?? 0);
    const ts = Number(evt.timestamp_server ?? 0);
    const djServerTime = Number(evt.dj_server_time ?? 0);
    // 校准：DJ 发出/服务器转发时刻 + 已流逝时间 ≈ DJ 当前播放位置（v4.6.6 时钟对齐版）。
    // 优先 dj_server_time（DJ 对齐服务器时钟后发出的时间戳，覆盖全链路延迟）；
    // 退回 timestamp_server；时间基准为对齐后的服务器时钟（本地时钟偏差几百 ms 会听出不同步）。
    let pos = positionMs;
    if (djServerTime > 0) {
      pos += Math.max(0, serverNow() - djServerTime);
    } else if (ts > 0) {
      pos += Math.max(0, serverNow() - ts);
    }
    const posSec = Math.floor(pos / 1000);
    // 广播新旧判定：时间戳更小的迟到旧广播直接忽略（旧状态不覆盖新状态）。
    // 与进度方向无关——DJ 手动回退/前进都是新广播（ts 更大），都能正常应用
    if (ts > 0 && ts < lastSyncTs) return;
    if (ts > lastSyncTs) lastSyncTs = ts;

    // 记录 DJ 目标歌："" = DJ 无当前歌；null 仅表示尚未收到/已退出同步
    lastDjTargetSongId = typeof songId === "string" ? songId : "";

    // 音量不同步：DJ 不控制听众音量，sync_state 里的 volume 字段忽略（音量纯本地）
    // 传歌方案同步
    if (evt.transfer_mode === "immediate" || evt.transfer_mode === "wait_all") {
      transferMode.value = evt.transfer_mode;
    }

    if (typeof songId === "string" && songId) {
      // DJ 切歌（本地当前歌曲不同）
      if (songId !== trackName.value) {
        // 切到别的歌：属于旧歌的 3s 兜底定时器立即取消（同歌兜底保留）
        clearFinalizeFallbackForOtherSong(songId);
        // DJ 切歌：若正在 P2P 传输旧歌，立即中断（避免误触/快速切歌时旧歌继续下载并播出来）
        if (songTransfer.value.state !== "idle" && songTransfer.value.songName !== songId) {
          console.warn("[MusicStore] DJ 切歌，中断旧歌传输:", songTransfer.value.songName, "→", songId);
          abortCurrentTransfer();
        }
        // 歌单未加载：同 applyMusicState——playlist 空数组不能判定"缺歌"，
        // 等待歌单加载完成（handlePlaylist 重取状态/后续广播）再处理
        if (!playlistLoaded) return;
        // 本地缺歌 → 触发 P2P 拉取；传输期间暂存 DJ 进度，合并完成后 seek
        // 传输中的歌始终视为"缺失"：歌单刷新可能在传输完成前把该歌加入
        // localHasSongs（本地其实还没有完整文件），此时不能放弃下载去播放
        const transferring =
          songTransfer.value.state !== "idle" && songTransfer.value.songName === songId;
        if (!playlist.value.includes(songId) && (!localHasSongs.has(songId) || transferring)) {
          pendingSyncPosition = posSec;
          // 暂存最近一次 DJ 广播原始数据：下载完成时据此重算 DJ 当前进度立即起播
          pendingSyncRaw = { songId, positionMs, djServerTime, ts, playing: djPlaying };
          missingSongName.value = songId;
          if (playing.value) void togglePlay();
          void startSongTransfer(songId);
          return;
        }
        pendingSyncPosition = 0;
        pendingSyncRaw = null;
        missingSongName.value = null;
        waitingForSongs.value = false;
        // 播放器副作用入队（串行）：切歌 → 按 DJ 播放状态暂停/恢复 → 稍后校准。
        // 下载与播放分离：缺歌分支只发"暂停"信号，这里由 DJ 状态一次性驱动切歌，
        // 避免"从头播 + 800ms 后 seek + 又 seekIfFar"多次驱动播放器（seek fallback
        // 的 skip_duration 惰性跳过窗口会被误判"播完"自动切歌，跳回 2s/3s 从头播）
        runDjOp(ts, async () => {
          await playSong(songId);
          // 尊重 DJ 播放状态：DJ 处于暂停时只切歌不播放（避免"DJ 没放、听众却放了"）
          if (!djPlaying) {
            await new Promise((r) => setTimeout(r, 900));
            if (playing.value) await togglePlay();
          }
          // 稍后校准到 DJ 进度（带容忍度，避免反复 seek 回跳）
          window.setTimeout(() => seekIfFar(posSec), 800);
        });
      } else {
        // 同歌：校准播放状态 + 进度（DJ 开始播放，清除等待提示）
        waitingForSongs.value = false;
        runDjOp(ts, async () => {
          if (djPlaying && !playing.value) await togglePlay();
          if (!djPlaying && playing.value) await togglePlay();
          seekIfFar(posSec);
        });
      }
    } else {
      // DJ 无当前歌曲：仅同步播放状态
      runDjOp(ts, async () => {
        if (djPlaying && !playing.value) await togglePlay();
        if (!djPlaying && playing.value) await togglePlay();
      });
    }

    // v4.12：状态应用完毕后，考虑预取下一首（放在最后，让当前歌的处理优先）
    maybePrefetchNext(evt);
  }

  /**
   * v4.12：预取下一首（听众侧）。
   *
   * 时序设计（用户拍板）：**只在"当前歌已就绪并在播"之后才启动预取**。
   * 那一刻带宽本来就闲着，所以预取**不可能与当前歌竞争带宽** ——
   * 这是用**时序**而不是**调度**消除竞争，因此不需要优先级/限速那一套机制。
   *
   * 触发条件全部满足才预取（任一不满足就安静跳过，不猜）：
   *   ① 是同步听众（DJ 自己不需要预取，歌就在本地）
   *   ② DJ 广播里带了 `next_song_id`（拿不到说明 DJ 也无法预知 → 不要瞎猜浪费带宽）
   *   ③ 当前歌已在本地且在播（"当前歌传输完毕并开始播放"这个前提）
   *   ④ 没有别的传输在跑（带宽让给当前歌）
   *   ⑤ 下一首本地还没有
   */
  function maybePrefetchNext(evt: Record<string, unknown>): void {
    if (!syncEnabled.value || isDj.value) return;
    const next = typeof evt.next_song_id === "string" ? evt.next_song_id : "";
    if (!next) return;
    const cur = trackName.value;
    if (!cur || next === cur) return;                       // 单曲循环：下一首就是当前歌
    const curLocal = playlist.value.includes(cur) || localHasSongs.has(cur);
    if (!curLocal || !playing.value) return;                // ③ 当前歌还没就绪/没在播
    if (songTransfer.value.state !== "idle") return;        // ④ 有传输在跑
    if (playlist.value.includes(next) || localHasSongs.has(next)) return;  // ⑤ 已有
    if (prefetchingSongId.value === next) return;           // 已在预取它
    prefetchingSongId.value = next;
    console.info("[MusicStore] 预取下一首:", next);
    // 复用正常传歌通道（P2P 优先、失败回退中转）；完成时由 finalizeTransfer
    // 识别为"纯预取"而不播放
    void startSongTransfer(next).catch(() => { prefetchingSongId.value = null; });
  }

  /** 处理 WS 推送的 music:* 事件（由 MusicPlayer.vue 监听 ws-event 转发） */
  function handleSyncWsEvent(payload: unknown) {
    if (!payload || typeof payload !== "object") return;
    const evt = payload as Record<string, unknown>;
    // P2P 测试工具（v4.7.7）：目标端测完把本机视角速率回传发起方，作"对方确认"参考
    const reportTest = (
      to: string,
      r: { ok: boolean; ms: number; speedBps: number; bytes: number; error?: string },
    ) => {
      void p2pTestResult({ toUserId: to, ...r }).catch((e) =>
        console.warn("[MusicStore] 回传 P2P 测试结果失败:", e),
      );
    };
    switch (evt.type) {
      case "peer:offer":
      case "peer:answer":
      case "peer:ice":
      case "peer:bye": {
        // P2P 信令（WebRTC 牵线）：服务器定向转发，路由给 p2p 模块
        handlePeerSignal(evt);
        break;
      }
      case "p2p:test_request": {
        // { from_user_id, from_username, tag }：有人发起 P2P 测试（A 打洞，本机作
        // answerer）→ 挂起 duplex 双向测速：先收对端一程，收到 duplex_switch 再推一程。
        // 测完把本机视角速率回传发起方（无需打开设置面板）。
        const from = typeof evt.from_user_id === "string" ? evt.from_user_id : "";
        if (!from) break;
        const fromName = typeof evt.from_username === "string" ? evt.from_username : "";
        const tag = typeof evt.tag === "string" && evt.tag ? evt.tag : undefined;
        console.warn("[MusicStore] 收到 P2P 测试请求（A 打洞）:", fromName || from);
        const handle = p2pReceive({
          peerId: from,
          role: "answerer",
          mode: "duplex-test",
          tag,
          timeoutMs: 12_000,
          callbacks: {
            onDuplexComplete: (stats) => {
              reportTest(from, {
                ok: true,
                ms: stats.self?.ms ?? 0,
                speedBps: stats.self?.speedBps ?? 0,
                bytes: stats.self?.bytes ?? 0,
              });
            },
            onError: (err) => {
              reportTest(from, { ok: false, ms: 0, speedBps: 0, bytes: 0, error: err });
            },
          },
        });
        // 兜底：双向测速超时（对端旧版不会发 duplex_switch）→ 关闭挂起防残留
        window.setTimeout(() => handle.close(), 25_000);
        break;
      }
      case "p2p:test_result": {
        // 目标端回传的结果 → 转发给发起方设置面板 UI（P2PTestPanel）
        dispatchP2PTestResult(evt);
        break;
      }
      case "p2p:reverse_test_request": {
        // { from_user_id, from_username, tag }：B 打洞（本机作 offerer）→ 发起
        // duplex 双向测速：先推一程，duplex_switch 后再收对端一程（v4.7.3 反向容错升级）
        const from = typeof evt.from_user_id === "string" ? evt.from_user_id : "";
        if (!from) break;
        const fromName = typeof evt.from_username === "string" ? evt.from_username : "";
        const tag = typeof evt.tag === "string" && evt.tag ? evt.tag : undefined;
        console.warn("[MusicStore] 收到 P2P 反向测试请求（B 打洞）:", fromName || from);
        p2pSend({
          peerId: from,
          role: "offerer",
          mode: "duplex-test",
          tag,
          timeoutMs: 12_000,
          callbacks: {
            onDuplexComplete: (stats) => {
              reportTest(from, {
                ok: true,
                ms: stats.self?.ms ?? 0,
                speedBps: stats.self?.speedBps ?? 0,
                bytes: stats.self?.bytes ?? 0,
              });
            },
            onError: (err) => {
              reportTest(from, { ok: false, ms: 0, speedBps: 0, bytes: 0, error: err });
            },
          },
        });
        break;
      }
      case "p2p:bidir_test_request": {
        // { from_user_id, from_username, tag1, tag2 }：AB 互相打洞（v4.7.7）——
        // 本机同时挂 answerer(tag1，接发起方 offer) 与发起 offerer(tag2，发起方挂起接)，
        // 两条连接同时打洞、双向同时测速（验证"双方同时狂暴发包"的洞质量）。
        const from = typeof evt.from_user_id === "string" ? evt.from_user_id : "";
        if (!from) break;
        const fromName = typeof evt.from_username === "string" ? evt.from_username : "";
        const tag1 = typeof evt.tag1 === "string" && evt.tag1 ? evt.tag1 : "c1";
        const tag2 = typeof evt.tag2 === "string" && evt.tag2 ? evt.tag2 : "c2";
        console.warn("[MusicStore] 收到 P2P 互相打洞测试请求（AB 同时打）:", fromName || from);
        const h1 = p2pReceive({
          peerId: from,
          role: "answerer",
          mode: "duplex-test",
          tag: tag1,
          timeoutMs: 12_000,
          callbacks: {
            onDuplexComplete: (stats) => {
              reportTest(from, {
                ok: true,
                ms: stats.self?.ms ?? 0,
                speedBps: stats.self?.speedBps ?? 0,
                bytes: stats.self?.bytes ?? 0,
              });
            },
            onError: (err) => {
              reportTest(from, { ok: false, ms: 0, speedBps: 0, bytes: 0, error: err });
            },
          },
        });
        const h2 = p2pSend({
          peerId: from,
          role: "offerer",
          mode: "duplex-test",
          tag: tag2,
          timeoutMs: 12_000,
          callbacks: {
            onDuplexComplete: (stats) => {
              reportTest(from, {
                ok: true,
                ms: stats.self?.ms ?? 0,
                speedBps: stats.self?.speedBps ?? 0,
                bytes: stats.self?.bytes ?? 0,
              });
            },
            onError: (err) => {
              reportTest(from, { ok: false, ms: 0, speedBps: 0, bytes: 0, error: err });
            },
          },
        });
        window.setTimeout(() => {
          h1.close();
          h2.close();
        }, 25_000);
        break;
      }
      case "p2p:seed_request": {
        // { from_user_id, version }：下载端请求本机（种子端）分享安装包 →
        // 本机作为 offerer 读留存的安装包分片推送（v4.6.6 补齐种子端）
        serveInstaller(evt);
        break;
      }
      case "p2p:reverse_transfer_request": {
        // { from_user_id, song_id, version, parallel }：下载端通知本机挂起 reverse 传输
        // （v4.7.5 反向打洞：下载端正常方向失败后作 offerer 反向发起，
        //  本机作 answerer 在收到的 DataChannel 上发数据）。音乐走 song_id；
        // 安装包分享走 version（seed.ts serveReverseInstaller 处理）。
        // v4.7.7：parallel>1 时按段挂多条并行连接（绕开单连接 SCTP 流控窗口）。
        const from = typeof evt.from_user_id === "string" ? evt.from_user_id : "";
        const songId = typeof evt.song_id === "string" ? evt.song_id : "";
        const version = typeof evt.version === "string" ? evt.version : "";
        const parallel = typeof evt.parallel === "number" ? evt.parallel : 1;
        if (!from) break;
        if (songId) {
          void setupReverseServe(songId, from, parallel);
        } else if (version) {
          serveReverseInstaller(evt);
        }
        break;
      }
      case "music:dj_changed": {
        // { dj_user_id, dj_username }
        const t0 = performance.now();
        const uid = typeof evt.dj_user_id === "string" ? evt.dj_user_id : null;
        djUserId.value = uid;
        djName.value = typeof evt.dj_username === "string" ? evt.dj_username : "";
        // 身份就绪 → 唤醒正在等身份再发 request_song 的挂起者
        // （服务器加入房间快照把 dj_changed 排在 music:state / music:sync_state 之后，
        //   听众首次缺歌时身份往往还没到；详见 waitForDjIdentity 注释）
        if (uid && djIdentityWaiters.length > 0) {
          const waiters = djIdentityWaiters;
          djIdentityWaiters = [];
          waiters.forEach((w) => w());
        }
        const me = useAuthStore().session?.id ?? null;
        const wasDj = isDj.value;
        isDj.value = !!uid && !!me && uid === me;
        if (isDj.value && !wasDj) {
          // 自己成为 DJ：退出听众态约束（旧 DJ 目标歌/旧兜底定时器不再适用）
          lastDjTargetSongId = null;
          clearFinalizeFallback();
        } else if (wasDj && !isDj.value) {
          // 从 DJ 退为听众：DJ 侧 reverse 服务连接不再需要
          closeReverseServes();
        }
        // 自动切歌跟随 DJ 身份：成为 DJ 恢复自动切歌；退为听众则播完等待 DJ 信号
        applyAutoNext();
        // 我成为 DJ → 立即广播当前全量状态，让听众对齐
        if (isDj.value && !wasDj) {
          window.setTimeout(() => void broadcastSyncState(), 300);
        }
        // 诊断打点：dj_changed 处理若 >1s 说明同步长任务在这里（UI 卡顿定位）
        console.warn(`[MusicStore] dj_changed 处理耗时 ${(performance.now() - t0).toFixed(1)}ms`);
        break;
      }
      case "music:state": {
        // DJ 本地已生效（避免回环）/ 未开启同步 → 忽略
        if (!syncEnabled.value || isDj.value) return;
        applyMusicState(evt);
        break;
      }
      case "music:sync_state": {
        // 未开启同步：缓存最近一次状态，开启同步时立即应用（解决"加入已有 DJ 的同步没反应"）
        if (!syncEnabled.value) {
          lastSyncState = evt;
          return;
        }
        // DJ 本地已生效（避免回环）→ 忽略
        if (isDj.value) return;
        applySyncState(evt);
        break;
      }
      case "music:sync_config": {
        if (!syncEnabled.value) return;
        const mode = evt.transfer_mode;
        if (mode === "immediate" || mode === "wait_all") {
          transferMode.value = mode;
        }
        break;
      }
      case "music:state_request": {
        // 服务器转达：有听众请求当前状态（下载完成/刚加入需校准位置）→
        // DJ 立即广播一次实时 sync_state，让请求者拿到 DJ 广播时刻的实时进度
        // （配合 music:request_state：服务器收到请求后转给 DJ 触发实时广播）
        if (isDj.value) void broadcastSyncState();
        break;
      }
      case "music:volume": {
        // 音量本地化：DJ 不控制听众音量，忽略服务器转发的音量广播
        break;
      }
      case "music:playlist_updated": {
        if (!syncEnabled.value) return;
        void requestPlaylist();
        break;
      }
      // ===== P2P 传歌（服务器中转分片） =====
      case "music:song_requested": {
        // 服务器要求我（持有者/DJ）传输歌曲分片
        void handleSongRequested(evt);
        break;
      }
      case "music:song_chunk": {
        // 服务器转发来的歌曲分片 → 落盘
        void handleSongChunk(evt);
        break;
      }
      case "music:transfer_done": {
        // 传输完成 → 合并 → 播放
        void handleTransferDone(evt);
        break;
      }
      case "music:transfer_failed": {
        handleTransferFailed(evt);
        break;
      }
      case "music:song_waiting": {
        // wait_all：通知 DJ 有听众缺歌（DJ 暂停等待）；听众端同样显示等待提示
        waitingForSongs.value = true;
        if (isDj.value) void handleSongWaiting(evt);
        break;
      }
      case "music:songs_ready": {
        // wait_all：全员就绪，DJ 从头播放；听众端清除等待提示
        waitingForSongs.value = false;
        if (isDj.value) void handleSongsReady(evt);
        break;
      }
      default:
        break;
    }
  }

  return {
    // state
    playing,
    trackName,
    currentTime,
    duration,
    volume,
    playMode,
    hasMusic,
    hasPrev,
    playError,
    missingSongName,
    devices,
    currentDeviceId,
    playlist,
    playlistTags,
    customTags,
    // 音乐库管理状态
    songMeta,
    emptyDirs,
    activeDir,
    selectedTags,
    searchQuery,
    selection,
    playSet,
    playSetSource,
    playSetActive,
    isDragging,
    isCollapsed,
    // 同步听歌状态
    syncEnabled,
    isDj,
    djName,
    djUserId,
    transferMode,
    waitingForSongs,
    songTransfer,
    // getters
    progress,
    currentTimeText,
    durationText,
    volumeIcon,
    playModeIcon,
    playModeTitle,
    // 音乐库查询 getters
    dirTree,
    allTags,
    filteredSongs,
    filteredCount,
    hasFilter,
    // actions
    togglePlay,
    next,
    prev,
    seek,
    setVolume,
    cyclePlayMode,
    requestStatus,
    requestDevices,
    requestPlaylist,
    setDevice,
    playSong,
    deleteSong,
    loadCustomTags,
    addCustomTag,
    deleteCustomTag,
    updateSongTag,
    // 音乐库管理 actions
    toggleDir,
    clearFilters,
    toggleTag,
    toggleSelection,
    replaceSelection,
    clearSelection,
    addSongsToPlaylist,
    addViewToPlaylist,
    playCollection,
    removeFromPlaylist,
    clearPlaylistSet,
    moveSongsToDir,
    setSongsTags,
    addToFavorites,
    markP2pSong,
    createDir,
    renameDir,
    deleteDir,
    toggleCollapse,
    loadSavedVolume,
    // 同步听歌 actions
    setSyncEnabled,
    applyAutoNext,
    requestDj,
    broadcastSyncState,
    setTransferMode,
    startSongTransfer,
    handleSyncWsEvent,
    // event handlers
    handleReady,
    handleStatus,
    handlePlayState,
    handleProgress,
    handleDevices,
    handleVolumeChange,
    handlePlayModeChange,
    handleTrackChange,
    handleNoMusic,
    handlePlayError,
    handlePlaylist,
    handleSongMissing,
  };
});

// HMR: 支持 Vite 热更新，避免 HMR 后丢失 Pinia 上下文
if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useMusicStore, import.meta.hot));
}
