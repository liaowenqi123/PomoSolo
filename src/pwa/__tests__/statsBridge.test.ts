/**
 * PWA 统计桥回归测试
 *
 * 复现：PWA 正向计时（appMode=stopwatch）2 分钟后重置/切走 → 桌面端会由
 * stopwatchDoneId 监听写入统计；PWA 原来只监听 completionId，导致界面提示
 * "超过1分钟计入统计"但侧栏/历史无记录。另：PWA 未安装 installTodayWatcher，
 * 跨零点/睡眠唤醒后侧栏今日计数不自增归零。
 *
 * 运行：npx vitest run src/pwa/__tests__/statsBridge.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { nextTick } from "vue";
import { flushPromises } from "@vue/test-utils";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { useTimerStore } from "@/stores/timer";
import { useStatsStore } from "@/stores/stats";
import { refreshToday } from "@/utils/today";
import { installPwaStatsBridge } from "../statsBridge";

let memoryData: Record<string, unknown> = {};

beforeEach(() => {
  localStorage.clear();
  memoryData = {};
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "read_data") return memoryData;
    if (cmd === "write_data") {
      memoryData = (args?.data ?? {}) as Record<string, unknown>;
      return undefined;
    }
    return undefined;
  });
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("PWA 统计桥", () => {
  it("正向计时满 2 分钟重置 → stopwatchDoneId 触发统计写入并同步侧栏", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 10, 0, 0));
    refreshToday();

    const timer = useTimerStore();
    const stats = useStatsStore();
    await stats.load();
    timer.todayCount = stats.todayCount;
    timer.totalMinutes = stats.totalMinutes;

    const stop = installPwaStatsBridge(timer, stats, () => "");
    try {
      // 不足 1 分钟重置不应计入统计
      timer.setAppMode("stopwatch");
      timer.start();
      await vi.advanceTimersByTimeAsync(30_000);
      timer.reset();
      await nextTick();
      await flushPromises();
      expect(timer.stopwatchDoneId).toBe(0);
      expect(stats.todayCount).toBe(0);

      // 再正向计时 2 分钟 → 重置
      timer.start();
      await vi.advanceTimersByTimeAsync(120_000);
      timer.reset();
      await nextTick();
      await flushPromises();

      expect(timer.stopwatchDoneId).toBe(1);
      expect(timer.lastStopwatchMinutes).toBe(2);
      expect(stats.todayCount).toBe(1);
      expect(stats.totalMinutes).toBe(2);
      // 侧栏计数同步
      expect(timer.todayCount).toBe(1);
      expect(timer.totalMinutes).toBe(2);
      // 历史记录带默认备注
      expect(stats.history).toHaveLength(1);
      expect(stats.history[0]).toMatchObject({ minutes: 2, note: "正向计时" });
      // 已持久化到 data
      expect(memoryData.totalMinutes).toBe(2);
    } finally {
      stop();
    }
  });

  it("正向计时切换到其它模式（setAppMode）也会结算统计", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 10, 0, 0));
    refreshToday();

    const timer = useTimerStore();
    const stats = useStatsStore();
    await stats.load();
    const stop = installPwaStatsBridge(timer, stats, () => "写报告");
    try {
      timer.setAppMode("stopwatch");
      timer.start();
      await vi.advanceTimersByTimeAsync(180_000); // 3 分钟
      timer.pause();
      timer.setAppMode("single");
      await nextTick();
      await flushPromises();

      expect(timer.stopwatchDoneId).toBe(1);
      expect(stats.todayCount).toBe(1);
      expect(stats.totalMinutes).toBe(3);
      expect(stats.history[0]).toMatchObject({ minutes: 3, note: "写报告" });
    } finally {
      stop();
    }
  });

  it("跨零点自动刷新今日计数（installTodayWatcher），无需等下次完成/刷新页面", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 23, 59, 50));
    refreshToday();

    const today = new Date(2026, 11, 15).toDateString();
    const tomorrow = new Date(2026, 11, 16).toDateString();
    memoryData = {
      date: today,
      todayCount: 3,
      totalMinutes: 90,
      statisticsHistory: [
        { date: today, timestamp: new Date(2026, 11, 15, 20, 0, 0).toISOString(), minutes: 25 },
      ],
    };

    const timer = useTimerStore();
    const stats = useStatsStore();
    await stats.load();
    timer.todayCount = stats.todayCount;
    timer.totalMinutes = stats.totalMinutes;
    expect(timer.todayCount).toBe(3);

    const stop = installPwaStatsBridge(timer, stats, () => "");
    try {
      // 跨过本地零点（installTodayWatcher 的零点定时器触发 todayKey 更新）
      await vi.advanceTimersByTimeAsync(11_000);
      await nextTick();
      await flushPromises();

      expect(stats.stats.date).toBe(tomorrow);
      expect(stats.todayCount).toBe(0);
      expect(timer.todayCount).toBe(0);
      // 累计时长不清零
      expect(timer.totalMinutes).toBe(90);
      // 跨天归零已持久化
      expect(memoryData.todayCount).toBe(0);
    } finally {
      stop();
    }
  });

  it("工作番茄钟完成（completionId）仍正常写入统计", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 10, 0, 0));
    refreshToday();

    const timer = useTimerStore();
    const stats = useStatsStore();
    await stats.load();
    const stop = installPwaStatsBridge(timer, stats, () => "任务A");
    try {
      timer.setAppMode("single");
      timer.setTime(25);
      timer.start();
      await vi.advanceTimersByTimeAsync(25 * 60 * 1000 + 500);
      await nextTick();
      await flushPromises();

      expect(timer.completionId).toBe(1);
      expect(stats.todayCount).toBe(1);
      expect(stats.totalMinutes).toBe(25);
      expect(timer.todayCount).toBe(1);
      expect(stats.history[0]).toMatchObject({ minutes: 25, note: "任务A" });
    } finally {
      stop();
    }
  });
});
