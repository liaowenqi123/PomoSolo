/**
 * PWA 计时器状态文案回归测试（对齐桌面 src/App.vue statusText）
 *
 * 复现：PWA 暂停/正向计时时下方仍显示「准备开始专注工作」；
 * 单次休息准备态也错误显示为「准备开始专注工作」。
 *
 * 运行：npx vitest run src/pwa/__tests__/statusText.test.ts
 */
import { describe, it, expect } from "vitest";
import { resolveTimerStatus } from "../statusText";

describe("PWA 计时器状态文案", () => {
  it("running：单次工作/休息、计划当前项、正向计时", () => {
    expect(resolveTimerStatus("running", "single", "work")).toBe("专注中...");
    expect(resolveTimerStatus("running", "single", "break")).toBe("休息中...");
    expect(resolveTimerStatus("running", "plan", "work")).toBe("专注中...");
    expect(resolveTimerStatus("running", "plan", "break")).toBe("休息中...");
    expect(resolveTimerStatus("running", "stopwatch", "work")).toBe("正向计时中...");
  });

  it("paused：单次工作/休息、计划、正向计时", () => {
    expect(resolveTimerStatus("paused", "single", "work")).toBe("已暂停");
    expect(resolveTimerStatus("paused", "single", "break")).toBe("休息已暂停");
    expect(resolveTimerStatus("paused", "plan", "work")).toBe("计划已暂停");
    expect(resolveTimerStatus("paused", "plan", "break")).toBe("计划已暂停");
    expect(resolveTimerStatus("paused", "stopwatch", "work")).toBe("正向计时已暂停");
  });

  it("ready：计划/正向/单次准备态", () => {
    expect(resolveTimerStatus("ready", "plan", "work")).toBe("准备开始计划");
    expect(resolveTimerStatus("ready", "plan", "break")).toBe("准备开始计划");
    expect(resolveTimerStatus("ready", "stopwatch", "work")).toBe("准备开始正向计时");
    expect(resolveTimerStatus("ready", "single", "work")).toBe("准备开始专注工作");
    expect(resolveTimerStatus("ready", "single", "break")).toBe("准备开始休息");
  });

  it("finished 等非 running/paused 阶段按 ready 兜底，不再误报正在专注", () => {
    expect(resolveTimerStatus("finished", "single", "work")).toBe("准备开始专注工作");
    expect(resolveTimerStatus("finished", "stopwatch", "work")).toBe("准备开始正向计时");
  });
});
