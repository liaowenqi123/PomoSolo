//! 云端认证 commands
//!
//! 对接自建服务器 API（server-planning/API-implementation.md），
//! 替代原来的 Supabase REST 直连。
//!
//! 认证流程：
//! 1. 登录/注册 → 服务器返回 JWT access_token + refresh_token
//! 2. token 存于 AppState.tokens（内存），后续请求带 `Authorization: Bearer`
//! 3. 会话恢复：内存 token 无效时，用本地凭据（username+password）自动登录

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::modules::cloud_auth;
use crate::modules::data_manager;
use crate::modules::server_api;
use crate::state::{AppState, ChartsState};

// ============ 本地凭据 commands ============

#[tauri::command]
pub async fn save_credentials(
    app: AppHandle,
    username: String,
    password: String,
    auto_login: bool,
) -> Result<(), String> {
    cloud_auth::save_credentials(&app, &username, &password, auto_login)
}

/// 返回给前端的本地凭据。
///
/// `password` 为后端解密后的明文，仅用于「记住密码」回填登录表单（经 IPC 返回，不再落盘）；
/// 没有保存过密码时为 None。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedCredentials {
    pub username: String,
    /// 解密后的明文密码（仅用于回填登录表单，不落盘）
    pub password: Option<String>,
    pub password_encrypted: Option<String>,
    pub client_id: Option<String>,
    pub auto_login: bool,
}

impl From<cloud_auth::Credentials> for SavedCredentials {
    fn from(c: cloud_auth::Credentials) -> Self {
        Self {
            username: c.username,
            password: c.password,
            password_encrypted: c.password_encrypted,
            client_id: c.client_id,
            auto_login: c.auto_login.unwrap_or(false),
        }
    }
}

#[tauri::command]
pub async fn load_credentials(app: AppHandle) -> Result<Option<SavedCredentials>, String> {
    let creds = cloud_auth::load_credentials(&app)?;
    Ok(creds.map(SavedCredentials::from))
}

#[tauri::command]
pub async fn clear_credentials(app: AppHandle) -> Result<(), String> {
    cloud_auth::clear_credentials(&app)
}

// ============ 云端登录/注册 commands ============

/// 服务器返回的 user 对象（字段按 API 文档，宽松解析）
#[derive(Debug, Deserialize)]
struct ApiUser {
    id: String,
    #[serde(default)]
    username: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    nickname: Option<String>,
    /// 管理员标识（服务器 /auth/login 响应已返回，用于云端拉取 DeepSeek Key）
    #[serde(default)]
    admin: bool,
}

/// 服务器返回的认证响应
#[derive(Debug, Deserialize)]
struct ApiAuthResponse {
    user: ApiUser,
    access_token: String,
    refresh_token: String,
}

/// 登录返回值（与前端 src/api/auth.ts 的 LoginResult 对齐）
#[derive(Debug, Serialize)]
pub struct LoginResult {
    pub success: bool,
    pub user: Option<cloud_auth::Session>,
    pub error: Option<String>,
}

/// 注册返回值（与前端 src/api/auth.ts 的 RegisterResult 对齐）
#[derive(Debug, Serialize)]
pub struct RegisterResult {
    pub success: bool,
    pub error: Option<String>,
}

/// 连接测试返回值（与前端 src/api/auth.ts 的 ConnectionTestResult 对齐）
#[derive(Debug, Serialize)]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub latency: Option<u64>,
    pub error: Option<String>,
}

/// 从 API user 构造 Session（admin 字段取自服务器响应）
fn api_user_to_session(user: ApiUser) -> cloud_auth::Session {
    cloud_auth::Session {
        id: user.id,
        username: if !user.username.is_empty() {
            user.username
        } else {
            user.nickname.unwrap_or_default()
        },
        admin: user.admin,
    }
}

/// 登录结果分类（内部使用）。
///
/// 关键区别：`InvalidCredentials` 表示服务器明确判定账号/密码失效（401、账号不存在、
/// 密码错误），只有这种情况才允许自动登录清除本地凭据；`Transient` 表示网络错误、
/// 超时、5xx、响应格式异常等临时故障，必须保留本地凭据以便下次启动/重试。
#[derive(Debug, Clone)]
enum LoginOutcome {
    Success {
        session: cloud_auth::Session,
        access_token: String,
        refresh_token: String,
    },
    /// 明确的凭据失效：401 / 账号不存在 / 密码错误
    InvalidCredentials(String),
    /// 临时故障：网络错误 / 超时 / 5xx / 响应格式异常
    Transient(String),
}

impl LoginOutcome {
    /// 自动登录失败时是否应清除本地保存的凭据（仅明确的凭据失效才清）。
    fn should_clear_credentials(&self) -> bool {
        matches!(self, LoginOutcome::InvalidCredentials(_))
    }

    /// 失败时的用户可读错误信息（成功时为空串）。
    fn error_message(&self) -> String {
        match self {
            LoginOutcome::Success { .. } => String::new(),
            LoginOutcome::InvalidCredentials(msg) | LoginOutcome::Transient(msg) => msg.clone(),
        }
    }
}

/// 判断 HTTP 失败是否属于「明确的凭据失效」（可安全清除本地凭据）。
///
/// - 401：未认证（用户名/密码错误、账号不存在等）→ 凭据失效；
/// - 5xx / 429 / 408：服务器/网络侧临时故障 → 绝不清凭据；
/// - 其他 4xx：仅当服务器错误信息明确指向账号/密码问题时才视为凭据失效。
fn is_explicit_credential_failure(status: u16, error: &str) -> bool {
    if status == 401 {
        return true;
    }
    if status >= 500 || status == 408 || status == 429 || status == 0 {
        return false;
    }
    let lower = error.to_lowercase();
    const MARKERS: [&str; 6] = [
        "密码错误",
        "账号不存在",
        "用户不存在",
        "用户名或密码错误",
        "用户名不存在",
        "invalid credentials",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
}

/// 解析 200 登录响应
fn parse_login_success(body: &str) -> Result<(cloud_auth::Session, String, String), String> {
    let auth: ApiAuthResponse =
        serde_json::from_str(body).map_err(|e| format!("响应格式错误: {}", e))?;
    Ok((
        api_user_to_session(auth.user),
        auth.access_token,
        auth.refresh_token,
    ))
}

/// 把一次登录 HTTP 调用的结果分类（纯函数，便于单测）。
///
/// 注意：网络错误（`Err`）、非 200 的 5xx/429 以及 200 但响应格式异常都归为
/// `Transient`，调用方不得据此清本地凭据。
fn interpret_login_response(result: Result<(u16, String), String>) -> LoginOutcome {
    let (status, body) = match result {
        Ok(r) => r,
        Err(e) => {
            return LoginOutcome::Transient(format!("网络请求失败，请检查网络后重试（{}）", e))
        }
    };

    if status == 200 {
        return match parse_login_success(&body) {
            Ok((session, access_token, refresh_token)) => LoginOutcome::Success {
                session,
                access_token,
                refresh_token,
            },
            // 服务器已返回 200 但响应异常：不能判定为凭据失效，按临时故障处理
            Err(e) => LoginOutcome::Transient(format!("登录响应异常，请稍后重试（{}）", e)),
        };
    }

    let server_error = server_api::parse_json(&body).ok().and_then(|v| {
        v.get("error")
            .and_then(|e| e.as_str())
            .map(|s| s.to_string())
    });

    if is_explicit_credential_failure(status, server_error.as_deref().unwrap_or("")) {
        return LoginOutcome::InvalidCredentials(
            server_error.unwrap_or_else(|| "用户名或密码错误".to_string()),
        );
    }

    if status >= 500 {
        return LoginOutcome::Transient(
            server_error
                .unwrap_or_else(|| format!("服务器暂时不可用 (HTTP {})，请稍后重试", status)),
        );
    }

    LoginOutcome::Transient(
        server_error.unwrap_or_else(|| format!("登录失败 (HTTP {})，请稍后重试", status)),
    )
}

/// 清空 ChartsState 内存中的 DeepSeek Key（不触碰 data.json 的本地模式 Key）。
async fn clear_charts_api_key(charts_state: &ChartsState) {
    let mut guard = charts_state.inner.lock().await;
    guard.api_key = None;
}

/// 认证状态发生变化（登录/登出/切换模式）时代际 +1，使迟到 Key 同步失效。
fn bump_auth_epoch(charts_state: &ChartsState) {
    charts_state
        .auth_epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}

/// 仅当认证代际未变化时清空 Key，避免迟到的 401/403 响应清掉新会话刚注入的 Key。
async fn clear_charts_api_key_if_current(
    charts_state: &ChartsState,
    epoch: u64,
) -> bool {
    let mut guard = charts_state.inner.lock().await;
    if charts_state.auth_epoch.load(std::sync::atomic::Ordering::SeqCst) != epoch {
        return false;
    }
    guard.api_key = None;
    true
}

/// 清空云端会话相关内存状态：tokens + 会话 + 管理员注入的 DeepSeek Key。
async fn clear_cloud_auth_state(state: &AppState, charts_state: &ChartsState) {
    bump_auth_epoch(charts_state);
    server_api::clear_tokens(&state.tokens).await;
    if let Ok(mut guard) = state.cloud_session.lock() {
        *guard = None;
    }
    clear_charts_api_key(charts_state).await;
}

/// 云端模式下同步 DeepSeek API Key 到 ChartsState 内存
///
/// 仅 admin 用户：登录/恢复会话成功后调用服务器 `GET /api/v1/config/deepseek-key`，
/// 把返回的 Key 注入 `ChartsState.inner.api_key`，供 download_song / AI 助手复用。
/// 接口失败或非 admin 时静默跳过（不影响登录流程）。
async fn sync_deepseek_key(state: &State<'_, AppState>, app: &AppHandle) {
    let is_admin = {
        let guard = match state.cloud_session.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        guard.as_ref().map(|s| s.admin).unwrap_or(false)
    };
    if !is_admin {
        return;
    }

    let token = server_api::get_valid_access_token(&state.tokens).await;
    let charts_state = app.state::<ChartsState>();
    // 记录发起同步时的认证代际；网络请求期间若登出/换号/切模式，回包必须丢弃。
    let epoch = charts_state
        .auth_epoch
        .load(std::sync::atomic::Ordering::SeqCst);
    let (status, resp_body) = match server_api::get("/api/v1/config/deepseek-key", token.as_deref()).await
    {
        Ok(r) => r,
        // 网络错误/超时：保留现有内存 Key，下次恢复会话时再试
        Err(_) => return,
    };
    // 401/403：会话已无权限（不再是 admin 或 token 失效）→ 清掉旧 Key，避免继续使用
    if status == 401 || status == 403 {
        if clear_charts_api_key_if_current(&charts_state, epoch).await {
            eprintln!(
                "[cloud_auth] 拉取 DeepSeek Key 被拒绝 (HTTP {})，已清空内存 Key",
                status
            );
        }
        return;
    }
    if status != 200 {
        // 5xx 等临时故障：保留旧 Key，下次恢复会话再试
        eprintln!("[cloud_auth] 拉取 DeepSeek Key 失败 (HTTP {})", status);
        return;
    }

    let key = server_api::parse_json(&resp_body)
        .ok()
        .and_then(|v| {
            v.get("api_key")
                .and_then(|k| k.as_str())
                .map(|s| s.to_string())
        })
        .filter(|s| !s.is_empty());
    let mut guard = charts_state.inner.lock().await;
    // 持锁后再次校验代际：若期间已登出/换号/切模式，旧回包绝不能写回 Key。
    if charts_state.auth_epoch.load(std::sync::atomic::Ordering::SeqCst) != epoch {
        eprintln!("[cloud_auth] 认证状态已变化，丢弃迟到的 DeepSeek Key 同步");
        return;
    }
    match key {
        Some(key) => {
            guard.api_key = Some(key);
            eprintln!("[cloud_auth] 已注入 DeepSeek Key 到 ChartsState");
        }
        None => {
            // 服务器返回 200 但没有 Key（已被移除）→ 清空，避免沿用旧 Key
            guard.api_key = None;
            eprintln!("[cloud_auth] 服务器未下发 DeepSeek Key，已清空内存 Key");
        }
    }
}

/// 登录：调用自建 API，成功后保存 tokens + session，并同步 DeepSeek Key
#[tauri::command]
pub async fn cloud_login(
    state: State<'_, AppState>,
    app: AppHandle,
    username: String,
    password: String,
) -> Result<LoginResult, String> {
    match perform_login(&state, &app, &username, &password).await? {
        LoginOutcome::Success { session, .. } => Ok(LoginResult {
            success: true,
            user: Some(session),
            error: None,
        }),
        LoginOutcome::InvalidCredentials(msg) | LoginOutcome::Transient(msg) => Ok(LoginResult {
            success: false,
            user: None,
            error: Some(msg),
        }),
    }
}

/// 登录核心逻辑（供 cloud_login 和自动登录复用）。
///
/// 返回分类后的 `LoginOutcome`：调用方据此区分「凭据失效」与「临时故障」，
/// 只有前者才允许清除本地凭据。
async fn perform_login(
    state: &State<'_, AppState>,
    app: &AppHandle,
    username: &str,
    password: &str,
) -> Result<LoginOutcome, String> {
    let body = serde_json::json!({
        "username": username,
        "password": password,
    });

    let outcome =
        interpret_login_response(server_api::post("/api/v1/auth/login", &body, None).await);

    if let LoginOutcome::Success {
        session,
        access_token,
        refresh_token,
    } = &outcome
    {
        // 保存 tokens + session
        server_api::set_tokens(&state.tokens, access_token, refresh_token).await;
        {
            let mut guard = state.cloud_session.lock().map_err(|e| e.to_string())?;
            *guard = Some(session.clone());
        }

        // 无论新会话是 admin 还是普通账号，先清空旧会话可能残留的 DeepSeek Key，
        // 避免「admin 登出/换普通账号后仍能用旧 Key」；admin 再按需重新注入。
        let charts_state = app.state::<ChartsState>();
        bump_auth_epoch(&charts_state);
        clear_charts_api_key(&charts_state).await;

        if session.admin {
            sync_deepseek_key(state, app).await;
        }
    }

    Ok(outcome)
}

/// 注册：调用自建 API
#[tauri::command]
pub async fn cloud_register(
    username: String,
    password: String,
) -> Result<RegisterResult, String> {
    if username.trim().len() < 2 {
        return Ok(RegisterResult {
            success: false,
            error: Some("用户名至少需要2个字符".to_string()),
        });
    }
    if password.len() < 6 {
        return Ok(RegisterResult {
            success: false,
            error: Some("密码至少需要6个字符".to_string()),
        });
    }

    let body = serde_json::json!({
        "username": username,
        "password": password,
    });

    let (status, resp_body) = match server_api::post("/api/v1/auth/register", &body, None).await {
        Ok(r) => r,
        Err(e) => {
            return Ok(RegisterResult {
                success: false,
                error: Some(e),
            });
        }
    };

    if status == 201 || status == 200 {
        return Ok(RegisterResult {
            success: true,
            error: None,
        });
    }

    // 409 = 用户名已存在；其余解析服务器 error 字段
    let error = server_api::parse_json(&resp_body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|s| s.to_string()))
        .unwrap_or_else(|| {
            if status == 409 {
                "用户名已注册".to_string()
            } else {
                format!("注册失败 (HTTP {})", status)
            }
        });

    Ok(RegisterResult {
        success: false,
        error: Some(error),
    })
}

/// 退出登录：调用服务器使 refresh token 失效 + 清理本地
#[tauri::command]
pub async fn cloud_logout(state: State<'_, AppState>, app: AppHandle) -> Result<(), String> {
    // 通知服务器作废 refresh token
    let refresh = server_api::get_refresh_token(&state.tokens).await;
    if let Some(rt) = refresh {
        let body = serde_json::json!({ "refresh_token": rt });
        let _ = server_api::post("/api/v1/auth/logout", &body, None).await;
    }

    // 清理本地 tokens + session + 管理员注入的 DeepSeek Key
    // （登出后 AI / 下载不得继续使用旧 Key）
    let charts_state = app.state::<ChartsState>();
    clear_cloud_auth_state(&state, &charts_state).await;
    Ok(())
}

/// 获取当前会话
///
/// 1. 有 access token + 内存会话 → 直接返回
/// 2. 无内存会话 → 尝试用本地凭据自动登录（username+password → /auth/login）
/// 3. 否则返回 None
#[tauri::command]
pub async fn cloud_get_session(
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<Option<cloud_auth::Session>, String> {
    // 1. 内存会话存在则直接返回（admin 用户顺带确保 DeepSeek Key 已同步）
    {
        // 在独立作用域内取会话快照，确保 MutexGuard 在 await 前释放（guard 非 Send）
        let snapshot = {
            let guard = state.cloud_session.lock().map_err(|e| e.to_string())?;
            guard.as_ref().map(|s| (s.clone(), s.admin))
        };
        if let Some((session, is_admin)) = snapshot {
            if is_admin {
                sync_deepseek_key(&state, &app).await;
            }
            return Ok(Some(session));
        }
    }

    // 2. 内存会话为空：尝试用本地凭据自动登录
    let creds = match cloud_auth::load_credentials(&app) {
        Ok(Some(c)) => c,
        _ => return Ok(None),
    };

    if !creds.auto_login.unwrap_or(false) {
        return Ok(None);
    }

    let (username, password) = match (creds.username, creds.password) {
        (u, Some(p)) if !u.is_empty() && !p.is_empty() => (u, p),
        _ => return Ok(None),
    };

    eprintln!("[cloud_auth] 内存会话为空，尝试用本地凭据自动登录: {}", username);

    // 自动登录：perform_login 成功时已负责清旧 Key + admin 注入新 Key
    match perform_login(&state, &app, &username, &password).await {
        Ok(LoginOutcome::Success { session, .. }) => {
            eprintln!("[cloud_auth] 自动登录成功");
            Ok(Some(session))
        }
        Ok(outcome) if outcome.should_clear_credentials() => {
            // 仅明确的凭据失效（401 / 密码改了 / 账号删了）才清除本地凭据，避免反复尝试
            eprintln!(
                "[cloud_auth] 自动登录凭据失效: {}，清除本地凭据",
                outcome.error_message()
            );
            let _ = cloud_auth::clear_credentials(&app);
            Ok(None)
        }
        Ok(outcome) => {
            // 网络错误 / 超时 / 5xx：保留本地凭据，把可重试错误交给前端展示
            eprintln!(
                "[cloud_auth] 自动登录暂时失败: {}，保留本地凭据",
                outcome.error_message()
            );
            Err(format!(
                "自动登录暂时失败：{}（已保留本地凭据，请稍后重试）",
                outcome.error_message()
            ))
        }
        Err(e) => {
            // 内部异常（如锁中毒）——保留凭据，下次启动再试
            eprintln!("[cloud_auth] 自动登录内部异常: {}，保留本地凭据", e);
            Err(format!(
                "自动登录暂时失败：{}（已保留本地凭据，请稍后重试）",
                e
            ))
        }
    }
}

/// 测试服务器连接
#[tauri::command]
pub async fn cloud_test_connection() -> Result<ConnectionTestResult, String> {
    let start = std::time::Instant::now();

    // 服务器实际实现 /api/status（/api/v1/health 未实现，404）。
    // 依次尝试 /api/status → /api/v1/health，任一 200 视为连通。
    let endpoints = ["/api/status", "/api/v1/health"];
    let mut last_err: Option<String> = None;
    let mut last_status: u16 = 0;
    for ep in endpoints {
        match server_api::get(ep, None).await {
            Ok((status, _)) => {
                if status == 200 {
                    return Ok(ConnectionTestResult {
                        ok: true,
                        latency: Some(start.elapsed().as_millis() as u64),
                        error: None,
                    });
                }
                last_status = status;
            }
            Err(e) => last_err = Some(e),
        }
    }

    Ok(ConnectionTestResult {
        ok: false,
        latency: Some(start.elapsed().as_millis() as u64),
        error: Some(
            last_err.unwrap_or_else(|| format!("服务器未就绪 (HTTP {})", last_status)),
        ),
    })
}

// ============ API Key / API Mode commands ============

/// 读取本地模式 API Key
#[tauri::command]
pub async fn get_api_key(app: AppHandle) -> Result<Option<String>, String> {
    let data = data_manager::read_data(&app)?;
    Ok(data
        .get("apiKey")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string()))
}

/// 保存本地模式 API Key
///
/// 同时同步到 `ChartsState.inner.api_key`。
#[tauri::command]
pub async fn save_api_key(app: AppHandle, api_key: String) -> Result<bool, String> {
    let mut data = data_manager::read_data(&app)?;
    data["apiKey"] = serde_json::Value::String(api_key.clone());
    data_manager::write_data(&app, &data)?;

    let charts_state = app.state::<crate::state::ChartsState>();
    let mut guard = charts_state.inner.lock().await;
    guard.api_key = if api_key.is_empty() {
        None
    } else {
        Some(api_key)
    };

    Ok(true)
}

/// 读取 API 模式（"cloud" 或 "local"）
#[tauri::command]
pub async fn get_api_mode(app: AppHandle) -> Result<String, String> {
    let data = data_manager::read_data(&app)?;
    Ok(data
        .get("apiMode")
        .and_then(|v| v.as_str())
        .unwrap_or("cloud")
        .to_string())
}

/// 设置 API 模式
#[tauri::command]
pub async fn set_api_mode(app: AppHandle, mode: String) -> Result<bool, String> {
    let mut data = data_manager::read_data(&app)?;
    let previous = data
        .get("apiMode")
        .and_then(|v| v.as_str())
        .unwrap_or("cloud")
        .to_string();
    data["apiMode"] = serde_json::Value::String(mode.clone());
    data_manager::write_data(&app, &data)?;

    // 模式切换后旧模式的内存 Key 一律失效：云端 admin Key 不可带入本地，
    // 本地 Key 也不可在切回云端后继续使用（需重新登录 / 输入）。
    if previous != mode {
        let charts_state = app.state::<ChartsState>();
        bump_auth_epoch(&charts_state);
        clear_charts_api_key(&charts_state).await;
    }
    Ok(true)
}

// ============ 用户反馈 commands ============
//
// 对接自建 API /api/v1/feedback（替代 Supabase feedback 表）。

/// 反馈记录（与前端 src/api/feedback.ts 的 FeedbackItem 对齐）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackItem {
    pub id: i64,
    pub feedback_content: String,
    pub feedback_status: i64,
    pub create_time: Option<String>,
    pub remark: Option<String>,
}

/// 服务器返回的反馈行（字段名为 content/status/create_time）
#[derive(Debug, Deserialize)]
struct ApiFeedbackRow {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    content: String,
    #[serde(default)]
    status: i64,
    #[serde(default)]
    create_time: Option<String>,
    #[serde(default)]
    remark: Option<String>,
}

impl From<ApiFeedbackRow> for FeedbackItem {
    fn from(r: ApiFeedbackRow) -> Self {
        FeedbackItem {
            id: r.id,
            feedback_content: r.content,
            feedback_status: r.status,
            create_time: r.create_time,
            remark: r.remark,
        }
    }
}

/// 提交反馈
#[tauri::command]
pub async fn submit_feedback(
    state: State<'_, AppState>,
    content: String,
) -> Result<bool, String> {
    let content = content.trim();
    if content.is_empty() {
        return Err("反馈内容不能为空".to_string());
    }
    if content.len() > 500 {
        return Err("反馈内容不能超过 500 字".to_string());
    }

    // 需要登录
    let logged_in = {
        let guard = state.cloud_session.lock().map_err(|e| e.to_string())?;
        guard.is_some()
    };
    if !logged_in {
        return Err("请先登录后再提交反馈".to_string());
    }
    let token = server_api::get_valid_access_token(&state.tokens).await;

    let body = serde_json::json!({ "content": content });
    let (status, resp_body) = match server_api::post("/api/v1/feedback", &body, token.as_deref()).await
    {
        Ok(r) => r,
        Err(e) => return Err(format!("提交反馈失败: {}", e)),
    };

    if status == 201 || status == 200 {
        Ok(true)
    } else {
        let err = server_api::parse_json(&resp_body)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| format!("提交反馈失败 (HTTP {})", status));
        Err(err)
    }
}

/// 获取当前用户的反馈列表
#[tauri::command]
pub async fn get_user_feedbacks(state: State<'_, AppState>) -> Result<Vec<FeedbackItem>, String> {
    let logged_in = {
        let guard = state.cloud_session.lock().map_err(|e| e.to_string())?;
        guard.is_some()
    };
    if !logged_in {
        return Ok(Vec::new()); // 未登录返回空列表
    }
    let token = server_api::get_valid_access_token(&state.tokens).await;

    let (status, resp_body) = match server_api::get("/api/v1/feedback", token.as_deref()).await {
        Ok(r) => r,
        Err(e) => return Err(format!("查询反馈失败: {}", e)),
    };

    if !(status == 200) {
        return Err(format!("查询反馈失败 (HTTP {})", status));
    }

    let value = server_api::parse_json(&resp_body)?;
    let rows: Vec<ApiFeedbackRow> = value
        .get("feedbacks")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| serde_json::from_value(item.clone()).ok())
                .collect()
        })
        .unwrap_or_default();

    Ok(rows.into_iter().map(FeedbackItem::from).collect())
}

/// 删除指定反馈
#[tauri::command]
pub async fn delete_feedback(state: State<'_, AppState>, feedback_id: i64) -> Result<bool, String> {
    let logged_in = {
        let guard = state.cloud_session.lock().map_err(|e| e.to_string())?;
        guard.is_some()
    };
    if !logged_in {
        return Err("请先登录后再操作".to_string());
    }
    let token = server_api::get_valid_access_token(&state.tokens).await;

    let path = format!("/api/v1/feedback/{}", feedback_id);
    let (status, resp_body) = match server_api::delete(&path, token.as_deref()).await {
        Ok(r) => r,
        Err(e) => return Err(format!("删除反馈失败: {}", e)),
    };

    if status == 204 || status == 200 {
        Ok(true)
    } else {
        let err = server_api::parse_json(&resp_body)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| format!("删除反馈失败 (HTTP {})", status));
        Err(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn success_body(admin: bool) -> String {
        serde_json::json!({
            "user": { "id": "u-1", "username": "alice", "admin": admin },
            "access_token": "access-token",
            "refresh_token": "refresh-token"
        })
        .to_string()
    }

    // ===== 自动登录失败分类：仅明确凭据失效才清本地凭据 =====

    #[test]
    fn test_network_error_keeps_credentials() {
        let outcome = interpret_login_response(Err("请求失败: 网络不可达".to_string()));
        assert!(
            !outcome.should_clear_credentials(),
            "网络错误不得清本地凭据"
        );
        assert!(matches!(outcome, LoginOutcome::Transient(_)));
    }

    #[test]
    fn test_timeout_keeps_credentials() {
        let outcome = interpret_login_response(Err("请求失败: operation timed out".to_string()));
        assert!(!outcome.should_clear_credentials(), "超时不得清本地凭据");
        assert!(matches!(outcome, LoginOutcome::Transient(_)));
    }

    #[test]
    fn test_401_clears_credentials() {
        let outcome = interpret_login_response(Ok((
            401,
            r#"{"error":"用户名或密码错误"}"#.to_string(),
        )));
        assert!(outcome.should_clear_credentials(), "401 应清本地凭据");
        assert!(matches!(outcome, LoginOutcome::InvalidCredentials(_)));
        assert_eq!(outcome.error_message(), "用户名或密码错误");
    }

    #[test]
    fn test_account_not_found_error_clears_credentials() {
        let outcome = interpret_login_response(Ok((
            403,
            r#"{"error":"账号不存在"}"#.to_string(),
        )));
        assert!(
            outcome.should_clear_credentials(),
            "服务器明确返回账号不存在时应清凭据"
        );
    }

    #[test]
    fn test_5xx_keeps_credentials() {
        for status in [500u16, 502, 503, 504] {
            let outcome = interpret_login_response(Ok((status, "server error".to_string())));
            assert!(
                !outcome.should_clear_credentials(),
                "HTTP {} 属于临时故障，不得清本地凭据",
                status
            );
            assert!(matches!(outcome, LoginOutcome::Transient(_)));
        }
    }

    #[test]
    fn test_5xx_with_credential_like_body_still_keeps_credentials() {
        // 5xx 一律视为服务端临时故障，即使响应体里出现"密码错误"也不清凭据
        let outcome = interpret_login_response(Ok((
            500,
            r#"{"error":"密码错误"}"#.to_string(),
        )));
        assert!(!outcome.should_clear_credentials());
    }

    #[test]
    fn test_rate_limited_keeps_credentials() {
        let outcome = interpret_login_response(Ok((
            429,
            r#"{"error":"too many requests"}"#.to_string(),
        )));
        assert!(!outcome.should_clear_credentials());
        assert!(matches!(outcome, LoginOutcome::Transient(_)));
    }

    #[test]
    fn test_200_success_parses_session_tokens() {
        let outcome = interpret_login_response(Ok((200, success_body(true))));
        match outcome {
            LoginOutcome::Success {
                session,
                access_token,
                refresh_token,
            } => {
                assert_eq!(session.id, "u-1");
                assert_eq!(session.username, "alice");
                assert!(session.admin, "admin 字段应保留");
                assert_eq!(access_token, "access-token");
                assert_eq!(refresh_token, "refresh-token");
            }
            other => panic!("应判定为成功，实际: {:?}", other),
        }
    }

    #[test]
    fn test_200_malformed_response_is_transient() {
        // 200 但响应体损坏：不能判定为凭据失效，否则会误删本地凭据
        let outcome = interpret_login_response(Ok((200, "<html>bad gateway</html>".to_string())));
        assert!(!outcome.should_clear_credentials());
        assert!(matches!(outcome, LoginOutcome::Transient(_)));
    }

    // ===== 管理员注入 Key 的清理 =====

    #[tokio::test]
    async fn test_logout_clears_session_tokens_and_admin_key() {
        let state = AppState::new();
        let charts_state = ChartsState::new();

        // 模拟 admin 登录后的状态
        server_api::set_tokens(&state.tokens, "access-token", "refresh-token").await;
        *state.cloud_session.lock().unwrap() = Some(cloud_auth::Session {
            id: "u-admin".to_string(),
            username: "root".to_string(),
            admin: true,
        });
        charts_state.inner.lock().await.api_key = Some("sk-admin-key".to_string());

        clear_cloud_auth_state(&state, &charts_state).await;

        assert!(state.cloud_session.lock().unwrap().is_none(), "会话应清空");
        assert!(
            state.tokens.access_token.lock().await.is_none(),
            "access token 应清空"
        );
        assert!(
            server_api::get_refresh_token(&state.tokens).await.is_none(),
            "refresh token 应清空"
        );
        assert!(
            charts_state.inner.lock().await.api_key.is_none(),
            "登出后管理员注入的 DeepSeek Key 必须清空"
        );
    }

    #[tokio::test]
    async fn test_switching_to_regular_account_clears_old_admin_key() {
        let charts_state = ChartsState::new();
        charts_state.inner.lock().await.api_key = Some("sk-admin-key".to_string());

        // 模拟新会话为普通账号：perform_login 对任何新会话都会先清旧 Key，
        // 且普通账号不会触发 sync_deepseek_key 重新注入。
        let outcome = interpret_login_response(Ok((200, success_body(false))));
        let is_admin = match &outcome {
            LoginOutcome::Success { session, .. } => session.admin,
            other => panic!("应判定为成功，实际: {:?}", other),
        };
        assert!(!is_admin, "普通账号 admin 应为 false");
        assert!(
            !outcome.should_clear_credentials(),
            "成功结果不应触发清凭据"
        );

        clear_charts_api_key(&charts_state).await;
        assert!(
            charts_state.inner.lock().await.api_key.is_none(),
            "换成普通账号后不得沿用旧 admin Key"
        );
    }

    #[tokio::test]
    async fn test_clearing_key_keeps_other_charts_state() {
        let charts_state = ChartsState::new();
        {
            let mut guard = charts_state.inner.lock().await;
            guard.api_key = Some("sk-admin-key".to_string());
            guard.is_downloading = true;
        }
        clear_charts_api_key(&charts_state).await;
        let guard = charts_state.inner.lock().await;
        assert!(guard.api_key.is_none());
        assert!(guard.is_downloading, "只清 Key，不影响下载状态");
    }

    #[tokio::test]
    async fn test_stale_auth_epoch_cannot_clear_new_admin_key() {
        let charts_state = ChartsState::new();
        let old_epoch = charts_state
            .auth_epoch
            .load(std::sync::atomic::Ordering::SeqCst);
        // 新会话已注入新 Key，并推进认证代际
        charts_state.inner.lock().await.api_key = Some("sk-new-admin-key".to_string());
        bump_auth_epoch(&charts_state);

        // 旧同步的迟到 401 回包不得清掉新 Key
        assert!(!clear_charts_api_key_if_current(&charts_state, old_epoch).await);
        assert_eq!(
            charts_state.inner.lock().await.api_key.as_deref(),
            Some("sk-new-admin-key")
        );
        // 当前代际仍可正常清理
        let current = charts_state
            .auth_epoch
            .load(std::sync::atomic::Ordering::SeqCst);
        assert!(clear_charts_api_key_if_current(&charts_state, current).await);
        assert!(charts_state.inner.lock().await.api_key.is_none());
    }

    // ===== 记住密码回填所需凭据 DTO =====

    #[test]
    fn test_saved_credentials_dto_includes_plaintext_password() {
        let dto = SavedCredentials::from(cloud_auth::Credentials {
            username: "alice".to_string(),
            password_encrypted: Some("cipher".to_string()),
            client_id: Some("cid".to_string()),
            auto_login: Some(true),
            password: Some("secret123".to_string()),
        });
        let json = serde_json::to_value(&dto).expect("序列化应成功");
        assert_eq!(json["username"], "alice");
        assert_eq!(json["password"], "secret123");
        assert_eq!(json["autoLogin"], true);
        assert_eq!(json["passwordEncrypted"], "cipher");
    }
}
