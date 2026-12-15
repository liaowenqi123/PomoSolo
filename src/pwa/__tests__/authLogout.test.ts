/**
 * PWA 登出时断开 WS 回归测试
 *
 * 复现：README 声称"登出调用 ws.disconnect()"，但 cmdCloudLogout 只清 token，
 * 旧 WS 连接/重连定时器仍在 → 登出后继续重连/收推送。
 *
 * 运行：npx vitest run src/pwa/__tests__/authLogout.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const disconnectMock = vi.fn();
vi.mock("../ws", () => ({
  disconnect: (...args: unknown[]) => disconnectMock(...args),
  send: vi.fn(),
  ensureConnected: vi.fn(),
  isConnected: vi.fn(() => false),
}));

import { cmdCloudLogout } from "../tauri/commands/auth";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  localStorage.clear();
  disconnectMock.mockReset();
  localStorage.setItem(
    "pomo-pwa:auth",
    JSON.stringify({ accessToken: "access", refreshToken: "refresh", apiMode: "cloud" }),
  );
  globalThis.fetch = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("PWA 登出", () => {
  it("cmdCloudLogout 会断开 WS 并清除本地登录态", async () => {
    await cmdCloudLogout();
    expect(disconnectMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("pomo-pwa:auth")).toBeNull();
  });

  it("即使服务端登出请求失败，也会断开 WS 并清除本地登录态", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    await cmdCloudLogout();
    expect(disconnectMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("pomo-pwa:auth")).toBeNull();
  });
});
