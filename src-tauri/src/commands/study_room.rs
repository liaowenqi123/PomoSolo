//! 自习室 commands
//!
//! 对接自建服务器（server-planning/API-implementation.md）：
//! - REST: GET/DELETE /api/v1/rooms, GET /rooms/:id/leaderboard
//! - WebSocket: room:create / room:join / room:leave / presence:update / room:pomo_done / ping
//!
//! 成员列表：服务器没有 REST 成员接口，只通过 `room:members` 推送（join 快照 + 每 30s 校准）；
//! `modules/ws.rs` 会把所有推送写入 `event_buffer`，`study_room_get_members` 取最近一次快照返回。
//! 专注状态：由 `study_room_update_status(status)` 携带计时器状态发 `presence:update`；
//! 不带 status 时只发 `ping` 心跳，不再顺带把状态重置为 idle。
//!
//! 替代原来的 Supabase REST 直连。用户身份取自 AppState.cloud_session + tokens。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};

use crate::modules::server_api;
use crate::modules::ws;
use crate::state::AppState;

// ============ 类型定义（与前端 studyRoom.ts 对齐）============

/// 自习室信息
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyRoom {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// 创建者用户 id（用于房主判断，删除房间）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creator_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_public: Option<bool>,
    /// 房间是否设置了加入密码
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_password: Option<bool>,
}

/// 自习室成员
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyRoomMember {
    pub user_id: String,
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub today_minutes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub online: Option<bool>,
    /// 专注状态：idle / focusing / short_break / long_break
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

/// 排名条目
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyRoomRankingEntry {
    pub username: String,
    pub today_minutes: u32,
    pub rank: u32,
}

// ============ 辅助函数 ============

/// 从 AppState 取当前登录会话，未登录返回错误
fn require_session(state: &State<'_, AppState>) -> Result<crate::modules::cloud_auth::Session, String> {
    let guard = state.cloud_session.lock().map_err(|e| e.to_string())?;
    guard
        .clone()
        .ok_or_else(|| "请先登录后再使用自习室".to_string())
}

/// 取当前 access token（未登录返回错误）
async fn require_token(state: &State<'_, AppState>) -> Result<String, String> {
    let logged_in = {
        let guard = state.cloud_session.lock().map_err(|e| e.to_string())?;
        guard.is_some()
    };
    if !logged_in {
        return Err("请先登录后再使用自习室".to_string());
    }
    server_api::get_valid_access_token(&state.tokens)
        .await
        .ok_or_else(|| "登录状态已失效，请重新登录".to_string())
}

// ============ 纯函数（可单测，不依赖网络）============

/// 解析服务器 room 行 → StudyRoom
pub fn parse_room_value(row: &Value) -> StudyRoom {
    StudyRoom {
        id: row.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        name: row.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        description: row.get("description").and_then(|v| v.as_str()).map(|s| s.to_string()),
        owner_id: row.get("owner_id").and_then(|v| v.as_str()).map(|s| s.to_string()),
        creator_name: None,
        member_count: None,
        is_public: row.get("is_public").and_then(|v| v.as_bool()),
        has_password: row.get("has_password").and_then(|v| v.as_bool()),
    }
}

/// 从服务器 leaderboard 构造排名列表（focus_seconds → 分钟）
pub fn build_ranking(entries: &[Value]) -> Vec<StudyRoomRankingEntry> {
    entries
        .iter()
        .enumerate()
        .map(|(i, e)| {
            let nickname = e
                .get("nickname")
                .and_then(|v| v.as_str())
                .unwrap_or("未知用户")
                .to_string();
            let seconds = e.get("focus_seconds").and_then(|v| v.as_u64()).unwrap_or(0);
            StudyRoomRankingEntry {
                username: nickname,
                today_minutes: (seconds / 60) as u32,
                rank: (i + 1) as u32,
            }
        })
        .collect()
}

/// 解析 `room:members` 里的成员数组（兼容 camelCase / snake_case，保留可选 status / todayMinutes）
pub fn parse_members(entries: &[Value]) -> Vec<StudyRoomMember> {
    entries
        .iter()
        .filter_map(|entry| {
            let obj = entry.as_object()?;
            let user_id = obj
                .get("userId")
                .or_else(|| obj.get("user_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if user_id.is_empty() {
                return None;
            }
            let username = obj
                .get("username")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let online = obj.get("online").and_then(|v| v.as_bool());
            let status = obj
                .get("status")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let today_minutes = obj
                .get("todayMinutes")
                .or_else(|| obj.get("today_minutes"))
                .and_then(|v| {
                    v.as_u64()
                        .or_else(|| v.as_f64().map(|f| f.max(0.0) as u64))
                })
                .map(|m| m.min(u32::MAX as u64) as u32);
            Some(StudyRoomMember {
                user_id: user_id.to_string(),
                username,
                today_minutes,
                online,
                status,
            })
        })
        .collect()
}

/// 从 WS 事件缓冲中取最近一次 `room:members` 快照。
///
/// 服务器协议里 `room:members` 不带 `room_id`（服务端只发给当前房间成员），
/// 因此这里取时间上最新的一条；切房/退出/删除时调用方会先清空缓冲，避免旧房间快照串台。
pub fn parse_members_event(events: &[Value]) -> Vec<StudyRoomMember> {
    for evt in events.iter().rev() {
        if evt.get("type").and_then(|v| v.as_str()) != Some("room:members") {
            continue;
        }
        if let Some(arr) = evt.get("members").and_then(|v| v.as_array()) {
            return parse_members(arr);
        }
    }
    Vec::new()
}

/// 收敛前端上报的专注状态到服务端协议枚举（未知值回退 idle，避免污染房间状态）
pub fn normalize_presence_status(raw: &str) -> &'static str {
    match raw.trim() {
        "focusing" => "focusing",
        "short_break" => "short_break",
        "long_break" => "long_break",
        "idle" => "idle",
        _ => "idle",
    }
}

/// 对 URL 路径段做百分号编码（房间 id 可能来自用户输入/服务器，防止 ../ 或 ?/# 注入路径）。
fn encode_path_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

/// 校验房间 id：非空，且不能是纯 `.` / `..`（百分号编码后 URL 解析器仍会归一化点段，
/// 从而把 `/rooms/..` 变成 `/api/v1/`，命中错误路由）。
fn validate_room_id(room_id: &str) -> Result<(), String> {
    let trimmed = room_id.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err("房间 ID 非法".to_string());
    }
    Ok(())
}

/// 清空 WS 事件缓冲中的旧房间成员快照（切房/退出/删除时调用），
/// 避免把上一个房间的 `room:members` 当成本房间成员返回给前端。
async fn clear_member_snapshot(state: &AppState) {
    let mut buf = state.ws.event_buffer.lock().await;
    // 只移除旧房间的成员快照，保留其它待重放事件（音乐/信令等），
    // 避免切房/退出时把前端尚未消费的事件一并丢掉。
    buf.retain(|e| e.get("type").and_then(|v| v.as_str()) != Some("room:members"));
}

// ============ Tauri commands ============

/// 获取活跃的自习室列表（REST GET /api/v1/rooms）
#[tauri::command]
pub async fn study_room_get_active(
    state: State<'_, AppState>,
    public_only: bool,
) -> Result<Vec<StudyRoom>, String> {
    let token = require_token(&state).await?;
    let _ = public_only; // 服务器 /rooms 默认返回公开房间

    let (status, body) = match server_api::get("/api/v1/rooms", Some(&token)).await {
        Ok(r) => r,
        Err(e) => return Err(e),
    };
    if status != 200 {
        return Err(format!("获取自习室列表失败 (HTTP {})", status));
    }

    let value = server_api::parse_json(&body)?;
    let rooms: Vec<StudyRoom> = value
        .get("rooms")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(parse_room_value).collect())
        .unwrap_or_default();
    Ok(rooms)
}

/// 创建自习室（WebSocket room:create，password 非空则为私密房间）
#[tauri::command]
pub async fn study_room_create(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    description: String,
    password: String,
) -> Result<StudyRoom, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("自习室名称不能为空".to_string());
    }
    if name.len() > 100 {
        return Err("自习室名称不能超过 100 字符".to_string());
    }

    let session = require_session(&state)?;
    let token = require_token(&state).await?;

    // 新房间创建后服务器不会立刻广播 room:members；先清掉旧房间快照，避免串台。
    clear_member_snapshot(&state).await;

    let params = serde_json::json!({
        "name": name,
        "max_members": 50,
        "password": password,
        "description": description,
    });
    let resp = ws::request(&app, &state.ws, &token, "room:create", params).await?;

    // 服务端返回 room:created { room: {...} } 或 error
    if resp.get("type").and_then(|v| v.as_str()) == Some("error") {
        let err = resp.get("error").and_then(|v| v.as_str()).unwrap_or("创建失败");
        return Err(err.to_string());
    }

    let room_val = resp.get("room").cloned().unwrap_or(resp.clone());
    let mut room = parse_room_value(&room_val);
    room.creator_name = Some(session.username);
    room.member_count = Some(1);
    room.has_password = Some(!password.is_empty());
    // 请求期间可能还有旧房间的在途 room:members 广播，返回前再清一次
    clear_member_snapshot(&state).await;
    Ok(room)
}

/// 加入自习室（WebSocket room:join，私密房间需传 password）
#[tauri::command]
pub async fn study_room_join(
    app: AppHandle,
    state: State<'_, AppState>,
    room_id: String,
    password: String,
) -> Result<(), String> {
    let _session = require_session(&state)?;
    let token = require_token(&state).await?;

    // 清掉旧房间快照；随后 room:join 触发的 room:members 广播会成为最新快照
    clear_member_snapshot(&state).await;

    let params = serde_json::json!({ "room_id": room_id, "password": password });
    let resp = ws::request(&app, &state.ws, &token, "room:join", params).await?;

    if resp.get("type").and_then(|v| v.as_str()) == Some("error") {
        let err = resp.get("error").and_then(|v| v.as_str()).unwrap_or("加入失败");
        return Err(err.to_string());
    }
    Ok(())
}

/// 退出自习室（WebSocket room:leave）
#[tauri::command]
pub async fn study_room_leave(
    app: AppHandle,
    state: State<'_, AppState>,
    room_id: String,
) -> Result<(), String> {
    let _session = require_session(&state)?;
    let token = require_token(&state).await?;

    let params = serde_json::json!({ "room_id": room_id });
    ws::send(&app, &state.ws, &token, "room:leave", params).await?;
    clear_member_snapshot(&state).await;
    Ok(())
}

/// 获取自习室详情（REST GET /api/v1/rooms/:id，含 owner_id 供房主判断）
#[tauri::command]
pub async fn study_room_get_detail(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<StudyRoom, String> {
    let token = require_token(&state).await?;
    validate_room_id(&room_id)?;

    let path = format!("/api/v1/rooms/{}", encode_path_segment(&room_id));
    let (status, body) = match server_api::get(&path, Some(&token)).await {
        Ok(r) => r,
        Err(e) => return Err(e),
    };
    if status != 200 {
        return Err(format!("获取自习室详情失败 (HTTP {})", status));
    }

    let value = server_api::parse_json(&body)?;
    Ok(parse_room_value(&value))
}

/// 删除自习室（REST DELETE /api/v1/rooms/:id，仅房主）
#[tauri::command]
pub async fn study_room_delete(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<bool, String> {
    let token = require_token(&state).await?;
    validate_room_id(&room_id)?;

    let path = format!("/api/v1/rooms/{}", encode_path_segment(&room_id));
    let (status, resp_body) = match server_api::delete(&path, Some(&token)).await {
        Ok(r) => r,
        Err(e) => return Err(format!("删除自习室失败: {}", e)),
    };

    if status == 204 || status == 200 {
        clear_member_snapshot(&state).await;
        Ok(true)
    } else {
        let err = server_api::parse_json(&resp_body)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| format!("删除自习室失败 (HTTP {})", status));
        Err(err)
    }
}

/// 更新自习室（REST PUT /api/v1/rooms/:id，仅房主）：公开/私密切换、名称、描述、密码
#[tauri::command]
pub async fn study_room_update(
    state: State<'_, AppState>,
    room_id: String,
    is_public: Option<bool>,
    name: Option<String>,
    description: Option<String>,
    password: Option<String>,
) -> Result<bool, String> {
    let token = require_token(&state).await?;
    validate_room_id(&room_id)?;

    let mut body = serde_json::Map::new();
    if let Some(v) = is_public {
        body.insert("is_public".to_string(), serde_json::json!(v));
    }
    if let Some(v) = name {
        body.insert("name".to_string(), serde_json::json!(v));
    }
    if let Some(v) = description {
        body.insert("description".to_string(), serde_json::json!(v));
    }
    if let Some(v) = password {
        body.insert("password".to_string(), serde_json::json!(v));
    }
    if body.is_empty() {
        return Err("没有需要更新的字段".to_string());
    }

    let path = format!("/api/v1/rooms/{}", encode_path_segment(&room_id));
    let (status, resp_body) =
        match server_api::put(&path, &serde_json::Value::Object(body), Some(&token)).await {
            Ok(r) => r,
            Err(e) => return Err(format!("更新自习室失败: {}", e)),
        };

    if status == 200 {
        Ok(true)
    } else {
        let err = server_api::parse_json(&resp_body)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| format!("更新自习室失败 (HTTP {})", status));
        Err(err)
    }
}

/// 获取自习室今日排名（REST GET /rooms/:id/leaderboard）
#[tauri::command]
pub async fn study_room_get_ranking(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<Vec<StudyRoomRankingEntry>, String> {
    let token = require_token(&state).await?;
    validate_room_id(&room_id)?;

    let path = format!(
        "/api/v1/rooms/{}/leaderboard?period=today",
        encode_path_segment(&room_id)
    );
    let (status, body) = match server_api::get(&path, Some(&token)).await {
        Ok(r) => r,
        Err(e) => return Err(e),
    };
    if status != 200 {
        return Err(format!("获取排名失败 (HTTP {})", status));
    }

    let value = server_api::parse_json(&body)?;
    let entries: Vec<Value> = value
        .get("leaderboard")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(build_ranking(&entries))
}

/// 获取自习室在线成员列表
///
/// 服务器无独立 REST 接口，成员列表由 `room:join` / `room:members` 推送。
/// 这里返回 `event_buffer` 里最近一次 `room:members` 快照（真实成员），
/// 前端据此判断"自己是否仍在成员列表"并自动 rejoin；不再返回空数组导致掉线自愈死代码。
///
/// 注意：旧实现每次调用都发 `presence:update{status:"idle"}`，会把正在专注的成员
/// 每 15s 重置为空闲；现在只读快照，状态上报由 `study_room_update_status(status)` 负责。
#[tauri::command]
pub async fn study_room_get_members(
    state: State<'_, AppState>,
    room_id: String,
) -> Result<Vec<StudyRoomMember>, String> {
    let _session = require_session(&state)?;
    let _token = require_token(&state).await?;
    validate_room_id(&room_id)?;

    let events = state.ws.event_buffer.lock().await.clone();
    Ok(parse_members_event(&events))
}

/// 上传今日专注统计（番茄钟完成时调用）
///
/// 服务器协议：room:pomo_done { mode }，服务端负责统计排行。
#[tauri::command]
pub async fn study_room_upload_stats(
    app: AppHandle,
    state: State<'_, AppState>,
    room_id: String,
    today_minutes: u32,
    today_count: u32,
) -> Result<bool, String> {
    let _session = require_session(&state)?;
    let token = require_token(&state).await?;

    let mode = if today_count > 0 { "focus" } else { "short_break" };
    let params = serde_json::json!({
        "room_id": room_id,
        "mode": mode,
        "duration": today_minutes * 60,
    });
    ws::send(&app, &state.ws, &token, "room:pomo_done", params)
        .await
        .map_err(|e| format!("上传统计失败: {}", e))?;
    Ok(true)
}

/// 心跳 / 专注状态上报
///
/// - `status` 为 `None`：发送 `ping`（保持 WS 活跃，不改服务端记录的专注状态）
/// - `status` 为 `Some`：发送 `presence:update { room_id, status }`（由计时器状态驱动）
#[tauri::command]
pub async fn study_room_update_status(
    app: AppHandle,
    state: State<'_, AppState>,
    room_id: String,
    status: Option<String>,
) -> Result<bool, String> {
    let _session = require_session(&state)?;
    let token = require_token(&state).await?;
    validate_room_id(&room_id)?;

    match status {
        Some(raw) => {
            let status = normalize_presence_status(&raw);
            let params = serde_json::json!({ "room_id": room_id, "status": status });
            ws::send(&app, &state.ws, &token, "presence:update", params)
                .await
                .map_err(|e| format!("状态上报失败: {}", e))?;
        }
        None => {
            let params = serde_json::json!({ "room_id": room_id });
            ws::send(&app, &state.ws, &token, "ping", params)
                .await
                .map_err(|e| format!("心跳失败: {}", e))?;
        }
    }
    Ok(true)
}

// ============ 单元测试 ============

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_room_value_full() {
        let row = serde_json::json!({
            "id": "abc-123",
            "name": "专注自习室",
            "description": "一起学习",
            "owner_id": "u-42",
            "is_public": true,
            "has_password": false
        });
        let room = parse_room_value(&row);
        assert_eq!(room.id, "abc-123");
        assert_eq!(room.name, "专注自习室");
        assert_eq!(room.description.as_deref(), Some("一起学习"));
        assert_eq!(room.owner_id.as_deref(), Some("u-42"));
        assert_eq!(room.is_public, Some(true));
        assert_eq!(room.has_password, Some(false));
        assert!(room.creator_name.is_none());
        assert!(room.member_count.is_none());
    }

    #[test]
    fn test_parse_room_value_missing_fields() {
        let row = serde_json::json!({ "id": "r2", "name": "minimal" });
        let room = parse_room_value(&row);
        assert_eq!(room.id, "r2");
        assert_eq!(room.name, "minimal");
        assert!(room.description.is_none());
        assert!(room.is_public.is_none());
        assert!(room.has_password.is_none());
    }

    #[test]
    fn test_build_ranking_assigns_rank_by_order() {
        let entries = vec![
            serde_json::json!({ "nickname": "alice", "focus_seconds": 7200 }),
            serde_json::json!({ "nickname": "bob", "focus_seconds": 5400 }),
            serde_json::json!({ "nickname": "carol", "focus_seconds": 1800 }),
        ];
        let ranking = build_ranking(&entries);
        assert_eq!(ranking.len(), 3);
        assert_eq!(ranking[0].username, "alice");
        assert_eq!(ranking[0].today_minutes, 120);
        assert_eq!(ranking[0].rank, 1);
        assert_eq!(ranking[1].rank, 2);
        assert_eq!(ranking[2].rank, 3);
    }

    #[test]
    fn test_build_ranking_empty() {
        let ranking = build_ranking(&[]);
        assert!(ranking.is_empty());
    }

    #[test]
    fn test_build_ranking_missing_fields() {
        let entries = vec![serde_json::json!({})];
        let ranking = build_ranking(&entries);
        assert_eq!(ranking[0].username, "未知用户");
        assert_eq!(ranking[0].today_minutes, 0);
        assert_eq!(ranking[0].rank, 1);
    }

    #[test]
    fn test_study_room_camel_case_serialization() {
        let room = StudyRoom {
            id: "r1".to_string(),
            name: "test".to_string(),
            description: Some("desc".to_string()),
            owner_id: Some("u-42".to_string()),
            creator_name: Some("alice".to_string()),
            member_count: Some(3),
            is_public: Some(true),
            has_password: Some(false),
        };
        let json = serde_json::to_string(&room).expect("序列化应成功");
        assert!(json.contains("\"creatorName\""));
        assert!(json.contains("\"memberCount\""));
        assert!(json.contains("\"isPublic\""));
        assert!(json.contains("\"hasPassword\""));
        assert!(json.contains("\"ownerId\""));
        assert!(!json.contains("creator_name"));
        assert!(!json.contains("member_count"));
    }

    #[test]
    fn test_study_room_member_camel_case_serialization() {
        let member = StudyRoomMember {
            user_id: "u-1".to_string(),
            username: "alice".to_string(),
            today_minutes: Some(30),
            online: Some(true),
            status: Some("focusing".to_string()),
        };
        let json = serde_json::to_string(&member).expect("序列化应成功");
        assert!(json.contains("\"userId\""));
        assert!(json.contains("\"todayMinutes\""));
        assert!(json.contains("\"status\""));
        assert!(!json.contains("user_id"));
    }

    #[test]
    fn test_ranking_entry_camel_case_serialization() {
        let entry = StudyRoomRankingEntry {
            username: "alice".to_string(),
            today_minutes: 30,
            rank: 1,
        };
        let json = serde_json::to_string(&entry).expect("序列化应成功");
        assert!(json.contains("\"todayMinutes\""));
        assert!(!json.contains("today_minutes"));
    }

    #[test]
    fn test_encode_path_segment_blocks_path_and_query_injection() {
        // UUID/普通 id 保持原样
        assert_eq!(
            encode_path_segment("550e8400-e29b-41d4-a716-446655440000"),
            "550e8400-e29b-41d4-a716-446655440000"
        );
        // ../ 与 ?/# 不能穿透/截断 URL 路径
        assert_eq!(encode_path_segment("../admin"), "..%2Fadmin");
        assert_eq!(encode_path_segment("a?x=1#y"), "a%3Fx%3D1%23y");
        // 中文按 UTF-8 字节编码
        assert_eq!(encode_path_segment("房间"), "%E6%88%BF%E9%97%B4");
    }

    #[test]
    fn test_validate_room_id_rejects_empty_and_dot_segments() {
        assert!(validate_room_id("").is_err());
        assert!(validate_room_id("   ").is_err());
        assert!(validate_room_id(".").is_err());
        assert!(validate_room_id("..").is_err());
        assert!(validate_room_id("550e8400-e29b-41d4-a716-446655440000").is_ok());
        assert!(validate_room_id("room-123").is_ok());
    }

    #[test]
    fn test_parse_members_event_returns_latest_snapshot() {
        let events = vec![
            serde_json::json!({ "type": "room:member_joined", "user": { "id": "u-1", "username": "alice" } }),
            serde_json::json!({
                "type": "room:members",
                "members": [{ "userId": "u-1", "username": "alice", "online": true }]
            }),
            serde_json::json!({
                "type": "room:members",
                "members": [
                    { "userId": "u-1", "username": "alice", "online": true, "status": "focusing", "todayMinutes": 45 },
                    { "userId": "u-2", "username": "bob", "online": false }
                ]
            }),
        ];
        let members = parse_members_event(&events);
        assert_eq!(members.len(), 2);
        assert_eq!(members[0].user_id, "u-1");
        assert_eq!(members[0].username, "alice");
        assert_eq!(members[0].online, Some(true));
        assert_eq!(members[0].status.as_deref(), Some("focusing"));
        assert_eq!(members[0].today_minutes, Some(45));
        assert_eq!(members[1].user_id, "u-2");
        assert_eq!(members[1].online, Some(false));
        assert!(members[1].status.is_none());
        assert!(members[1].today_minutes.is_none());
    }

    #[test]
    fn test_parse_members_event_supports_snake_case_and_skips_invalid() {
        let events = vec![
            serde_json::json!({ "type": "room:members", "members": "not-an-array" }),
            serde_json::json!({
                "type": "room:members",
                "members": [
                    { "user_id": "u-1", "username": "alice", "today_minutes": 30, "status": "short_break" },
                    { "userId": "", "username": "ghost" },
                    "invalid"
                ]
            }),
        ];
        let members = parse_members_event(&events);
        assert_eq!(members.len(), 1);
        assert_eq!(members[0].user_id, "u-1");
        assert_eq!(members[0].username, "alice");
        assert_eq!(members[0].today_minutes, Some(30));
        assert_eq!(members[0].status.as_deref(), Some("short_break"));
        // 缺省 online 时保持 None（前端按"非 false 即在线"渲染）
        assert!(members[0].online.is_none());
    }

    #[test]
    fn test_parse_members_event_empty_or_missing_snapshot() {
        assert!(parse_members_event(&[]).is_empty());
        let events = vec![
            serde_json::json!({ "type": "pong", "server_time": 1 }),
            serde_json::json!({ "type": "room:member_left", "user_id": "u-1" }),
        ];
        assert!(parse_members_event(&events).is_empty());
    }

    #[test]
    fn test_normalize_presence_status() {
        assert_eq!(normalize_presence_status("focusing"), "focusing");
        assert_eq!(normalize_presence_status("short_break"), "short_break");
        assert_eq!(normalize_presence_status("long_break"), "long_break");
        assert_eq!(normalize_presence_status("idle"), "idle");
        // 未知/空白值回退 idle，不把任意字符串透传给房间其他成员
        assert_eq!(normalize_presence_status(""), "idle");
        assert_eq!(normalize_presence_status("hacked"), "idle");
        assert_eq!(normalize_presence_status("  focusing "), "focusing");
    }
}
