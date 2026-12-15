//! WebSocket 客户端（自建服务器实时通道）
//!
//! 对接 server-planning/API-implementation.md 的 WebSocket 协议：
//! - 连接: `wss://SERVER/ws?token=<access_token>`（SERVER_URL 为 https 时自动用 wss）
//! - 请求-响应模式：发送带 `id` 的消息，服务端回复同名 `id`
//! - 事件模式：服务端推送 room:xxx / music:xxx / pong 等事件 → emit 到前端
//!
//! 注意：服务器迁移到域名 https://api.pomogrow.top 后（v4.7.11），WS 走同源
//! wss://api.pomogrow.top/ws（443 端口）。`ws_url()` 按 SERVER_URL 的 http/https
//! 前缀自动生成 ws:// / wss://。
//! ⚠️ 必须启用 tokio-tungstenite 的 TLS 特性（Cargo.toml features=["native-tls"]）：
//! 否则 wss 连接直接失败 `URL error: TLS support not compiled in`
//! （v4.7.11 域名迁移后创建自习室报 "WebSocket 连接失败: URL error: TLS support not compiled in"
//! 的根因，v4.7.12 修复）。
//!
//! # 并发模型（v4.8.x 修复并发建连/踢房/重连风暴）
//!
//! 服务端是**单连接策略**：同一账号新建 WS 会踢掉旧连接并把旧连接从房间移除。
//! 旧实现里 5s 心跳、15s 刷新、自动重连可能同时触发 `ensure_connected`，
//! 各自 `connect_async` 建连，结果互相踢下线；旧 reader 退出时还无条件清
//! `connected`/`write` 并 emit `ws-disconnected`，会把刚建好的新连接清掉。
//!
//! 现在分三层保证：
//! 1. **建连 single-flight**（`ConnectControl` / `single_flight_connect`）：
//!    同一时刻只允许一次建连尝试，并发调用共享这次尝试的结果；尝试在锁外执行
//!    （绝不在持锁期间 await `connect_async`）；失败后 `in_flight` 被清空，
//!    后续调用可重新尝试；leader 被取消（future 被 drop）时等待者能接管重试。
//! 2. **连接代际**（`Generation`）：每次成功建连分配单调递增的代际号，写半部与
//!    代际放在同一把 `conn` 锁内。旧连接的 reader/keepalive 退出或清理前必须校验
//!    自己仍是当前代际；`release_current_connection` 在同一临界区内“校验 + 释放”，
//!    旧代际返回 false，绝不会清掉新连接的 `write`/`connected`，也不会重复发
//!    `ws-disconnected`。
//! 3. **pending 按代际清理**（`PendingEntry.generation`）：连接断开时只让属于该代际
//!    的请求失败，新连接上刚登记的请求不受影响；发送失败 / 15s 超时 / 通道关闭
//!    仍按原逻辑移除 pending，避免等待表泄漏。
//!
//! 锁顺序：`conn` → `pending`（`request` 同时持有时唯一顺序）；`connect` 锁只做
//! 登记/摘除/唤醒，不跨 await 持有，不与 `conn`/`pending` 嵌套。

use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::net::TcpStream;
use tokio::sync::{oneshot, watch, Mutex};
use tokio::time::{interval, Duration};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::modules::server_api::SERVER_URL;

/// 消息 id 计数器（全局自增）
static MSG_ID: AtomicU64 = AtomicU64::new(1);

/// 请求-响应默认超时（与既有行为一致：15s）
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// 建连结果：single-flight 的所有等待者共享同一个结果。
type ConnectResult = Result<(), String>;

/// 连接代际：每次成功建连 +1，只增不减、永不复用。
///
/// 必须单调递增（不能在断开后归零）：否则旧连接 reader 收到的旧代际号可能与
/// 新连接相同，导致旧 reader 误判自己仍是当前连接而清掉新连接。
type Generation = u64;

/// 事件出口抽象：生产环境走 Tauri `AppHandle`；单测注入记录型 sink，
/// 无需依赖真实窗口/AppHandle 即可验证建连、事件与断开通知。
trait WsEventSink: Send + Sync {
    /// 服务端推送事件 → 前端（ws-event）
    fn emit_event(&self, value: &serde_json::Value);
    /// 当前连接断开 → 前端（ws-disconnected），用于自习室等场景自动重连
    fn emit_disconnected(&self);
}

struct TauriEventSink {
    app: AppHandle,
}

impl WsEventSink for TauriEventSink {
    fn emit_event(&self, value: &serde_json::Value) {
        let _ = self.app.emit("ws-event", value);
    }

    fn emit_disconnected(&self) {
        let _ = self.app.emit("ws-disconnected", ());
    }
}

/// 一次建连所需的上下文：目标 URL + 事件出口。
///
/// 生产入口由 `AppHandle` + token 构造；测试可直接指向本地 loopback 测试服务器。
#[derive(Clone)]
struct ConnectContext {
    url: String,
    sink: Arc<dyn WsEventSink>,
}

impl ConnectContext {
    fn from_app(app: &AppHandle, token: &str) -> Self {
        Self {
            url: ws_url(token),
            sink: Arc::new(TauriEventSink { app: app.clone() }),
        }
    }
}

/// 当前活跃连接：代际号 + 写半部。
///
/// `generation` 与 `write` 放在同一个 `Option` 里，由 `WsState::conn` 锁保护，
/// 保证“判断是否当前代际”和“安装/释放连接”是同一个原子临界区。
struct ActiveConnection<W> {
    generation: Generation,
    write: W,
}

/// 槽位里的连接是否仍是 `generation` 这一代。
fn is_generation_current<W>(slot: &Option<ActiveConnection<W>>, generation: Generation) -> bool {
    slot.as_ref().map(|c| c.generation) == Some(generation)
}

/// 仅当槽位仍属于 `generation` 这一代时才释放；返回是否真的释放了当前连接。
///
/// 旧代际（已被新连接取代）退出时返回 `false`：绝不能清掉新连接的 write。
/// 重复释放同一代际返回 `false`（空操作）。
fn release_connection<W>(slot: &mut Option<ActiveConnection<W>>, generation: Generation) -> bool {
    if is_generation_current(slot, generation) {
        *slot = None;
        true
    } else {
        false
    }
}

/// 请求-响应等待表条目：带代际号。
///
/// 断开清理按 `generation` 精确匹配，避免旧 reader 退出时把新连接上刚登记的
/// 请求一起打断（`pending` 是全局共享的，不能按“当前连接”粗暴 drain 全部）。
pub struct PendingEntry {
    pub generation: Generation,
    pub tx: oneshot::Sender<serde_json::Value>,
}

/// 取出并返回等待表中属于 `generation` 的条目；其余代际原样保留。
fn take_pending_for_generation(
    pending: &mut HashMap<String, PendingEntry>,
    generation: Generation,
) -> Vec<oneshot::Sender<serde_json::Value>> {
    let ids: Vec<String> = pending
        .iter()
        .filter(|(_, entry)| entry.generation == generation)
        .map(|(id, _)| id.clone())
        .collect();
    ids.into_iter()
        .filter_map(|id| pending.remove(&id).map(|entry| entry.tx))
        .collect()
}

/// single-flight 的一次建连尝试。
struct Flight {
    id: u64,
    rx: watch::Receiver<Option<ConnectResult>>,
    /// 正在等待本次尝试的调用方数量（诊断/单测断言用，便于验证“共享同一次尝试”）
    #[cfg(test)]
    waiters: usize,
}

impl Flight {
    fn new(id: u64, rx: watch::Receiver<Option<ConnectResult>>) -> Self {
        Self {
            id,
            rx,
            #[cfg(test)]
            waiters: 0,
        }
    }
}

/// 建连协调器。
///
/// 锁只保护 `in_flight` 的登记/摘除，临界区内没有任何 await（建连在锁外执行），
/// 因此不会阻塞 send/request，也不会出现“持锁等待网络”导致的死锁/吞吐问题。
#[derive(Default)]
struct ConnectControl {
    next_id: u64,
    in_flight: Option<Flight>,
}

/// 一次调用在建连中的角色。
enum FlightRole {
    Leader {
        id: u64,
        tx: watch::Sender<Option<ConnectResult>>,
    },
    Waiter {
        id: u64,
        rx: watch::Receiver<Option<ConnectResult>>,
    },
}

/// 等待共享建连结果；返回 `None` 表示 leader 被取消（通道关闭、没有结果）。
async fn wait_connect_result(
    rx: &mut watch::Receiver<Option<ConnectResult>>,
) -> Option<ConnectResult> {
    match rx.wait_for(|v| v.is_some()).await {
        Ok(guard) => guard.clone(),
        Err(_) => None,
    }
}

/// single-flight 建连原语。
///
/// - 没有进行中的尝试：当前调用成为 leader，在锁外执行 `attempt`；
/// - 已有进行中的尝试：当前调用排队等待并共享同一次尝试的结果；
/// - 尝试失败：leader 摘除 `in_flight` 并广播失败结果；之后的新调用可以重新尝试；
/// - leader 被取消/panic（发送端 drop）：等待者发现通道关闭后清理残留占位并接管重试，
///   不会永久卡死；
/// - `in_flight` 只在仍是本次尝试（按 id 匹配）时才摘除，不会误清后来者的尝试。
async fn single_flight_connect<F, Fut>(control: &Mutex<ConnectControl>, attempt: F) -> ConnectResult
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = ConnectResult>,
{
    loop {
        let role = {
            let mut ctrl = control.lock().await;
            if let Some(flight) = ctrl.in_flight.as_mut() {
                #[cfg(test)]
                {
                    flight.waiters += 1;
                }
                FlightRole::Waiter {
                    id: flight.id,
                    rx: flight.rx.clone(),
                }
            } else {
                let id = ctrl.next_id;
                ctrl.next_id += 1;
                let (tx, rx) = watch::channel(None);
                ctrl.in_flight = Some(Flight::new(id, rx));
                FlightRole::Leader { id, tx }
            }
        };

        match role {
            FlightRole::Waiter { id, mut rx } => {
                if let Some(result) = wait_connect_result(&mut rx).await {
                    return result;
                }
                // leader 的 future 被取消（或 panic）：通道关闭但未发结果。
                // 只清理仍是本次尝试的占位（id 匹配），然后进入下一轮：
                // 要么自己成为新 leader 重试，要么加入别人刚发起的新尝试。
                let mut ctrl = control.lock().await;
                if ctrl.in_flight.as_ref().map(|f| f.id) == Some(id) {
                    ctrl.in_flight = None;
                }
                drop(ctrl);
            }
            FlightRole::Leader { id, tx } => {
                let result = attempt().await;
                {
                    let mut ctrl = control.lock().await;
                    if ctrl.in_flight.as_ref().map(|f| f.id) == Some(id) {
                        ctrl.in_flight = None;
                    }
                }
                // 先摘除 in_flight 再广播：失败后立刻到来的新调用可以马上重试；
                // 成功时新调用会命中 connected 快速路径（或 leader 的二次检查），不会重复建连。
                let _ = tx.send(Some(result.clone()));
                return result;
            }
        }
    }
}

/// WebSocket 连接管理
#[derive(Clone)]
pub struct WsState {
    /// 当前连接槽（None = 未连接）；代际校验与替换/释放都在同一把锁内完成。
    conn: Arc<Mutex<Option<ActiveConnection<WsWriteHalf>>>>,
    /// 建连 single-flight 协调器
    connect: Arc<Mutex<ConnectControl>>,
    /// 请求-响应等待表（id → 条目；条目带代际，断开时只清理本代际）
    pub pending: Arc<Mutex<HashMap<String, PendingEntry>>>,
    /// 是否已连接（`conn` 槽位的镜像；供快速路径与外部观测）
    pub connected: Arc<AtomicBool>,
    /// 前端事件重放缓冲（防止事件在监听器注册前丢失）
    pub event_buffer: Arc<Mutex<Vec<serde_json::Value>>>,
    /// 下一个连接代际号（从 1 开始，只增不减）
    next_generation: Arc<AtomicU64>,
}

/// 写半部（包一层以便 Send + 简化类型）
pub struct WsWriteHalf {
    pub inner: futures_util::stream::SplitSink<
        WebSocketStream<MaybeTlsStream<TcpStream>>,
        Message,
    >,
}

impl WsState {
    pub fn new() -> Self {
        Self {
            conn: Arc::new(Mutex::new(None)),
            connect: Arc::new(Mutex::new(ConnectControl::default())),
            pending: Arc::new(Mutex::new(HashMap::new())),
            connected: Arc::new(AtomicBool::new(false)),
            event_buffer: Arc::new(Mutex::new(Vec::new())),
            next_generation: Arc::new(AtomicU64::new(0)),
        }
    }

    fn is_connected_fast(&self) -> bool {
        self.connected.load(Ordering::Acquire)
    }

    #[cfg(test)]
    async fn active_generation(&self) -> Option<Generation> {
        self.conn.lock().await.as_ref().map(|c| c.generation)
    }

    /// 连接退出第一步：仅当自己仍是当前代际时释放连接槽并把 `connected` 置 false。
    ///
    /// 返回 `true` 表示“刚刚断开的确实是当前连接”，调用方应 emit `ws-disconnected`；
    /// 返回 `false` 表示自己已是旧代际（新连接已接管），不得清掉新连接的 write/connected。
    async fn release_current_connection(&self, generation: Generation) -> bool {
        let mut slot = self.conn.lock().await;
        let released = release_connection(&mut slot, generation);
        if released {
            self.connected.store(false, Ordering::Release);
        }
        released
    }

    /// 连接退出第二步：只让属于 `generation` 的 pending 请求失败。
    ///
    /// 旧代际退出时同样会执行本步，但只会清理它自己的条目，不会误伤新连接。
    async fn fail_pending_for_generation(&self, generation: Generation) {
        let stale = {
            let mut pending = self.pending.lock().await;
            take_pending_for_generation(&mut pending, generation)
        };
        for tx in stale {
            let _ = tx.send(serde_json::json!({
                "type": "error",
                "error": "WebSocket 连接已断开"
            }));
        }
    }
}

/// 生成递增消息 id
pub fn next_id() -> String {
    MSG_ID.fetch_add(1, Ordering::Relaxed).to_string()
}

/// 构造 WS 消息：`type` / `id` 是协议保留字段，必须在本函数最后写入，
/// 不允许调用方传入的 `params` 覆盖（否则 `p2p_signal` 的 payload 可把
/// `peer:offer` 改写成任意消息类型，绕过类型白名单）。
fn build_message(
    msg_type: &str,
    id: Option<&str>,
    params: &serde_json::Value,
) -> serde_json::Map<String, serde_json::Value> {
    let mut msg = serde_json::Map::new();
    if let Some(obj) = params.as_object() {
        for (k, v) in obj {
            if k == "type" || k == "id" {
                continue;
            }
            msg.insert(k.clone(), v.clone());
        }
    }
    msg.insert(
        "type".to_string(),
        serde_json::Value::String(msg_type.to_string()),
    );
    if let Some(id) = id {
        msg.insert("id".to_string(), serde_json::Value::String(id.to_string()));
    }
    msg
}

/// 判断服务器地址是否为 https（决定 ws/wss 前缀）
fn ws_url(token: &str) -> String {
    let base = if SERVER_URL.starts_with("https://") {
        SERVER_URL.replace("https://", "wss://")
    } else {
        SERVER_URL.replace("http://", "ws://")
    };
    format!("{}/ws?token={}", base, token)
}

/// 建立连接（幂等；并发调用共享同一次建连尝试）
///
/// 接收循环在后台线程持续运行，将服务端消息分发给 pending 或前端事件。
pub async fn ensure_connected(
    app: &AppHandle,
    state: &WsState,
    token: &str,
) -> Result<(), String> {
    let ctx = ConnectContext::from_app(app, token);
    ensure_connected_ctx(state, &ctx).await
}

/// `ensure_connected` 的核心实现（与 Tauri AppHandle 解耦，便于 loopback 单测）。
async fn ensure_connected_ctx(state: &WsState, ctx: &ConnectContext) -> ConnectResult {
    if state.is_connected_fast() {
        return Ok(());
    }
    single_flight_connect(&state.connect, || async {
        // 抢到 leader 后再查一次：可能上一次尝试刚成功、连接已经就绪
        //（此时直接返回，避免在 in_flight 摘除窗口内重复建连）。
        if state.is_connected_fast() {
            return Ok(());
        }
        connect_once(state, ctx).await
    })
    .await
}

/// 真正执行一次建连：握手 → 安装连接槽/代际 → 启动 reader 与 keepalive。
async fn connect_once(state: &WsState, ctx: &ConnectContext) -> ConnectResult {
    let (ws, _) = tokio_tungstenite::connect_async(&ctx.url)
        .await
        .map_err(|e| format!("WebSocket 连接失败: {}", e))?;

    let (write, mut read) = ws.split();

    // 连接代际：只增不减，断开/重连也不会复用旧号。
    let generation = state.next_generation.fetch_add(1, Ordering::Relaxed) + 1;
    {
        let mut slot = state.conn.lock().await;
        *slot = Some(ActiveConnection {
            generation,
            write: WsWriteHalf { inner: write },
        });
        state.connected.store(true, Ordering::Release);
    }

    // 后台接收循环
    let reader_state = state.clone();
    let sink = ctx.sink.clone();
    tokio::spawn(async move {
        while let Some(msg) = read.next().await {
            match msg {
                Ok(Message::Text(text)) => {
                    handle_ws_message(
                        &*sink,
                        &text,
                        &reader_state.pending,
                        &reader_state.event_buffer,
                    )
                    .await;
                }
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }

        // 连接断开清理：
        // 1) 仅当自己仍是当前代际时才释放连接槽、清 connected；
        // 2) 紧接着（中间无 await）通知前端，确保“当前连接断开”事件只发一次；
        // 3) 无论是否当前代际，都只清理属于自己代际的 pending，绝不动新连接。
        let was_current = reader_state.release_current_connection(generation).await;
        if was_current {
            sink.emit_disconnected();
        }
        reader_state.fail_pending_for_generation(generation).await;
    });

    // 协议层心跳保活：每 10s 发一次 WS Ping 帧（协议层 Pong 由 tungstenite 自动处理）。
    // 解决自习室"莫名掉线"：业务心跳（presence:update）频率低且依赖上层调用，
    // 若经过代理/NAT，长时间无流量会被中间设备掐断连接。
    let keepalive_conn = state.conn.clone();
    tokio::spawn(async move {
        let mut tick = interval(Duration::from_secs(10));
        tick.tick().await; // 立即等首个周期
        loop {
            tick.tick().await;
            let mut slot = keepalive_conn.lock().await;
            // 只给自己这一代的连接发 Ping：连接已被新代际替换/已断开时立即退出，
            // 避免旧 keepalive 干扰新连接（或在新连接上重复发 Ping）。
            if !is_generation_current(&slot, generation) {
                break;
            }
            if let Some(conn) = slot.as_mut() {
                if conn
                    .write
                    .inner
                    .send(Message::Ping(Vec::new().into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
    });

    Ok(())
}

/// 处理单条 WS 消息：有 pending → 回填响应；否则 → 作为事件 emit 前端 + 缓冲
async fn handle_ws_message(
    sink: &dyn WsEventSink,
    text: &str,
    pending: &Mutex<HashMap<String, PendingEntry>>,
    event_buffer: &Mutex<Vec<serde_json::Value>>,
) {
    let value: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return,
    };

    // 1. 请求-响应：带 id 且 pending 中已登记
    let id = value.get("id").and_then(|v| v.as_str()).map(|s| s.to_string());
    if let Some(id) = id {
        let mut pend = pending.lock().await;
        if let Some(entry) = pend.remove(&id) {
            let _ = entry.tx.send(value.clone());
            return;
        }
    }

    // 2. 事件：emit 到前端 + 写入缓冲（供连接前注册的监听器回放）
    sink.emit_event(&value);
    let mut buf = event_buffer.lock().await;
    buf.push(value);
    // 缓冲最多保留 200 条
    if buf.len() > 200 {
        let excess = buf.len() - 200;
        buf.drain(0..excess);
    }
}

/// 发送请求并等待响应（请求-响应模式）
///
/// `msg_type` 为消息 type 字段，`params` 为附加字段。
pub async fn request(
    app: &AppHandle,
    state: &WsState,
    token: &str,
    msg_type: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    ensure_connected(app, state, token).await?;
    let resp = request_on_current(state, msg_type, params, REQUEST_TIMEOUT).await?;
    into_request_result(resp)
}

/// 把请求-响应结果统一成 `Result`：
/// 服务端 `{"type":"error","error":...}`（含断开时注入的错误）一律转为 `Err`，
/// 避免调用方把错误响应当作成功（例如 study_room join 误判加入成功）。
fn into_request_result(resp: serde_json::Value) -> Result<serde_json::Value, String> {
    if resp.get("type").and_then(|v| v.as_str()) == Some("error") {
        return Err(resp
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("WebSocket 请求失败")
            .to_string());
    }
    Ok(resp)
}

/// 在当前连接上发送请求并等待响应（假定 `ensure_connected*` 已成功）。
///
/// 与 URL/事件出口无关，便于单测并发与 pending 清理；`timeout` 可注入。
async fn request_on_current(
    state: &WsState,
    msg_type: &str,
    params: serde_json::Value,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let id = next_id();
    let msg = build_message(msg_type, Some(&id), &params);
    let text = serde_json::Value::Object(msg).to_string();

    let (tx, rx) = oneshot::channel();
    // 在同一个 `conn` 锁临界区内取出代际、登记 pending 并发送：
    // - pending 的代际与真正写出的连接严格一致；
    // - 断开清理（`conn` → `pending` 同序）不会和登记交错；
    // - 发送失败时在锁外清掉 pending，避免等待表泄漏。
    let send_result = {
        let mut slot = state.conn.lock().await;
        match slot.as_mut() {
            Some(conn) => {
                let generation = conn.generation;
                state.pending.lock().await.insert(
                    id.clone(),
                    PendingEntry {
                        generation,
                        tx,
                    },
                );
                conn.write
                    .inner
                    .send(Message::Text(text.into()))
                    .await
                    .map_err(|e| format!("WebSocket 发送失败: {}", e))
            }
            None => Err("WebSocket 未连接".to_string()),
        }
    };
    if let Err(e) = send_result {
        state.pending.lock().await.remove(&id);
        return Err(e);
    }

    // 等待响应（默认 15s 超时）
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(_)) => {
            state.pending.lock().await.remove(&id);
            Err("WebSocket 响应通道关闭".to_string())
        }
        Err(_) => {
            state.pending.lock().await.remove(&id);
            Err("WebSocket 请求超时".to_string())
        }
    }
}

/// 发送事件（fire-and-forget，不等待响应）
pub async fn send(
    app: &AppHandle,
    state: &WsState,
    token: &str,
    msg_type: &str,
    params: serde_json::Value,
) -> Result<(), String> {
    ensure_connected(app, state, token).await?;
    send_on_current(state, msg_type, params).await
}

/// 在当前连接上发送一条事件（假定 `ensure_connected*` 已成功）。
///
/// 与 URL/事件出口无关，便于单测。
async fn send_on_current(
    state: &WsState,
    msg_type: &str,
    params: serde_json::Value,
) -> Result<(), String> {
    let msg = build_message(msg_type, None, &params);
    let text = serde_json::Value::Object(msg).to_string();

    // 写半部在同一把 `conn` 锁内串行化；锁只覆盖单条消息的写出，
    // 不覆盖建连等待或请求-响应等待（不 hold 锁 await 15s 响应）。
    let mut slot = state.conn.lock().await;
    let conn = slot
        .as_mut()
        .ok_or_else(|| "WebSocket 未连接".to_string())?;
    conn.write
        .inner
        .send(Message::Text(text.into()))
        .await
        .map_err(|e| format!("WebSocket 发送失败: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use std::sync::atomic::AtomicUsize;
    use std::time::Duration as StdDuration;
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::broadcast;
    use tokio::task::JoinHandle;

    // ============ 既有纯逻辑测试 ============

    #[test]
    fn test_next_id_increments() {
        let a = next_id();
        let b = next_id();
        assert_ne!(a, b);
        assert!(a.parse::<u64>().is_ok());
    }

    #[test]
    fn test_ws_url_uses_wss_for_https_server() {
        // SERVER_URL 迁移到 https 后，ws_url 必须对应生成 wss://（而非 ws://）
        let url = ws_url("test-token");
        assert!(url.starts_with("wss://"));
        assert!(url.contains("/ws?token=test-token"));
    }

    #[test]
    fn test_build_message_reserves_type_and_id() {
        let params = serde_json::json!({
            "type": "room:create",
            "id": "forged-id",
            "to_user_id": "u2",
            "sdp": "v=0",
        });
        let msg = build_message("peer:offer", Some("real-id"), &params);
        assert_eq!(msg["type"], "peer:offer");
        assert_eq!(msg["id"], "real-id");
        assert_eq!(msg["to_user_id"], "u2");
        assert_eq!(msg["sdp"], "v=0");

        let event = build_message("peer:ice", None, &params);
        assert_eq!(event["type"], "peer:ice");
        assert!(!event.contains_key("id"));
    }

    // ============ 连接代际 / 清理判定（纯逻辑） ============

    #[test]
    fn test_release_connection_generation_guard() {
        let mut slot: Option<ActiveConnection<&'static str>> = None;
        assert!(!release_connection(&mut slot, 1));
        assert!(!is_generation_current(&slot, 1));

        slot = Some(ActiveConnection {
            generation: 1,
            write: "gen1-write",
        });
        assert!(is_generation_current(&slot, 1));
        assert!(!is_generation_current(&slot, 2));

        // 关键场景：新连接 gen2 已安装，旧 gen1 的 reader 此时退出。
        // 旧代际不得释放槽位，更不得清掉新连接的 write。
        slot = Some(ActiveConnection {
            generation: 2,
            write: "gen2-write",
        });
        assert!(!release_connection(&mut slot, 1));
        assert_eq!(
            slot.as_ref().map(|c| (c.generation, c.write)),
            Some((2, "gen2-write")),
            "旧代际退出不得清掉新连接的 write"
        );

        // 当前代际才能释放；重复释放是空操作（不会误伤后续新连接）。
        assert!(release_connection(&mut slot, 2));
        assert!(slot.is_none());
        assert!(!is_generation_current(&slot, 2));
        assert!(!release_connection(&mut slot, 2));

        // 代际只增不减：释放后新安装的连接不能复用旧号。
        slot = Some(ActiveConnection {
            generation: 3,
            write: "gen3-write",
        });
        assert!(!release_connection(&mut slot, 2));
        assert!(is_generation_current(&slot, 3));
        assert!(release_connection(&mut slot, 3));
        assert!(slot.is_none());
    }

    #[test]
    fn test_into_request_result_converts_error_responses_to_err() {
        // 服务端显式错误
        let err = into_request_result(serde_json::json!({
            "type": "error",
            "error": "房间人数已满"
        }))
        .unwrap_err();
        assert_eq!(err, "房间人数已满");

        // 断开时由 pending 注入的错误（此前是 Ok(error_json)，调用方会误判成功）
        let err = into_request_result(serde_json::json!({
            "type": "error",
            "error": "WebSocket 连接已断开"
        }))
        .unwrap_err();
        assert!(err.contains("断开"));

        // 正常响应保持 Ok
        let ok = into_request_result(serde_json::json!({
            "type": "room:created",
            "room": { "id": "r1" }
        }))
        .expect("正常响应不应报错");
        assert_eq!(ok["room"]["id"], "r1");
    }

    #[test]
    fn test_take_pending_for_generation_only_removes_matching_generation() {
        let mut pending: HashMap<String, PendingEntry> = HashMap::new();
        let (old_tx1, mut old_rx1) = oneshot::channel();
        let (old_tx2, mut old_rx2) = oneshot::channel();
        let (new_tx, mut new_rx) = oneshot::channel();
        pending.insert(
            "old-1".into(),
            PendingEntry {
                generation: 1,
                tx: old_tx1,
            },
        );
        pending.insert(
            "old-2".into(),
            PendingEntry {
                generation: 1,
                tx: old_tx2,
            },
        );
        pending.insert(
            "new-1".into(),
            PendingEntry {
                generation: 2,
                tx: new_tx,
            },
        );

        let mut stale = take_pending_for_generation(&mut pending, 1);
        assert_eq!(stale.len(), 2);
        assert_eq!(pending.len(), 1);
        assert!(pending.contains_key("new-1"));
        assert!(!pending.contains_key("old-1"));
        assert!(!pending.contains_key("old-2"));

        // 旧代际请求收到断开错误；新连接上的请求原样保留、不被打断。
        for tx in stale.drain(..) {
            let _ = tx.send(serde_json::json!({ "error": "WebSocket 连接已断开" }));
        }
        assert_eq!(
            old_rx1.try_recv().unwrap()["error"],
            "WebSocket 连接已断开"
        );
        assert_eq!(
            old_rx2.try_recv().unwrap()["error"],
            "WebSocket 连接已断开"
        );
        assert!(
            new_rx.try_recv().is_err(),
            "新代际 pending 不应被旧代际清理误伤"
        );

        // 清理不存在的代际不影响任何条目。
        let none = take_pending_for_generation(&mut pending, 99);
        assert!(none.is_empty());
        assert!(pending.contains_key("new-1"));
    }

    // ============ 建连 single-flight（纯逻辑，不依赖网络） ============

    /// 等待指定数量的调用方加入当前 in-flight 尝试（测试同步用）。
    async fn wait_for_waiters(control: &Mutex<ConnectControl>, expected: usize) {
        let deadline = tokio::time::Instant::now() + StdDuration::from_secs(2);
        loop {
            let waiters = control.lock().await.in_flight.as_ref().map(|f| f.waiters);
            if waiters == Some(expected) {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "等待 single-flight 等待者超时（当前 {waiters:?}，期望 {expected}）"
            );
            tokio::time::sleep(StdDuration::from_millis(2)).await;
        }
    }

    #[tokio::test]
    async fn test_single_flight_concurrent_callers_share_one_attempt() {
        let control = Arc::new(Mutex::new(ConnectControl::default()));
        let attempts = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = oneshot::channel::<()>();

        let leader = {
            let control = control.clone();
            let attempts = attempts.clone();
            tokio::spawn(async move {
                single_flight_connect(&control, move || async move {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    let _ = started_tx.send(());
                    let _ = release_rx.await;
                    Ok(())
                })
                .await
            })
        };
        started_rx.await.unwrap();

        let mut waiters = Vec::new();
        for _ in 0..4 {
            let control = control.clone();
            let attempts = attempts.clone();
            waiters.push(tokio::spawn(async move {
                single_flight_connect(&control, move || async move {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                })
                .await
            }));
        }
        wait_for_waiters(&control, 4).await;
        release_tx.send(()).unwrap();

        assert!(leader.await.unwrap().is_ok());
        for waiter in waiters {
            assert!(waiter.await.unwrap().is_ok(), "等待者应共享 leader 的成功结果");
        }
        assert_eq!(
            attempts.load(Ordering::SeqCst),
            1,
            "并发调用只应执行 1 次建连尝试"
        );
        assert!(
            control.lock().await.in_flight.is_none(),
            "尝试结束后应清空 in_flight"
        );
    }

    #[tokio::test]
    async fn test_single_flight_failure_is_shared_and_retry_is_allowed() {
        let control = Arc::new(Mutex::new(ConnectControl::default()));
        let attempts = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = oneshot::channel::<()>();

        let leader = {
            let control = control.clone();
            let attempts = attempts.clone();
            tokio::spawn(async move {
                single_flight_connect(&control, move || async move {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    let _ = started_tx.send(());
                    let _ = release_rx.await;
                    Err("boom".to_string())
                })
                .await
            })
        };
        started_rx.await.unwrap();

        let mut waiters = Vec::new();
        for _ in 0..3 {
            let control = control.clone();
            let attempts = attempts.clone();
            waiters.push(tokio::spawn(async move {
                single_flight_connect(&control, move || async move {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                })
                .await
            }));
        }
        wait_for_waiters(&control, 3).await;
        release_tx.send(()).unwrap();

        assert_eq!(leader.await.unwrap(), Err("boom".to_string()));
        for waiter in waiters {
            assert_eq!(
                waiter.await.unwrap(),
                Err("boom".to_string()),
                "并发等待者应共享同一次失败结果"
            );
        }
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert!(
            control.lock().await.in_flight.is_none(),
            "失败后必须清空 in_flight，允许后续重试"
        );

        // 失败后允许再次尝试，且新一轮可成功。
        let retry_attempts = attempts.clone();
        let retry = single_flight_connect(&control, move || async move {
            retry_attempts.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await;
        assert!(retry.is_ok(), "失败后的后续调用应能重新建连");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn test_single_flight_waiter_recovers_after_leader_cancelled() {
        let control = Arc::new(Mutex::new(ConnectControl::default()));
        let attempts = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = oneshot::channel::<()>();

        let leader = {
            let control = control.clone();
            let attempts = attempts.clone();
            tokio::spawn(async move {
                single_flight_connect(&control, move || async move {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    let _ = started_tx.send(());
                    // 模拟 leader 被取消：永远不返回，随后任务被 abort。
                    std::future::pending::<ConnectResult>().await
                })
                .await
            })
        };
        started_rx.await.unwrap();

        let waiter = {
            let control = control.clone();
            let attempts = attempts.clone();
            tokio::spawn(async move {
                single_flight_connect(&control, move || async move {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                })
                .await
            })
        };
        wait_for_waiters(&control, 1).await;

        // leader 的 future 被 drop：发送端随之 drop，等待者应发现通道关闭并接管重试。
        leader.abort();
        let result = tokio::time::timeout(StdDuration::from_secs(2), waiter)
            .await
            .expect("leader 取消后等待者不应永久挂起")
            .unwrap();
        assert!(result.is_ok(), "等待者应接管并重试成功");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(
            control.lock().await.in_flight.is_none(),
            "接管完成后 in_flight 应清空"
        );

        // 后续调用仍可正常进行（未被残留占位卡死）。
        let again = single_flight_connect(&control, move || async move { Ok(()) }).await;
        assert!(again.is_ok());
    }

    // ============ 事件出口 / 本地 loopback WS 测试服务器 ============

    #[derive(Default)]
    struct TestSink {
        events: std::sync::Mutex<Vec<serde_json::Value>>,
        disconnected: AtomicUsize,
    }

    impl WsEventSink for TestSink {
        fn emit_event(&self, value: &serde_json::Value) {
            self.events
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(value.clone());
        }

        fn emit_disconnected(&self) {
            self.disconnected.fetch_add(1, Ordering::SeqCst);
        }
    }

    impl TestSink {
        fn events(&self) -> Vec<serde_json::Value> {
            self.events
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        }

        fn events_count(&self) -> usize {
            self.events
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .len()
        }

        fn disconnected_count(&self) -> usize {
            self.disconnected.load(Ordering::SeqCst)
        }
    }

    struct TestWsServer {
        url: String,
        accepted: Arc<AtomicUsize>,
        received: Arc<AtomicUsize>,
        close_tx: broadcast::Sender<()>,
        task: JoinHandle<()>,
    }

    impl TestWsServer {
        async fn start() -> Self {
            Self::start_with(StdDuration::ZERO, true).await
        }

        /// `handshake_delay`：延迟完成握手，便于在单测里制造“并发调用同时在建连中”的窗口；
        /// `auto_respond`：收到带 id 的请求时是否回 `pong`（false 用于测试超时/断开）。
        async fn start_with(handshake_delay: StdDuration, auto_respond: bool) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0")
                .await
                .expect("绑定本地测试 WS 端口失败");
            let addr = listener.local_addr().expect("读取本地测试端口失败");
            let accepted = Arc::new(AtomicUsize::new(0));
            let received = Arc::new(AtomicUsize::new(0));
            let (close_tx, _) = broadcast::channel::<()>(16);

            let close_tx_loop = close_tx.clone();
            let accepted_loop = accepted.clone();
            let received_loop = received.clone();
            let task = tokio::spawn(async move {
                loop {
                    match listener.accept().await {
                        Ok((stream, _)) => {
                            let close_rx = close_tx_loop.subscribe();
                            let accepted = accepted_loop.clone();
                            let received = received_loop.clone();
                            tokio::spawn(async move {
                                run_test_connection(
                                    stream,
                                    close_rx,
                                    handshake_delay,
                                    auto_respond,
                                    accepted,
                                    received,
                                )
                                .await;
                            });
                        }
                        Err(_) => break,
                    }
                }
            });

            Self {
                url: format!("ws://{}/ws?token=test-token", addr),
                accepted,
                received,
                close_tx,
                task,
            }
        }

        fn accepted(&self) -> usize {
            self.accepted.load(Ordering::SeqCst)
        }

        fn received(&self) -> usize {
            self.received.load(Ordering::SeqCst)
        }

        /// 主动断开当前所有服务端连接（模拟单连接策略踢旧连接 / 网络断开）。
        fn close_all(&self) {
            let _ = self.close_tx.send(());
        }
    }

    impl Drop for TestWsServer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn run_test_connection(
        stream: TcpStream,
        mut close_rx: broadcast::Receiver<()>,
        handshake_delay: StdDuration,
        auto_respond: bool,
        accepted: Arc<AtomicUsize>,
        received: Arc<AtomicUsize>,
    ) {
        if !handshake_delay.is_zero() {
            tokio::time::sleep(handshake_delay).await;
        }
        let ws = match tokio_tungstenite::accept_async(stream).await {
            Ok(ws) => ws,
            Err(_) => return,
        };
        accepted.fetch_add(1, Ordering::SeqCst);
        let (mut write, mut read) = ws.split();

        // 握手后推一条事件：验证 reader → sink / event_buffer 的事件路径。
        let welcome = serde_json::json!({ "type": "room:members", "members": [] });
        if write
            .send(Message::Text(welcome.to_string().into()))
            .await
            .is_err()
        {
            return;
        }

        loop {
            tokio::select! {
                _ = close_rx.recv() => {
                    let _ = write.close().await;
                    break;
                }
                incoming = read.next() => {
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            received.fetch_add(1, Ordering::SeqCst);
                            if auto_respond {
                                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                                    if let Some(id) = v.get("id").and_then(|x| x.as_str()) {
                                        let reply = serde_json::json!({
                                            "type": "pong",
                                            "id": id,
                                            "server_time": 12345,
                                        });
                                        if write.send(Message::Text(reply.to_string().into())).await.is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            if write.send(Message::Pong(payload)).await.is_err() {
                                break;
                            }
                        }
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                        _ => {}
                    }
                }
            }
        }
    }

    fn test_ctx(server: &TestWsServer, sink: &Arc<TestSink>) -> ConnectContext {
        ConnectContext {
            url: server.url.clone(),
            sink: sink.clone(),
        }
    }

    async fn wait_until<F>(timeout: StdDuration, cond: F) -> bool
    where
        F: Fn() -> bool,
    {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if cond() {
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(StdDuration::from_millis(5)).await;
        }
    }

    // ============ 集成回归：真实 loopback WS 连接 ============

    #[tokio::test]
    async fn test_concurrent_ensure_connected_creates_single_connection() {
        // 握手延迟 120ms，保证并发调用确实落在同一次建连尝试的窗口内。
        let server = TestWsServer::start_with(StdDuration::from_millis(120), true).await;
        let state = WsState::new();
        let sink = Arc::new(TestSink::default());
        let ctx = test_ctx(&server, &sink);

        let mut tasks = Vec::new();
        for _ in 0..8 {
            let state = state.clone();
            let ctx = ctx.clone();
            tasks.push(tokio::spawn(async move {
                ensure_connected_ctx(&state, &ctx).await
            }));
        }
        for task in tasks {
            task.await
                .expect("任务 panic")
                .expect("并发 ensure_connected 应成功");
        }

        assert!(state.connected.load(Ordering::Acquire), "连接应已建立");
        assert!(
            wait_until(StdDuration::from_secs(2), || server.accepted() >= 1).await,
            "服务端应接受连接"
        );
        assert_eq!(
            server.accepted(),
            1,
            "并发 ensure_connected 只应建立 1 条 WS 连接"
        );
        assert_eq!(state.active_generation().await, Some(1), "首次连接代际应为 1");

        // 已连接后再次调用走快速路径，不应新建连接。
        ensure_connected_ctx(&state, &ctx)
            .await
            .expect("已连接时应幂等成功");
        tokio::time::sleep(StdDuration::from_millis(40)).await;
        assert_eq!(server.accepted(), 1, "已连接时 ensure_connected 不应再建连");

        // 服务端推送事件 → sink + event_buffer（验证 reader 事件路径未被重构破坏）。
        assert!(
            wait_until(StdDuration::from_secs(2), || sink.events_count() >= 1).await,
            "应收到服务端推送事件"
        );
        assert_eq!(sink.events()[0]["type"], "room:members");
        assert!(
            state
                .event_buffer
                .lock()
                .await
                .iter()
                .any(|v| v["type"] == "room:members"),
            "事件应写入重放缓冲"
        );
        assert_eq!(sink.disconnected_count(), 0, "连接正常时不应触发 ws-disconnected");
    }

    #[tokio::test]
    async fn test_concurrent_requests_share_connection_and_resolve_pending() {
        let server = TestWsServer::start().await;
        let state = WsState::new();
        let sink = Arc::new(TestSink::default());
        let ctx = test_ctx(&server, &sink);

        let mut tasks = Vec::new();
        for seq in 0..6 {
            let state = state.clone();
            let ctx = ctx.clone();
            tasks.push(tokio::spawn(async move {
                ensure_connected_ctx(&state, &ctx).await?;
                let resp = request_on_current(
                    &state,
                    "ping",
                    serde_json::json!({ "seq": seq }),
                    StdDuration::from_secs(5),
                )
                .await?;
                Ok::<_, String>(resp)
            }));
        }
        for task in tasks {
            let resp = task
                .await
                .expect("任务 panic")
                .expect("并发 request 应成功");
            assert_eq!(resp["type"], "pong");
            assert_eq!(resp["server_time"], 12345);
        }

        assert_eq!(server.accepted(), 1, "并发 request 只应共享 1 条连接");
        assert!(
            state.pending.lock().await.is_empty(),
            "响应到达后 pending 应清空"
        );
    }

    #[tokio::test]
    async fn test_send_delivers_event_without_pending() {
        let server = TestWsServer::start().await;
        let state = WsState::new();
        let sink = Arc::new(TestSink::default());
        let ctx = test_ctx(&server, &sink);
        ensure_connected_ctx(&state, &ctx).await.unwrap();

        for seq in 0..3 {
            send_on_current(
                &state,
                "presence:update",
                serde_json::json!({ "seq": seq }),
            )
            .await
            .expect("send 应成功");
        }
        assert!(
            wait_until(StdDuration::from_secs(2), || server.received() >= 3).await,
            "服务端应收到 3 条事件消息"
        );
        assert!(
            state.pending.lock().await.is_empty(),
            "fire-and-forget 的 send 不应在 pending 中留下条目"
        );
        assert_eq!(server.accepted(), 1);
        assert_eq!(sink.disconnected_count(), 0);
    }

    #[tokio::test]
    async fn test_request_timeout_cleans_pending() {
        // auto_respond=false：服务端收到请求但不回包，触发超时清理。
        let server = TestWsServer::start_with(StdDuration::ZERO, false).await;
        let state = WsState::new();
        let sink = Arc::new(TestSink::default());
        let ctx = test_ctx(&server, &sink);
        ensure_connected_ctx(&state, &ctx).await.unwrap();

        let err = request_on_current(
            &state,
            "ping",
            serde_json::json!({}),
            StdDuration::from_millis(80),
        )
        .await
        .expect_err("无响应请求应超时");
        assert!(err.contains("超时"), "超时错误信息应可识别: {err}");
        assert!(
            state.pending.lock().await.is_empty(),
            "超时后 pending 必须清理"
        );
        assert!(
            state.connected.load(Ordering::Acquire),
            "单次请求超时不应断开连接"
        );
        tokio::time::sleep(StdDuration::from_millis(40)).await;
        assert_eq!(sink.disconnected_count(), 0);
    }

    #[tokio::test]
    async fn test_disconnect_fails_pending_and_clears_current_connection() {
        let server = TestWsServer::start_with(StdDuration::ZERO, false).await;
        let state = WsState::new();
        let sink = Arc::new(TestSink::default());
        let ctx = test_ctx(&server, &sink);
        ensure_connected_ctx(&state, &ctx).await.unwrap();
        assert_eq!(state.active_generation().await, Some(1));

        let request_task = {
            let state = state.clone();
            tokio::spawn(async move {
                request_on_current(
                    &state,
                    "ping",
                    serde_json::json!({}),
                    StdDuration::from_secs(5),
                )
                .await
            })
        };
        assert!(
            wait_until(StdDuration::from_secs(2), || server.received() >= 1).await,
            "服务端应收到请求"
        );

        // 服务端主动断开（模拟单连接策略踢旧连接 / 网络断开）。
        server.close_all();

        let result = tokio::time::timeout(StdDuration::from_secs(2), request_task)
            .await
            .expect("pending 请求应随断开尽快失败，而不是等 15s 超时")
            .expect("任务 panic");
        match result {
            Ok(value) => assert!(
                value
                    .get("error")
                    .and_then(|e| e.as_str())
                    .unwrap_or("")
                    .contains("连接已断开"),
                "pending 应收到断开错误: {value}"
            ),
            Err(err) => assert!(err.contains("断开"), "pending 失败信息应说明断开: {err}"),
        }

        assert!(
            wait_until(StdDuration::from_secs(2), || !state
                .connected
                .load(Ordering::Acquire))
            .await,
            "断开后 connected 应清为 false"
        );
        assert_eq!(state.active_generation().await, None);
        assert!(
            state.pending.lock().await.is_empty(),
            "断开后 pending 应清空"
        );
        assert!(
            wait_until(StdDuration::from_secs(2), || sink.disconnected_count() == 1).await,
            "当前连接断开应通知前端一次"
        );
        tokio::time::sleep(StdDuration::from_millis(30)).await;
        assert_eq!(sink.disconnected_count(), 1, "不应重复 emit ws-disconnected");
    }

    #[tokio::test]
    async fn test_reconnect_after_disconnect_is_single_flight() {
        let server = TestWsServer::start_with(StdDuration::from_millis(80), true).await;
        let state = WsState::new();
        let sink = Arc::new(TestSink::default());
        let ctx = test_ctx(&server, &sink);

        ensure_connected_ctx(&state, &ctx).await.unwrap();
        assert_eq!(state.active_generation().await, Some(1));
        assert!(wait_until(StdDuration::from_secs(2), || server.accepted() == 1).await);

        server.close_all();
        assert!(
            wait_until(StdDuration::from_secs(2), || !state
                .connected
                .load(Ordering::Acquire))
            .await,
            "断开后 connected 应清为 false"
        );
        assert!(
            wait_until(StdDuration::from_secs(2), || sink.disconnected_count() == 1).await,
            "旧连接断开应 emit 一次 ws-disconnected"
        );
        assert_eq!(state.active_generation().await, None);

        // 模拟心跳/刷新/自动重连同时触发：只应重连一次，不产生连接风暴。
        let mut tasks = Vec::new();
        for _ in 0..6 {
            let state = state.clone();
            let ctx = ctx.clone();
            tasks.push(tokio::spawn(async move {
                ensure_connected_ctx(&state, &ctx).await
            }));
        }
        for task in tasks {
            task.await
                .expect("任务 panic")
                .expect("并发重连应成功");
        }
        assert!(wait_until(StdDuration::from_secs(2), || server.accepted() == 2).await);
        tokio::time::sleep(StdDuration::from_millis(100)).await;
        assert_eq!(server.accepted(), 2, "并发重连只应新建 1 条连接（总数 2）");
        assert!(state.connected.load(Ordering::Acquire));
        assert_eq!(
            state.active_generation().await,
            Some(2),
            "重连后应分配新的、单调递增的代际"
        );
        assert_eq!(
            sink.disconnected_count(),
            1,
            "旧连接只应触发一次 ws-disconnected，新连接正常时不再触发"
        );
    }

    #[tokio::test]
    async fn test_stale_generation_cleanup_does_not_touch_current_connection() {
        let server = TestWsServer::start().await;
        let state = WsState::new();
        let sink = Arc::new(TestSink::default());
        let ctx = test_ctx(&server, &sink);
        ensure_connected_ctx(&state, &ctx).await.unwrap();
        let current = state.active_generation().await.expect("应有活跃连接");
        let stale_generation = current - 1; // 0：模拟早已退出的旧代际

        // 旧代际残留请求 + 当前连接上的请求同时存在于 pending。
        let (old_tx, mut old_rx) = oneshot::channel();
        state.pending.lock().await.insert(
            "old-req".into(),
            PendingEntry {
                generation: stale_generation,
                tx: old_tx,
            },
        );
        let (new_tx, mut new_rx) = oneshot::channel();
        state.pending.lock().await.insert(
            "new-req".into(),
            PendingEntry {
                generation: current,
                tx: new_tx,
            },
        );

        // 旧代际 reader 退出：不得释放当前连接槽、不得清 connected、不得发 ws-disconnected。
        let was_current = state.release_current_connection(stale_generation).await;
        assert!(!was_current, "旧代际不应被判定为当前连接");
        assert!(
            state.connected.load(Ordering::Acquire),
            "旧代际退出不得清掉当前连接的 connected"
        );
        assert_eq!(
            state.active_generation().await,
            Some(current),
            "旧代际退出不得清掉当前连接的 write"
        );

        // 旧代际只清理自己的 pending，当前连接的 pending 不受影响。
        state.fail_pending_for_generation(stale_generation).await;
        assert!(
            state.pending.lock().await.contains_key("new-req"),
            "旧代际清理不得误伤新连接的 pending"
        );
        assert!(
            !state.pending.lock().await.contains_key("old-req"),
            "旧代际自身的 pending 应被清理"
        );
        let old_err = old_rx.try_recv().expect("旧代际 pending 应收到断开错误");
        assert_eq!(old_err["error"], "WebSocket 连接已断开");
        assert!(
            new_rx.try_recv().is_err(),
            "新连接的 pending 不应收到断开错误"
        );

        // 当前连接仍可正常收发请求，且旧代际退出没有触发 ws-disconnected。
        let resp = request_on_current(
            &state,
            "ping",
            serde_json::json!({}),
            StdDuration::from_secs(5),
        )
        .await
        .expect("当前连接应仍可用");
        assert_eq!(resp["type"], "pong");
        assert_eq!(
            sink.disconnected_count(),
            0,
            "旧代际退出不应触发 ws-disconnected"
        );

        // 只有当前代际退出才真正释放连接槽并清理本代际 pending。
        assert!(
            state.release_current_connection(current).await,
            "当前代际退出应能释放连接槽"
        );
        assert!(!state.connected.load(Ordering::Acquire));
        assert!(state.active_generation().await.is_none());
        state.fail_pending_for_generation(current).await;
        assert!(
            state.pending.lock().await.is_empty(),
            "当前代际退出应清理本代际 pending"
        );
    }
}
