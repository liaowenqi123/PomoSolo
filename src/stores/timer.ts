import { defineStore, acceptHMRUpdate } from "pinia";
import { ref, computed } from "vue";

export type TimerPhase = "ready" | "running" | "paused" | "finished";
export type TimerMode = "work" | "break";
/** 应用模式：单次 / 计划 / 正向计时 */
export type AppMode = "single" | "plan" | "stopwatch";

const DEFAULT_WORK_MINUTES = 25;
const DEFAULT_BREAK_MINUTES = 5;
const TICK_INTERVAL_MS = 200;

export const useTimerStore = defineStore("timer", () => {
  // ===== State =====
  const phase = ref<TimerPhase>("ready");
  const mode = ref<TimerMode>("work");
  const appMode = ref<AppMode>("single");
  const remainingMs = ref(DEFAULT_WORK_MINUTES * 60 * 1000);
  const totalMs = ref(DEFAULT_WORK_MINUTES * 60 * 1000);
  /**
   * 工作/休息各自记住的时长（用户选中的预设或默认值）。
   *
   * 历史 bug：complete() 用 setModeKeepTime 切模式，把工作时长（如 25min）
   * 直接继承给休息；休息完成又把 5min 带回工作。这里按模式分开保存，
   * 切模式/完成时恢复到该模式自己的时长。
   */
  const workMs = ref(DEFAULT_WORK_MINUTES * 60 * 1000);
  const breakMs = ref(DEFAULT_BREAK_MINUTES * 60 * 1000);
  const todayCount = ref(0);
  const totalMinutes = ref(0);
  /** 最近一次完成的工作番茄钟时长（分钟），供外部监听 */
  const lastCompletedMinutes = ref(0);
  /** 完成事件自增信号，每次工作番茄钟完成 +1，供外部 watch */
  const completionId = ref(0);
  /** 任意计时项（工作/休息）自然完成 +1；供专注模式判断“本次承诺已兑现” */
  const sessionCompletionId = ref(0);
  /** 正向计时“结束（重置/切走）且已满 1 分钟”信号；供 App 写入统计 */
  const stopwatchDoneId = ref(0);
  /** 最近一次正向计时结束时折算的整分钟数（向下取整） */
  const lastStopwatchMinutes = ref(0);
  /**
   * 计划模式步骤信号：计划模式下任意一项（work/break）完成 +1。
   * 供 App.vue 监听以自动进入下一计划项（单次模式不递增）。
   */
  const planStepId = ref(0);

  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let lastTickTime = 0;

  // ===== Getters =====
  const progress = computed(() => {
    if (totalMs.value === 0) return 0;
    return 1 - remainingMs.value / totalMs.value;
  });

  const displayTime = computed(() => {
    const totalSeconds = Math.ceil(remainingMs.value / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  });

  // Bug 2: isRunning 仅在 running 时为 true，paused/ready/finished 均为 false
  const isRunning = computed(() => phase.value === "running");

  // ===== Actions =====

  // Bug 5: 不再加载 settings（由 App.vue 调用 Presets.load() 应用预设）
  function init() {
    // no-op：保留函数以维持 API 兼容
  }

  /** 取某个模式当前记住的时长（毫秒） */
  function durationFor(target: TimerMode): number {
    return target === "work" ? workMs.value : breakMs.value;
  }

  function setMode(newMode: TimerMode) {
    if (phase.value === "running") return;
    mode.value = newMode;
    totalMs.value = durationFor(newMode);
    remainingMs.value = totalMs.value;
    phase.value = "ready";
  }

  // Bug 4: 切换模式但保留当前 totalMs，避免 complete() 覆盖用户预设时长
  function setModeKeepTime(newMode: TimerMode) {
    mode.value = newMode;
    remainingMs.value = totalMs.value;
    phase.value = "ready";
  }

  /** 切换应用模式（单次/计划/正向） */
  function setAppMode(newAppMode: AppMode) {
    if (phase.value === "running") return;
    const prevAppMode = appMode.value;
    // 从正向计时切走：先把已累计的时长结算给统计（>=1 分钟才记）
    if (newAppMode !== "stopwatch") {
      finishStopwatchIfNeeded(prevAppMode);
    }
    appMode.value = newAppMode;
    phase.value = "ready";
    // 切到正向：归零；切回单次/计划：恢复当前模式记住的时长，避免继承上一段遗留值
    if (newAppMode === "stopwatch") {
      remainingMs.value = 0;
    } else {
      totalMs.value = durationFor(mode.value);
      remainingMs.value = totalMs.value;
    }
  }

  function start() {
    if (phase.value === "running") return;
    // Bug 3: phase="finished" 时 remainingMs=0，需重置为 totalMs 避免立即再次完成
    // 正向计时例外：从 00:00 继续累加，不能被重置成 25:00
    if (appMode.value !== "stopwatch" && remainingMs.value <= 0) {
      remainingMs.value = totalMs.value;
    }
    // Bug 2: 从 paused 恢复到 running
    phase.value = "running";
    lastTickTime = Date.now();
    tickTimer = setInterval(tick, TICK_INTERVAL_MS);
  }

  // Bug 2: 使用 "paused" 状态区分"从未开始"和"暂停中"
  function pause() {
    if (phase.value !== "running") return;
    phase.value = "paused";
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function toggle() {
    if (phase.value === "running") {
      pause();
    } else {
      start();
    }
  }

  function reset() {
    finishStopwatchIfNeeded(appMode.value);
    phase.value = "ready";
    // 正向计时重置回 00:00（而不是 25:00），否则之后从 25:00 起累计
    remainingMs.value = appMode.value === "stopwatch" ? 0 : totalMs.value;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  /**
   * 正向计时结束（重置或切走）时发出统计信号。
   * 只记录向下取整的整分钟；不足 1 分钟不记，与侧边栏说明“超过1分钟才会计入统计”一致。
   */
  function finishStopwatchIfNeeded(modeBefore: AppMode): void {
    if (modeBefore !== "stopwatch") return;
    const minutes = Math.floor(remainingMs.value / 60000);
    if (minutes >= 1) {
      lastStopwatchMinutes.value = minutes;
      stopwatchDoneId.value++;
    }
  }

  function tick() {
    const now = Date.now();
    const elapsed = now - lastTickTime;
    lastTickTime = now;

    // Bug 6: 正向计时（Stopwatch）模式累加而非递减，不触发 complete()
    if (appMode.value === "stopwatch") {
      remainingMs.value += elapsed;
      return;
    }

    remainingMs.value -= elapsed;

    if (remainingMs.value <= 0) {
      remainingMs.value = 0;
      complete();
    }
  }

  function complete() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    phase.value = "finished";
    sessionCompletionId.value++;

    // 计划模式下任意一项完成都推进步骤（供计划自动进入下一项）
    if (appMode.value === "plan") {
      planStepId.value++;
    }

    if (mode.value === "work") {
      const minutes = Math.round(totalMs.value / 60000);
      // Bug 1: 移除 todayCount/totalMinutes 累加，统计由 stats store 负责
      lastCompletedMinutes.value = minutes;
      completionId.value++;
      // 切到休息时使用休息自己的时长（默认/用户选中预设），不再继承工作时长
      setMode("break");
    } else {
      // 休息完成回到工作自己的时长
      setMode("work");
    }

    // Bug 8: 移除 saveStats 调用，统计持久化由 stats store 负责
  }

  /** 设置计时时长（分钟）并回到 ready（对应旧版 Timer.setTime；运行中忽略） */
  function setTime(minutes: number): void {
    if (phase.value === "running") return;
    totalMs.value = minutes * 60 * 1000;
    remainingMs.value = totalMs.value;
    phase.value = "ready";
  }

  /**
   * 选中某模式的预设时长（Presets 调用）：同时写入 per-mode 记忆，
   * 之后切模式/完成番茄钟都会恢复该值。
   */
  function setPresetTime(minutes: number): void {
    if (phase.value === "running") return;
    if (!Number.isFinite(minutes) || minutes <= 0) return;
    const ms = Math.round(minutes * 60 * 1000);
    if (mode.value === "work") workMs.value = ms;
    else breakMs.value = ms;
    totalMs.value = ms;
    remainingMs.value = ms;
    phase.value = "ready";
  }

  return {
    phase,
    mode,
    appMode,
    remainingMs,
    totalMs,
    workMs,
    breakMs,
    todayCount,
    totalMinutes,
    lastCompletedMinutes,
    completionId,
    sessionCompletionId,
    stopwatchDoneId,
    lastStopwatchMinutes,
    planStepId,
    progress,
    displayTime,
    isRunning,
    init,
    setMode,
    setModeKeepTime,
    setAppMode,
    setTime,
    setPresetTime,
    start,
    pause,
    toggle,
    reset,
  };
});

// HMR: 支持 Vite 热更新，避免 HMR 后丢失 Pinia 上下文
if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useTimerStore, import.meta.hot));
}
