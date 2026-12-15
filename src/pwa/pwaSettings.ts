/**
 * PWA 设置守卫
 *
 * PWA 砍去了统计/AI/菜园/图表/设备/种子分享等板块（见 src/pwa/README.md），
 * 但复用的桌面 SettingsPanel「恢复默认」写入的是桌面 DEFAULT_SETTINGS（这些开关为 true）；
 * 面板里对应开关又被 isPwa 隐藏 → 用户无法把它们关回去，HeaderButtons / MusicPlayer 会
 * 露出关不掉的死按钮（统计/AI/菜园/图表等），直到刷新页面才被 App 启动逻辑关掉。
 *
 * 这里定义 PWA 强制关闭的设置项，并用响应式守卫保证：
 * - 启动加载旧设置 / 恢复默认 / 任何写回把开关置 true → 立即收敛回 false（同步 flush，
 *   在下一帧渲染前完成，不会闪出死按钮）；
 * - 桌面端不加载本模块，行为完全不变。
 *
 * 部门：PWA部门 —— 2026-12 PWA 修复
 */
import { watch } from "vue";
import type { AppSettings, useSettingsStore } from "@/stores/settings";

export type SettingsStore = ReturnType<typeof useSettingsStore>;

/**
 * PWA 下必须恒为关闭的设置项（与 main.ts 首次启动预置的 PWA 默认设置一致）。
 * 只覆盖"被砍板块"的按钮/开关，保留主题、音乐按钮、自习室等仍在使用的设置。
 */
export const PWA_FORCED_OFF_SETTINGS: Partial<AppSettings> = {
  showGardenBtn: false,
  plantWheelMode: false,
  showStatsBtn: false,
  showAiBtn: false,
  showDeviceBtn: false,
  showChartsBtn: false,
  shareInstaller: false,
};

/**
 * 是否为 iOS/iPadOS：HTMLAudioElement.volume 在 iOS 上是只读的（设置无效），
 * 音量滑块/音量图标没有实际作用，PWA 下直接隐藏（避免"拖了没反应"）。
 * iPadOS 13+ 的 UA 伪装成 Macintosh，需结合触点数识别。
 */
export function isIosLikeDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const iOS = /iPad|iPhone|iPod/.test(ua);
  const iPadOS = /Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1;
  return iOS || iPadOS;
}

/** 当前设备下 PWA 必须恒为关闭的设置项（iOS 额外隐藏无效的音量按钮） */
export function getPwaForcedOffSettings(): Partial<AppSettings> {
  if (isIosLikeDevice()) {
    return { ...PWA_FORCED_OFF_SETTINGS, showVolumeBtn: false };
  }
  return { ...PWA_FORCED_OFF_SETTINGS };
}

/** 计算当前设置中与 PWA 强制关闭项不一致的部分（只返回需要改的键） */
export function forcedOffSettingsPatch(
  current: Partial<AppSettings> | null | undefined,
  forcedOff: Partial<AppSettings> = getPwaForcedOffSettings(),
): Partial<AppSettings> {
  const patch: Partial<AppSettings> = {};
  for (const key of Object.keys(forcedOff) as (keyof AppSettings)[]) {
    if (!current || current[key] !== forcedOff[key]) {
      (patch as Record<string, unknown>)[key] = forcedOff[key];
    }
  }
  return patch;
}

/**
 * 安装设置守卫：把被砍板块的开关恒定为关闭。
 * 返回清理函数（App 卸载时调用）。
 *
 * 说明：watch 用 sync flush，使 settings.reset() 赋默认值后在同一调用栈内就被收敛——
 * 因此 reset 自身随后的 save() 写回的已经是"PWA 默认设置"，不会发生先写 true 再写 false 的竞态。
 */
export function installPwaSettingsGuard(settings: SettingsStore): () => void {
  return watch(
    () => [settings.loaded, settings.settings] as const,
    ([loaded, current]) => {
      if (!loaded) return;
      const patch = forcedOffSettingsPatch(current);
      if (Object.keys(patch).length > 0) {
        void settings.updateAll(patch);
      }
    },
    { deep: true, flush: "sync", immediate: true },
  );
}
