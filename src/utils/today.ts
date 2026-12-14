/**
 * 本地“今天”的响应式日期键。
 *
 * 背景：统计/签到里直接 `new Date()` 的 computed 不会在跨过 00:00 后自动失效，
 * 应用常驻或睡眠唤醒后，“今日完成 / 今日专注 / 签到按钮 / 星期奖励”会停留在昨天，
 * 直到下一次数据变更或重开窗口。
 *
 * 这里用本地日期（与 Rust 端 today_date_string 的本地时区口径一致）维护一个
 * 响应式 `todayKey`，在零点定时器、窗口重新获得焦点、页面恢复可见时刷新。
 */
import { ref } from "vue";

/** 本地日期键，形如 `Wed Jul 30 2026`（与 toDateString() 一致） */
export const todayKey = ref(new Date().toDateString());

/** 立即按当前系统时间刷新日期键（跨天时触发依赖方更新） */
export function refreshToday(): void {
  const key = new Date().toDateString();
  if (key !== todayKey.value) {
    todayKey.value = key;
  }
}

/** 距离下一个本地零点还有多少毫秒（至少 1s，避免时钟回拨时忙等） */
export function msUntilNextMidnight(now = new Date()): number {
  const next = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    0,
    0,
  );
  return Math.max(1000, next.getTime() - now.getTime() + 50);
}

/**
 * 安装跨天监听（零点定时 + focus/visibility 兜底）。
 * 返回清理函数；组件卸载或窗口销毁时调用。
 */
export function installTodayWatcher(): () => void {
  refreshToday();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      refreshToday();
      schedule();
    }, msUntilNextMidnight());
  };
  schedule();

  const onFocus = (): void => refreshToday();
  const onVisibility = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      refreshToday();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
  }

  return () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    }
  };
}

/** 本地日期 YYYY-MM-DD（用于与后端 signIn.lastDate 对齐） */
export function localDateString(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
