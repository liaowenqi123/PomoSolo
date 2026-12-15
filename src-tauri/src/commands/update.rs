//! 自动更新 commands
//!
//! 自实现更新器（支持运行时选择更新源）：
//!   tauri-plugin-updater 的 endpoints 编译期固定（tauri.conf.json），无法运行时切换，
//!   因此检查 / 下载 / 安装全部自实现，仅复用其签名（Ed25519）与安装包规范。
//!
//! ⚠️ 插件 endpoints 配置只保留 https 占位地址（GitHub）：
//!   tauri-plugin-updater 仍注册但完全不参与检查/下载/安装；其 endpoints 在插件初始化时
//!   校验，非 https 端点（如旧 IP 的 http://115.159.49.112/...）会直接 panic 导致应用启动闪退
//!   （v4.5.15 踩坑，v4.5.16 修复）。真实更新源地址见下方 UpdateSource::latest_json_url，
//!   运行时切换与插件配置无关。
//!
//! 更新源：
//!   github —— 默认。下载快但国内可能不稳定（https 加密）。
//!   server —— 用户自己的服务器（https://api.pomogrow.top/updates/），稳定但只有 3Mbps，慢。
//!
//! 兼容原 Electron 版（electron-updater）的事件协议：
//!   emit("update-status", { status, version, ... })
//!
//! 状态机：
//!   checking → available | not-available | error
//!   available → (用户点击下载) → downloading → downloaded → (启动安装器并退出)
//!
//! 用户数据备份：
//!   运行时音乐目录 = app_data_dir/music（用户数据区，安装/更新不覆盖）。
//!   安装包内置歌曲在 resource_dir/music，启动时由 merge_music_dir 合并到用户目录
//!   （不覆盖已有文件）；更新前备份 resource_dir/music 中老版本残留的用户歌曲。

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;

/// 更新源
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateSource {
    Github,
    Server,
}

impl UpdateSource {
    /// 解析前端传入的源名（默认 github）
    fn parse(source: Option<String>) -> Self {
        match source.as_deref() {
            Some("server") => Self::Server,
            _ => Self::Github,
        }
    }

    /// 各更新源的 latest.json 地址（正式渠道：不含 prerelease）
    fn latest_json_url(&self) -> &'static str {
        match self {
            Self::Github => {
                "https://github.com/liaowenqi123/PomoSolo/releases/latest/download/latest.json"
            }
            Self::Server => "https://api.pomogrow.top/updates/latest.json",
        }
    }

    /// Beta 渠道（allow_beta=true）的 latest.json 地址
    ///
    /// GitHub 的 `releases/latest` 端点永远指向最新**非 prerelease** release，
    /// 拿不到 beta/alpha/rc → 走 GitHub API 找版本号最大的 release（含 prerelease，
    /// v4.5.19 修复）；服务器约定单独的 `latest-beta.json` 文件（正式/测试互不覆盖）。
    fn latest_beta_json_url(&self) -> &'static str {
        match self {
            Self::Github => {
                // 实际地址需经 GitHub API 解析（版本号最大 release 的 latest.json 资产），
                // 见 fetch_latest_json 的 allow_beta 分支。
                "https://api.github.com/repos/liaowenqi123/PomoSolo/releases?per_page=100"
            }
            Self::Server => "https://api.pomogrow.top/updates/latest-beta.json",
        }
    }
}

/// 平台下载信息（tauri updater 规范：嵌套在 `platforms.<os>` 下）
#[derive(Debug, Deserialize)]
struct PlatformInfo {
    url: String,
    signature: String,
}

/// 服务器 latest.json 结构（tauri updater 规范）
///
/// ```json
/// {"version":"4.5.16","notes":"...","pub_date":"...","platforms":{"windows-x86_64":{"url":"...","signature":"..."}}}
/// ```
///
/// ⚠️ v4.5.16 曾把 `url`/`signature` 定义在顶层导致 `missing field 'url'` 解析失败
/// （检查/下载全链崩），v4.5.17 改为按规范从 `platforms.windows-x86_64` 提取。
#[derive(Debug, Deserialize)]
struct LatestJson {
    version: String,
    notes: Option<String>,
    #[serde(rename = "pub_date")]
    pub_date: Option<String>,
    platforms: std::collections::HashMap<String, PlatformInfo>,
}

impl LatestJson {
    /// 取 windows-x86_64 平台的下载信息（下载地址 + 签名）
    fn windows_platform(&self) -> Result<&PlatformInfo, String> {
        self.platforms
            .get("windows-x86_64")
            .ok_or_else(|| "更新信息缺少 windows-x86_64 平台配置".to_string())
    }
}

/// 获取备份数据目录（与 data.json 同级：app_data_dir/PomoSolo/）
fn get_backup_base_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let mut path = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取数据目录: {}", e))?;
    path.push("PomoSolo");
    fs::create_dir_all(&path).map_err(|e| format!("创建数据目录失败: {}", e))?;
    Ok(path)
}

/// 更新信息（返回给前端）
#[derive(Serialize)]
pub struct UpdateInfo {
    pub version: String,
    pub notes: String,
    pub date: Option<String>,
    /// 安装包 Ed25519 签名（来自 latest.json，供 P2P 种子下载收齐后校验）
    pub signature: String,
}

/// 服务器公告（/updates/notice.json，v4.5.21 新增）
///
/// 更新失败（签名验证失败/下载失败/解析失败）时向前端展示官方指引，
/// 避免用户在出错时不知道怎么做（教训：v4.5.20 签名 bug 曾逼用户重装）。
/// 网络失败/无公告返回 None——公告是增强能力，不阻塞任何流程。
#[derive(Debug, Serialize, Deserialize)]
pub struct UpdateNotice {
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub level: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub min_version: String,
    #[serde(default)]
    pub max_version: String,
}

/// 公告是否对当前版本生效：min_version <= version <= max_version（空表示不限）
fn notice_in_range(notice: &UpdateNotice, version: &str) -> bool {
    let after_min =
        notice.min_version.is_empty() || !is_newer(&notice.min_version, version);
    let before_max =
        notice.max_version.is_empty() || !is_newer(version, &notice.max_version);
    after_min && before_max
}

/// 构造更新 HTTP 客户端
///
/// `use_system_proxy=true` 时读取 Windows 系统代理（注册表 HKCU Internet Settings，
/// 加速器/代理工具开了"系统代理"模式才生效），无系统代理/读取失败回退直连
/// （v4.7.1：AK 类加速器只覆盖系统代理/浏览器通道，应用内 reqwest 默认直连，
/// GitHub 被网络干扰时更新失败——读系统代理可让应用内跟上加速器）。
fn update_client(use_system_proxy: bool) -> reqwest::Client {
    if !use_system_proxy {
        return reqwest::Client::new();
    }
    let mut builder = reqwest::Client::builder();
    if let Some(proxy) = win_system_proxy() {
        builder = builder.proxy(proxy);
    }
    builder.build().unwrap_or_else(|_| reqwest::Client::new())
}

/// 读取 Windows 系统代理（进程内缓存一次），未启用/读取失败返回 None
fn win_system_proxy() -> Option<reqwest::Proxy> {
    static CACHE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    let server = CACHE.get_or_init(|| {
        let reg = |name: &str| -> Option<String> {
            let out = std::process::Command::new("reg")
                .args([
                    "query",
                    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
                    "/v",
                    name,
                ])
                .output()
                .ok()?;
            Some(String::from_utf8_lossy(&out.stdout).to_string())
        };
        // ProxyEnable=0x1 才算启用（0x0 或读取失败 = 未启用，不用系统代理）
        let enable = reg("ProxyEnable")?;
        if !enable.contains("0x1") {
            return None;
        }
        let server = reg("ProxyServer")?;
        parse_win_proxy_server(&server)
    });
    server.as_deref().and_then(|s| reqwest::Proxy::all(format!("http://{s}")).ok())
}

/// 从 reg 输出解析 ProxyServer 值（纯函数，便于单测）
///
/// 常见格式：`127.0.0.1:7890` / `http=127.0.0.1:7890;https=127.0.0.1:7890` /
/// `socks=127.0.0.1:7890;http=127.0.0.1:7890`。优先取 https= 段（更新走 HTTPS），
/// 其次 http= 段，否则取整行值；输入为空返回 None。
fn parse_win_proxy_server(raw: &str) -> Option<String> {
    let line = raw.lines().find(|l| l.contains("REG_SZ"))?;
    let value = line.splitn(2, "REG_SZ").nth(1)?.trim().to_string();
    if value.is_empty() {
        return None;
    }
    // 段格式 "key=addr;key=addr;..."：优先 https=，其次 http=
    if value.contains('=') {
        for key in ["https=", "http="] {
            for seg in value.split(';') {
                if let Some(addr) = seg.strip_prefix(key) {
                    if !addr.trim().is_empty() {
                        return Some(addr.trim().to_string());
                    }
                }
            }
        }
    }
    Some(value)
}

/// 拉取服务器公告（按当前版本过滤生效范围）
#[tauri::command]
pub async fn fetch_notice(version: String) -> Result<Option<UpdateNotice>, String> {
    const NOTICE_URL: &str = "https://api.pomogrow.top/updates/notice.json";
    let resp = match update_client(false)
        .get(NOTICE_URL)
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        _ => return Ok(None), // 公告拉取失败不打扰用户
    };
    let text = match resp.text().await {
        Ok(t) => t,
        Err(_) => return Ok(None),
    };
    let notice: UpdateNotice = match serde_json::from_str(&text) {
        Ok(n) => n,
        Err(_) => return Ok(None),
    };
    if !notice.active || !notice_in_range(&notice, &version) {
        return Ok(None);
    }
    Ok(Some(notice))
}

/// 拉取更新信息（正式渠道拉 latest.json；allow_beta=true 拉 beta 渠道）
///
/// GitHub 正式渠道用 `releases/latest`（永不返回 prerelease）；
/// Beta 渠道（v4.5.19 修复）走 GitHub API 列出全部 release（含 prerelease），
/// 用 `is_newer` 语义找版本号最大的 release，取其 latest.json 资产的下载地址。
/// 服务器 Beta 渠道为独立的 `latest-beta.json`（正式/测试互不覆盖）。
///
/// v4.7.1：GitHub 源拉取失败时**自动回退服务器源**（网络被干扰/加速器未覆盖时兜底，
/// 服务器源 latest.json 的 url 指向服务器安装包，检查与下载全链路可用）。
async fn fetch_latest_json(source: UpdateSource, allow_beta: bool) -> Result<LatestJson, String> {
    match fetch_latest_json_once(source, allow_beta).await {
        Ok(json) => Ok(json),
        Err(e) if source == UpdateSource::Github => {
            eprintln!("[updater] GitHub 更新源拉取失败，自动回退服务器源: {}", e);
            fetch_latest_json_once(UpdateSource::Server, allow_beta)
                .await
                .map_err(|server_err| {
                    format!("GitHub 源失败（{}）；回退服务器源也失败（{}）", e, server_err)
                })
        }
        Err(e) => Err(e),
    }
}

/// 按指定源拉取一次 latest.json（GitHub 源走系统代理，服务器源直连）
async fn fetch_latest_json_once(source: UpdateSource, allow_beta: bool) -> Result<LatestJson, String> {
    let url = if allow_beta {
        match source {
            UpdateSource::Github => github_latest_json_asset_url().await?,
            UpdateSource::Server => source.latest_beta_json_url().to_string(),
        }
    } else {
        source.latest_json_url().to_string()
    };
    let resp = update_client(source == UpdateSource::Github)
        .get(&url)
        .header("User-Agent", "PomoSolo-Updater")
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("请求更新信息失败: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("更新源返回 HTTP {}", resp.status()));
    }
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取更新信息失败: {}", e))?;
    serde_json::from_str(&text).map_err(|e| format!("解析更新信息失败: {}", e))
}

/// GitHub API release 对象（仅取所需字段）
#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    assets: Vec<GithubAsset>,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
}

/// 通过 GitHub API 找出版本号最大的 release（含 prerelease）的 latest.json 资产地址
///
/// `releases/latest` 端点排除 prerelease，Beta 检测必须走 API 列表。
/// 用 `is_newer` 语义比较（"4.6.0-beta.0" > "4.5.18"），draft / 无 latest.json 资产的跳过。
async fn github_latest_json_asset_url() -> Result<String, String> {
    let resp = update_client(true)
        .get("https://api.github.com/repos/liaowenqi123/PomoSolo/releases?per_page=100")
        .header("User-Agent", "PomoSolo-Updater")
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("查询 GitHub Release 列表失败: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub API 返回 HTTP {}", resp.status()));
    }
    let releases: Vec<GithubRelease> = resp
        .json()
        .await
        .map_err(|e| format!("解析 GitHub Release 列表失败: {}", e))?;
    pick_best_release_asset(&releases)
        .map(|(_, url)| url)
        .ok_or_else(|| "GitHub 上未找到可用的 latest.json".to_string())
}

/// 从 release 列表里选出版本号最大（语义化，含 prerelease）且带 latest.json 资产的
/// 发布，返回其 (version, latest.json 下载地址)。draft / 无 latest.json 资产的跳过。
fn pick_best_release_asset(releases: &[GithubRelease]) -> Option<(String, String)> {
    let mut best: Option<(String, String)> = None; // (version, latest.json 下载地址)
    for r in releases {
        if r.draft {
            continue;
        }
        let version = r.tag_name.trim_start_matches('v');
        let Some(asset) = r.assets.iter().find(|a| a.name == "latest.json") else {
            continue;
        };
        let is_better = match &best {
            None => true,
            Some((cur, _)) => is_newer(version, cur),
        };
        if is_better {
            best = Some((version.to_string(), asset.browser_download_url.clone()));
        }
    }
    best
}

/// 版本号比较：latest > current 时有更新
///
/// 段内取数字前缀（"15-beta" → 15），支持变长版本号与 prerelease（v4.5.18 修复）：
/// - 同数字但带 prerelease 后缀的版本**更旧**（"4.6.0-beta.0" < "4.6.0"，语义化版本规则）
/// - 数字大的段胜出（"4.6.0-beta.0" > "4.5.17"，新 minor 的 beta 仍比旧 release 新）
fn is_newer(latest: &str, current: &str) -> bool {
    let parse_seg = |s: &str| -> (u64, bool) {
        let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
        // has_suffix：该段带非数字后缀（prerelease 标记，如 "0-beta"、"15-alpha"）
        (digits.parse().unwrap_or(0), digits.len() != s.len())
    };
    let l: Vec<(u64, bool)> = latest.split('.').map(parse_seg).collect();
    let c: Vec<(u64, bool)> = current.split('.').map(parse_seg).collect();
    for i in 0..l.len().max(c.len()) {
        let a = l.get(i).copied().unwrap_or((0, false));
        let b = c.get(i).copied().unwrap_or((0, false));
        if a.0 != b.0 {
            return a.0 > b.0;
        }
        if a.1 != b.1 {
            // 数字相同：带 prerelease 后缀的版本更旧（正式版 > 同版本 beta）
            return !a.1;
        }
    }
    false
}

/// 判断版本号是否为 prerelease（beta/alpha/rc 等，v4.5.18 新增）
///
/// 语义化版本：prerelease 以 `-` 后缀形式出现在某段数字之后（如 "0-beta"）。
/// 正式渠道默认跳过 prerelease，避免把 beta 当作正式更新推给用户。
fn is_prerelease(version: &str) -> bool {
    version.split('.').any(|seg| {
        let digits: String = seg.chars().take_while(|c| c.is_ascii_digit()).collect();
        !digits.is_empty() && digits.len() != seg.len()
    })
}

/// 解析 minisign 公钥：返回 (key_id, Ed25519 公钥)。
///
/// 配置格式：base64( "untrusted comment: minisign public key: XXXX\nRWT<base64>" )，
/// RWT 行 base64 解码后 42 字节 = [0..2]算法 + [2..10]key_id + [10..42]Ed25519 公钥。
/// ⚠️ v4.5.20 修复：此前错误取 bytes[3..35]（把 key_id 尾段拼进公钥），导致提取的公钥
/// 是垃圾值、任何真实签名都无法通过验证（现象：下载完提示"安装包签名验证失败"）。
fn parse_pubkey_parts(pubkey_b64: &str) -> Option<([u8; 8], [u8; 32])> {
    let text = B64.decode(pubkey_b64).ok()?;
    let text = String::from_utf8(text).ok()?;
    let line = text.lines().find(|l| l.trim().starts_with("RWT"))?;
    let bytes = B64.decode(line.trim()).ok()?;
    if bytes.len() < 42 {
        return None;
    }
    let key_id: [u8; 8] = bytes.get(2..10)?.try_into().ok()?;
    let key: [u8; 32] = bytes.get(10..42)?.try_into().ok()?;
    Some((key_id, key))
}

/// 解析公钥（兼容旧接口：只取 Ed25519 公钥 32 字节）
///
/// 生产路径已改用 `parse_pubkey_parts`（需 key_id）；保留本函数供旧兼容测试使用。
#[allow(dead_code)]
fn parse_pubkey(pubkey_b64: &str) -> Option<[u8; 32]> {
    parse_pubkey_parts(pubkey_b64).map(|(_, key)| key)
}

/// 校验安装包签名（v4.5.20 重写）
///
/// ⚠️ 仅保留旧行为/旧发布物兼容测试（不校验 trusted comment / global signature，也不绑定版本）；
/// **生产路径（下载收尾 / 种子安装 / 本地安装包）统一走 `verify_installer_for_version`**。
///
/// tauri updater 的 latest.json `signature` 字段 = base64(minisign 签名文本)：
///   untrusted comment: signature from tauri secret key
///   RUT<base64>   ← 解码 74 字节 = [0..2]算法 + [2..10]key_id + [10..74]Ed25519 签名
///   trusted comment: timestamp:... file:...
///   <base64>      ← 64 字节 global signature（本实现不校验，只做主签名验证）
///
/// 算法标记：[0..2] == "ED"(0x45 0x44) → 预哈希模式 Ed25519(blake2b-512(文件))；
/// [0..2] == "Ed"(0x45 0x64) → 直签模式 Ed25519(文件)。
///
/// 兼容旧格式：若 signature 是裸 64 字节 Ed25519 签名的 base64，按直签模式验证。
#[allow(dead_code)]
fn verify_installer(data: &[u8], signature_b64: &str, pubkey_b64: &str) -> bool {
    let Some(pk) = parse_pubkey(pubkey_b64) else {
        return false;
    };
    let Ok(vk) = VerifyingKey::from_bytes(&pk) else {
        return false;
    };

    // 1) 裸 64 字节签名（base64 直解码）：直签文件内容
    if let Ok(sig_bytes) = B64.decode(signature_b64) {
        if let Ok(sig) = <[u8; 64]>::try_from(sig_bytes.as_slice()) {
            if vk.verify(data, &Signature::from_bytes(&sig)).is_ok() {
                return true;
            }
        }
    }

    // 2) tauri minisign 格式：signature = base64(minisign 签名文本)
    let Ok(text) = B64.decode(signature_b64) else {
        return false;
    };
    let Ok(text) = String::from_utf8(text) else {
        return false;
    };
    let Some(sig_line) = text.lines().find(|l| l.trim().starts_with("RUT")) else {
        return false;
    };
    let Ok(bin1) = B64.decode(sig_line.trim()) else {
        return false;
    };
    if bin1.len() != 74 {
        return false;
    }
    let prehashed = bin1[0..2] == [0x45, 0x44]; // "ED" = 预哈希
    let Ok(sig) = <[u8; 64]>::try_from(&bin1[10..74]) else {
        return false;
    };
    let sig = Signature::from_bytes(&sig);
    if prehashed {
        use blake2::digest::{Update, VariableOutput};
        let Ok(mut hasher) = blake2::Blake2bVar::new(64) else {
            return false;
        };
        hasher.update(data);
        let mut h = [0u8; 64];
        if hasher.finalize_variable(&mut h).is_err() {
            return false;
        }
        vk.verify(&h, &sig).is_ok()
    } else {
        vk.verify(data, &sig).is_ok()
    }
}

// ── 版本与签名绑定（审计加固） ──
//
// 背景：旧实现只验"文件内容签名"，不校验 minisign 的 trusted comment / global signature，
// 也不把 latest.json 的 version 与签名绑定 → 被控的更新源/代理可把旧版签名配任意高版本号
// 做降级/重放；本地安装包则可跳过验签直接执行。以下辅助函数把"版本号 == 安装包文件名 ==
// 签名 trusted comment 里的 file:"绑定在一起，并校验 global signature（防篡改 trusted comment）。

/// 安装包标准文件名：`PomoSolo_<version>_x64-setup.exe`
fn installer_file_name(version: &str) -> String {
    format!("PomoSolo_{version}_x64-setup.exe")
}

/// 版本号是否为本应用可接受的形态（semver 风格 + 可选 prerelease）。
///
/// 版本号会参与临时文件名 / 留存文件名 / URL / 签名 trusted comment 比对，
/// 因此只允许 `[0-9A-Za-z.-]`、必须以数字开头、禁止 `..` 与首尾 `.`/`-`：
/// 既挡住路径穿越（`/`、`\`、`..`），也挡住超长/空白/控制字符。
fn is_valid_version(version: &str) -> bool {
    if version.is_empty() || version.len() > 64 {
        return false;
    }
    if !version.as_bytes()[0].is_ascii_digit() {
        return false;
    }
    if version.contains("..") || version.ends_with('.') || version.ends_with('-') {
        return false;
    }
    version
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

/// 目标版本必须严格新于当前版本（防降级/重放）。
fn validate_newer_version(version: &str, current: &str) -> Result<(), String> {
    if !is_valid_version(version) {
        return Err(format!("版本号非法（{}），已拒绝", version));
    }
    if !is_newer(version, current) {
        return Err(format!(
            "目标版本 {} 不高于当前版本 {}，已拒绝（防降级/重放）",
            version, current
        ));
    }
    Ok(())
}

/// 下载/种子安装前的目标版本校验：合法 + 严格新于当前 + 未开启 Beta 时拒绝预发布版本。
fn validate_target_version(version: &str, current: &str, allow_beta: bool) -> Result<(), String> {
    validate_newer_version(version, current)?;
    if !allow_beta && is_prerelease(version) {
        return Err(format!(
            "目标版本 {} 为预发布版本，未开启 Beta 更新已拒绝",
            version
        ));
    }
    Ok(())
}

/// 解析后的 minisign 签名（latest.json 的 `signature` / `.sig` 文件 = base64(minisign 文本)）。
struct MinisignSignature {
    key_id: [u8; 8],
    primary: [u8; 64],
    /// `trusted comment: ` 前缀之后的完整内容（如 `timestamp:...\tfile:PomoSolo_x_x64-setup.exe`）
    trusted_comment: String,
    global: [u8; 64],
    prehashed: bool,
}

/// 解析 minisign 签名文本。
///
/// 文本结构：
/// ```text
/// untrusted comment: signature from tauri secret key
/// RUT<base64(74B: alg2 + key_id8 + sig64)>
/// trusted comment: timestamp:...\tfile:PomoSolo_<version>_x64-setup.exe
/// <base64(64B global signature)>
/// ```
/// 与 minisign-verify 0.2.5 的解析/校验语义保持一致（预哈希 `ED` = blake2b-512 后 Ed25519；
/// global signature = Ed25519(primary_sig || trusted_comment_content)）。
fn parse_minisign_signature(signature_b64: &str) -> Option<MinisignSignature> {
    let text = B64.decode(signature_b64).ok()?;
    let text = String::from_utf8(text).ok()?;
    let lines: Vec<&str> = text
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    // 容忍缺少 untrusted comment 的旧文本：定位 RUT 行后依次取 trusted comment 与 global sig。
    let sig_idx = lines.iter().position(|l| l.starts_with("RUT"))?;
    let sig_line = lines.get(sig_idx)?;
    let trusted_line = lines.get(sig_idx + 1)?;
    let global_line = lines.get(sig_idx + 2)?;
    let trusted_comment = trusted_line.strip_prefix("trusted comment: ")?.to_string();
    let bin1 = B64.decode(sig_line).ok()?;
    if bin1.len() != 74 {
        return None;
    }
    let prehashed = match [bin1[0], bin1[1]] {
        [0x45, 0x44] => true,  // "ED"：预哈希（blake2b-512）模式
        [0x45, 0x64] => false, // "Ed"：直签
        _ => return None,
    };
    let key_id: [u8; 8] = bin1.get(2..10)?.try_into().ok()?;
    let primary: [u8; 64] = bin1.get(10..74)?.try_into().ok()?;
    let global_bytes = B64.decode(global_line).ok()?;
    let global: [u8; 64] = global_bytes.as_slice().try_into().ok()?;
    Some(MinisignSignature {
        key_id,
        primary,
        trusted_comment,
        global,
        prehashed,
    })
}

/// 从 trusted comment 内容中取 `file:` 字段（minisign 约定：`timestamp:<unix>\tfile:<name>`）。
fn trusted_comment_file(trusted_comment: &str) -> Option<&str> {
    trusted_comment
        .split('\t')
        .find_map(|seg| seg.strip_prefix("file:"))
}

/// 签名 trusted comment 是否绑定到期望版本的安装包文件名（不校验密码学，仅结构/绑定）。
fn signature_binds_version(signature_b64: &str, expected_version: &str) -> bool {
    if !is_valid_version(expected_version) {
        return false;
    }
    let Some(sig) = parse_minisign_signature(signature_b64) else {
        return false;
    };
    let Some(file) = trusted_comment_file(&sig.trusted_comment) else {
        return false;
    };
    file == installer_file_name(expected_version)
}

/// 单独校验 minisign 头部：key_id 与公钥一致 + global signature 有效。
///
/// global signature = Ed25519(primary_signature(64B) || trusted_comment_content)，
/// 保护 trusted comment 不被篡改（与 minisign-verify 0.2.5 语义一致）。
fn verify_minisign_header(signature_b64: &str, pubkey_b64: &str) -> bool {
    let Some(sig) = parse_minisign_signature(signature_b64) else {
        return false;
    };
    let Some((pub_key_id, pub_key)) = parse_pubkey_parts(pubkey_b64) else {
        return false;
    };
    let Ok(vk) = VerifyingKey::from_bytes(&pub_key) else {
        return false;
    };
    if sig.key_id != pub_key_id {
        return false;
    }
    let mut global_msg = Vec::with_capacity(64 + sig.trusted_comment.len());
    global_msg.extend_from_slice(&sig.primary);
    global_msg.extend_from_slice(sig.trusted_comment.as_bytes());
    vk.verify(&global_msg, &Signature::from_bytes(&sig.global))
        .is_ok()
}

/// 版本绑定验签：文件内容签名 + global signature + key_id + trusted comment 的 `file:` 必须等于
/// `PomoSolo_<expected_version>_x64-setup.exe`。
///
/// 与旧 `verify_installer` 的差异：
/// - 不再接受"裸 64 字节直签"（无法绑定版本/文件名）→ 老式裸签名只保留在旧函数兼容测试中；
/// - 必须校验 global signature（篡改 trusted comment 会失败）；
/// - 必须校验 key_id 与公钥一致。
fn verify_installer_for_version(
    data: &[u8],
    signature_b64: &str,
    pubkey_b64: &str,
    expected_version: &str,
) -> bool {
    if !is_valid_version(expected_version) {
        return false;
    }
    let Some(sig) = parse_minisign_signature(signature_b64) else {
        return false;
    };
    let Some(file) = trusted_comment_file(&sig.trusted_comment) else {
        return false;
    };
    if file != installer_file_name(expected_version) {
        return false;
    }
    // 1) key_id + global signature（Ed25519(primary_signature || trusted_comment_content)）
    if !verify_minisign_header(signature_b64, pubkey_b64) {
        return false;
    }
    // 2) 文件主签名（需再次从公钥构造 VerifyingKey）
    let Some((_, pub_key)) = parse_pubkey_parts(pubkey_b64) else {
        return false;
    };
    let Ok(vk) = VerifyingKey::from_bytes(&pub_key) else {
        return false;
    };
    let primary_sig = Signature::from_bytes(&sig.primary);
    if sig.prehashed {
        use blake2::digest::{Update, VariableOutput};
        let Ok(mut hasher) = blake2::Blake2bVar::new(64) else {
            return false;
        };
        hasher.update(data);
        let mut h = [0u8; 64];
        if hasher.finalize_variable(&mut h).is_err() {
            return false;
        }
        vk.verify(&h, &primary_sig).is_ok()
    } else {
        vk.verify(data, &primary_sig).is_ok()
    }
}

/// 读取 tauri.conf.json 配置中的更新公钥（plugins.updater.pubkey）
fn get_update_pubkey(app: &AppHandle) -> Result<String, String> {
    let config = serde_json::to_value(app.config().clone())
        .map_err(|e| format!("读取更新配置失败: {}", e))?;
    config
        .get("plugins")
        .and_then(|p| p.get("updater"))
        .and_then(|u| u.get("pubkey"))
        .and_then(|p| p.as_str())
        .map(String::from)
        .ok_or_else(|| "缺少更新公钥配置".to_string())
}

/// 安装包临时保存路径（系统临时目录，按版本命名避免冲突）
fn temp_dest_path(version: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("pomosolo_update_{version}.exe"));
    p
}

/// 安装包留存目录（安装目录 resources/installers/，per-user 安装可写）
///
/// Phase 2 种子分享：每次更新成功后把安装包 + latest.json 留存于此，
/// 只保留最新版本（写入新版本时删除旧版本文件），作为"种子"供其他客户端直连拉取。
fn installer_store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("无法获取资源目录: {}", e))?;
    let dir = resource_dir.join("installers");
    fs::create_dir_all(&dir).map_err(|e| format!("创建安装包留存目录失败: {}", e))?;
    Ok(dir)
}

/// 留存安装包路径（与发版产物命名一致：PomoSolo_<version>_x64-setup.exe）
fn installer_store_path(app: &AppHandle, version: &str) -> Result<PathBuf, String> {
    if !is_valid_version(version) {
        return Err(format!("版本号非法（{}），拒绝拼接安装包路径", version));
    }
    Ok(installer_store_dir(app)?.join(installer_file_name(version)))
}

/// UTC 毫秒时间戳（latest.json 留存用，避免引入额外依赖）
fn utc_now_rfc3339() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // 近似 RFC3339（秒级精度够用）；无 chrono 依赖
    let days = secs / 86400;
    let (year, month, day) = {
        // 简单换算：从 1970-01-01 起算（公历，忽略闰秒）
        let mut y = 1970;
        let mut d = days as i64;
        loop {
            let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
            let days_in_year = if leap { 366 } else { 365 };
            if d < days_in_year { break; }
            d -= days_in_year;
            y += 1;
        }
        let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
        let mdays: [i64; 12] = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        let mut m = 0usize;
        while d >= mdays[m] {
            d -= mdays[m];
            m += 1;
        }
        (y, m + 1, d + 1)
    };
    let rem = secs % 86400;
    let h = rem / 3600;
    let mi = (rem % 3600) / 60;
    let s = rem % 60;
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{mi:02}:{s:02}Z")
}

/// 更新成功后留存安装包（Phase 2 种子分享的文件来源）
///
/// 复制 %TEMP% 下载的安装包到安装目录 installers/，写入 latest.json（version + signature），
/// 并删除目录里其他版本的安装包/元数据（只留最新一份）。失败不阻塞更新（记录日志继续）。
fn store_installer(app: &AppHandle, version: &str, signature: &str) {
    if let Err(e) = (|| -> Result<(), String> {
        let src = temp_dest_path(version);
        let dst = installer_store_path(app, version)?;
        fs::copy(&src, &dst).map_err(|e| format!("复制安装包失败: {}", e))?;
        // 只保留最新版本：删除目录里其他版本的安装包与旧元数据
        let dir = installer_store_dir(app)?;
        for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if path == dst { continue; }
            let name = entry.file_name().to_string_lossy().to_string();
            let is_old_exe = name.starts_with("PomoSolo_") && name.ends_with("_x64-setup.exe");
            let is_old_meta = name == "latest.json";
            if is_old_exe || is_old_meta {
                let _ = fs::remove_file(&path);
            }
        }
        // 留存 latest.json（version + signature，供参考/调试）
        let meta = serde_json::json!({
            "version": version,
            "pub_date": utc_now_rfc3339(),
            "signature": signature,
        });
        fs::write(
            dir.join("latest.json"),
            serde_json::to_string(&meta).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("写入 latest.json 失败: {}", e))?;
        Ok(())
    })() {
        eprintln!("[updater] 留存安装包失败（不阻塞更新）: {}", e);
    }
}

// ── 断点续传下载（v4.7.0）──
//
// 安装包下载改为后台任务（全局单会话，一次只允许一个下载），支持：
// - 实时进度：每个分块到达即上报（percent 保留 1 位小数）
// - 暂停/继续：暂停保留已下载数据，继续从断点发 Range 请求续传（协作式退出，无半截）
// - 取消：任务收到取消标志后删除残留文件
// - 断点续传：目标临时文件已有完整分块时，启动即从该偏移续传（同会话内）
//
// 下载完成后的收尾（验签 → 留存 → 启动安装器退出）与 P2P 种子下载共用逻辑。

/// HTTP 下载会话（全局单例，与 SeedDownload 同层级但独立）
struct DownloadTask {
    dest: PathBuf,
    url: String,
    version: String,
    signature: String,
    /// 已完整写入 dest 的字节数（断点续传偏移；任务内提交更新）
    offset: u64,
    /// 文件总大小（0 = 未知）
    total: u64,
    paused: Arc<AtomicBool>,
    canceled: Arc<AtomicBool>,
    /// 唤醒阻塞在流上的后台任务（暂停/取消立即生效）
    notify: Arc<tokio::sync::Notify>,
    /// 后台任务句柄（resume 前等待旧任务退出，防止双任务并发写文件）
    task: Option<tokio::task::JoinHandle<()>>,
}

fn download_mutex() -> &'static tokio::sync::Mutex<Option<DownloadTask>> {
    static M: std::sync::OnceLock<tokio::sync::Mutex<Option<DownloadTask>>> =
        std::sync::OnceLock::new();
    M.get_or_init(|| tokio::sync::Mutex::new(None))
}

/// 会话内同步 offset/total（任务每写完整一个分块后调用）
async fn update_download_session(offset: u64, total: u64) {
    let mut guard = download_mutex().lock().await;
    if let Some(t) = guard.as_mut() {
        t.offset = offset;
        t.total = total;
    }
}

/// 下载出错收尾：报错 + 清理（删除残留临时文件，避免下次续传损坏）
async fn fail_download(app: &AppHandle, dest: &PathBuf, msg: String) {
    let _ = app.emit(
        "update-status",
        serde_json::json!({ "status": "error", "message": msg }),
    );
    *download_mutex().lock().await = None;
    let _ = fs::remove_file(dest);
}

/// 后台下载任务主体
///
/// 启动时从全局会话读取任务参数与控制标志；循环内发（Range）请求流式下载，
/// 每个分块写完整后提交 offset 并上报进度。被 notify 唤醒时检查暂停/取消：
/// - 暂停：保留已下载文件与会话，直接返回（resume 会重新拉起本任务）
/// - 取消：删除文件并清会话
/// 流正常结束时若已下载完整字节数，进入收尾（验签 → 留存 → 安装）。
///
/// 自动重试（v4.7.12）：对**瞬态失败**（请求错误 / 流错误 / 提前断流）做有限次自动重试
/// （最多 MAX_DOWNLOAD_ATTEMPTS 次，间隔 2s/4s 退避），缓解服务器 /updates/ 静态托管
/// 不支持 Range + 3Mbps 慢速链路导致的"偶尔下载报错"（下载中断/下载不完整）。
/// 暂停/取消优先于重试；HTTP 4xx（如 404 文件不存在）与 5xx 不重试（重试无意义）。
async fn run_download_task(app: AppHandle) {
    let (url, dest, version, signature, offset0, paused, canceled, notify) = {
        let guard = download_mutex().lock().await;
        let Some(t) = guard.as_ref() else {
            return;
        };
        (
            t.url.clone(),
            t.dest.clone(),
            t.version.clone(),
            t.signature.clone(),
            t.offset,
            Arc::clone(&t.paused),
            Arc::clone(&t.canceled),
            Arc::clone(&t.notify),
        )
    };
    let mut offset = offset0;
    let mut attempt: u32 = 0;

    loop {
        if canceled.load(Ordering::SeqCst) {
            *download_mutex().lock().await = None;
            let _ = fs::remove_file(&dest);
            return;
        }
        if paused.load(Ordering::SeqCst) {
            return; // 暂停：保留文件与会话，等 resume 重新拉起
        }

        attempt += 1;

        // 构造请求；offset > 0 时带 Range 头实现断点续传
        // GitHub 直链走系统代理（加速器场景），服务器直连
        let client = update_client(url.starts_with("https://github.com/"));
        let mut req = client.get(&url);
        if offset > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={}-", offset));
        }
        let resp = match req.timeout(std::time::Duration::from_secs(600)).send().await {
            Ok(r) => r,
            Err(e) => {
                // 网络瞬断：有限次自动重试（暂停/取消优先）
                if attempt < MAX_DOWNLOAD_ATTEMPTS {
                    eprintln!("[updater] 下载请求失败（第 {} 次，自动重试）: {}", attempt, e);
                    if !retry_backoff(&notify, &paused, &canceled, backoff_secs(attempt)).await {
                        return;
                    }
                    continue;
                }
                fail_download(&app, &dest, format!("下载更新失败: {}", e)).await;
                return;
            }
        };
        let status = resp.status();
        // total 在响应头里确定：OK=从头（200）content_length 即总量；206=offset+剩余
        let (mut file, total) = if status == reqwest::StatusCode::OK {
            // 服务器不支持续传（或从头开始）：截断重建
            offset = 0;
            let total = resp.content_length().unwrap_or(0);
            let f = match tokio::fs::File::create(&dest).await {
                Ok(f) => f,
                Err(e) => {
                    fail_download(&app, &dest, format!("创建临时文件失败: {}", e)).await;
                    return;
                }
            };
            (f, total)
        } else if status == reqwest::StatusCode::PARTIAL_CONTENT {
            // 续传成功：206 的 content_length 是剩余字节
            let total = offset + resp.content_length().unwrap_or(0);
            let f = match tokio::fs::OpenOptions::new()
                .append(true)
                .create(true)
                .open(&dest)
                .await
            {
                Ok(f) => f,
                Err(e) => {
                    fail_download(&app, &dest, format!("打开临时文件失败: {}", e)).await;
                    return;
                }
            };
            (f, total)
        } else if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            // Range 不满足 = 目标文件已完整（上次已下完未安装）→ 直接收尾
            finish_download(&app, &dest, &version, &signature).await;
            return;
        } else {
            // HTTP 4xx/5xx：非瞬态（404=文件不存在重试无用），直接失败不重试
            fail_download(&app, &dest, format!("下载更新返回 HTTP {}", status)).await;
            return;
        };
        if update_download_exceeds_limit(offset, 0, total) {
            drop(file);
            fail_download(
                &app,
                &dest,
                format!(
                    "安装包超过大小上限（{} MB），已中止下载",
                    MAX_UPDATE_DOWNLOAD_BYTES / (1024 * 1024)
                ),
            )
            .await;
            return;
        }
        update_download_session(offset, total).await;

        let mut stream = resp.bytes_stream();
        // 流式下载：每分块写入后提交偏移；notify 唤醒（暂停/取消）立即中断
        let mut stream_err: Option<String> = None;
        let mut fatal_err: Option<String> = None;
        loop {
            let chunk = tokio::select! {
                c = stream.next() => c,
                _ = notify.notified() => None,
            };
            match chunk {
                Some(Ok(data)) => {
                    if canceled.load(Ordering::SeqCst) {
                        drop(file);
                        *download_mutex().lock().await = None;
                        let _ = fs::remove_file(&dest);
                        return;
                    }
                    if paused.load(Ordering::SeqCst) {
                        drop(file);
                        return; // 暂停：已写分块完整，文件状态一致
                    }
                    if update_download_exceeds_limit(offset, data.len(), total) {
                        drop(file);
                        fatal_err = Some(format!(
                            "安装包超过大小上限（{} MB），已中止下载",
                            MAX_UPDATE_DOWNLOAD_BYTES / (1024 * 1024)
                        ));
                        break;
                    }
                    if let Err(e) = file.write_all(&data).await {
                        drop(file);
                        stream_err = Some(format!("写入临时文件失败: {}", e));
                        break;
                    }
                    offset += data.len() as u64;
                    update_download_session(offset, total).await;
                    let percent = if total > 0 {
                        (offset as f64 / total as f64 * 100.0 * 10.0).round() / 10.0
                    } else {
                        0.0
                    };
                    let _ = app.emit(
                        "update-status",
                        serde_json::json!({
                            "status": "downloading",
                            "percent": percent,
                            "transferred": offset,
                            "total": total,
                        }),
                    );
                }
                Some(Err(e)) => {
                    drop(file);
                    stream_err = Some(e.to_string());
                    break;
                }
                None => {
                    drop(file);
                    break; // 流结束或 notify 唤醒 → 出循环统一判定
                }
            }
        }

        if canceled.load(Ordering::SeqCst) {
            *download_mutex().lock().await = None;
            let _ = fs::remove_file(&dest);
            return;
        }
        if paused.load(Ordering::SeqCst) {
            return;
        }
        if let Some(e) = fatal_err {
            fail_download(&app, &dest, e).await;
            return;
        }
        // 下载完整 → 收尾（验签 → 留存 → 安装）
        if total > 0 && offset >= total {
            finish_download(&app, &dest, &version, &signature).await;
            return;
        }
        // 未下载完整（流错误 / 提前断流 / 服务器未提供 content-length）：
        // 瞬态失败 → 有限次自动重试，暂停/取消优先
        if attempt < MAX_DOWNLOAD_ATTEMPTS {
            let reason = stream_err.as_deref().unwrap_or("提前断流");
            eprintln!("[updater] 下载中断（第 {} 次，自动重试）: {}", attempt, reason);
            if !retry_backoff(&notify, &paused, &canceled, backoff_secs(attempt)).await {
                return;
            }
            continue;
        }
        // 重试次数用尽：报错并清理残留文件
        if let Some(e) = stream_err {
            fail_download(&app, &dest, format!("下载中断: {}", e)).await;
        } else {
            fail_download(&app, &dest, "下载不完整，请重新下载".to_string()).await;
        }
        return;
    }
}

/// 下载最多尝试次数（初始 1 次 + 自动重试 2 次，v4.7.12）
///
/// 背景：服务器 /updates/ 静态托管（Python SimpleHTTPRequestHandler）不支持 Range，
/// 且带宽仅 3Mbps，约 18MB 安装包下载需 1 分钟左右，网络瞬断/提前断流时若无自动重试
/// 只能报错让用户手动再点（"偶尔报错"）。这里对瞬态失败做有限次自动重试。
const MAX_DOWNLOAD_ATTEMPTS: u32 = 3;

/// HTTP 更新下载的累计字节上限（安装包约 18MB；200MB 与种子下载上限一致，
/// 防止被控更新源/异常响应无限制写盘）。
const MAX_UPDATE_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;

/// 纯函数：判断本次下载是否超出大小上限（early 的 total 或已写字节 + 新分块）。
fn update_download_exceeds_limit(offset: u64, incoming: usize, total: u64) -> bool {
    total > MAX_UPDATE_DOWNLOAD_BYTES
        || offset.saturating_add(incoming as u64) > MAX_UPDATE_DOWNLOAD_BYTES
}

/// 重试退避秒数（第 1 次失败后等 2s，第 2 次失败后等 4s）
fn backoff_secs(attempt: u32) -> u64 {
    if attempt >= 2 { 4 } else { 2 }
}

/// 重试前等待（可被暂停/取消打断），返回 false 表示用户已暂停/取消、放弃重试
async fn retry_backoff(
    notify: &tokio::sync::Notify,
    paused: &AtomicBool,
    canceled: &AtomicBool,
    delay_secs: u64,
) -> bool {
    // 入口先检查：暂停/取消可能在我们进入前就已置位（且通知已被消费），
    // 此时应立即放弃重试，而不是傻等退避时长。
    if paused.load(Ordering::SeqCst) || canceled.load(Ordering::SeqCst) {
        return false;
    }
    tokio::select! {
        _ = tokio::time::sleep(std::time::Duration::from_secs(delay_secs)) => true,
        _ = notify.notified() => {
            // 暂停/取消优先于重试；异常唤醒（未暂停未取消，如继续下载的竞态）立即继续
            !(paused.load(Ordering::SeqCst) || canceled.load(Ordering::SeqCst))
        }
    }
}

/// 下载收尾：验签 → 留存 → 启动安装器退出（与 P2P 种子下载共用逻辑）
async fn finish_download(app: &AppHandle, dest: &PathBuf, version: &str, signature: &str) {
    *download_mutex().lock().await = None;
    // 审计加固：安装前再次校验目标版本（防降级/重放），且签名必须绑定到该版本的文件名。
    if let Err(e) = validate_newer_version(version, env!("CARGO_PKG_VERSION")) {
        let _ = app.emit(
            "update-status",
            serde_json::json!({ "status": "error", "message": e }),
        );
        let _ = fs::remove_file(dest);
        return;
    }
    let pubkey = match get_update_pubkey(app) {
        Ok(p) => p,
        Err(e) => {
            let _ = app.emit(
                "update-status",
                serde_json::json!({ "status": "error", "message": e }),
            );
            let _ = fs::remove_file(dest);
            return;
        }
    };
    let exe_bytes = match fs::read(dest) {
        Ok(b) => b,
        Err(e) => {
            let _ = app.emit(
                "update-status",
                serde_json::json!({ "status": "error", "message": format!("读取安装包失败: {}", e) }),
            );
            return;
        }
    };
    if !verify_installer_for_version(&exe_bytes, signature, &pubkey, version) {
        let _ = app.emit(
            "update-status",
            serde_json::json!({ "status": "error", "message": "安装包签名验证失败，已拒绝安装" }),
        );
        let _ = fs::remove_file(dest); // 签名失败的文件不可续传
        return;
    }
    // 留存安装包到安装目录（Phase 2 种子分享的文件来源；失败不阻塞更新）
    store_installer(app, version, signature);
    let _ = app.emit(
        "update-status",
        serde_json::json!({ "status": "downloaded" }),
    );
    if let Err(e) = spawn_installer_and_relaunch(dest) {
        let _ = app.emit(
            "update-status",
            serde_json::json!({ "status": "error", "message": e }),
        );
        return;
    }
    std::thread::sleep(std::time::Duration::from_millis(500));
    app.exit(0);
}

/// 检查更新
///
/// 返回 Ok(Some(info)) 表示有更新，Ok(None) 表示已是最新。
/// 同时 emit "update-status" 事件（status: available / not-available / error）。
///
/// - `source`: 更新源（github / server）
/// - `allow_beta`: 是否接收 prerelease（beta/alpha/rc）版本。默认 false：
///   正式渠道跳过 prerelease，latest.json 里只有 beta 时视为"无更新"（emit
///   not-available + betaOnly:true，前端提示可开启 Beta 接收）。
#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    source: Option<String>,
    allow_beta: Option<bool>,
) -> Result<Option<UpdateInfo>, String> {
    // dev 模式跳过（无打包安装环境，避免误报）
    if cfg!(debug_assertions) {
        return Ok(None);
    }
    let source = UpdateSource::parse(source);
    let allow_beta = allow_beta.unwrap_or(false);
    let _ = app.emit("update-status", serde_json::json!({ "status": "checking" }));

    let latest = match fetch_latest_json(source, allow_beta).await {
        Ok(l) => l,
        Err(e) => {
            let msg = format!("检查更新失败: {}", e);
            let _ = app.emit("update-status", serde_json::json!({
                "status": "error",
                "message": msg,
            }));
            return Err(msg);
        }
    };

    let current = env!("CARGO_PKG_VERSION");
    // 审计加固：版本号会参与文件名/URL/签名绑定，非法版本直接按错误处理（不当作"无更新"）。
    if !is_valid_version(&latest.version) {
        let msg = format!("检查更新失败: 更新信息版本号非法（{}）", latest.version);
        let _ = app.emit("update-status", serde_json::json!({
            "status": "error",
            "message": msg,
        }));
        return Err(msg);
    }
    // 正式渠道识别问题修复（v4.5.18）：latest 是 beta/alpha/rc（prerelease）时，
    // 只有用户开启"接收 Beta 版本"才提示更新；否则不打扰正式版用户。
    if !allow_beta && is_prerelease(&latest.version) {
        let _ = app.emit("update-status", serde_json::json!({
            "status": "not-available",
            "betaOnly": true,
            "betaVersion": &latest.version,
        }));
        return Ok(None);
    }
    if !is_newer(&latest.version, current) {
        // v4.6.6：无更新提示附带源上最新版本号，前端展示避免"查不到更新"困惑
        let _ = app.emit("update-status", serde_json::json!({
            "status": "not-available",
            "latestVersion": &latest.version,
        }));
        return Ok(None);
    }

    // 签名来自 latest.json（公开数据），前端拿去做 P2P 种子下载收齐后的校验
    let platform = latest.windows_platform().map_err(|e| {
        let msg = format!("检查更新失败: {}", e);
        let _ = app.emit("update-status", serde_json::json!({
            "status": "error",
            "message": msg,
        }));
        msg
    })?;
    // 审计加固：签名必须绑定到该版本的文件名（trusted comment file:），否则不向用户展示可用更新，
    // 避免前端拿无效签名去做 P2P 种子下载、或下载阶段才发现不匹配。
    if !signature_binds_version(&platform.signature, &latest.version) {
        let msg = "检查更新失败: 更新信息签名与版本不匹配，已拒绝".to_string();
        let _ = app.emit("update-status", serde_json::json!({
            "status": "error",
            "message": msg,
        }));
        return Err(msg);
    }

    let info = UpdateInfo {
        version: latest.version.clone(),
        notes: latest.notes.clone().unwrap_or_default(),
        date: latest.pub_date.clone(),
        signature: platform.signature.clone(),
    };
    let _ = app.emit(
        "update-status",
        serde_json::json!({
            "status": "available",
            "version": &info.version,
            "releaseDate": &info.date,
        }),
    );
    Ok(Some(info))
}

/// 下载并安装更新
///
/// 流程：备份用户数据 → 拉取 latest.json → 启动后台下载任务（支持暂停/继续/断点续传）
/// → 下载完成后自动验签 → 留存 → 启动安装器并退出。
/// 通过 "update-status" 事件报告下载进度（status: downloading / downloaded / error）。
#[tauri::command]
pub async fn download_and_install(
    app: AppHandle,
    source: Option<String>,
    allow_beta: Option<bool>,
) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("开发模式不支持安装更新".to_string());
    }
    let source = UpdateSource::parse(source);
    let allow_beta = allow_beta.unwrap_or(false);

    // 已有进行中的下载（含暂停态）→ 拒绝重复启动
    if download_mutex().lock().await.is_some() {
        return Err("已有进行中的下载，请先继续或取消".to_string());
    }

    // 1. 备份用户下载的歌曲（避免被安装包覆盖）
    if let Err(e) = backup_music_dir(&app) {
        eprintln!("[updater] 备份 music/ 目录失败: {}", e);
        // 备份失败不阻塞更新，继续
    }

    // 2. 拉取更新信息（下载地址 + 签名；Beta 渠道与检查时保持一致）
    let latest = fetch_latest_json(source, allow_beta)
        .await
        .map_err(|e| {
            let msg = format!("获取更新信息失败: {}", e);
            let _ = app.emit("update-status", serde_json::json!({
                "status": "error",
                "message": msg,
            }));
            msg
        })?;
    let platform = latest.windows_platform().map_err(|e| {
        let msg = format!("获取更新信息失败: {}", e);
        let _ = app.emit("update-status", serde_json::json!({
            "status": "error",
            "message": msg,
        }));
        msg
    })?;
    // 2.1 审计加固：拒绝非法/旧版本（防降级/重放）、未开启 Beta 时的预发布版本，
    // 以及未绑定版本/文件名的签名；与前端 check_update 的 allow_beta 语义保持一致。
    if let Err(e) = validate_target_version(&latest.version, env!("CARGO_PKG_VERSION"), allow_beta) {
        let msg = format!("更新信息校验失败: {}", e);
        let _ = app.emit("update-status", serde_json::json!({
            "status": "error",
            "message": msg,
        }));
        return Err(msg);
    }
    if !signature_binds_version(&platform.signature, &latest.version) {
        let msg = "更新信息签名与版本不匹配，已拒绝下载".to_string();
        let _ = app.emit("update-status", serde_json::json!({
            "status": "error",
            "message": msg,
        }));
        return Err(msg);
    }

    // 3. 启动后台下载任务（断点续传：目标临时文件已有完整分块时从该偏移继续）
    let dest = temp_dest_path(&latest.version);
    let existing = fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    let task = DownloadTask {
        dest: dest.clone(),
        url: platform.url.clone(),
        version: latest.version.clone(),
        signature: platform.signature.clone(),
        offset: existing,
        total: 0,
        paused: Arc::new(AtomicBool::new(false)),
        canceled: Arc::new(AtomicBool::new(false)),
        notify: Arc::new(tokio::sync::Notify::new()),
        task: None,
    };
    *download_mutex().lock().await = Some(task);
    let handle = tokio::spawn(run_download_task(app));
    if let Some(t) = download_mutex().lock().await.as_mut() {
        t.task = Some(handle);
    }
    Ok(())
}

/// 暂停下载（保留已下载数据；继续时从断点续传）
#[tauri::command]
pub async fn update_download_pause() -> Result<(), String> {
    let guard = download_mutex().lock().await;
    let Some(t) = guard.as_ref() else {
        return Err("没有进行中的下载".to_string());
    };
    if t.paused.swap(true, Ordering::SeqCst) {
        return Err("下载已处于暂停状态".to_string());
    }
    t.notify.notify_one(); // 立即唤醒阻塞在流上的后台任务
    Ok(())
}

/// 继续下载（等待旧任务退出后，从断点偏移发 Range 请求续传）
#[tauri::command]
pub async fn update_download_resume(app: AppHandle) -> Result<(), String> {
    let mut guard = download_mutex().lock().await;
    let Some(t) = guard.as_mut() else {
        return Err("没有进行中的下载".to_string());
    };
    if !t.paused.load(Ordering::SeqCst) {
        return Err("下载未处于暂停状态".to_string());
    }
    let old = t.task.take();
    let committed = t.offset;
    let dest = t.dest.clone();
    t.paused.store(false, Ordering::SeqCst);
    drop(guard);
    // 等待旧任务退出（协作式暂停，很快返回），防止双任务并发写同一文件
    if let Some(h) = old {
        let _ = h.await;
    }
    // 保险：把文件截断到最后一次完整提交的偏移（丢弃可能的半截分块）
    if let Ok(f) = tokio::fs::OpenOptions::new().write(true).open(&dest).await {
        let _ = f.set_len(committed).await;
    }
    let handle = tokio::spawn(run_download_task(app));
    let mut guard = download_mutex().lock().await;
    if let Some(t) = guard.as_mut() {
        t.offset = committed;
        t.task = Some(handle);
    }
    Ok(())
}

/// 取消下载（后台任务收到取消标志后删除残留文件）
#[tauri::command]
pub async fn update_download_cancel() -> Result<(), String> {
    let guard = download_mutex().lock().await;
    let Some(t) = guard.as_ref() else {
        return Err("没有进行中的下载".to_string());
    };
    t.canceled.store(true, Ordering::SeqCst);
    t.paused.store(false, Ordering::SeqCst); // 取消优先于暂停
    t.notify.notify_one();
    Ok(())
}

/// 启动安装器并安排安装完成后自动重启应用。
///
/// v4.6.4 曾改用 `cmd /c "start "" /wait <安装包> /S /UPDATE & start "" <应用>"` 以支持
/// "装完自动重启 + /UPDATE 覆盖升级"，但 Rust 序列化 args 时把脚本内嵌引号转义成 `\"`，
/// cmd 按自身规则剥掉最外层引号后残留反斜杠 → `start` 把 `\` 当命令执行 →
/// "Windows找不到'\\'文件"（v4.6.x 空路径、v4.7.0 `\\` 同源），且 cmd 是控制台程序会弹黑框。
/// v4.7.2 改 PowerShell 隐藏窗口：路径经环境变量传入、脚本经 `-EncodedCommand`
/// （base64 UTF-16LE，不含引号/空格/特殊字符）传入，完全绕开命令行解析问题。
///
/// `/UPDATE`（关键）：Tauri NSIS 的升级模式——UpdateMode=1 时**覆盖安装不卸载旧版**，
/// 保留开始菜单/桌面/任务栏固定快捷方式、跳过 WebView2 安装；缺它则检测到旧版先卸载
/// 再装（卸载删除 exe → 任务栏固定图标消失，用户 v4.6.2 起反馈"更新后固定图标不见了"）。
fn spawn_installer_and_relaunch(dest: &PathBuf) -> Result<(), String> {
    let exe_path = std::env::current_exe().map_err(|e| format!("获取应用路径失败: {}", e))?;
    let script = "$p = Start-Process -FilePath $env:POMOSOLO_UPDATER -ArgumentList '/S','/UPDATE' -PassThru -Wait; Start-Process -FilePath $env:POMOSOLO_EXE";
    spawn_powershell_hidden(
        script,
        &[
            ("POMOSOLO_UPDATER", dest.as_os_str()),
            ("POMOSOLO_EXE", exe_path.as_os_str()),
        ],
    )
}

/// 以隐藏窗口方式启动 PowerShell 执行脚本（`-EncodedCommand` 传 base64 UTF-16LE）
fn spawn_powershell_hidden(script: &str, envs: &[(&str, &std::ffi::OsStr)]) -> Result<(), String> {
    let mut cmd = std::process::Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        &powershell_encoded(script),
    ]);
    for (key, value) in envs {
        cmd.env(key, value);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW：彻底不弹控制台黑框
    }
    cmd.spawn().map_err(|e| format!("启动安装流程失败: {}", e))?;
    Ok(())
}

/// 生成 PowerShell `-EncodedCommand` 用的 base64 UTF-16LE 字符串（纯函数，便于单测）。
/// base64 只含字母数字 `+/=`，无空格/引号/特殊字符 → 经 `Command::args` 序列化到
/// 命令行时不被转义，PowerShell 端也能无歧义解码，彻底规避 cmd 式引号解析问题。
fn powershell_encoded(script: &str) -> String {
    let mut bytes: Vec<u8> = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    B64.encode(&bytes)
}

/// 从安装包文件名提取版本号（"PomoSolo_4.6.6_x64-setup.exe" → "4.6.6"）
///
/// 兼容浏览器/资源管理器重复下载生成的 `PomoSolo_<ver>_x64-setup (1).exe` 形态：
/// 仅剥离末尾的 ` (数字)`，版本号本身仍由 trusted comment 与签名绑定。
fn extract_installer_version(name: &str) -> Option<String> {
    let stem = name.strip_suffix(".exe")?;
    let stem = match stem.rfind(" (") {
        Some(i) if stem.ends_with(')') => {
            let suffix = &stem[i + 2..stem.len() - 1];
            if !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()) {
                &stem[..i]
            } else {
                stem
            }
        }
        _ => stem,
    };
    let base = stem.strip_prefix("PomoSolo_")?;
    let base = base.strip_suffix("_x64-setup")?;
    Some(base.to_string())
}

/// 读取本机留存 latest.json 的 (version, signature)（本地安装包覆盖安装时验签用）
fn read_stored_installer_meta(app: &AppHandle) -> Option<(String, String)> {
    let dir = installer_store_dir(app).ok()?;
    let text = fs::read_to_string(dir.join("latest.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    Some((
        v.get("version")?.as_str()?.to_string(),
        v.get("signature")?.as_str()?.to_string(),
    ))
}

/// 校验本地安装包文件名并取出版本号（严格 `PomoSolo_<semver>_x64-setup.exe`）。
fn validate_local_installer_filename(file_name: &str) -> Result<String, String> {
    let ver = extract_installer_version(file_name).ok_or_else(|| {
        "安装包文件名不符合规范（需为 PomoSolo_<版本>_x64-setup.exe），已拒绝安装".to_string()
    })?;
    if !is_valid_version(&ver) {
        return Err(format!("安装包文件名中的版本号非法（{}），已拒绝安装", ver));
    }
    Ok(ver)
}

/// 读取同目录 `<exe>.sig` 签名（官方发布物可随安装包一起拷贝，离线可用）。
fn read_sibling_sig(src: &Path) -> Option<String> {
    let mut os = src.as_os_str().to_os_string();
    os.push(".sig");
    let sig_path = PathBuf::from(os);
    fs::read_to_string(sig_path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 按来源优先级收集本地安装包候选签名：
/// 本机留存 latest.json（版本一致）→ 同目录 `<exe>.sig` → 联网获取的对应 tag latest.json。
///
/// 多来源只是逐一尝试（每个候选都必须通过版本绑定验签），不会放宽到"无签名也安装"。
fn collect_local_signatures(
    stored: Option<(String, String)>,
    version: &str,
    sibling_sig: Option<String>,
    remote_sig: Option<String>,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some((stored_ver, sig)) = stored {
        if stored_ver == version {
            let sig = sig.trim().to_string();
            if !sig.is_empty() {
                out.push(sig);
            }
        }
    }
    for sig in [sibling_sig, remote_sig].into_iter().flatten() {
        let sig = sig.trim().to_string();
        if !sig.is_empty() && !out.contains(&sig) {
            out.push(sig);
        }
    }
    out
}

/// 本地安装包验签入口：无候选签名或全部候选验签失败 → 明确拒绝（不启动安装器）。
fn verify_local_installer_bytes(
    bytes: &[u8],
    version: &str,
    pubkey_b64: &str,
    candidates: &[String],
) -> Result<(), String> {
    if candidates.is_empty() {
        return Err(
            "无法获取该安装包的签名（本机无同版本留存、同目录无 .sig 且无法联网校验），已拒绝安装"
                .to_string(),
        );
    }
    if candidates
        .iter()
        .any(|sig| verify_installer_for_version(bytes, sig, pubkey_b64, version))
    {
        return Ok(());
    }
    Err("本地安装包签名验证失败（或签名与版本/文件名不匹配），已拒绝安装".to_string())
}

/// 对应版本 GitHub Release 的 latest.json 地址（CI 每个 tag release 都会上传该资产）。
fn github_tag_latest_json_url(version: &str) -> String {
    format!(
        "https://github.com/liaowenqi123/PomoSolo/releases/download/v{}/latest.json",
        version
    )
}

/// 从 GitHub tag 的 latest.json 文本中取签名：校验 version 一致、url basename 为期望安装包名、
/// 签名绑定该版本；任一不满足返回 None。
fn remote_signature_from_latest_json(text: &str, version: &str) -> Option<String> {
    let json: LatestJson = serde_json::from_str(text).ok()?;
    if json.version != version {
        return None;
    }
    let platform = json.platforms.get("windows-x86_64")?;
    let base = platform.url.rsplit('/').next().unwrap_or("");
    if base != installer_file_name(version) {
        return None;
    }
    if !signature_binds_version(&platform.signature, version) {
        return None;
    }
    Some(platform.signature.clone())
}

/// 通过 HTTPS 获取对应版本 tag 的 latest.json 签名。
///
/// 与 GitHub 更新源一致走系统代理（用户常靠代理访问 GitHub）；无代理时等效直连。
async fn fetch_remote_local_signature(version: &str) -> Option<String> {
    if !is_valid_version(version) {
        return None;
    }
    let url = github_tag_latest_json_url(version);
    let resp = update_client(true)
        .get(&url)
        .header("User-Agent", "PomoSolo-Updater")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = resp.text().await.ok()?;
    remote_signature_from_latest_json(&text, version)
}

/// 本地安装包覆盖安装（v4.7.0；2026-12 审计加固：执行前必须拿到并验证签名）
///
/// 产品语义保持不变：允许用户自选**任意版本**（旧版回滚 / 新版离线安装）的官方安装包，
/// 复用 `/S /UPDATE` 静默升级模式（不卸载旧版，保留任务栏/开始菜单固定快捷方式）。
///
/// 安全要求（拿不到签名或验签失败一律拒绝，不再"信任用户自选文件直接执行"）：
/// 1. 文件名必须严格为 `PomoSolo_<semver>_x64-setup.exe`（阻断任意路径/改名 exe）；
/// 2. 签名来源依次为：本机留存 `installers/latest.json`（版本一致，离线）→ 同目录
///    `<exe>.sig`（官方签名，离线可拷贝）→ HTTPS 获取对应 GitHub tag 的 `latest.json`
///    （校验 version 与 url basename 一致）；
/// 3. `verify_installer_for_version`：文件签名 + global signature + key_id + trusted comment
///    中 `file:` 与 `PomoSolo_<version>_x64-setup.exe` 一致；
/// 4. 安装前照常备份用户音乐目录。
#[tauri::command]
pub async fn install_local_installer(app: AppHandle, path: String) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("开发模式不支持覆盖安装".to_string());
    }
    if path.is_empty() {
        return Err("未选择安装包".to_string());
    }
    let src = PathBuf::from(&path);
    if !src.is_file() {
        let msg = "安装包文件不存在".to_string();
        let _ = app.emit("update-status", serde_json::json!({
            "status": "error",
            "message": msg,
        }));
        return Err(msg);
    }
    let file_name = src.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let version = match validate_local_installer_filename(file_name) {
        Ok(v) => v,
        Err(msg) => {
            let _ = app.emit("update-status", serde_json::json!({
                "status": "error",
                "message": msg,
            }));
            return Err(msg);
        }
    };
    let pubkey = match get_update_pubkey(&app) {
        Ok(p) => p,
        Err(msg) => {
            let _ = app.emit("update-status", serde_json::json!({
                "status": "error",
                "message": msg,
            }));
            return Err(msg);
        }
    };
    let bytes = match fs::read(&src) {
        Ok(b) => b,
        Err(e) => {
            let msg = format!("读取安装包失败: {}", e);
            let _ = app.emit("update-status", serde_json::json!({
                "status": "error",
                "message": msg,
            }));
            return Err(msg);
        }
    };

    // 签名来源依次：本机留存 latest.json（版本一致）→ 同目录 .sig → GitHub 对应 tag 的 latest.json。
    // 本地来源未通过时才联网，避免已有 .sig / 离线场景多等一次网络超时。
    let stored_local = read_stored_installer_meta(&app);
    let sibling_local = read_sibling_sig(&src);
    let mut candidates = collect_local_signatures(stored_local, &version, sibling_local, None);
    let local_ok = !candidates.is_empty()
        && verify_local_installer_bytes(&bytes, &version, &pubkey, &candidates).is_ok();
    if !local_ok {
        if let Some(remote) = fetch_remote_local_signature(&version).await {
            if !candidates.contains(&remote) {
                candidates.push(remote);
            }
        }
    }
    if let Err(msg) = verify_local_installer_bytes(&bytes, &version, &pubkey, &candidates) {
        let _ = app.emit("update-status", serde_json::json!({
            "status": "error",
            "message": msg,
        }));
        return Err(msg);
    }

    // 备份用户音乐（避免安装包覆盖），随后静默覆盖安装并重启应用
    if let Err(e) = backup_music_dir(&app) {
        eprintln!("[updater] 备份 music/ 目录失败: {}", e);
    }
    let _ = app.emit(
        "update-status",
        serde_json::json!({ "status": "downloaded" }),
    );
    spawn_installer_and_relaunch(&src)?;
    std::thread::sleep(std::time::Duration::from_millis(500));
    app.exit(0);
    Ok(())
}

// ── Phase 2：P2P 种子下载安装包 ──
//
// 前端（WebView2 原生 WebRTC）从在线种子拉取安装包分片后，经本命令逐片落盘；
// 收齐后校验版本绑定签名（verify_installer_for_version：文件签名 + global signature +
// trusted comment 的 file: 绑定版本），通过则启动安装器并退出。
// 失败/无种子由前端回退服务器/GitHub 下载。
//
// 全局单会话：同一时间只允许一个种子下载（更新流程串行）。

/// 种子下载会话
struct SeedDownload {
    /// 目标版本（决定临时文件名 + 留存文件名）
    version: String,
    dest: PathBuf,
    /// 总片数（首片到达时由 meta 确定；未知为 0）
    total_chunks: u32,
    /// 已收片数（命令层已强制严格顺序；chunk_received 纯函数保留 max 语义供单测）
    received_chunks: u32,
    /// 已收字节数（进度上报用）
    received_bytes: u64,
    /// 安装包 Ed25519 签名（来自 latest.json）
    signature: String,
    /// 是否允许预发布版本（与 check/download 的 Beta 开关保持一致）
    allow_beta: bool,
}

fn seed_download_mutex() -> &'static tokio::sync::Mutex<Option<SeedDownload>> {
    static M: std::sync::OnceLock<tokio::sync::Mutex<Option<SeedDownload>>> =
        std::sync::OnceLock::new();
    M.get_or_init(|| tokio::sync::Mutex::new(None))
}

/// 记录一片到达，返回是否收齐（顺序到达：index+1 >= total 即收齐）
///
/// 纯函数，便于单测。total 未知（0）时只累计，不判定收齐。
fn chunk_received(sd: &mut SeedDownload, chunk_index: u32, total_chunks: u32) -> bool {
    if sd.total_chunks == 0 && total_chunks > 0 {
        sd.total_chunks = total_chunks;
    }
    if chunk_index + 1 > sd.received_chunks {
        sd.received_chunks = chunk_index + 1;
    }
    sd.total_chunks > 0 && sd.received_chunks >= sd.total_chunks
}

/// 种子分片单块上限（与 `update_seed_read_chunk` 的 256KB 分片一致，不接受超块）。
const SEED_MAX_CHUNK_SIZE: usize = 256 * 1024;
/// 种子安装包累计字节上限（安装包约 18MB；200MB 留足余量，同时挡住"持续小块写满磁盘"）。
const SEED_MAX_TOTAL_BYTES: u64 = 200 * 1024 * 1024;
/// 种子分片总数上限（200MB / 256KB = 800 片；4096 留足余量）。
const SEED_MAX_TOTAL_CHUNKS: u32 = 4096;

/// 校验一片种子分片（纯函数，便于单测）：单块大小、累计字节、总片数、顺序 index。
///
/// 前端单连接顺序发送（index = 0,1,2,...），必须严格顺序：跳号/重复/乱序/超块/超总量
/// 一律拒绝（调用方负责清会话并删临时文件），防止恶意种子用"小块 + index 不变"或
/// "超大块"写满受害者磁盘。
fn validate_seed_chunk(
    sd: &SeedDownload,
    chunk_len: usize,
    chunk_index: u32,
    total_chunks: u32,
) -> Result<(), String> {
    if total_chunks == 0 || total_chunks > SEED_MAX_TOTAL_CHUNKS {
        return Err(format!(
            "种子分片总数非法（{}），上限 {}",
            total_chunks, SEED_MAX_TOTAL_CHUNKS
        ));
    }
    if sd.total_chunks != 0 && sd.total_chunks != total_chunks {
        return Err(format!(
            "种子分片总数与首片不一致（已声明 {}，本片 {}）",
            sd.total_chunks, total_chunks
        ));
    }
    if chunk_len == 0 {
        return Err("种子分片数据为空，已拒绝".to_string());
    }
    if chunk_len > SEED_MAX_CHUNK_SIZE {
        return Err(format!(
            "种子分片过大（{} 字节 > 上限 {} 字节），已拒绝",
            chunk_len, SEED_MAX_CHUNK_SIZE
        ));
    }
    if chunk_index >= total_chunks {
        return Err(format!(
            "种子分片序号越界（{} >= {}），已拒绝",
            chunk_index, total_chunks
        ));
    }
    if chunk_index != sd.received_chunks {
        return Err(format!(
            "种子分片序号不连续（期望 {}，收到 {}），已拒绝",
            sd.received_chunks, chunk_index
        ));
    }
    if sd.received_bytes.saturating_add(chunk_len as u64) > SEED_MAX_TOTAL_BYTES {
        return Err(format!(
            "种子下载累计字节超出上限（{} 字节），已中止",
            SEED_MAX_TOTAL_BYTES
        ));
    }
    Ok(())
}

/// 开始种子下载：预创建临时文件并初始化会话
///
/// - `version`: 目标版本（决定临时文件名）
/// - `signature`: latest.json 中的安装包签名（收齐后校验）
#[tauri::command]
pub async fn update_seed_download_begin(
    version: String,
    signature: String,
    allow_beta: Option<bool>,
) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("开发模式不支持安装更新".to_string());
    }
    if version.is_empty() || signature.is_empty() {
        return Err("种子下载参数不完整".to_string());
    }
    // 审计加固：版本必须合法且严格新于当前版本（防降级/重放）；签名必须绑定该版本文件名
    // （真实 latest.json 均满足；被控源/伪造参数在此被拒，避免下载后才失败或装入旧版）。
    if !is_valid_version(&version) {
        return Err(format!("非法版本号: {}", version));
    }
    if signature.len() > 8192 {
        return Err("种子下载签名数据异常（过长）".to_string());
    }
    let allow_beta = allow_beta.unwrap_or(false);
    validate_target_version(&version, env!("CARGO_PKG_VERSION"), allow_beta)?;
    if !signature_binds_version(&signature, &version) {
        return Err("种子下载签名与版本不匹配，已拒绝".to_string());
    }
    let dest = temp_dest_path(&version);
    // 预创建空文件（清掉上次残留），同时校验临时目录可写
    tokio::fs::File::create(&dest)
        .await
        .map_err(|e| format!("创建临时文件失败: {}", e))?;
    let mut guard = seed_download_mutex().lock().await;
    *guard = Some(SeedDownload {
        version,
        dest,
        total_chunks: 0,
        received_chunks: 0,
        received_bytes: 0,
        signature,
        allow_beta,
    });
    Ok(())
}

/// 写入一片（前端 WebRTC 收到分片后调用）。收齐后自动校验签名并启动安装器。
///
/// 审计加固（2026-12）：
/// - 单块 ≤ 256KB、累计 ≤ 200MB、总片数 ≤ 4096；
/// - `chunk_index` 必须严格顺序（0,1,2,...），拒绝跳号/重复/乱序（前端单连接顺序发送，兼容）；
/// - 校验失败立即清会话 + 删除临时文件并报错（不再无上限 append 到磁盘）。
#[tauri::command]
pub async fn update_seed_download_chunk(
    app: AppHandle,
    chunk: Vec<u8>,
    chunk_index: u32,
    total_chunks: u32,
) -> Result<(), String> {
    let mut guard = seed_download_mutex().lock().await;
    let sd = guard
        .as_mut()
        .ok_or_else(|| "更新种子下载未初始化".to_string())?;
    if let Err(e) = validate_seed_chunk(sd, chunk.len(), chunk_index, total_chunks) {
        let dest = guard.take().map(|s| s.dest);
        drop(guard);
        if let Some(dest) = dest {
            let _ = tokio::fs::remove_file(&dest).await;
        }
        return Err(e);
    }
    let dest = sd.dest.clone();
    let mut file = match tokio::fs::OpenOptions::new()
        .append(true)
        .open(&dest)
        .await
    {
        Ok(f) => f,
        Err(e) => {
            *guard = None;
            drop(guard);
            let _ = tokio::fs::remove_file(&dest).await;
            return Err(format!("打开临时文件失败: {}", e));
        }
    };
    if let Err(e) = file.write_all(&chunk).await {
        drop(file);
        *guard = None;
        drop(guard);
        let _ = tokio::fs::remove_file(&dest).await;
        return Err(format!("写入临时文件失败: {}", e));
    }
    drop(file);
    sd.received_bytes = sd.received_bytes.saturating_add(chunk.len() as u64);
    let complete = chunk_received(sd, chunk_index, total_chunks);
    let percent = if sd.total_chunks > 0 {
        (sd.received_chunks as f64 / sd.total_chunks as f64 * 100.0 * 10.0).round() / 10.0
    } else {
        0.0
    };
    let _ = app.emit(
        "update-status",
        serde_json::json!({
            "status": "downloading",
            "percent": percent,
            "transferred": sd.received_bytes,
        }),
    );
    if complete {
        let version = sd.version.clone();
        let dest = sd.dest.clone();
        let signature = sd.signature.clone();
        let allow_beta = sd.allow_beta;
        *guard = None; // 收齐后清会话
        drop(guard);
        finish_seed_install(&app, &dest, &signature, &version, allow_beta).await?;
    }
    Ok(())
}

/// 中止种子下载（前端 P2P 失败回退时调用）：清会话 + 删除残留临时文件
#[tauri::command]
pub async fn update_seed_download_abort() -> Result<(), String> {
    let mut guard = seed_download_mutex().lock().await;
    if let Some(sd) = guard.take() {
        let _ = fs::remove_file(&sd.dest);
    }
    Ok(())
}

/// 种子端读取安装包分片结果（与 music_read_song_chunk_bin 同构）
#[derive(serde::Serialize)]
pub struct UpdateSeedReadChunk {
    pub success: bool,
    pub error: Option<String>,
    pub total_chunks: Option<u32>,
    pub chunk_size: Option<u32>,
    pub data: Option<Vec<u8>>,
}

/// 种子端：读取本机留存的安装包第 `chunk_index` 片（Phase 2 种子分享的"服务端"）
///
/// 文件来源：安装目录 resources/installers/PomoSolo_<version>_x64-setup.exe
/// （store_installer 在更新成功后写入，只保留最新版本）。
/// 供下载端经 WebRTC DataChannel 拉取安装包时逐片读取。
#[tauri::command]
pub async fn update_seed_read_chunk(
    app: AppHandle,
    version: String,
    chunk_index: u32,
) -> Result<UpdateSeedReadChunk, String> {
    if cfg!(debug_assertions) {
        return Err("开发模式不支持分享安装包".to_string());
    }
    if !is_valid_version(&version) {
        return Err(format!("非法版本号: {}", version));
    }
    let path = installer_store_path(&app, &version)?;
    let bytes = fs::read(&path).map_err(|e| format!("读取安装包失败: {}", e))?;
    const CHUNK_SIZE: usize = 256 * 1024;
    let total_chunks = (bytes.len() + CHUNK_SIZE - 1) / CHUNK_SIZE;
    if chunk_index as usize >= total_chunks {
        return Err(format!("分片序号越界（{} >= {}）", chunk_index, total_chunks));
    }
    let start = chunk_index as usize * CHUNK_SIZE;
    let end = (start + CHUNK_SIZE).min(bytes.len());
    Ok(UpdateSeedReadChunk {
        success: true,
        error: None,
        total_chunks: Some(total_chunks as u32),
        chunk_size: Some(CHUNK_SIZE as u32),
        data: Some(bytes[start..end].to_vec()),
    })
}

/// 种子端：本机是否留存有指定版本的安装包（开启"分享安装包"前校验）
#[tauri::command]
pub async fn update_seed_has_installer(app: AppHandle, version: String) -> Result<bool, String> {
    if cfg!(debug_assertions) {
        return Ok(false);
    }
    if !is_valid_version(&version) {
        return Ok(false);
    }
    Ok(installer_store_path(&app, &version)?.exists())
}

/// 种子下载收齐后的收尾：校验签名 → 留存安装包 → 启动安装器 → 退出应用
///
/// 审计加固（2026-12）：安装前校验版本严格新于当前版本（防降级/重放），并使用
/// `verify_installer_for_version` 校验文件签名 + global signature + `trusted comment
/// file:` == `PomoSolo_<version>_x64-setup.exe`；任何失败都删除临时文件并拒绝安装。
async fn finish_seed_install(
    app: &AppHandle,
    dest: &PathBuf,
    signature: &str,
    version: &str,
    allow_beta: bool,
) -> Result<(), String> {
    let check = (|| -> Result<(), String> {
        validate_target_version(version, env!("CARGO_PKG_VERSION"), allow_beta)?;
        let pubkey = get_update_pubkey(app)?;
        if !signature_binds_version(signature, version) {
            return Err("安装包签名与版本不匹配，已拒绝安装".to_string());
        }
        let exe_bytes = fs::read(dest).map_err(|e| format!("读取安装包失败: {}", e))?;
        if !verify_installer_for_version(&exe_bytes, signature, &pubkey, version) {
            return Err("安装包签名验证失败，已拒绝安装".to_string());
        }
        Ok(())
    })();
    if let Err(msg) = check {
        let _ = fs::remove_file(dest); // 失败文件不可续传/不可留存
        let _ = app.emit("update-status", serde_json::json!({
            "status": "error",
            "message": msg,
        }));
        return Err(msg);
    }
    // 留存安装包到安装目录（Phase 2 种子分享的文件来源；失败不阻塞更新）
    store_installer(app, version, signature);
    let _ = app.emit(
        "update-status",
        serde_json::json!({ "status": "downloaded" }),
    );
    spawn_installer_and_relaunch(dest)?;
    std::thread::sleep(std::time::Duration::from_millis(500));
    app.exit(0);
    Ok(())
}

/// 备份 resource_dir/music/ 到 app_config_dir/backup/music/
///
/// 跳过三首内置歌曲（文件名以 " - 番茄钟.mp3" 结尾）。
/// 在下载安装更新前调用，防止安装包覆盖用户下载的歌曲。
fn backup_music_dir(app: &AppHandle) -> Result<(), String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("无法获取资源目录: {}", e))?;
    let music_dir = resource_dir.join("music");

    if !music_dir.exists() {
        return Ok(());
    }

    let config_dir = get_backup_base_dir(app)?;
    let backup_dir = config_dir.join("backup").join("music");
    // 清理旧备份
    if backup_dir.exists() {
        fs::remove_dir_all(&backup_dir).map_err(|e| format!("清理旧备份失败: {}", e))?;
    }
    fs::create_dir_all(&backup_dir).map_err(|e| format!("创建备份目录失败: {}", e))?;

    let mut backed_up = 0;
    for entry in fs::read_dir(&music_dir).map_err(|e| format!("读取 music/ 失败: {}", e))? {
        let entry = entry.map_err(|e| format!("读取目录项失败: {}", e))?;
        let filename = entry.file_name();
        let name = filename.to_string_lossy();

        // 跳过内置歌曲（避免备份 14MB 的固定文件）
        if is_builtin_song(&name) {
            continue;
        }

        let dest = backup_dir.join(&filename);
        fs::copy(entry.path(), &dest).map_err(|e| format!("备份文件 {} 失败: {}", name, e))?;
        backed_up += 1;
    }

    eprintln!("[updater] 已备份 {} 个用户文件到 {:?}", backed_up, backup_dir);
    Ok(())
}

/// 判断文件名是否为内置番茄钟歌曲（应跳过备份）
///
/// 内置歌曲命名格式："艺术家 - 番茄钟.mp3"（共 3 首），跳过避免重复备份 14MB。
fn is_builtin_song(filename: &str) -> bool {
    filename.ends_with(" - 番茄钟.mp3")
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{SigningKey, Signer};

    /// 构造 tauri minisign 公钥文本的 base64
    /// （RWT 行 = base64(42 字节) = "Ed" + key_id + 公钥；base64 恰以 "RWT" 开头）
    fn make_pubkey_b64(keypair: &SigningKey) -> String {
        let mut bin = Vec::with_capacity(42);
        bin.extend_from_slice(&[0x45, 0x64]); // "Ed"
        bin.extend_from_slice(&[0xfb, 0x21, 0xb5, 0xed, 0x19, 0xdf, 0xef, 0x70]); // key_id
        bin.extend_from_slice(&keypair.verifying_key().to_bytes());
        assert_eq!(bin.len(), 42);
        let text = format!(
            "untrusted comment: minisign public key: TEST\n{}\n",
            B64.encode(&bin)
        );
        B64.encode(text.as_bytes())
    }

    /// 构造 tauri 预哈希签名文本（signature = base64(minisign 文本)，RUT 行 = "ED" + key_id + 签名）
    fn make_tauri_prehashed_sig_b64(keypair: &SigningKey, data: &[u8]) -> String {
        use blake2::digest::{Update, VariableOutput};
        let mut hasher = blake2::Blake2bVar::new(64).unwrap();
        hasher.update(data);
        let mut h = [0u8; 64];
        hasher.finalize_variable(&mut h).unwrap();
        let sig = keypair.sign(&h);
        let mut bin1 = Vec::with_capacity(74);
        bin1.extend_from_slice(&[0x45, 0x44]); // "ED" = 预哈希模式
        bin1.extend_from_slice(&[0xfb, 0x21, 0xb5, 0xed, 0x19, 0xdf, 0xef, 0x70]); // key_id
        bin1.extend_from_slice(&sig.to_bytes());
        assert_eq!(bin1.len(), 74);
        let text = format!(
            "untrusted comment: signature from tauri secret key\n{}\ntrusted comment: timestamp:0 file:test\nAAAA\n",
            B64.encode(&bin1)
        );
        B64.encode(text.as_bytes())
    }

    #[test]
    fn test_is_builtin_song_matches_pattern() {
        assert!(is_builtin_song("钢琴曲 - 番茄钟.mp3"));
        assert!(is_builtin_song("吉他曲 - 番茄钟.mp3"));
        assert!(is_builtin_song("环境音 - 番茄钟.mp3"));
    }

    #[test]
    fn test_is_builtin_song_rejects_user_mp3() {
        assert!(!is_builtin_song("周杰伦 - 稻香.mp3"));
        assert!(!is_builtin_song("纯音乐.mp3"));
    }

    #[test]
    fn test_is_builtin_song_rejects_m4a() {
        // 内置歌曲均为 mp3，m4a 应不视为内置
        assert!(!is_builtin_song("钢琴曲 - 番茄钟.m4a"));
    }

    // ===== parse_win_proxy_server（v4.7.1 系统代理） =====

    /// 拼一段模拟 reg query 输出（仅含 ProxyServer 键）
    fn reg_output(value: &str) -> String {
        format!(
            "\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n    ProxyServer    REG_SZ    {}\n",
            value
        )
    }

    #[test]
    fn test_parse_proxy_plain_host() {
        // 整行值（无 key= 段）：直接返回该地址
        assert_eq!(
            parse_win_proxy_server(&reg_output("127.0.0.1:7890")),
            Some("127.0.0.1:7890".to_string())
        );
    }

    #[test]
    fn test_parse_proxy_prefers_https_segment() {
        // 段格式优先取 https= 段（更新走 HTTPS）
        assert_eq!(
            parse_win_proxy_server(&reg_output(
                "socks=127.0.0.1:7891;http=127.0.0.1:7892;https=127.0.0.1:7893"
            )),
            Some("127.0.0.1:7893".to_string())
        );
    }

    #[test]
    fn test_parse_proxy_falls_back_to_http_segment() {
        // 无 https= 段时回退 http= 段
        assert_eq!(
            parse_win_proxy_server(&reg_output("socks=127.0.0.1:7891;http=127.0.0.1:7892")),
            Some("127.0.0.1:7892".to_string())
        );
    }

    #[test]
    fn test_parse_proxy_empty_segment_skipped() {
        // https= 段为空时跳过，取 http= 段
        assert_eq!(
            parse_win_proxy_server(&reg_output("http=127.0.0.1:7892;https=")),
            Some("127.0.0.1:7892".to_string())
        );
    }

    #[test]
    fn test_parse_proxy_empty_input_is_none() {
        // 空输入 / 无 REG_SZ 行 / 值为空 → None
        assert_eq!(parse_win_proxy_server(""), None);
        assert_eq!(parse_win_proxy_server("no such value"), None);
        assert_eq!(parse_win_proxy_server(&reg_output("")), None);
    }

    // ===== powershell_encoded（v4.7.2 安装器启动，替代 cmd 方案） =====

    #[test]
    fn test_powershell_encoded_roundtrip() {
        // base64 UTF-16LE 编码后解码应还原原脚本（含中文/引号/空格路径场景）
        let script = "$p = Start-Process -FilePath $env:POMOSOLO_UPDATER -ArgumentList '/S','/UPDATE' -PassThru -Wait; Start-Process -FilePath $env:POMOSOLO_EXE";
        let encoded = powershell_encoded(script);
        let bytes = B64.decode(&encoded).unwrap();
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let decoded = String::from_utf16(&units).unwrap();
        assert_eq!(decoded, script);
    }

    #[test]
    fn test_powershell_encoded_is_command_line_safe() {
        // base64 不含空格/引号/`&` 等会被命令行解析的字符 → Rust args 序列化后无歧义
        let script = "start \"\" /wait \"C:\\文件 目录\\安装.exe\" /S /UPDATE";
        let encoded = powershell_encoded(script);
        assert!(!encoded.contains(' '));
        assert!(!encoded.contains('"'));
        assert!(!encoded.contains('&'));
        assert!(!encoded.contains('\\'));
        assert!(encoded.chars().all(|c| c.is_ascii_alphanumeric() || "+/=".contains(c)));
    }

    #[test]
    #[ignore] // 手动验证：cargo test -- --ignored test_spawn_powershell_hidden_manual
    fn test_spawn_powershell_hidden_manual() {
        // 真实启动隐藏 PowerShell 写文件，验证 -EncodedCommand + env + CREATE_NO_WINDOW 全链路
        let dest = std::env::temp_dir().join("pomo_pwsh_probe.txt");
        let _ = fs::remove_file(&dest);
        let script = format!(
            "Set-Content -Path '{}' -Value 'ok'",
            dest.to_string_lossy()
        );
        spawn_powershell_hidden(&script, &[("POMOSOLO_EXE", dest.as_os_str())])
            .unwrap_or_else(|e| panic!("spawn_powershell_hidden 失败: {e}"));
        let mut written = false;
        for _ in 0..30 {
            if dest.exists() {
                written = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        assert!(written, "PowerShell 未在 3s 内写出探针文件");
        assert_eq!(fs::read_to_string(&dest).unwrap(), "ok");
        let _ = fs::remove_file(&dest);
    }

    #[test]
    fn test_is_builtin_song_rejects_empty() {
        assert!(!is_builtin_song(""));
    }

    #[test]
    fn test_is_builtin_song_minimal_match() {
        // 仅 " - 番茄钟.mp3" 也满足 ends_with 判断（视为内置，保守跳过）
        assert!(is_builtin_song(" - 番茄钟.mp3"));
    }

    #[test]
    fn test_is_builtin_song_case_sensitive() {
        // 文件名检查大小写敏感（与旧版行为一致）
        assert!(!is_builtin_song("钢琴曲 - 番茄钟.MP3"));
        assert!(!is_builtin_song("钢琴曲 - 番茄钟.Mp3"));
    }

    #[test]
    fn test_update_source_parse_defaults_to_github() {
        assert_eq!(UpdateSource::parse(None), UpdateSource::Github);
        assert_eq!(UpdateSource::parse(Some("".into())), UpdateSource::Github);
        assert_eq!(UpdateSource::parse(Some("unknown".into())), UpdateSource::Github);
    }

    #[test]
    fn test_update_source_parse_server() {
        assert_eq!(UpdateSource::parse(Some("server".into())), UpdateSource::Server);
    }

    #[test]
    fn test_update_source_latest_json_url() {
        assert!(UpdateSource::Github
            .latest_json_url()
            .starts_with("https://github.com/"));
        assert!(UpdateSource::Server
            .latest_json_url()
            .starts_with("https://api.pomogrow.top/"));
    }

    // ===== 下载自动重试（v4.7.12）=====

    #[test]
    fn test_backoff_secs_increases_with_attempt() {
        assert_eq!(backoff_secs(1), 2);
        assert_eq!(backoff_secs(2), 4);
        assert_eq!(backoff_secs(3), 4); // 上限 4s
    }

    #[test]
    fn test_max_download_attempts_limited() {
        // 初始 1 次 + 自动重试 2 次，保证重试次数有限（不会无限重试拖垮慢速链路）
        assert_eq!(MAX_DOWNLOAD_ATTEMPTS, 3);
    }

    #[test]
    fn test_update_download_size_limit() {
        // 正常安装包（约 18MB）与恰好到上限：允许
        assert!(!update_download_exceeds_limit(0, 18 * 1024 * 1024, 18 * 1024 * 1024));
        assert!(!update_download_exceeds_limit(
            MAX_UPDATE_DOWNLOAD_BYTES - 1024,
            1024,
            MAX_UPDATE_DOWNLOAD_BYTES
        ));
        // content-length 声明超上限：拒绝
        assert!(update_download_exceeds_limit(
            0,
            0,
            MAX_UPDATE_DOWNLOAD_BYTES + 1
        ));
        // 无 content-length（total=0）时，按已写字节 + 分块拦截
        assert!(update_download_exceeds_limit(
            MAX_UPDATE_DOWNLOAD_BYTES - 1024,
            1025,
            0
        ));
        // 已写偏移本身异常大时也拒绝
        assert!(update_download_exceeds_limit(
            MAX_UPDATE_DOWNLOAD_BYTES + 1,
            0,
            0
        ));
    }

    #[tokio::test]
    async fn test_retry_backoff_canceled_aborts_immediately() {
        // 用户点击取消时，重试等待必须立即放弃（不等退避时长）
        let notify = tokio::sync::Notify::new();
        let paused = AtomicBool::new(false);
        let canceled = AtomicBool::new(true);
        let start = std::time::Instant::now();
        let ok = retry_backoff(&notify, &paused, &canceled, 60).await;
        assert!(!ok, "取消态下重试等待应返回 false");
        assert!(start.elapsed() < std::time::Duration::from_secs(10), "取消应立即生效，不应等待退避");
    }

    #[tokio::test]
    async fn test_retry_backoff_paused_aborts_immediately() {
        let notify = tokio::sync::Notify::new();
        let paused = AtomicBool::new(true);
        let canceled = AtomicBool::new(false);
        let start = std::time::Instant::now();
        let ok = retry_backoff(&notify, &paused, &canceled, 60).await;
        assert!(!ok, "暂停态下重试等待应返回 false");
        assert!(start.elapsed() < std::time::Duration::from_secs(10), "暂停应立即生效，不应等待退避");
    }

    #[tokio::test]
    async fn test_retry_backoff_waits_then_returns_true() {
        // 无暂停/取消时等待退避时长后返回 true（继续重试）
        let notify = tokio::sync::Notify::new();
        let paused = AtomicBool::new(false);
        let canceled = AtomicBool::new(false);
        let start = std::time::Instant::now();
        let ok = retry_backoff(&notify, &paused, &canceled, 1).await;
        assert!(ok, "空闲态下应等待退避后继续重试");
        assert!(start.elapsed() >= std::time::Duration::from_millis(900));
    }

    #[test]
    fn test_is_newer_true_cases() {
        assert!(is_newer("4.5.15", "4.5.14"));
        assert!(is_newer("4.6.0", "4.5.99"));
        assert!(is_newer("5.0.0", "4.9.9"));
        assert!(is_newer("4.5.14.1", "4.5.14"));
    }

    #[test]
    fn test_is_newer_false_cases() {
        assert!(!is_newer("4.5.14", "4.5.15"));
        assert!(!is_newer("4.5.14", "4.5.14"));
        assert!(!is_newer("4.5.0", "4.6.0"));
        assert!(!is_newer("4.5", "4.5.1"));
    }

    #[test]
    fn test_is_newer_ignores_non_numeric() {
        // 前缀相同，非数字段忽略（按可解析数字逐位比较）
        assert!(is_newer("4.5.15-beta", "4.5.14"));
        assert!(!is_newer("4.5.14-beta", "4.5.14"));
    }

    #[test]
    fn test_is_newer_prerelease_beta_versus_release() {
        // v4.5.18 修复的语义化版本规则：
        // 4.6.0-beta.0 < 4.6.0（正式版发布后 beta 用户能升到正式版）
        assert!(is_newer("4.6.0", "4.6.0-beta.0"));
        assert!(!is_newer("4.6.0-beta.0", "4.6.0"));
        // beta 递增
        assert!(is_newer("4.6.0-beta.1", "4.6.0-beta.0"));
        assert!(!is_newer("4.6.0-beta.0", "4.6.0-beta.1"));
        // 新 minor 的 beta 仍比旧 release 新
        assert!(is_newer("4.6.0-beta.0", "4.5.17"));
        assert!(!is_newer("4.5.17", "4.6.0-beta.0"));
        // rc 同理
        assert!(is_newer("4.6.0-rc.1", "4.6.0-beta.0"));
        assert!(!is_newer("4.6.0-rc.1", "4.6.0"));
    }

    #[test]
    fn test_is_prerelease_detects_beta_alpha_rc() {
        assert!(is_prerelease("4.6.0-beta.0"));
        assert!(is_prerelease("4.6.0-beta.1"));
        assert!(is_prerelease("4.6.0-rc.1"));
        assert!(is_prerelease("4.6.0-alpha"));
    }

    #[test]
    fn test_is_prerelease_rejects_release_versions() {
        assert!(!is_prerelease("4.5.17"));
        assert!(!is_prerelease("4.6.0"));
        assert!(!is_prerelease("4.6.0.1"));
        assert!(!is_prerelease(""));
    }

    /// 构造 GitHub release（测试辅助）
    fn rel(tag: &str, draft: bool, has_asset: bool) -> GithubRelease {
        GithubRelease {
            tag_name: tag.to_string(),
            draft,
            assets: if has_asset {
                vec![GithubAsset {
                    name: "latest.json".to_string(),
                    browser_download_url: format!("https://example.com/{}/latest.json", tag),
                }]
            } else {
                vec![]
            },
        }
    }

    #[test]
    fn test_pick_best_release_prefers_highest_semver_including_prerelease() {
        // v4.5.19 修复：Beta 检测必须能选出版本号最大的 release（含 prerelease）。
        // 4.6.0-beta.0 > 4.5.18（新 minor 的 beta 仍比旧 release 新）。
        let releases = vec![
            rel("v4.5.18", false, true),
            rel("v4.6.0-beta.0", false, true),
            rel("v4.5.17", false, true),
        ];
        let best = pick_best_release_asset(&releases).unwrap();
        assert_eq!(best.0, "4.6.0-beta.0");
        assert_eq!(best.1, "https://example.com/v4.6.0-beta.0/latest.json");
    }

    #[test]
    fn test_pick_best_release_skips_draft_and_missing_asset() {
        let releases = vec![
            rel("v4.6.0-beta.0", true, true), // draft 跳过
            rel("v4.5.18", false, false),     // 无 latest.json 资产跳过
            rel("v4.5.17", false, true),
        ];
        let best = pick_best_release_asset(&releases).unwrap();
        assert_eq!(best.0, "4.5.17");
        assert!(pick_best_release_asset(&[]).is_none());
    }

    #[test]
    fn test_notice_in_range_filters_by_version() {
        fn notice(min: &str, max: &str) -> UpdateNotice {
            UpdateNotice {
                active: true,
                level: "warning".into(),
                text: "测试公告".into(),
                url: "http://example.com".into(),
                min_version: min.into(),
                max_version: max.into(),
            }
        }
        // min/max 空 = 不限
        assert!(notice_in_range(&notice("", ""), "4.5.20"));
        // 范围内
        assert!(notice_in_range(&notice("4.5.15", "4.5.19"), "4.5.17"));
        assert!(notice_in_range(&notice("4.5.15", "4.5.19"), "4.5.15"));
        assert!(notice_in_range(&notice("4.5.15", "4.5.19"), "4.5.19"));
        // 范围外
        assert!(!notice_in_range(&notice("4.5.15", "4.5.19"), "4.5.14"));
        assert!(!notice_in_range(&notice("4.5.15", "4.5.19"), "4.5.20"));
        // 只设一端
        assert!(notice_in_range(&notice("", "4.5.19"), "4.5.10"));
        assert!(!notice_in_range(&notice("", "4.5.19"), "4.5.20"));
        assert!(notice_in_range(&notice("4.5.15", ""), "4.5.21"));
        assert!(!notice_in_range(&notice("4.5.15", ""), "4.5.14"));
    }

    #[test]
    fn test_parse_pubkey_extracts_32_bytes() {
        // 使用 tauri.conf.json 中的真实公钥配置
        let pubkey = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDcwRUZERjE5RURCNTIxRkIKUldUN0liWHRHZC92Y0U1NnoxUXBGWFl1aG5BdVkwY2c4eHBEN1h5dm1qQlVLSzdmQWRWQmdqS3MK";
        let pk = parse_pubkey(pubkey).expect("应能解析出公钥");
        assert_eq!(pk.len(), 32);
        // v4.5.20 修复：公钥在 RWT 行解码后 [10..42]（"Ed" + key_id8 + 公钥32）。
        // 旧实现取 bytes[3..35] 得到垃圾公钥 → 真实签名永远验证失败。
        let hex: String = pk.iter().map(|b| format!("{:02x}", b)).collect();
        assert_eq!(
            hex,
            "4e7acf542915762e86702e634720f31a43ed7caf9a305428aedf01d5418232ac",
            "公钥偏移错误会导致任何真实签名都无法通过验证"
        );
    }

    #[test]
    fn test_verify_installer_accepts_tauri_prehashed_signature() {
        // v4.5.20 修复：tauri 签名 = Ed25519(blake2b-512(文件))，minisign 文本格式
        let keypair = SigningKey::from_bytes(&[7u8; 32]);
        let data = b"fake installer content for unit test";
        let sig_b64 = make_tauri_prehashed_sig_b64(&keypair, data);
        let pubkey_b64 = make_pubkey_b64(&keypair);

        // 真实预哈希签名必须通过（此前旧实现永远失败）
        assert!(
            verify_installer(data, &sig_b64, &pubkey_b64),
            "tauri 预哈希签名应通过验证"
        );
        // 篡改文件内容 → 必须失败
        assert!(!verify_installer(b"tampered content", &sig_b64, &pubkey_b64));
        // 公钥不匹配 → 必须失败
        let other = SigningKey::from_bytes(&[9u8; 32]);
        assert!(!verify_installer(data, &sig_b64, &make_pubkey_b64(&other)));
    }

    #[test]
    fn test_verify_installer_accepts_legacy_raw_signature() {
        // 兼容旧格式：裸 64 字节 Ed25519 直签文件内容的 base64
        let keypair = SigningKey::from_bytes(&[8u8; 32]);
        let data = b"raw signature test";
        let sig = keypair.sign(data);
        let sig_b64 = B64.encode(sig.to_bytes());
        let pk_b64 = make_pubkey_b64(&keypair);
        let pk = parse_pubkey(&pk_b64);
        let vk = pk.and_then(|p| VerifyingKey::from_bytes(&p).ok());
        assert!(vk.is_some(), "公钥应能解析并构造 VerifyingKey");
        assert!(verify_installer(data, &sig_b64, &pk_b64));
        assert!(!verify_installer(b"other", &sig_b64, &make_pubkey_b64(&keypair)));
    }

    #[test]
    fn test_parse_pubkey_rejects_invalid() {
        assert!(parse_pubkey("not base64 !!!").is_none());
        assert!(parse_pubkey("").is_none());
        // base64 有效但不是 minisign 文本
        assert!(parse_pubkey("aGVsbG8gd29ybGQ=").is_none());
    }

    #[test]
    fn test_verify_installer_rejects_tampered_data() {
        // 用真实公钥 + 伪造签名 → 必须验证失败（无真实私钥不可能通过）
        let pubkey = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDcwRUZERjE5RURCNTIxRkIKUldUN0liWHRHZC92Y0U1NnoxUXBGWFl1aG5BdVkwY2c4eHBEN1h5dm1qQlVLSzdmQWRWQmdqS3MK";
        let fake_sig = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
        assert!(!verify_installer(b"fake exe bytes", fake_sig, pubkey));
        // 非法 base64 签名
        assert!(!verify_installer(b"fake", "not-base64", pubkey));
    }

    /// v4.5.16 实际发布到 GitHub Release 的 latest.json（真实内容，防解析回归）。
    /// v4.5.16 的 `missing field 'url'` 崩溃就是解析不了这种 platforms 嵌套格式。
    const REAL_GITHUB_LATEST_JSON: &str = r#"{"version":"4.5.16","notes":"v4.5.16 紧急修复：v4.5.15 更新器插件 endpoints 含 http 端点导致应用启动即闪退（tauri-plugin-updater 初始化强制 https）。移除 http 端点、仅保留 https 占位，运行时更新源切换（GitHub/服务器）不受影响。","pub_date":"2026-08-03T14:39:15Z","platforms":{"windows-x86_64":{"url":"https://github.com/liaowenqi123/PomoSolo/releases/download/v4.5.16/PomoSolo_4.5.16_x64-setup.exe","signature":"dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUN0liWHRHZC92Y09tQU9sTEJjVWtyeWVXdW9yMFA2N3pZZzNBTFRiSVRNTGlvYkpCcFZVTGJyMkZ0bmx2Qm9xQ2lkeTJENUM2NURNWU42eFJhbnNYQXBodkxLTjJBbkFNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzg1NzY3OTE5CWZpbGU6UG9tb1NvbG9fNC41LjE2X3g2NC1zZXR1cC5leGUKcllQa3BtaGsrMlhwV0ttN1dJK1RXM3RQUzF3OG9iUkorRk13bDJCMjZFTmJieEFFTzlucS82RTU1QkxRVU8vTjhaRnlreC9Qa3NNY2dDKzZXaHlHRFE9PQo="}}}"#;

    /// v4.5.16 实际发布到服务器 /updates/ 的 latest.json（url 指向服务器）
    const REAL_SERVER_LATEST_JSON: &str = r#"{"version":"4.5.16","notes":"v4.5.16 紧急修复：v4.5.15 更新器插件 endpoints 含 http 端点导致应用启动即闪退（tauri-plugin-updater 初始化强制 https）。移除 http 端点、仅保留 https 占位，运行时更新源切换（GitHub/服务器）不受影响。","pub_date":"2026-08-03T14:39:15Z","platforms":{"windows-x86_64":{"url":"http://115.159.49.112/updates/PomoSolo_4.5.16_x64-setup.exe","signature":"dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUN0liWHRHZC92Y09tQU9sTEJjVWtyeWVXdW9yMFA2N3pZZzNBTFRiSVRNTGlvYkpCcFZVTGJyMkZ0bmx2Qm9xQ2lkeTJENUM2NURNWU42eFJhbnNYQXBodkxLTjJBbkFNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzg1NzY3OTE5CWZpbGU6UG9tb1NvbG9fNC41LjE2X3g2NC1zZXR1cC5leGUKcllQa3BtaGsrMlhwV0ttN1dJK1RXM3RQUzF3OG9iUkorRk13bDJCMjZFTmJieEFFTzlucS82RTU1QkxRVU8vTjhaRnlreC9Qa3NNY2dDKzZXaHlHRFE9PQo="}}}"#;

    #[test]
    fn test_parse_real_github_latest_json() {
        let j: LatestJson = serde_json::from_str(REAL_GITHUB_LATEST_JSON)
            .expect("真实 GitHub latest.json 必须能解析（v4.5.16 曾在此崩溃）");
        assert_eq!(j.version, "4.5.16");
        let p = j.windows_platform().expect("windows-x86_64 平台必须存在");
        assert!(p.url.starts_with("https://github.com/"));
        assert!(!p.signature.is_empty());
        assert_eq!(p.signature.len(), 420);
    }

    #[test]
    fn test_parse_real_server_latest_json() {
        let j: LatestJson = serde_json::from_str(REAL_SERVER_LATEST_JSON)
            .expect("真实服务器 latest.json 必须能解析");
        assert_eq!(j.version, "4.5.16");
        let p = j.windows_platform().unwrap();
        assert!(p.url.starts_with("http://115.159.49.112/updates/"));
        assert_eq!(p.signature.len(), 420);
    }

    #[test]
    fn test_windows_platform_missing_returns_error() {
        // platforms 为空或只有其他平台时，必须给出明确错误而不是 panic
        let j: LatestJson =
            serde_json::from_str(r#"{"version":"1.0.0","platforms":{}}"#).unwrap();
        assert!(j.windows_platform().is_err());
        let j2: LatestJson = serde_json::from_str(
            r#"{"version":"1.0.0","platforms":{"linux-x86_64":{"url":"u","signature":"s"}}}"#,
        )
        .unwrap();
        assert!(j2.windows_platform().is_err());
    }

    fn new_seed_download() -> SeedDownload {
        SeedDownload {
            version: "4.6.6".to_string(),
            dest: PathBuf::from("C:\\tmp\\test.exe"),
            total_chunks: 0,
            received_chunks: 0,
            received_bytes: 0,
            signature: "sig".to_string(),
            allow_beta: false,
        }
    }

    #[test]
    fn test_chunk_received_sets_total_from_first_chunk() {
        let mut sd = new_seed_download();
        assert!(!chunk_received(&mut sd, 0, 10));
        assert_eq!(sd.total_chunks, 10);
        assert_eq!(sd.received_chunks, 1);
    }

    #[test]
    fn test_chunk_received_completes_at_last_chunk() {
        let mut sd = new_seed_download();
        // 前 8 片未收齐
        for i in 0..8 {
            assert!(!chunk_received(&mut sd, i, 9));
        }
        // 第 9 片（index=8）到达 → 收齐
        assert!(chunk_received(&mut sd, 8, 9));
    }

    #[test]
    fn test_chunk_received_unknown_total_never_completes() {
        let mut sd = new_seed_download();
        // total=0（meta 未到）：只累计，不判定收齐
        assert!(!chunk_received(&mut sd, 0, 0));
        assert_eq!(sd.received_chunks, 1);
        assert!(!chunk_received(&mut sd, 1, 0));
        assert_eq!(sd.received_chunks, 2);
    }

    #[test]
    fn test_chunk_received_takes_max_of_received() {
        let mut sd = new_seed_download();
        // 乱序/重片：received_chunks 取 max（index+1），不倒退
        assert!(!chunk_received(&mut sd, 5, 10));
        assert_eq!(sd.received_chunks, 6);
        assert!(!chunk_received(&mut sd, 3, 10));
        assert_eq!(sd.received_chunks, 6);
        // 最后一片（index=9）到达 → 收齐
        assert!(chunk_received(&mut sd, 9, 10));
        assert_eq!(sd.received_chunks, 10);
    }

    #[test]
    fn test_update_info_serializes_signature() {
        // Phase 2：签名随 UpdateInfo 下发，前端种子下载收齐后校验
        let info = UpdateInfo {
            version: "4.6.0-beta.0".to_string(),
            notes: "test".to_string(),
            date: None,
            signature: "dW50cnVzdGVk...".to_string(),
        };
        let json = serde_json::to_value(&info).unwrap();
        assert_eq!(json["signature"], "dW50cnVzdGVk...");
        assert_eq!(json["version"], "4.6.0-beta.0");
    }

    // ===== 审计加固（2026-12）：版本校验 / minisign 绑定验签 / 种子分片上限 / 本地安装包签名来源 =====

    const TEST_KEY_ID: [u8; 8] = [0xfb, 0x21, 0xb5, 0xed, 0x19, 0xdf, 0xef, 0x70];
    /// tauri.conf.json plugins.updater.pubkey 的原文（与真实发布物签名配套使用）。
    const REAL_TAURI_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDcwRUZERjE5RURCNTIxRkIKUldUN0liWHRHZC92Y0U1NnoxUXBGWFl1aG5BdVkwY2c4eHBEN1h5dm1qQlVLSzdmQWRWQmdqS3MK";

    /// 构造符合 minisign 规范的 tauri 预哈希签名（含 trusted comment + 正确的 global signature）。
    ///
    /// global signature = Ed25519(primary_signature || trusted_comment_content)，
    /// 与 minisign-verify 0.2.5 的校验语义一致。
    fn make_minisign_sig_b64(
        keypair: &SigningKey,
        data: &[u8],
        trusted_file: &str,
        key_id: [u8; 8],
        corrupt_global: bool,
    ) -> String {
        use blake2::digest::{Update, VariableOutput};
        let mut hasher = blake2::Blake2bVar::new(64).unwrap();
        hasher.update(data);
        let mut h = [0u8; 64];
        hasher.finalize_variable(&mut h).unwrap();
        let sig = keypair.sign(&h);
        let mut bin1 = Vec::with_capacity(74);
        bin1.extend_from_slice(&[0x45, 0x44]); // "ED" = 预哈希模式
        bin1.extend_from_slice(&key_id);
        bin1.extend_from_slice(&sig.to_bytes());
        assert_eq!(bin1.len(), 74);
        let trusted = format!("timestamp:1700000000\tfile:{}", trusted_file);
        let mut global_msg = Vec::with_capacity(64 + trusted.len());
        global_msg.extend_from_slice(&sig.to_bytes());
        global_msg.extend_from_slice(trusted.as_bytes());
        let global_sig = if corrupt_global {
            [0u8; 64]
        } else {
            keypair.sign(&global_msg).to_bytes()
        };
        let text = format!(
            "untrusted comment: signature from tauri secret key\n{}\ntrusted comment: {}\n{}\n",
            B64.encode(&bin1),
            trusted,
            B64.encode(global_sig)
        );
        B64.encode(text.as_bytes())
    }

    #[test]
    fn test_is_valid_version_accepts_release_and_beta() {
        for v in ["4.1.1", "4.6.0-beta.0", "4.8.0-rc.1", "10.0.0", "4.5.14.1"] {
            assert!(is_valid_version(v), "应接受合法版本号 {v}");
        }
    }

    #[test]
    fn test_is_valid_version_rejects_path_and_garbage() {
        for v in [
            "",
            " ",
            "v4.8.0",
            "../4.8.0",
            "4.8.0/../x",
            "..\\evil",
            "4.8.0\\evil",
            "4.8.0 ",
            "4.8.0\n",
            "4.8..0",
            "4.8.0.",
            "4.8.0-",
            "4.8.0:evil",
            "４.８.０",
        ] {
            assert!(!is_valid_version(v), "应拒绝非法版本号 {v:?}");
        }
        assert!(!is_valid_version(&"1".repeat(65)), "超长版本号应拒绝");
    }

    #[test]
    fn test_validate_newer_version_rejects_old_and_same() {
        assert!(validate_newer_version("4.8.1", "4.8.0").is_ok());
        assert!(validate_newer_version("4.9.0-beta.0", "4.8.0").is_ok());
        // 同版本 / 旧版本 / 同版本 beta → 拒绝（防降级/重放）
        assert!(validate_newer_version("4.8.0", "4.8.0").is_err());
        assert!(validate_newer_version("4.7.12", "4.8.0").is_err());
        assert!(validate_newer_version("4.8.0-beta.0", "4.8.0").is_err());
        // 非法版本号
        assert!(validate_newer_version("../9.9.9", "4.8.0").is_err());
        assert!(validate_newer_version("", "4.8.0").is_err());
    }

    #[test]
    fn test_validate_target_version_beta_gate() {
        // 未开启 Beta：新 minor 的 prerelease 也要拒绝；开启后允许
        assert!(validate_target_version("4.9.0-beta.0", "4.8.0", false).is_err());
        assert!(validate_target_version("4.9.0-beta.0", "4.8.0", true).is_ok());
        // 正式版不受 Beta 开关影响
        assert!(validate_target_version("4.9.0", "4.8.0", false).is_ok());
        assert!(validate_target_version("4.9.0", "4.8.0", true).is_ok());
        // 即使开启 Beta，也不能"升级"到同版本或旧版本
        assert!(validate_target_version("4.8.0", "4.8.0", true).is_err());
        assert!(validate_target_version("4.7.12", "4.8.0", true).is_err());
    }

    #[test]
    fn test_verify_installer_for_version_accepts_bound_signature() {
        let keypair = SigningKey::from_bytes(&[7u8; 32]);
        let data = b"installer bytes for 4.6.0";
        let sig = make_minisign_sig_b64(
            &keypair,
            data,
            "PomoSolo_4.6.0_x64-setup.exe",
            TEST_KEY_ID,
            false,
        );
        let pubkey = make_pubkey_b64(&keypair);
        assert!(verify_installer_for_version(data, &sig, &pubkey, "4.6.0"));
        assert!(signature_binds_version(&sig, "4.6.0"));
        // trusted comment 的 file 字段应被正确解析
        let parsed = parse_minisign_signature(&sig).expect("签名应可解析");
        assert_eq!(
            trusted_comment_file(&parsed.trusted_comment),
            Some("PomoSolo_4.6.0_x64-setup.exe")
        );
        assert!(parsed.prehashed);
    }

    #[test]
    fn test_verify_installer_for_version_rejects_version_mismatch() {
        let keypair = SigningKey::from_bytes(&[7u8; 32]);
        let data = b"installer bytes for 4.6.0";
        let sig = make_minisign_sig_b64(
            &keypair,
            data,
            "PomoSolo_4.6.0_x64-setup.exe",
            TEST_KEY_ID,
            false,
        );
        let pubkey = make_pubkey_b64(&keypair);
        // 同一文件/签名不能冒充其它版本安装（防降级/重放的核心绑定）
        assert!(!verify_installer_for_version(data, &sig, &pubkey, "4.6.1"));
        assert!(!verify_installer_for_version(data, &sig, &pubkey, "4.5.16"));
        assert!(!signature_binds_version(&sig, "4.6.1"));
        // 非法期望版本
        assert!(!verify_installer_for_version(data, &sig, &pubkey, "../4.6.0"));
        assert!(!signature_binds_version(&sig, "../4.6.0"));
    }

    #[test]
    fn test_verify_installer_for_version_rejects_tampering_and_bad_global_sig() {
        let keypair = SigningKey::from_bytes(&[7u8; 32]);
        let data = b"installer bytes for 4.6.0";
        let sig = make_minisign_sig_b64(
            &keypair,
            data,
            "PomoSolo_4.6.0_x64-setup.exe",
            TEST_KEY_ID,
            false,
        );
        let pubkey = make_pubkey_b64(&keypair);
        // 内容被篡改
        assert!(!verify_installer_for_version(b"tampered", &sig, &pubkey, "4.6.0"));
        // global signature 被破坏：即使主签名/文件有效也必须拒绝（保护 trusted comment）
        let bad_global = make_minisign_sig_b64(
            &keypair,
            data,
            "PomoSolo_4.6.0_x64-setup.exe",
            TEST_KEY_ID,
            true,
        );
        assert!(!verify_installer_for_version(data, &bad_global, &pubkey, "4.6.0"));
        // 篡改 trusted comment 的 file 字段但沿用旧 global signature → global 校验失败
        let text = String::from_utf8(B64.decode(&sig).unwrap()).unwrap();
        let tampered_text = text.replace(
            "file:PomoSolo_4.6.0_x64-setup.exe",
            "file:PomoSolo_4.6.1_x64-setup.exe",
        );
        let tampered_sig = B64.encode(tampered_text.as_bytes());
        assert!(!verify_installer_for_version(data, &tampered_sig, &pubkey, "4.6.1"));
        // 旧 verify_installer 行为保留：其不校验 trusted comment/global，主签名正确仍通过
        assert!(verify_installer(data, &bad_global, &pubkey));
    }

    #[test]
    fn test_verify_installer_for_version_rejects_wrong_key_id_and_legacy_raw() {
        let keypair = SigningKey::from_bytes(&[7u8; 32]);
        let data = b"installer bytes for 4.6.0";
        let pubkey = make_pubkey_b64(&keypair);
        // key_id 与公钥不匹配
        let wrong_key_id = make_minisign_sig_b64(
            &keypair,
            data,
            "PomoSolo_4.6.0_x64-setup.exe",
            [1, 2, 3, 4, 5, 6, 7, 8],
            false,
        );
        assert!(!verify_installer_for_version(data, &wrong_key_id, &pubkey, "4.6.0"));
        // 裸 64 字节直签无法绑定版本 → 版本绑定路径拒绝；旧 verify_installer 仍兼容
        let raw = B64.encode(keypair.sign(data).to_bytes());
        assert!(!verify_installer_for_version(data, &raw, &pubkey, "4.6.0"));
        assert!(verify_installer(data, &raw, &pubkey));
        // 非签名文本
        assert!(!verify_installer_for_version(data, "not-base64!!!", &pubkey, "4.6.0"));
        assert!(!verify_installer_for_version(data, "", &pubkey, "4.6.0"));
    }

    #[test]
    fn test_validate_seed_chunk_accepts_sequential_flow() {
        let mut sd = new_seed_download();
        assert!(validate_seed_chunk(&sd, 1024, 0, 3).is_ok());
        assert!(!chunk_received(&mut sd, 0, 3));
        assert!(validate_seed_chunk(&sd, 1024, 1, 3).is_ok());
        assert!(!chunk_received(&mut sd, 1, 3));
        assert!(validate_seed_chunk(&sd, 512, 2, 3).is_ok());
        // 第 3 片（index=2）到达 → 收齐
        assert!(chunk_received(&mut sd, 2, 3));
    }

    #[test]
    fn test_validate_seed_chunk_rejects_oversized_and_empty() {
        let sd = new_seed_download();
        let e = validate_seed_chunk(&sd, SEED_MAX_CHUNK_SIZE + 1, 0, 3).unwrap_err();
        assert!(e.contains("过大"), "应提示分片过大: {e}");
        let e = validate_seed_chunk(&sd, 0, 0, 3).unwrap_err();
        assert!(e.contains("为空"), "应提示分片为空: {e}");
        // 恰好 256KB 允许（真实种子端分片大小）
        assert!(validate_seed_chunk(&sd, SEED_MAX_CHUNK_SIZE, 0, 3).is_ok());
    }

    #[test]
    fn test_validate_seed_chunk_rejects_skip_and_duplicate_index() {
        let mut sd = new_seed_download();
        // 跳号：期望 0，收到 1
        let e = validate_seed_chunk(&sd, 10, 1, 3).unwrap_err();
        assert!(e.contains("不连续"), "跳号应拒绝: {e}");
        // 先收第 0 片，再重复 index=0
        assert!(validate_seed_chunk(&sd, 10, 0, 3).is_ok());
        chunk_received(&mut sd, 0, 3);
        let e = validate_seed_chunk(&sd, 10, 0, 3).unwrap_err();
        assert!(e.contains("不连续"), "重复 index 应拒绝: {e}");
        // 乱序：期望 1，收到 2
        let e = validate_seed_chunk(&sd, 10, 2, 3).unwrap_err();
        assert!(e.contains("不连续"), "乱序应拒绝: {e}");
        // index >= total
        let e = validate_seed_chunk(&sd, 10, 3, 3).unwrap_err();
        assert!(e.contains("越界"), "越界 index 应拒绝: {e}");
    }

    #[test]
    fn test_validate_seed_chunk_rejects_total_chunks_bounds_and_mismatch() {
        let sd = new_seed_download();
        assert!(validate_seed_chunk(&sd, 10, 0, 0)
            .unwrap_err()
            .contains("总数非法"));
        assert!(validate_seed_chunk(&sd, 10, 0, SEED_MAX_TOTAL_CHUNKS + 1)
            .unwrap_err()
            .contains("总数非法"));
        // 首片声明 3 片后，后续片改口 4 片 → 拒绝
        let mut sd = new_seed_download();
        chunk_received(&mut sd, 0, 3);
        let e = validate_seed_chunk(&sd, 10, 1, 4).unwrap_err();
        assert!(e.contains("不一致"), "总片数变化应拒绝: {e}");
    }

    #[test]
    fn test_validate_seed_chunk_rejects_total_bytes_overflow() {
        let mut sd = new_seed_download();
        sd.total_chunks = 100;
        sd.received_chunks = 99;
        sd.received_bytes = SEED_MAX_TOTAL_BYTES - 10;
        // 累计恰好到上限：允许
        assert!(validate_seed_chunk(&sd, 10, 99, 100).is_ok());
        // 超 1 字节：拒绝
        let e = validate_seed_chunk(&sd, 11, 99, 100).unwrap_err();
        assert!(e.contains("上限"), "超总量应拒绝: {e}");
    }

    #[test]
    fn test_seed_chunk_limits_are_sane_for_real_installer() {
        // 真实安装包 ~18MB / 256KB ≈ 70 片，应远低于上限；上限本身必须自洽。
        assert_eq!(SEED_MAX_CHUNK_SIZE, 256 * 1024);
        assert!(SEED_MAX_TOTAL_BYTES >= 100 * 1024 * 1024);
        assert!(
            SEED_MAX_TOTAL_CHUNKS as u64 * SEED_MAX_CHUNK_SIZE as u64 >= SEED_MAX_TOTAL_BYTES,
            "总片数上限不应小于 总字节/单块 的比值"
        );
    }

    #[test]
    fn test_validate_local_installer_filename_accepts_official_names() {
        assert_eq!(
            validate_local_installer_filename("PomoSolo_4.1.1_x64-setup.exe").unwrap(),
            "4.1.1"
        );
        assert_eq!(
            validate_local_installer_filename("PomoSolo_4.8.0-beta.0_x64-setup.exe").unwrap(),
            "4.8.0-beta.0"
        );
        // 浏览器重复下载改名（Windows 常见）：版本提取不受影响
        assert_eq!(
            validate_local_installer_filename("PomoSolo_4.8.0_x64-setup (1).exe").unwrap(),
            "4.8.0"
        );
    }

    #[test]
    fn test_validate_local_installer_filename_rejects_bad_names() {
        for name in [
            "evil.exe",
            "PomoSolo_4.1.1_x64-setup.exe.bak",
            "PomoSolo__x64-setup.exe",
            "PomoSolo_4.1.1/../x_x64-setup.exe",
            "PomoSolo_..\\evil_x64-setup.exe",
            "pomosolo_4.1.1_x64-setup.exe",
            "PomoSolo_4.1.1_x64-setup.EXE",
            "",
        ] {
            assert!(
                validate_local_installer_filename(name).is_err(),
                "应拒绝非法安装包名 {name:?}"
            );
        }
    }

    #[test]
    fn test_collect_local_signatures_prefers_stored_then_sibling_then_remote() {
        let stored = Some(("4.1.1".to_string(), "sig-stored".to_string()));
        let c = collect_local_signatures(
            stored,
            "4.1.1",
            Some("sig-sibling".into()),
            Some("sig-remote".into()),
        );
        assert_eq!(c, vec!["sig-stored", "sig-sibling", "sig-remote"]);
        // 留存 latest.json 的版本与所选安装包不一致 → 不采用该签名
        let c = collect_local_signatures(
            Some(("4.0.0".into(), "sig-old".into())),
            "4.1.1",
            None,
            None,
        );
        assert!(c.is_empty());
        // 去重：同目录 .sig 与远端取值相同只保留一份
        let c = collect_local_signatures(None, "4.1.1", Some("same".into()), Some("same".into()));
        assert_eq!(c, vec!["same"]);
    }

    #[test]
    fn test_verify_local_installer_bytes_requires_signature() {
        let keypair = SigningKey::from_bytes(&[11u8; 32]);
        let data = b"local installer payload";
        let pubkey = make_pubkey_b64(&keypair);
        // 无候选（离线且无 .sig、无留存）→ 明确拒绝，绝不"信任用户自选文件"
        let e = verify_local_installer_bytes(data, "4.1.1", &pubkey, &[]).unwrap_err();
        assert!(e.contains("无法获取该安装包的签名"), "{e}");
        // 候选签名绑定的是其它文件名（错版本）→ 拒绝
        let bad = make_minisign_sig_b64(
            &keypair,
            data,
            "PomoSolo_4.1.0_x64-setup.exe",
            TEST_KEY_ID,
            false,
        );
        let e = verify_local_installer_bytes(data, "4.1.1", &pubkey, &[bad.clone()]).unwrap_err();
        assert!(e.contains("签名验证失败"), "{e}");
        // 候选之一通过即可（本机留存版本不符时可由 .sig / 远端签名兜底）
        let good = make_minisign_sig_b64(
            &keypair,
            data,
            "PomoSolo_4.1.1_x64-setup.exe",
            TEST_KEY_ID,
            false,
        );
        assert!(verify_local_installer_bytes(data, "4.1.1", &pubkey, &[bad, good]).is_ok());
    }

    #[test]
    fn test_github_tag_latest_json_url_is_versioned() {
        assert_eq!(
            github_tag_latest_json_url("4.1.1"),
            "https://github.com/liaowenqi123/PomoSolo/releases/download/v4.1.1/latest.json"
        );
        assert_eq!(
            github_tag_latest_json_url("4.8.0-beta.0"),
            "https://github.com/liaowenqi123/PomoSolo/releases/download/v4.8.0-beta.0/latest.json"
        );
    }

    #[test]
    fn test_remote_signature_from_latest_json_validates_version_and_basename() {
        let keypair = SigningKey::from_bytes(&[12u8; 32]);
        let sig = make_minisign_sig_b64(
            &keypair,
            b"x",
            "PomoSolo_4.1.1_x64-setup.exe",
            TEST_KEY_ID,
            false,
        );
        let json = serde_json::json!({
            "version": "4.1.1",
            "notes": "old release",
            "pub_date": "2026-01-01T00:00:00Z",
            "platforms": {
                "windows-x86_64": {
                    "url": "https://github.com/liaowenqi123/PomoSolo/releases/download/v4.1.1/PomoSolo_4.1.1_x64-setup.exe",
                    "signature": sig.clone()
                }
            }
        })
        .to_string();
        assert!(remote_signature_from_latest_json(&json, "4.1.1").is_some());
        // 期望版本不同 → 拒绝
        assert!(remote_signature_from_latest_json(&json, "4.1.2").is_none());
        // url basename 与期望安装包名不一致 → 拒绝
        let bad_url = json.replace(
            "PomoSolo_4.1.1_x64-setup.exe",
            "evil_x64-setup.exe",
        );
        assert!(remote_signature_from_latest_json(&bad_url, "4.1.1").is_none());
        // version 字段与期望版本不一致 → 拒绝
        let bad_ver = json.replace("\"version\":\"4.1.1\"", "\"version\":\"4.1.2\"");
        assert!(remote_signature_from_latest_json(&bad_ver, "4.1.1").is_none());
        // 签名未绑定该版本文件名 → 拒绝
        let sig_other = make_minisign_sig_b64(
            &keypair,
            b"x",
            "PomoSolo_4.1.2_x64-setup.exe",
            TEST_KEY_ID,
            false,
        );
        let bad_sig = json.replace(&sig, &sig_other);
        assert!(remote_signature_from_latest_json(&bad_sig, "4.1.1").is_none());
        // 非法 JSON / 缺平台
        assert!(remote_signature_from_latest_json("not json", "4.1.1").is_none());
        assert!(
            remote_signature_from_latest_json(r#"{"version":"4.1.1","platforms":{}}"#, "4.1.1")
                .is_none()
        );
    }

    /// 真实旧发布物离线验签（本机 `deprecated/old-builds/` 归档；该目录不入库，
    /// 缺失时跳过，不阻塞 CI / 其他克隆）。
    ///
    /// 覆盖：
    /// - `PomoSolo_4.1.0_x64-setup.exe` + `.sig`：完整版本绑定验签通过（trusted comment /
    ///   global signature / 文件主签名）；同一签名不能冒充 4.1.1；旧 `verify_installer` 兼容。
    /// - `PomoSolo_4.1.1_x64-setup.exe.sig`：验证 trusted comment 绑定 + global signature
    ///   （该 .sig 本身真实有效）；归档的 4.1.1 exe 本机与 .sig 不匹配（旧 `verify_installer`
    ///   同样失败），故不把它当作"整包应通过"的夹具；若后续替换为匹配 exe 则自动转为完整通过。
    #[test]
    fn test_real_old_installers_offline_verification() {
        let Some(root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() else {
            return;
        };
        let dir = root.join("deprecated").join("old-builds");

        // ── (A) 4.1.0：真实且自洽的发布物（exe + sig）→ 完整验签通过 ──
        let exe_410 = dir.join("PomoSolo_4.1.0_x64-setup.exe");
        let sig_410_path = dir.join("PomoSolo_4.1.0_x64-setup.exe.sig");
        if exe_410.is_file() && sig_410_path.is_file() {
            let sig = fs::read_to_string(&sig_410_path).expect("读取 4.1.0 .sig 失败");
            let sig = sig.trim();
            // 大安装包只读取一次
            let bytes = fs::read(&exe_410).expect("读取 4.1.0 安装包失败");
            assert!(signature_binds_version(sig, "4.1.0"));
            let parsed = parse_minisign_signature(sig).expect("4.1.0 签名应可解析");
            assert!(parsed.prehashed, "tauri 签名为预哈希模式（ED）");
            assert_eq!(
                trusted_comment_file(&parsed.trusted_comment),
                Some("PomoSolo_4.1.0_x64-setup.exe")
            );
            assert!(verify_minisign_header(sig, REAL_TAURI_PUBKEY));
            assert!(
                verify_installer_for_version(&bytes, sig, REAL_TAURI_PUBKEY, "4.1.0"),
                "真实 4.1.0 安装包应在版本绑定验签下通过"
            );
            // 同一签名不能冒充其它版本（防降级/重放）
            assert!(!verify_installer_for_version(&bytes, sig, REAL_TAURI_PUBKEY, "4.1.1"));
            assert!(!verify_installer_for_version(&bytes, sig, REAL_TAURI_PUBKEY, "4.0.0"));
            // 旧 verify_installer 兼容行为保留（忽略 trusted comment/global，主签名仍通过）
            assert!(verify_installer(&bytes, sig, REAL_TAURI_PUBKEY));
        } else {
            eprintln!("[skip] 未找到 deprecated/old-builds 的 4.1.0 exe/.sig，跳过该组离线验签");
        }

        // ── (B) 4.1.1：指定 fixture 的 .sig 真实有效（trusted comment + global signature）──
        let sig_411_path = dir.join("PomoSolo_4.1.1_x64-setup.exe.sig");
        let exe_411 = dir.join("PomoSolo_4.1.1_x64-setup.exe");
        if sig_411_path.is_file() {
            let sig = fs::read_to_string(&sig_411_path).expect("读取 4.1.1 .sig 失败");
            let sig = sig.trim();
            assert!(signature_binds_version(sig, "4.1.1"));
            let parsed = parse_minisign_signature(sig).expect("4.1.1 签名应可解析");
            assert!(parsed.prehashed);
            assert_eq!(
                trusted_comment_file(&parsed.trusted_comment),
                Some("PomoSolo_4.1.1_x64-setup.exe")
            );
            // trusted comment + global signature 校验（不依赖 exe 内容）
            assert!(
                verify_minisign_header(sig, REAL_TAURI_PUBKEY),
                "4.1.1 .sig 的 global signature 应与 tauri 公钥匹配"
            );
            if exe_411.is_file() {
                let bytes = fs::read(&exe_411).expect("读取 4.1.1 安装包失败");
                // 归档 4.1.1 exe 目前与 .sig 不匹配（旧 verify_installer 同样 false）。
                // 若某天归档替换为匹配 exe，则自动要求版本绑定验签通过。
                if verify_installer(&bytes, sig, REAL_TAURI_PUBKEY) {
                    assert!(verify_installer_for_version(&bytes, sig, REAL_TAURI_PUBKEY, "4.1.1"));
                    assert!(!verify_installer_for_version(&bytes, sig, REAL_TAURI_PUBKEY, "4.1.0"));
                } else {
                    assert!(!verify_installer_for_version(&bytes, sig, REAL_TAURI_PUBKEY, "4.1.1"));
                    eprintln!(
                        "[note] 归档 deprecated/old-builds/PomoSolo_4.1.1_x64-setup.exe 与其 .sig 不匹配（旧 verify_installer 亦失败）；4.1.1 仅验证 .sig 的 trusted comment/global signature"
                    );
                }
            }
        } else {
            eprintln!("[skip] 未找到 deprecated/old-builds 的 4.1.1 .sig，跳过该组离线验签");
        }
    }

    /// 真实 4.5.16 的 latest.json 夹具（GitHub / 服务器两版）：签名 trusted comment 必须绑定
    /// 到对应版本文件名，否则加固后的 `check_update` 会拒绝真实更新源。
    #[test]
    fn test_real_latest_json_signature_binds_version() {
        for (label, raw) in [
            ("github", REAL_GITHUB_LATEST_JSON),
            ("server", REAL_SERVER_LATEST_JSON),
        ] {
            let j: LatestJson = serde_json::from_str(raw).expect("真实 latest.json 应可解析");
            let p = j.windows_platform().expect("应含 windows-x86_64");
            assert!(
                signature_binds_version(&p.signature, &j.version),
                "{label} 真实 latest.json 的签名应绑定版本 {}",
                j.version
            );
            // key_id + global signature 也应是真实有效的（与 tauri 公钥匹配）
            assert!(
                verify_minisign_header(&p.signature, REAL_TAURI_PUBKEY),
                "{label} 真实 latest.json 的 global signature 应有效"
            );
            assert!(!signature_binds_version(&p.signature, "4.5.17"));
        }
    }
}

/// 将内置歌曲与历史备份合并到用户音乐目录（app_data_dir/music）
///
/// 在应用启动时调用（setup 钩子），替代 restore_music_dir。
///
/// 设计：运行时音乐目录与安装目录分离 —— 用户下载的歌曲放在
/// `app_data_dir/music`，安装/更新包永远只覆盖安装目录（resource_dir），
/// 不会碰到用户音乐。各来源的歌曲合并过去，规则为**不覆盖已有同名文件**：
///
/// 1. `resource_dir/resources/music`：安装包内置歌曲（Tauri resources 打包位置，全新安装时存在）
/// 2. `resource_dir/music`：老版本（4.4.x）遗留的用户音乐目录（升级场景迁移）
/// 3. `backup/music`：更新前备份的老版本用户歌曲（老版本 → 新版本迁移）
pub fn merge_music_dir(app: &AppHandle) -> Result<(), String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {}", e))?;
    let target = app_data_dir.join("music");
    fs::create_dir_all(&target).map_err(|e| format!("创建用户音乐目录失败: {}", e))?;

    let mut merged = 0;

    // 来源 1：安装包内置歌曲（resource_dir/resources/music）+ 老版本遗留目录（resource_dir/music）
    if let Ok(resource_dir) = app.path().resource_dir() {
        let mut builtin_srcs = Vec::new();
        // Tauri resources 打包位置（4.5.0+）：resources/music/
        let packed = resource_dir.join("resources").join("music");
        if packed.exists() {
            builtin_srcs.push(packed);
        }
        // 老版本（4.4.x）遗留的用户音乐目录（升级时一并迁移）
        let legacy = resource_dir.join("music");
        if legacy.exists() {
            builtin_srcs.push(legacy);
        }
        for src in builtin_srcs {
            for entry in fs::read_dir(&src).map_err(|e| format!("读取内置音乐失败: {}", e))? {
                let entry = entry.map_err(|e| format!("读取目录项失败: {}", e))?;
                let filename = entry.file_name();
                let dest = target.join(&filename);
                // 不覆盖用户已有的歌曲（含用户自定义的同名文件）
                if dest.exists() {
                    continue;
                }
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        fs::copy(entry.path(), &dest)
                            .map_err(|e| format!("复制内置歌曲失败: {}", e))?;
                        merged += 1;
                    }
                }
            }
        }
    }

    // 来源 2：更新前备份的老版本用户歌曲（backup/music），合并后删除备份
    let backup_dir = get_backup_base_dir(app)?.join("backup").join("music");
    if backup_dir.exists() {
        for entry in fs::read_dir(&backup_dir).map_err(|e| format!("读取备份失败: {}", e))? {
            let entry = entry.map_err(|e| format!("读取目录项失败: {}", e))?;
            let filename = entry.file_name();
            let dest = target.join(&filename);
            if dest.exists() {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    fs::copy(entry.path(), &dest).map_err(|e| format!("迁移备份歌曲失败: {}", e))?;
                    merged += 1;
                }
            }
        }
        let _ = fs::remove_dir_all(&backup_dir);
    }

    eprintln!("[updater] 已合并 {} 个音乐文件到用户目录 {:?}", merged, target);
    Ok(())
}
