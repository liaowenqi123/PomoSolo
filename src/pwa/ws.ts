/**
 * PWA WebSocket 客户端
 *
 * 对接自建服务器 WS 协议（server-planning/EXTERNAL-INTERFACES.md §3-§6）：
 * - 连接：ws(s)://<host>/ws?token=<access_token>
 * - 请求-响应：消息带 id → 服务器回同名 id（room:create / room:join / ping / p2p:online / p2p:seed_list）
 * - 纯广播：不带 id（fire-and-forget）
 * - 心跳：每 10s 发 ping → 服务器回 pong
 *
 * 关键：把服务器每一条推送原样 emit 到应用内事件总线 "ws-event"（与桌面端 Rust
 * modules/ws.rs 转发行为一致），复用的 StudyRoom.vue / music store 就能零改动消费；
 * 断线时 emit "ws-disconnected" 触发复用的自动重连逻辑。
 *
 * 重连策略（2026-12 修复）：
 * - 4001（同账号异地登录被踢）：不自动重连（避免双端互踢死循环）；
 * - 1008（鉴权被拒，如 access token 过期/无效）：先尝试刷新 token，成功才重连；
 *   未登录/refresh 被拒/刷新失败都停止自动重连（旧实现任何非 4001 关闭都无限重连）；
 * - 其它关闭（1006 网络断等）：刷新 token 后按退避重连；但未登录或 refresh 被拒时停止；
 * - 未登录（无 access/refresh token）时 ensureConnected 直接报错，不建立连接、不重连；
 * - 连接超时会关闭半开 socket，避免旧连接稍后上线与新连接互踢。
 *
 * 部门：PWA部门 —— 2026-08 PWA 第一版
 */

import { API_ORIGIN } from "./config";
import { getAccessToken, loadAuth } from "./storage";
import { emit as busEmit } from "./eventBus";
import { refreshAccessTokenDetailed } from "./http";

interface Pending {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let ws: WebSocket | null = null;
let manualClosed = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let attempt = 0;
let idCounter = 1;
const pending = new Map<number, Pending>();
/** 进行中 connect() 的失败回调（disconnect 时立即结算，避免调用方挂到超时） */
let connectingReject: ((e: Error) => void) | null = null;

const HEARTBEAT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 8_000;

/**
 * 构建 WS 地址：协议跟随安全上下文
 *
 * ⚠️ 与桌面端同款 bug 的修复（主部门 v4.7.12 修 Rust 侧，此处修浏览器侧）：
 * 服务器迁移到 https://api.pomogrow.top 后 WS 必须走 wss://。
 * 浏览器安全策略：HTTPS 页面**禁止**发起 ws://（报 "Failed to construct 'WebSocket':
 * An insecure WebSocket connection may not be initiated from a page loaded over HTTPS"）。
 * 因此只要"页面是 HTTPS"或"API_ORIGIN 是 https"就必须用 wss。
 */
function buildUrl(): string {
  const token = getAccessToken();
  const origin = API_ORIGIN;
  const pageIsHttps = typeof window !== "undefined" && window.location.protocol === "https:";
  const secure = pageIsHttps || origin.startsWith("https");
  const proto = secure ? "wss" : "ws";
  const host = origin ? origin.replace(/^https?:\/\//, "") : window.location.host;
  return `${proto}://${host}/ws?token=${encodeURIComponent(token || "")}`;
}

function clearTimers(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function settleAll(err: Error): void {
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  pending.clear();
}

/** 当前是否已连接 */
export function isConnected(): boolean {
  return ws !== null && ws.readyState === WebSocket.OPEN;
}

/**
 * 手动断开（登出/未登录时调用，不再自动重连）。
 * 会清掉重连/心跳定时器、关闭连接、结算挂起请求与进行中的 connect()。
 */
export function disconnect(): void {
  manualClosed = true;
  clearTimers();
  attempt = 0;
  const socket = ws;
  ws = null;
  if (socket) {
    try {
      socket.close();
    } catch {
      /* 忽略 */
    }
  }
  settleAll(new Error("WebSocket 已手动断开"));
  const reject = connectingReject;
  connectingReject = null;
  reject?.(new Error("WebSocket 已手动断开"));
}

/** 进行中的连接尝试（串行化：避免并发 ensureConnected 建出多条连接，
 *  触发服务器"单连接语义"互踢 → 自踢重连死循环） */
let connectingPromise: Promise<void> | null = null;

/** 确保已连接（自动重连场景可反复调用，幂等且串行） */
export async function ensureConnected(timeoutMs = 10_000): Promise<void> {
  if (isConnected()) return;
  if (connectingPromise) return connectingPromise;
  connectingPromise = connect(timeoutMs).finally(() => {
    connectingPromise = null;
  });
  return connectingPromise;
}

/**
 * 实际建立连接（单次尝试）。
 * 未登录（无 access/refresh token）直接失败，不创建 socket、不触发自动重连。
 */
async function connect(timeoutMs: number): Promise<void> {
  const auth = loadAuth();
  if (!auth.accessToken && !auth.refreshToken) {
    throw new Error("未登录，无法建立 WebSocket 连接");
  }
  manualClosed = false;
  // access token 缺失但 refresh token 仍在（如刚过期）：先刷新再建连
  if (!auth.accessToken) {
    const result = await refreshAccessTokenDetailed();
    if (manualClosed) throw new Error("WebSocket 已手动断开");
    if (result === "invalid" || result === "none") {
      busEmit("pwa-auth-invalid", { reason: "refresh-failed" });
      throw new Error("登录已失效，请重新登录");
    }
    if (result !== "ok") throw new Error("登录状态刷新失败，请稍后重试");
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let socket: WebSocket;
    const timer = setTimeout(() => {
      // 超时：关闭半开连接并摘除引用，避免它稍后打开与新连接并存（服务器单连接 → 互踢）
      if (!settled) {
        settled = true;
        reject(new Error("WebSocket 连接超时"));
      }
      if (ws === socket) ws = null;
      try {
        socket?.close();
      } catch {
        /* 忽略 */
      }
    }, timeoutMs);
    const finishReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const rejectConnect = (err: Error): void => {
      clearTimeout(timer);
      finishReject(err);
    };
    const url = buildUrl();
    try {
      socket = new WebSocket(url);
    } catch (e) {
      clearTimeout(timer);
      finishReject(e as Error);
      return;
    }
    ws = socket;
    connectingReject = rejectConnect;

    socket.onopen = () => {
      clearTimeout(timer);
      settled = true;
      if (connectingReject === rejectConnect) connectingReject = null;
      attempt = 0;
      startHeartbeat();
      resolve();
    };
    socket.onerror = () => {
      // onclose 会随后触发并统一处理
    };
    socket.onclose = (ev) => {
      clearTimeout(timer);
      if (ws === socket) ws = null;
      if (connectingReject === rejectConnect) connectingReject = null;
      const wasManual = manualClosed;
      settleAll(new Error("WebSocket 连接断开"));
      console.warn("[PWA] WS 关闭 code:", ev.code, "reason:", ev.reason || "");
      // 关闭码 4001 = 服务器"同一账号异地登录被踢"（与服务器约定的专用码）；
      // 1008 = 服务器鉴权失败（access token 过期/无效等策略拒绝）。
      const kicked = ev.code === 4001;
      const authClose = ev.code === 1008;
      if (!wasManual) {
        if (kicked) busEmit("ws-disconnected", { kicked: true });
        else if (authClose) busEmit("ws-disconnected", { authFailed: true });
        else busEmit("ws-disconnected", {});
      }
      finishReject(new Error("WebSocket 连接关闭"));
      // 手动断开/被踢：不重连
      if (wasManual || kicked) return;

      // 重连前先刷新 access token：access token 15 分钟过期后重连会鉴权失败被服务器关闭
      void (async () => {
        const result = await refreshAccessTokenDetailed();
        if (manualClosed) return;
        if (authClose) {
          // 服务器明确 1008（鉴权被拒）：只有刷新成功才重连；
          // 未登录 / refresh 被拒 / 刷新失败都停止自动重连，避免 1→15s 无限重连。
          if (result === "ok") {
            scheduleReconnect();
            return;
          }
          if (result === "invalid") busEmit("pwa-auth-invalid", { reason: "refresh-failed" });
          return;
        }
        if (result === "none") return; // 未登录：没有重连必要
        if (result === "invalid") {
          // refresh token 已被服务器拒绝（http.ts 已清本地凭据）→ 停止重连并通知 UI 退出登录态
          busEmit("pwa-auth-invalid", { reason: "refresh-failed" });
          return;
        }
        // ok，或 error（网络/5xx 瞬时失败）：保留登录态，退避后重连
        scheduleReconnect();
      })();
    };
    socket.onmessage = (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data as string) as Record<string, unknown>;
      } catch {
        return;
      }
      // 诊断埋点：DJ 身份事件（P2P 直传依赖 djUserId，若收不到 dj_changed 则传歌必走服务器中转）
      if (msg.type === "music:dj_changed") {
        console.log("[PWA] 收到 dj_changed:", JSON.stringify(msg));
      }
      // 请求-响应：带 id 且本地有等待者 → 结算
      const msgId = typeof msg.id === "number" ? msg.id : undefined;
      if (msgId !== undefined && pending.has(msgId)) {
        const p = pending.get(msgId)!;
        pending.delete(msgId);
        clearTimeout(p.timer);
        if (msg.type === "error") {
          p.reject(new Error(String(msg.error ?? "服务器错误")));
        } else {
          p.resolve(msg);
        }
      }
      // 一律转发到总线（复用的组件按 type 消费）
      busEmit("ws-event", msg);
    };
  });
}

function scheduleReconnect(): void {
  if (manualClosed) return;
  if (reconnectTimer) return;
  const delay = Math.min(15_000, 1_000 * 2 ** attempt);
  attempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void ensureConnected().catch(() => {
      /* 失败由 onclose 再次调度 */
    });
  }, delay);
}

function startHeartbeat(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    if (isConnected()) {
      send("ping", {}, { withId: false }).catch(() => {});
    }
  }, HEARTBEAT_MS);
}

/**
 * 发送 WS 消息。
 * - withId=true（默认）：返回 Promise<响应消息>（服务器回同名 id），用于 room:create/join/ping 等
 * - withId=false：fire-and-forget，返回 Promise<void>
 */
export async function send(
  type: string,
  payload: Record<string, unknown> = {},
  opts: { withId?: boolean; timeoutMs?: number } = {},
): Promise<Record<string, unknown> | undefined> {
  const { withId = true, timeoutMs = REQUEST_TIMEOUT_MS } = opts;
  await ensureConnected();
  if (!isConnected()) throw new Error("WebSocket 未连接");

  if (!withId) {
    ws!.send(JSON.stringify({ type, ...payload }));
    return undefined;
  }

  const id = idCounter++;
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`请求超时: ${type}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      ws!.send(JSON.stringify({ type, ...payload, id }));
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e as Error);
    }
  });
}
