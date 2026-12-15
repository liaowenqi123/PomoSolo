# `src-tauri/` —— 桌面端 Rust 后端

> **范围**：只讲本目录（Tauri v2 的 Rust 侧）。
> 前端目录职责见 [`../src/README.md`](../src/README.md)；
> PWA 见 [`../src/pwa/README.md`](../src/pwa/README.md)。
> 整体结构/版本/模块数量由 `npm run docs:map` 生成到
> [`../docs/PROJECT_MAP.md`](../docs/PROJECT_MAP.md)。

## 1. 目录职责

| 路径 | 职责 |
|---|---|
| `src/lib.rs` | Tauri 应用入口；注册所有 commands、窗口、插件 |
| `src/main.rs` | Windows 入口（避免控制台窗口） |
| `src/state.rs` | 跨命令共享状态（`AppState` / `MusicState` / `ChartsState`） |
| `src/commands/` | `#[tauri::command]` 层：参数校验 + 调度，按领域分文件 |
| `src/modules/` | 业务实现：音频、下载、认证、数据、前台检测、HTTP/WS |
| `capabilities/` | Tauri 权限配置 |
| `tauri.conf.json` | 窗口、CSP、打包、updater 配置 |
| `Cargo.toml` / `Cargo.lock` | Rust 依赖与锁定版本 |

当前模块清单以 [`../docs/PROJECT_MAP.md`](../docs/PROJECT_MAP.md) 为准，
不在本文件手写文件数量。

## 2. 新增一个 Tauri 命令（四步）

1. 在 `src/commands/<领域>.rs` 加 `#[tauri::command]` 函数；
2. 在 `src/lib.rs` 的 `generate_handler!` 宏里注册
   （**漏了这步前端会报命令不存在**）；
3. 在 `../src/api/<领域>.ts` 封装 `invoke()` 并写 TypeScript 类型；
4. 在 `../src/stores/` 或 `../src/components/` 消费。

参数由 Tauri 从 camelCase 自动转 snake_case；**返回值不做自动转换**。
Rust 结构体字段名必须与前端读取名严格一致；需要 camelCase 时显式加
`#[serde(rename_all = "camelCase")]`。字段名不匹配曾导致整个面板渲染崩溃。

## 3. 纯 Rust 边界

以下能力**必须**纯 Rust 实现，不得引入 Python 子进程或外部 `ffmpeg.exe`：

- 音乐播放：`modules/audio_player.rs`（rodio + cpal + symphonia）；
- 音乐下载：`modules/downloader.rs`（reqwest + DASH 解析）；
- 前台窗口检测：`modules/foreground_inspection.rs`（`windows` crate）。

## 3.1 窗口生命周期与 GPU（4.8.0 起）

**不要预创建隐藏窗口。** WebView2 的 `Window::hide()` 只隐藏 OS 窗口，不会停掉
WebView2 控制器；隐藏窗口仍会按刷新率合成，空闲也能吃掉 10%+ GPU。
4.8.0 的菜园子窗口就是因此从 `tauri.conf.json` 移除，改为首次打开时用
`WebviewWindowBuilder` 懒创建，关闭时 `destroy()` 释放 WebView2。

- 新增窗口：默认按“懒创建 + 关闭即销毁”实现，不要加 `visible:false` 的预创建窗口；
- `npm run ui:check` 会拦截 `garden` 预创建 / `visible:false` / 忘记 `destroy()`；
- 前端失焦/最小化时 `global.css` 统一 `animation-play-state: paused`；
- 无限装饰动画（曲名 marquee、可视化条、叶片摇摆）只在真正播放/可见时运行。

历史文档里出现的 `music.exe` / `music_process.rs` / Python 子进程描述属于
Electron 时代，已不适用；以本文件和代码为准。

## 4. 数据与安全

- 数据文件：`modules/data_manager.rs` 写入 Tauri `app_data_dir()` 下的
  `data.json` / `settings.json` / `garden_data.json`；解析失败时先把原文件备份为
  `<file>.corrupt.bak` 再回退默认值；`commands/data.rs` 统一复用 `data_manager`；
- 菜园子并发：所有写命令必须走 `data_manager::with_garden_data` / `with_garden_file`
  （或显式 `lock_garden_rmw`）持有整段“读→改→写”事务锁，避免 addFocus+recordFocus /
  grow+harvest / 快速买卖并发丢更新；锁顺序 async → std，闭包内禁止重入；
- 更新链路：`commands/update.rs` 验签绑定 minisign trusted comment 的文件名/版本 +
  global signature；HTTP 下载/种子均校验 `is_newer` 与 Beta 门禁；种子分片限制 256KB/片、
  200MB/次、4096 片且 index 严格顺序；HTTP 更新下载累计上限 200MB（`Content-Length` 与流式累计
  双重检查，超限中止，`update_download_exceeds_limit`）；本地安装包保持任意版本覆盖安装语义，但必须验签（本机 latest.json →
  同目录 `.sig` → GitHub 对应 tag latest.json，取签走系统代理；兼容浏览器重复文件名）；
- WS 并发：`modules/ws.rs` 建连 single-flight（并发调用共享同一次尝试，失败/leader 取消后可重试）、
  连接代际校验（旧 reader/keepalive 退出只释放自己的代际，不清新连接、不重复发 `ws-disconnected`）、
  `pending` 按代际清理；`request` 把服务端 `type:error` 与断开注入的错误统一转为 `Err`（不再当成功返回）；
  前台 DeepSeek 请求 10s 超时；
  自习室 `room_id` 做路径段编码并拒绝 `.`/`..`；
- 路径安全：音频删除/播放/时长读取统一走 `resolve_song_path`，拒绝路径分隔符/`..`/绝对路径；
  P2P 传输歌曲名走安全校验；P2P 信令保留字段（type/id/to_user_id）不可由 payload 覆盖；
- 凭据与自动登录：`modules/cloud_auth.rs` 使用 AES-256-GCM + PBKDF2-SHA512，JWT refresh token 自动续期；
  `commands/cloud_auth.rs::interpret_login_response` 区分「明确凭据失效」与「临时故障」——只有 401/账号不存在/
  密码错误等明确失效才在自动登录失败时清本地凭据，断网/超时/5xx/429/响应异常保留凭据并返回可重试错误；
  `load_credentials` 会返回解密后的 `password` 供「记住密码」回填（仅内存缓存、不落盘，威胁模型见
  `docs/SECURITY.md` §7.10）；登录新会话/登出/切换模式时清空 `ChartsState.api_key`，仅 admin 重新注入；
  `commands/ai.rs::select_api_key` 仅 `local` 模式回退 `data.json` 的 `apiKey`，云端模式不回退；
- 安全设计详见 [`../docs/SECURITY.md`](../docs/SECURITY.md)。

## 5. 开发、测试与构建

```bash
npm run tauri:dev            # 完整 Tauri（会打开真实窗口）
cargo test --lib             # 在 src-tauri/ 下跑 Rust 单测
npm test                     # 前端 Vitest
npx vue-tsc --noEmit         # 前端类型检查
```

构建：

```bash
npm run tauri:build
```

产物位置取决于是否设置了 `CARGO_TARGET_DIR`：

- **本地默认**：`src-tauri/target/release/bundle/nsis/`（`*.exe` + `*.sig`）；
- **CI / 自建 runner**：`CARGO_TARGET_DIR` 指向共享缓存（本机为
  `D:\pomosolo-cache\target`），产物在
  `%CARGO_TARGET_DIR%/release/bundle/nsis/`。

不要在本地 `cargo test` 时把 `CARGO_TARGET_DIR` 指到 CI 的共享目录，
两套 target 混用会互相污染增量缓存。发版流程与红线见
[`../TEAM_GUIDE.md`](../TEAM_GUIDE.md) §16。
