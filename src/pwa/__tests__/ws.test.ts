/**
 * PWA WebSocket 重连/鉴权回归测试
 *
 * 复现：
 * - access token 过期/未登录时服务器以 1008 关闭 → 旧实现除 4001 外一律
 *   refreshAccessToken().finally(scheduleReconnect)，失败也无限重连（1→15s）；
 * - 未登录点「创建/加入」也会不断重连；
 * - 连接超时后旧 socket 仍挂着，后续重连可能双连接互踢。
 *
 * 运行：npx vitest run src/pwa/__tests__/ws.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const refreshDetailedMock = vi.fn();
vi.mock("../http", () => ({
  refreshAccessTokenDetailed: (...args: unknown[]) => refreshDetailedMock(...args),
  refreshAccessToken: async () => (await refreshDetailedMock()) === "ok",
}));

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: ((ev?: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: "" });
  }
  // ===== 测试驱动 =====
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }
  serverClose(code: number, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

const originalWebSocket = globalThis.WebSocket;
let emitted: Array<{ event: string; payload: unknown }> = [];

async function loadWs() {
  const ws = await import("../ws");
  const bus = await import("../eventBus");
  bus.on("ws-disconnected", (payload) => emitted.push({ event: "ws-disconnected", payload }));
  bus.on("pwa-auth-invalid", (payload) => emitted.push({ event: "pwa-auth-invalid", payload }));
  return ws;
}

/** 建立连接并模拟服务端 onopen（ensureConnected 在 onopen 后才 resolve） */
async function openConnection(
  ws: Awaited<ReturnType<typeof loadWs>>,
): Promise<FakeWebSocket> {
  const connecting = ws.ensureConnected();
  const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  socket.open();
  await connecting;
  return socket;
}

function setAuth(accessToken: string, refreshToken: string): void {
  localStorage.setItem(
    "pomo-pwa:auth",
    JSON.stringify({ accessToken, refreshToken, apiMode: "cloud" }),
  );
}

beforeEach(() => {
  localStorage.clear();
  emitted = [];
  FakeWebSocket.instances = [];
  refreshDetailedMock.mockReset();
  refreshDetailedMock.mockResolvedValue("none");
  vi.resetModules();
  vi.useFakeTimers();
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
});

afterEach(() => {
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWebSocket;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("PWA WS 鉴权/重连", () => {
  it("未登录（无 token）时 ensureConnected 直接报错，不建连、不重连", async () => {
    const ws = await loadWs();
    await expect(ws.ensureConnected()).rejects.toThrow("未登录");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("1008 鉴权被拒且 refresh 被拒 → 停止重连、通知登录态失效（不再无限重连）", async () => {
    setAuth("expired-access", "revoked-refresh");
    refreshDetailedMock.mockResolvedValue("invalid");
    const ws = await loadWs();

    const socket = await openConnection(ws);
    expect(FakeWebSocket.instances).toHaveLength(1);
    socket.serverClose(1008, "invalid token");
    await vi.advanceTimersByTimeAsync(30_000);

    expect(refreshDetailedMock).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(emitted).toContainEqual({
      event: "ws-disconnected",
      payload: { authFailed: true },
    });
    expect(emitted).toContainEqual({
      event: "pwa-auth-invalid",
      payload: { reason: "refresh-failed" },
    });
  });

  it("1008 且 refresh 成功 → 刷新后重连", async () => {
    setAuth("expired-access", "valid-refresh");
    refreshDetailedMock.mockResolvedValue("ok");
    const ws = await loadWs();

    const first = await openConnection(ws);
    first.serverClose(1008, "token expired");
    await vi.advanceTimersByTimeAsync(1000);

    expect(refreshDetailedMock).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    // 重连时带上了刷新后的 token（mock 未改 storage，这里只断言 URL 结构仍正确）
    expect(FakeWebSocket.instances[1].url).toContain("/ws?token=");
  });

  it("1008 且 refresh 网络失败（error）→ 停止自动重连，避免鉴权被拒时死循环", async () => {
    setAuth("expired-access", "valid-refresh");
    refreshDetailedMock.mockResolvedValue("error");
    const ws = await loadWs();

    const socket = await openConnection(ws);
    socket.serverClose(1008);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(emitted.some((e) => e.event === "pwa-auth-invalid")).toBe(false);
  });

  it("4001 被同账号顶号 → 不重连，并带 kicked 标记给自习室", async () => {
    setAuth("access", "refresh");
    refreshDetailedMock.mockResolvedValue("ok");
    const ws = await loadWs();

    const socket = await openConnection(ws);
    socket.serverClose(4001, "kicked");
    await vi.advanceTimersByTimeAsync(30_000);

    expect(refreshDetailedMock).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(emitted).toContainEqual({
      event: "ws-disconnected",
      payload: { kicked: true },
    });
  });

  it("1006 网络断开且 refresh 瞬时失败 → 保留登录态并退避重连", async () => {
    setAuth("access", "refresh");
    refreshDetailedMock.mockResolvedValue("error");
    const ws = await loadWs();

    const socket = await openConnection(ws);
    socket.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(emitted.some((e) => e.event === "pwa-auth-invalid")).toBe(false);
  });

  it("未登录状态下服务端关闭 → 不重连", async () => {
    // 只有 access token、没有 refresh token（如未登录/凭据被清）
    setAuth("some-access", "");
    refreshDetailedMock.mockResolvedValue("none");
    const ws = await loadWs();

    const socket = await openConnection(ws);
    socket.serverClose(1006);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("disconnect() 清掉待执行的重连定时器（登出后不再自动重连）", async () => {
    setAuth("access", "refresh");
    refreshDetailedMock.mockResolvedValue("ok");
    const ws = await loadWs();

    const socket = await openConnection(ws);
    socket.serverClose(1006);
    // onclose 里 refresh 异步完成后才会 scheduleReconnect
    await Promise.resolve();
    ws.disconnect();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("连接超时会关闭半开 socket，避免旧连接稍后上线造成的双连接/互踢", async () => {
    setAuth("access", "refresh");
    refreshDetailedMock.mockResolvedValue("none");
    const ws = await loadWs();

    const connecting = ws.ensureConnected(10_000);
    const rejected = expect(connecting).rejects.toThrow("超时");
    const socket = FakeWebSocket.instances[0];
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;

    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
  });
});
