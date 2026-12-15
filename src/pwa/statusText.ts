/**
 * 计时器下方状态文案（PWA 端）
 *
 * 与桌面端 src/App.vue 的 statusText 保持一致：区分单次/计划/正向与 running/paused/ready。
 * 此前 PWA 模板只按 running/plan 分支，暂停态与正向态都回落成「准备开始专注工作」，
 * 看不出已暂停/正在正向计时。
 *
 * 部门：PWA部门 —— 2026-12 PWA 修复
 */
import type { AppMode, TimerMode, TimerPhase } from "@/stores/timer";

export function resolveTimerStatus(
  phase: TimerPhase,
  appMode: AppMode,
  mode: TimerMode,
): string {
  if (phase === "running") {
    if (appMode === "stopwatch") return "正向计时中...";
    return mode === "work" ? "专注中..." : "休息中...";
  }
  if (phase === "paused") {
    if (appMode === "stopwatch") return "正向计时已暂停";
    if (appMode === "plan") return "计划已暂停";
    return mode === "work" ? "已暂停" : "休息已暂停";
  }
  if (appMode === "plan") return "准备开始计划";
  if (appMode === "stopwatch") return "准备开始正向计时";
  return mode === "work" ? "准备开始专注工作" : "准备开始休息";
}
