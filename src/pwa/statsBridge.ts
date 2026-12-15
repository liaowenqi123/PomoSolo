/**
 * PWA 统计桥
 *
 * 对齐桌面端 src/App.vue 的统计信号语义（PWA 复用同一套 timer/stats store）：
 * - 工作番茄钟完成（completionId 自增）→ 写入统计；
 * - 正向计时结束（重置/切走且满 1 分钟，stopwatchDoneId 自增）→ 写入统计；
 * - 跨天/睡眠唤醒（installTodayWatcher + todayKey）→ 刷新"今天"并归零侧栏今日计数。
 *
 * 桌面 App.vue 同时负责菜园子连击/签到，PWA 已砍去菜园子，这里不涉及。
 * 抽取成独立模块便于 PWA 单元测试；桌面端不使用本模块。
 *
 * 部门：PWA部门 —— 2026-12 PWA 修复
 */
import { watch } from "vue";
import { installTodayWatcher, todayKey } from "@/utils/today";
import type { useTimerStore } from "@/stores/timer";
import type { useStatsStore } from "@/stores/stats";

type TimerStore = ReturnType<typeof useTimerStore>;
type StatsStore = ReturnType<typeof useStatsStore>;

/** 安装 PWA 端统计桥（返回清理函数） */
export function installPwaStatsBridge(
  timer: TimerStore,
  stats: StatsStore,
  getNote: () => string,
): () => void {
  // 完成事件 → 记录统计
  const stopCompletionWatch = watch(
    () => timer.completionId,
    async (id, prevId) => {
      if (id > prevId) {
        const minutes = timer.lastCompletedMinutes;
        await stats.recordSession(minutes, getNote());
        timer.todayCount = stats.todayCount;
        timer.totalMinutes = stats.totalMinutes;
      }
    },
  );

  // 正向计时结束（重置/切走且满 1 分钟）→ 写入统计
  const stopStopwatchWatch = watch(
    () => timer.stopwatchDoneId,
    async (id, prevId) => {
      if (id > prevId) {
        const minutes = timer.lastStopwatchMinutes;
        await stats.recordSession(minutes, getNote() || "正向计时");
        timer.todayCount = stats.todayCount;
        timer.totalMinutes = stats.totalMinutes;
      }
    },
  );

  // 跨天/睡眠唤醒：刷新"今天"键 → 统计今日计数归零、侧栏计数同步
  const stopTodayWatcher = installTodayWatcher();
  const stopTodayKeyWatch = watch(todayKey, async () => {
    await stats.syncToday();
    timer.todayCount = stats.todayCount;
    timer.totalMinutes = stats.totalMinutes;
  });

  return () => {
    stopCompletionWatch();
    stopStopwatchWatch();
    stopTodayWatcher();
    stopTodayKeyWatch();
  };
}
