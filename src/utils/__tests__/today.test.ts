import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  todayKey,
  refreshToday,
  msUntilNextMidnight,
  installTodayWatcher,
  localDateString,
} from "../today";

describe("utils/today（跨天响应式日期）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("msUntilNextMidnight 应计算到下一个本地零点的等待时间", () => {
    const now = new Date(2026, 11, 15, 23, 59, 50, 0);
    // 10s 到零点 + 50ms 余量
    expect(msUntilNextMidnight(now)).toBe(10_050);
    const noon = new Date(2026, 11, 15, 12, 0, 0, 0);
    expect(msUntilNextMidnight(noon)).toBe(12 * 60 * 60 * 1000 + 50);
    // 时钟回拨/临界：至少 1s，避免忙等
    expect(msUntilNextMidnight(new Date(2026, 11, 15, 23, 59, 59, 999))).toBeGreaterThanOrEqual(1000);
  });

  it("localDateString 应输出本地 YYYY-MM-DD", () => {
    expect(localDateString(new Date(2026, 0, 2, 3, 4, 5))).toBe("2026-01-02");
    expect(localDateString(new Date(2026, 11, 15, 23, 59, 59))).toBe("2026-12-15");
  });

  it("跨过本地零点后 todayKey 应自动切换，并通知 watch", async () => {
    vi.setSystemTime(new Date(2026, 11, 15, 23, 59, 50, 0));
    refreshToday();
    const oldKey = todayKey.value;
    expect(oldKey).toBe(new Date(2026, 11, 15).toDateString());

    const stop = installTodayWatcher();
    try {
      await vi.advanceTimersByTimeAsync(11_000);
      expect(todayKey.value).toBe(new Date(2026, 11, 16).toDateString());
      expect(todayKey.value).not.toBe(oldKey);
    } finally {
      stop();
    }
  });

  it("窗口重新获得焦点时应立即刷新日期（睡眠唤醒/定时器漂移兜底）", () => {
    vi.setSystemTime(new Date(2026, 11, 15, 23, 59, 0, 0));
    refreshToday();
    const stop = installTodayWatcher();
    try {
      // 模拟系统睡眠：时间直接跳到第二天，零点定时器尚未触发
      vi.setSystemTime(new Date(2026, 11, 16, 8, 0, 0, 0));
      window.dispatchEvent(new Event("focus"));
      expect(todayKey.value).toBe(new Date(2026, 11, 16).toDateString());
    } finally {
      stop();
    }
  });

  it("清理函数应移除监听，焦点事件不再触发刷新", () => {
    vi.setSystemTime(new Date(2026, 11, 15, 23, 59, 0, 0));
    refreshToday();
    const stop = installTodayWatcher();
    stop();
    vi.setSystemTime(new Date(2026, 11, 16, 8, 0, 0, 0));
    window.dispatchEvent(new Event("focus"));
    // 监听已移除，todayKey 仍停留在昨天（直到下一次刷新）
    expect(todayKey.value).toBe(new Date(2026, 11, 15).toDateString());
    refreshToday();
    expect(todayKey.value).toBe(new Date(2026, 11, 16).toDateString());
  });
});
