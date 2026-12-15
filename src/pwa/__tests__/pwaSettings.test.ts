/**
 * PWA 设置守卫回归测试
 *
 * 复现：设置 → 恢复默认（SettingsPanel onReset → settings.reset()）写入桌面 DEFAULT_SETTINGS，
 * 被砍板块（统计/AI/菜园/图表）开关变 true，PWA 面板里又隐藏了这些开关 →
 * HeaderButtons / MusicPlayer 露出关不掉的死按钮，直到刷新才消失。
 * 修复：PWA 设置守卫在 reset/加载后同步收敛为关闭。
 *
 * 运行：npx vitest run src/pwa/__tests__/pwaSettings.test.ts
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { useSettingsStore } from "@/stores/settings";
import HeaderButtons from "@/components/HeaderButtons.vue";
import {
  PWA_FORCED_OFF_SETTINGS,
  forcedOffSettingsPatch,
  getPwaForcedOffSettings,
  isIosLikeDevice,
  installPwaSettingsGuard,
} from "../pwaSettings";

let savedSettings: Record<string, unknown> = {};

beforeEach(() => {
  localStorage.clear();
  savedSettings = {};
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "read_settings") return savedSettings;
    if (cmd === "write_settings") {
      savedSettings = (args?.settings ?? {}) as Record<string, unknown>;
      return undefined;
    }
    return undefined;
  });
  setActivePinia(createPinia());
});

describe("PWA 设置守卫", () => {
  it("forcedOffSettingsPatch 只返回与 PWA 强制关闭项不一致的键", () => {
    expect(
      forcedOffSettingsPatch({
        showStatsBtn: true,
        showAiBtn: true,
        showGardenBtn: true,
      }),
    ).toEqual({
      showGardenBtn: false,
      plantWheelMode: false,
      showStatsBtn: false,
      showAiBtn: false,
      showDeviceBtn: false,
      showChartsBtn: false,
      shareInstaller: false,
    });
    expect(
      forcedOffSettingsPatch({
        ...PWA_FORCED_OFF_SETTINGS,
      }),
    ).toEqual({});
  });

  it("加载旧设置后收敛为 PWA 默认；恢复默认后不露出统计/AI/菜园/图表死按钮", async () => {
    // 旧版本/桌面默认：被砍板块全 true（mergeSettings 的 DEFAULT_SETTINGS 也为 true）
    savedSettings = {
      theme: "dark",
      showGardenBtn: true,
      plantWheelMode: true,
      showStatsBtn: true,
      showAiBtn: true,
      showDeviceBtn: true,
      showChartsBtn: true,
      shareInstaller: true,
      showStudyRoomBtn: true,
    };

    const pinia = createPinia();
    setActivePinia(pinia);
    const settings = useSettingsStore();
    const stop = installPwaSettingsGuard(settings);
    try {
      await settings.load();
      await flushPromises();

      // 被砍板块开关全部关闭；仍在使用的设置不被误改
      for (const [key, value] of Object.entries(PWA_FORCED_OFF_SETTINGS)) {
        expect(settings.settings[key as keyof typeof settings.settings]).toBe(value);
      }
      expect(settings.settings.theme).toBe("dark");
      expect(settings.settings.showStudyRoomBtn).toBe(true);

      // 设置 → 恢复默认（SettingsPanel.onReset 调 settings.reset()）
      await settings.reset();
      await flushPromises();

      for (const [key, value] of Object.entries(PWA_FORCED_OFF_SETTINGS)) {
        expect(settings.settings[key as keyof typeof settings.settings]).toBe(value);
      }
      // 写盘/本地存储也已是 PWA 默认，刷新后不会重新变 true
      for (const [key, value] of Object.entries(PWA_FORCED_OFF_SETTINGS)) {
        expect(savedSettings[key]).toBe(value);
      }

      // HeaderButtons 不渲染被砍板块按钮（统计/AI/菜园/图表），自习室仍可用
      const wrapper = mount(HeaderButtons, { global: { plugins: [pinia] } });
      const titles = wrapper.findAll("button").map((b) => b.attributes("title"));
      expect(titles).not.toContain("数据统计");
      expect(titles).not.toContain("AI规划助手");
      expect(titles).not.toContain("菜园子");
      expect(titles).not.toContain("图表");
      expect(titles).toContain("自习室");
      // MusicPlayer 的 📊 按钮同样受 showChartsBtn 控制（v-if）
      expect(settings.settings.showChartsBtn).toBe(false);
    } finally {
      stop();
    }
  });

  it("守卫安装时若设置已加载且含 true，会立即收敛", async () => {
    const settings = useSettingsStore();
    await settings.load();
    afterLoadSetTrue(settings);
    const stop = installPwaSettingsGuard(settings);
    try {
      await flushPromises();
      expect(settings.settings.showStatsBtn).toBe(false);
      expect(settings.settings.showAiBtn).toBe(false);
      expect(settings.settings.showGardenBtn).toBe(false);
      expect(settings.settings.showChartsBtn).toBe(false);
    } finally {
      stop();
    }
  });

  it("iOS/iPadOS 下额外隐藏无效的音量按钮（showVolumeBtn）", async () => {
    const uaDesc = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    const touchDesc = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints");
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      configurable: true,
    });
    Object.defineProperty(navigator, "maxTouchPoints", {
      value: 5,
      configurable: true,
    });
    try {
      expect(isIosLikeDevice()).toBe(true);
      expect(getPwaForcedOffSettings().showVolumeBtn).toBe(false);
      expect(forcedOffSettingsPatch({ showVolumeBtn: true })).toMatchObject({
        showVolumeBtn: false,
      });

      const settings = useSettingsStore();
      await settings.load();
      // 用户旧设置/默认值为 true，守卫应收敛为 false（隐藏音量滑块）
      expect(settings.settings.showVolumeBtn).toBe(true);
      const stop = installPwaSettingsGuard(settings);
      try {
        await flushPromises();
        expect(settings.settings.showVolumeBtn).toBe(false);
      } finally {
        stop();
      }
    } finally {
      if (uaDesc) Object.defineProperty(navigator, "userAgent", uaDesc);
      else delete (navigator as unknown as { userAgent?: unknown }).userAgent;
      if (touchDesc) Object.defineProperty(navigator, "maxTouchPoints", touchDesc);
      else delete (navigator as unknown as { maxTouchPoints?: unknown }).maxTouchPoints;
    }
  });
});

/** 直接写入被砍板块为 true（模拟云端/旧数据绕过 update） */
function afterLoadSetTrue(settings: ReturnType<typeof useSettingsStore>): void {
  settings.settings.showStatsBtn = true;
  settings.settings.showAiBtn = true;
  settings.settings.showGardenBtn = true;
  settings.settings.showChartsBtn = true;
}
