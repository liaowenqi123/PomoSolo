# Bug 修复记录

本文档记录项目开发和迭代过程中修复的所有重要Bug。

---

## 2026-12-15

### 37. 核心计时/专注/跨天/迷你模式修复（主部门）

**来源**：主部门 + 审计（timer/garden/settings/window 深审，见 `temp-debug/audit-report.md` 与逐项复现）。

**修复**：
- **工作/休息时长互相污染**：`timer` store 分别保存 `workMs` / `breakMs`；完成工作进入休息使用休息自己的时长（不再继承 25min），完成休息回到工作自己的时长；手动切换「专注/休息」恢复各自记住的预设。`Presets` 高亮改为由 `totalMs` 计算，切模式/完成后自动同步。
- **正向计时**：`reset()` 回到 `00:00`；`start()` 不再把 0 重置成 `totalMs`；满 1 分钟在重置/切走时通过 `stopwatchDoneId` 写入统计（今日完成 + 专注分钟 + 菜园专注累计），不足 1 分钟不记；切走时恢复单次模式时长。
- **专注模式残留到正向**：切到 `stopwatch` 时自动关闭 `focusModeEnabled` 并停掉成长/前台检测；暂停/重置守卫排除正向，避免“不可暂停、不可切模式、只能重置受罚”。
- **专注惩罚边界**：计划项完成后的 1 秒间隙点重置视为中断（惩罚 + 停止计划）；专注会话内任意计时项自然完成即视为承诺兑现（含休息/计划项，关闭开关不惩罚）；`ForegroundWarning` 主弹窗禁用 Esc/遮罩关闭（`Modal` 新增 `closeOnEscape`，默认仍为 true），防止用 Esc 逃避 3 次警告计数。
- **运行中应用 AI 计划**：先停止旧计划/重置当前计时，再替换 `planList` 并切到计划模式，避免 `setAppMode` 在 running 时早退造成“弹窗关了但没应用”。
- **跨天刷新**：新增 `utils/today.ts`（零点定时 + focus/visibility 兜底）；`stats` 的今日分钟/近 7 天、`App` 今日完成数、`garden.canSignInToday`、`GardenSignin` 星期/奖励均依赖响应式 `todayKey`；`stats.syncToday()` 跨天归零今日计数并落盘；菜园子独立窗口启动时安装监听并重载数据。
- **迷你模式退出**：托盘/点击托盘恢复时后端发 `exit-mini-mode-from-close`，前端只同步 `miniModeVisible=false`（不再重复调 API）；迷你模式 Alt+F4 通过 `CloseRequested` 的 `api.prevent_close()` 退出迷你而不是销毁主窗退出应用；进入前记录置顶态并在退出时恢复（`PINNED_BEFORE_MINI`），修复 `PinButton` 显示激活但实际取消置顶。
- **设置开关生效**：`MusicPlayer` 的随机/音量/设备按钮按 `showShuffleBtn` / `showVolumeBtn` / `showDeviceBtn` 渲染；菜园子窗口启动时加载设置并同步 `plantWheelMode`（关闭后走传统选种）。
- **解锁失败提示**：后端返回 `success:false + error` 时写入 `lastError`；`GardenMain.handleUnlock` 失败时显示提示（金币不足/条件未达成不再“点了没反应”）。
- **菜园子网格溢出**：`GardenPlot.vue` 用 `repeat(3, minmax(0, 1fr))` + `.garden-plot { min-width:0 }`，修复有作物时第三列被 SVG 最小内容宽度挤出 400px 窗口；`tools/ui/regression.mjs` 新增 `garden-rich` 三列等宽/无右溢断言。

**验证**：
- `npm test`：67 文件 1325 例全过（新增 timer / App / Modal / ForegroundWarning / today / stats / GardenMain 等回归）；
- `npx vue-tsc --noEmit`、`npm run pwa:build` 通过；
- `npm run ui:check`、`npm run ui:test`（13/13，含菜园子网格与收起把手热区断言）；
- `npm run ui:shot -- --recipe desktop-garden`：三列等宽、无右溢；`ui:drive --recipe desktop-quick` 真实窗口 5 步点击全部生效。

---

### 38. 菜园子：解锁扣金币 + 读改写并发事务（主部门 + 后端实现）

**来源**：主部门审计（`temp-debug/audit-report.md` #3/#4）。

**修复**：
- **解锁不扣金币**：Rust 新增后端权威 `PLOT_UNLOCK_CONFIG`（同前端 6/7/10/11 = 100/150/500/800 金币；8/9 = 连续签到 100 天 / 累计 5000 金币成就），校验锁定状态、金币/成就条件并在同一写事务内扣款+解锁；金币不足/条件未达成返回明确错误；已解锁重复调用幂等（不重复扣款）。
- **并发丢更新/复制收获**：新增菜园子级 async 事务锁 `GARDEN_RMW_LOCK`（`data_manager::with_garden_data` / `with_garden_file` / `lock_garden_rmw`）；17 个写命令整段「读→改→写」串行化，锁顺序固定 async→std，纯 helper 不取锁；`garden_read` 只读不变。
- **菜园子签到跨天**：`canSignInToday` 改依赖响应式 `todayKey`，菜园子窗口跨 00:00 自动恢复可签到；`GardenSignin` 星期标签/今日奖励自动切换；菜园子窗口启动安装 `today` 监听并重载/检查状态。

**验证**：
- `cargo test --lib`：370 passed / 0 failed / 1 ignored（garden 82 例含 12 个新解锁/并发用例；负向验证：临时绕过锁后 3 个并发用例全部失败，恢复后全绿）；
- `npm test` 与 `npx vue-tsc --noEmit` 通过。

---

### 39. 音乐：循环/首播前 seek/路径穿越 + P2P/删除/设置修复（主部门 + 前端/音频实现）

**来源**：主部门音乐深审（`temp-debug/loop-audit.rs`、`music-sync-repro.test.ts` 等复现）。

**Rust**：
- **循环模式 + 播放集合切错歌**：`current_song_index` 统一为全库下标；Loop/peek 按曲名定位当前歌；集合 [c,d] 当前 c 循环仍播 c，Order/Shuffle 不回归；
- **首次播放前 seek 偷播**：无 sink 时只记录待播偏移，不建 sink；`toggle_play` 从偏移起播；`music_seek` 追加真实 `music-play-state`；暂停中 seek 保持暂停；
- **删除/播放路径穿越**：统一 `is_safe_song_file_name` + `resolve_song_path`，拒绝空/`.`/`..`/分隔符/绝对路径/盘符/UNC/Windows 非法字符/`tags.json`；`delete_song`、`play_song`、`get_song_duration`、P2P 名称均走安全校验。

**前端**：
- **P2P 真关闭/旧回调隔离**：`p2pReceive` 句柄绑定 live controller，`close()` 清理连接/定时器/事件；播放器新增 `transferSession` 代次，旧传输的 onChunk/onComplete/onError/reverse 不得污染新歌；迟到分片不再关新接收；DJ reverse 服务按曲目/请求者跟踪；
- **3s 兜底抢播**：`finalizeTransfer` 3s 定时器绑定歌曲/代次，切歌/切本地歌/退出同步即取消；合并后校验 `lastDjTargetSongId`；
- **删除链路**：`ctxDelete` 跳过当前播放歌并如实报告已删/跳过/失败；`prunePlaySet`/`reconcilePlaySetWithPlaylist` 剔除幽灵成员；`playSet` 清空时复位状态；
- **听众锁**：右键「播放」与行点击一致遵守 `controlsDisabled`；
- **恢复/缓存**：`request_song` 本地 `failed` 同歌可重试；`nextSongHint` 在播放模式/集合/seek 变化后作废；
- **标签弹窗**：Esc 只关弹窗（document 捕获 + 阻止冒泡），播放器全局 Esc 在弹窗打开时直接返回；弹窗内 pointerdown 不再误关底层音乐库；`createDir` 拒绝同名/派生目录重复计数；改标签选已有次要标签时保留旧主标签；
- **设置与自习室**：`showShuffleBtn`/`showVolumeBtn`/`showDeviceBtn` 生效；`StudyRoom` 重开恢复心跳/刷新；榜单/模式小按钮由 20×20 提至 24×24。

**验证**：
- `cargo test --lib`：370 passed / 0 failed / 1 ignored（audio_player 53、music 9）；
- `npm test`：67 文件 1325 例全过（新增 music store / p2p / MusicPlayer / MusicTagModal / StudyRoom 回归）；
- `npx vue-tsc --noEmit`、`npm run ui:check`、`npm run ui:test` 通过；`ui:drive --recipe desktop-quick` 真实窗口热区审计由 4 条降为 **0 条**（侧边栏/播放器收起把手改为透明 24px+ 热区，视觉细条保持不变）。

---

### 40. 更新链路安全加固 + Rust 健壮性（主部门 + 后端实现）

**来源**：主部门 + 后端安全审计。

**修复**：
- **验签绑定版本**：新增 minisign 解析 + `verify_installer_for_version`（Ed25519 主签名 + trusted comment 的 `file:PomoSolo_<version>_x64-setup.exe` + global signature）；生产路径三处（`finish_download` / `finish_seed_install` / `install_local_installer`）统一切换；`check_update` / 下载 / 种子 begin 前置 `signature_binds_version`。
- **防降级/重放**：`download_and_install` / `finish_download` / `update_seed_download_begin` / `finish_seed_install` 校验版本合法且 `is_newer(current)`（含 Beta 开关语义）；旧版本直接拒绝并清理临时文件。
- **种子分片限制**：单块 ≤256KB、累计 ≤200MB、总片数 ≤4096、`chunk_index` 严格顺序、total 前后一致；异常清会话并删除临时文件。
- **本地安装包**：保留任意版本覆盖安装语义，但执行前必须验签——签名依次取自本机 `installers/latest.json`（版本一致）→ 同目录 `<exe>.sig` → GitHub `releases/download/v<ver>/latest.json`（校验 version + url basename + 版本绑定）；文件名不符/无签名/验签失败均拒绝。
- **UTF-8 panic**：`server_api::truncate` 与 `downloader` 的 ffmpeg stderr 截尾改为字符边界安全，修复中文响应/stderr 触发 `panic=abort` 闪退。
- **P2P 信令保留字段**：`ws::build_message` 最后写入 `type`/`id`，`p2p_signal` 跳过 `type`/`id`/`to_user_id`，防止 payload 篡改消息类型/目标用户。
- **资源泄漏/超时**：`ws::request` 发送失败、超时、通道关闭时清掉 `pending` 等待项（此前会永久泄漏）；前台检测 DeepSeek 调用加 10s 超时，避免检测循环被挂死；自习室 `room_id` 拼 URL 前做路径段百分号编码（防 `../`/`?`/`#` 注入）。
- **数据损坏防覆盖**：`data_manager::read_json_file` 解析失败时把原文件备份为 `<file>.corrupt.bak`（不覆盖已有备份）；`commands/data.rs` 统一改走 `data_manager` 读写，避免 `read_data` 报错后前端回退默认值再写回覆盖原数据。

**验证**：
- `cargo test --lib`：370 passed / 0 failed / 1 ignored（update 65 例 + 22 个新安全用例）；
- 真实开发物离线验证：4.1.0 exe + `.sig` 完整通过（主签名 + global sig + 版本绑定）；4.5.16 真实 GitHub/服务器 latest.json 绑定与 global sig 通过；`deprecated/old-builds/PomoSolo_4.1.1_x64-setup.exe` 与其 `.sig` 本体不匹配（旧 `verify_installer` 同样失败，属归档文件问题，建议后续核查）；
- 残留风险：验签→spawn 的本地同用户 TOCTOU；GitHub 源仍走系统代理；旧 tag 在线校验依赖其发布 latest.json（否则需同目录 `.sig`）。HTTP 下载无大小上限已在第 43 条补上 200MB 上限。

---

### 41. 工程/UI 取证小修（主部门）

- 新增 `public/favicon.ico`（从应用图标复制），修复 `index.html` / `garden.html` 引用 `/favicon.ico` 但文件不存在导致的 404，UI 审计不再每张图报 1 个 error；
- `tools/ui/regression.mjs` 新增菜园子 3 列网格断言（见第 37 条）与收起把手 ≥24px 热区断言，`ui:test` 13 项全过；
- 收起把手热区：`SidebarCollapse`（8×50 → 透明 24×60）与 `MusicPlayer` 顶部收起条（60×8 → 透明 76×24，上伸 14px 不挡内容）保持视觉细条不变；`timer-section` 底部留白 120→128px 避免与 `.status` 重叠；真实窗口热区审计 0 条；
- `desktop-panels` 真实窗口配方修正：`expect` 改用面板内唯一文案（`📖 使用教程` / `✨ 生成计划` / `🎵 音乐榜单` / `⚙️ 本地`，避免与主界面按钮 title 重名误判“点击前已存在”）；AI/Charts 关闭按钮按 `✕` + 弹窗 className 定位；12 步点击/文案校验全过；
- 清理 `build/test-.tex` / `build/test-/` 等误留的 LaTeX 测试产物；测试/真机运行后还原被迁移写入的 `music-player/music/tags.json`、`src/pwa/public/music-manifest.json` 等生成文件；
- 文档同步：`docs/FEATURES.md`、`docs/modules/sidebar-and-modes.md`、`docs/modules/music-player.md`、`docs/SECURITY.md`、`docs/AUTO_UPDATE_DESIGN.md`、`src-tauri/README.md`、`tools/ui/README.md`。

**验证**：`npm test`（67 文件 1325 例）、`cargo test --lib`（370 passed / 1 ignored）、`npx vue-tsc --noEmit`、`npm run ui:check`、`npm run ui:test`（13/13）、`npm run pwa:build`、`npm run ui:drive -- --recipe desktop-quick` 与 `desktop-panels`（12/12）均通过；`docs:check` / `versions:check` 提交前最终验证。

---

### 42. 独立复核修复：专注逃生口 / 种子并发 / 反向超时 / 提示竞态（主部门）

**来源**：对 `47127fa..HEAD` 的前端与后端独立只读复核（`temp-debug/review-*`）发现的回归项；复核同时确认验签、菜园事务锁、音频下标、数据备份等主路径未被破坏。

**修复**：
- **应用 AI 计划/切正向不再绕过专注惩罚**：抽出 `interruptCurrentSession()` 供「重置」与「应用 AI 计划」共用——专注运行中或计划 1s 间隙应用计划触发惩罚；非专注运行中应用计划补上 `garden.recordFocus(false)`（连击清零）；专注未兑现承诺时切「正向」也走惩罚（此前自动关专注、零成本退出），已兑现则正常退出；补 App 回归测试。
- **种子分片并发**：`SettingsPanel` 用 Promise 链把并发到达的分片按顺序串行调用 `updateSeedDownloadChunk`（此前多条 invoke 并发入锁顺序不可控，可能被 Rust 顺序校验判乱序并清会话）；reverse 重试前先等旧链、`abort + begin` 重置已收片序号（否则 reverse 从 index 0 必被拒）；begin 透传 `allowBeta`，Rust `begin/finish` 均改用 `validate_target_version`（P2P 不再绕过 Beta 门禁）；本地安装包联网取签改走系统代理；兼容浏览器重复下载文件名 `PomoSolo_4.8.0_x64-setup (1).exe`。
- **反向 P2P 兜底定时器误杀**：音乐 reverse 15s 与安装包 reverse 12s 兜底只在未收到 `onOpen` 时关闭挂起，已建连的慢速传输不再被掐断（`p2pReceive.close()` 改为真关闭 live 连接后的回归）；`setupReverseServe` 在 `await` 读首片后复检曲目；补音乐/安装包回归测试。
- **nextSongHint 在途竞态**：增加 `nextHintEpoch`，`invalidateNextSongHint` 后迟到的 `musicPeekNext` 回包直接丢弃，不再把旧 `next_song_id` 写回缓存；3s 兜底测试改为真实危险场景（DJ 切到尚未起播的缺失歌）。
- **其余**：自习室 `room_id` 拒绝 `.`/`..` 段（URL 归一化后仍会变 `/rooms/`）；`garden_data.json` 损坏同样备份 `<file>.corrupt.bak`；播放器收起热区上移后与 `.status` 重叠 → `timer-section` 底部留白 120→128px、热区保持 76×24（上伸 14px），`ui:test` 增加热区与 `.status` 不相交断言。

**验证**：
- `npm test`：67 文件 1325 例全过；`cargo test --lib`：370 passed / 0 failed / 1 ignored；
- `npx vue-tsc --noEmit`、`npm run test:coverage`、`npm run ui:check`、`npm run ui:test`（13/13）、`npm run ui:shot -- --target desktop` 通过；
- 真实窗口 `ui:drive -- --recipe desktop-quick` 与 `desktop-panels`（12/12）点击/文案校验全过，热区审计 0 条；
- GitHub Actions 最新 `main`（含本轮修复前的 `6a2da0c`）已 success；本轮修复随后续提交重新触发。

**遗留（需服务器/后续）**：`ws_server.py` 同步听歌/P2P 权限、种子注册约束与 4.1.1 归档签名核查仍需服务器部门处理；本地安装旧 tag 无 `latest.json`/`.sig` 时仍会拒绝（安全取舍）；测速类 25s 兜底仍会关闭超时测试连接（诊断工具，非用户传输）。

---

### 43. 第三批：服务器 P0 安全加固 + 多模块复核 / PWA / UI（主部门）

**来源**：用户要求继续深挖后，并行启动服务器只读审计、PWA 审计、AI/登录/自习室/图表审计、真实窗口 E2E、音乐目录 UI、Auth/WS/Charts/StudyRoom 修复与独立复核；详细证据见 `temp-debug/server-audit.md`、`server-p0-summary.md`、`pwa-audit-report.md`、`e2e-findings.md`、`ws-review2-report.md` 等（均不入库）。

**服务器（P0，已部署，2026-12-15）**：
- `server-planning/ws_server.py`（与线上同源）升级为成员/DJ/holder 授权模型：`_room_ctx` 房间成员校验；`presence:update` 不再隐式换房（显式空 `room_id` 才离开）；`room:leave`/`pomo_done` 只信连接实际房间；房主/容量入内存房状态；DJ 仅成员可申请、有 DJ 时仅当前 DJ/房主可接管；`play/pause/seek/next/sync_state/sync_config` 为 DJ 专属，`volume/request_state/request_song/add_song` 保持听众可用。
- 传歌安全：记录 `req["holder"]`，`offer_song`/`transfer_done/failed` 仅 holder 可发；分片 index/total/256KB/200MB/4096 片严格校验；`song_id/next_song_id` 经 `_safe_song_id`（拒绝 `tags.json`、`../`、分隔符、末尾点空格、控制字符等）；`sync_state` 字段白名单并去 `id`。
- P2P/种子：短时 grant（300s）+ 同房授权，`peer:*` 过滤 `id`/字段白名单/128KB 上限；种子严格 semver + `PomoSolo_<ver>_x64-setup.exe` + size 0..200MB；`seed_list` 限 20/清过期；`seed_fetch` 校验目标种子/TTL；`reverse_transfer_request` 校验角色/版本/并行度；断线/离开/换房/housekeeping 清 DJ 并广播 `music:dj_changed(null)`。
- P1：WS 帧 1MB（超限 close 1009）、chat 2000 字截断、同账号踢旧连接移出锁外、旧连接迟到消息丢弃；线上 `server.py` 的 `log_message` 应用 `/tmp` 补丁去 query（不再把 `?token=` 写日志）。
- 部署与回滚：备份 `/home/ubuntu/frontend/ws_server.py.bak-perm-20261215134846`、`server.py.bak-log-20261215134846`；仓库文件 scp 后 `py_compile`，`docker restart frontend-web`；回滚即恢复备份再重启。验证：本地 `ws-perm-verify.py` **203/203** 断言；生产只读冒烟（测试账号房间创建/加入/DJ/听众申请被拒/非法 tags.json 不广播/清理删除）**全 PASS**；`/updates/latest.json`、主站、留言板 HTTP 200；本地/线上 ws_server SHA256 一致。

**客户端 / PWA / UI**：
- **认证**：自动登录只在 401/明确账号密码错误时清本地凭据，断网/5xx/429/200 异常保留并可重试；登出/换普通账号/切本地/切模式清管理员注入的 DeepSeek Key，并新增 `ChartsState.auth_epoch` 防迟到 Key 同步 TOCTOU；登出即使服务器失败也清本地记住的密码；AuthPanel 清密码/提示、记住密码回填（明文仅经 IPC、不落盘，见 SECURITY §7.10）、IME/loading/checkbox 修复。
- **WS/自习室**：`ws.rs` 重写为建连 single-flight + 连接代际，旧 reader/keepalive 不再清新连接/重复发事件；`request` 将服务端 `type:error` 与断开错误统一转 `Err`（避免 join/create 误判成功）；`study_room_get_members` 读真实 `room:members` 快照，掉线/重开自愈 rejoin，处理 `room:closed`，presence 不再每 15s 重置 idle，成员状态/今日时长展示；`event_buffer` 仅清成员快照保留其它事件。
- **Charts/下载**：榜单切源请求序号（旧响应丢弃、后发覆盖）、免责声明/下载弹窗 Esc 层级与状态复位、DownloadDialog IME；`downloader::find_existing_song` 由子串误判改为精确/` - `前后缀匹配；`update.rs` HTTP 下载加 200MB 累计上限（Content-Length + 流式双检，超限不重试）。
- **PWA**：播放集合 active queue 真正生效；标签 override/刷新不回退；正向计时统计与跨天 watcher；PWA 恢复默认不再露出死按钮；manifest 生成器兼容 tags.json 三种形状；WS 鉴权重连停止、登出断连、SW 更新检测、缓存上限、iOS 音量隐藏。
- **音乐/UI**：目录树右键/行内 `⋯` 重命名/删除（校验、确认、Esc/键盘、空目录计数修复）；`MusicTagModal` Teleport 到 `body` + `position: fixed`，修复全屏音乐库被 `.music-player` 层叠上下文裁成 298×105 且被 sheet 遮挡；计时器 `statusText` 区分单次/计划/正向与 running/paused/ready。
- **E2E 工具**：新增 `desktop-timer`（13 步）、`desktop-focus`（10 步，真实惩罚，需备份数据）、`desktop-timer-realclick`（SendInput）真实窗口配方。

**验证（最终）**：
- `npm test`：76 文件 **1445** 例全过；`cargo test --lib`：**414 passed / 0 failed / 1 ignored**；
- `npx vue-tsc --noEmit`、`npm run test:coverage`、`npm run pwa:build`、`npm run ui:check`、`npm run ui:test`（13/13）通过；
- 真实窗口 `ui:drive --recipe desktop-timer` **13/13**、`desktop-panels` **12/12**，热区审计 0 条；
- 生产 P0 冒烟：房间创建/加入/DJ/听众越权被拒/非法 song_id 不广播/删除清理全 PASS。

**残留**：已发布 4.8.0 客户端仍有 `tags.json` 覆盖/种子无上限/P2P 直传绕过等（需 4.8.1）；服务器 `p2p:test_*` 仍允许任意在线互发自动接收、`p2p:online` 仍返回全部在线列表；客户端唯一挂起 offer 兜底需 4.8.1 收紧；`server.py` log 脱敏补丁仅线上应用未入库；PWA 自习室 shim 与移动端行内菜单待后续；桌面端 `ws-disconnected` 未解析 4001 踢出码（PWA 已处理）。

---

### 44. v4.8.1 发布物补全（.sig 资产 / 服务器 notes）（主部门）

**来源**：v4.8.1 由独立无上下文 evaluator 复核（报告 `temp-debug/evaluation-report.md`，不入库）时发现两个发布卫生问题：
1. GitHub Release 缺 `PomoSolo_4.8.1_x64-setup.exe.sig` 资产（v4.8.0 有）；sig 已上传服务器且 latest.json 内嵌 signature，自动更新不受影响，但发布页不完整。
2. 服务器版 `latest.json` 的 `notes` 只取 build job 的 `git log -1`（提交标题），不是完整 tag 说明；默认 GitHub 源用户不受影响，选择服务器源的用户会看到“chore: vX.Y.Z 发布准备”。

**修复**：
- `.github/workflows/ci.yml` release job 的 `files:` 增加 `installer/*.exe.sig`；已对已发布的 v4.8.1 手动补传 `.sig` 资产。
- 服务器上传步骤改为用 GitHub API 读取 annotated tag message 作为 `notes`（lightweight tag 回退 commit message），与 GitHub Release body 一致；需在步骤 env 设置 `GH_TOKEN`。
- 已手动把服务器 `updates/latest.json` 的 notes 替换为完整 tag 说明，并同步 `latest-beta.json`；旧文件备份为 `latest*.json.bak-notes-20261215`。

**验证**：v4.8.1 Release assets 现为 exe + `.exe.sig` + latest.json；服务器 latest/latest-beta 均为 4.8.1、notes 完整、signature 420B 且与 exe 验签通过；CI 后续 tag 发布将自动带 sig 与完整说明。

---

## 2026-12-07

### 36. 桌面端启动空闲 GPU 13%：隐藏菜园子窗口的 WebView2 持续合成（主部门）

**现象**：v4.8.0 桌面端启动后停在 25:00 空闲界面，任务管理器 GPU 3D 约 9–13%
（RX 7900 XTX）；主界面没有任何可见动画。

**定位过程**：
- 用 `document.getAnimations()` 确认主界面只剩曲名 marquee，且已改为仅播放时运行；
- 用 `Get-Counter '\GPU Engine(*)\Utilization Percentage'` 按 GPU 进程 PID 采样；
- 临时移除 `tauri.conf.json` 里预创建的 `garden`（`visible:false`）窗口后，
  GPU 从约 **11% 降到 0.02%**，确认根因是**隐藏窗口的 WebView2 仍在合成**，
  不是透明窗口、clip-path 或主界面动画。

**修复**：
- 从 `tauri.conf.json` 删除预创建的 `garden` 窗口；
- `show_garden_window` 首次打开时用 `WebviewWindowBuilder` 懒创建；
- `hide_garden_window` 改为 `destroy()`，真正释放 WebView2；
- 曲名 marquee 只在 `playing` 时启用，去掉常驻 `will-change`；
- 移除计时环 SVG 的 `drop-shadow` 滤镜；
- 窗口失焦/最小化时全局暂停 CSS 动画；`prefers-reduced-motion` 关闭装饰动画；
- `npm run ui:check` 增加“禁止预创建隐藏窗口 / 必须懒创建 + destroy”静态检查。

**验证**：
- 同一台机器空闲 GPU：修复前约 9.6–13.2%，修复后 **0–0.02%**；
- `cargo test --lib` 313 passed；前端测试通过；
- 菜园子首次打开仍按 400×520 创建，关闭后释放。

---

## 2026-10-20

### 29. 音乐库交互六项修复（留言板 #3；主部门）

**来源**：用户 v4.8.0 实测，留言板 #3。

**修复**：
1. **展开音乐库缺关闭按钮**：全屏 sheet header 只有「← 收回紧凑列表」，用户只能点窗口 ✕。
   新增 header `✕`（`music-playlist__close`）直接关闭面板；紧凑浮层也补 `✕`。
2. **点右键菜单导致整个展开列表消失**：`handleGlobalPointerDown` 先判断“面板外按下”，
   而右键菜单 Teleport 到 `body`，不在 `.music-playlist` 内 → 被误判为外部。
   改为：菜单内按下直接 return；菜单外才关菜单，再走面板外关闭。
3. **播放列表 / 右键子菜单无滚动条样式**：补 `.music-playlist__collection-items` 与
   `.music-playlist__ctxmenu-sub` 的 `::-webkit-scrollbar` + `scrollbar-width/color`。
4. **标签无法自定义**：旧实现 `length > 3` 静默 return，用户以为不能改。
   放宽到 8 字，空/超长/重名/预设均有内联提示；右键新增「🏷 编辑标签（含新建）…」入口。
5. **无法新建目录**：目录是歌曲 `path` 的投影，空目录没有节点；后端无 create 命令。
   新增 `tags.json._dirs` 空目录注册表、Rust `music_create_dir`、前端「＋ 新建目录」内联输入；
   重命名/删除同步迁移 `_dirs`。目录树计数改为按歌曲名去重（同一目录多首歌不再只算 1）。
6. **内置目录后的数字 1 不知所云**：目录行改为 `N 首`，tooltip 区分“本目录 / 含子目录”。

**影响文件**：
- `src/components/MusicPlayer.vue`
- `src/components/MusicTagModal.vue`
- `src/utils/musicLibrary.ts`
- `src/stores/music.ts`
- `src/api/music.ts`
- `src-tauri/src/modules/audio_player.rs`
- `src-tauri/src/commands/music.rs`
- `src-tauri/src/lib.rs`
- `src/pwa/{storage.ts,music/engine.ts,tauri/commands/music.ts,tauri/commands/registry.ts}`

**验证**：
- `npm test`：61 文件 1247 例全过（新增右键菜单 pointerdown 回归、关闭按钮、目录计数/新建目录、`key` 计数、标签合并用例）；
- `npx vue-tsc --noEmit`（桌面 + PWA）通过；
- `cargo test --lib`：新增 `test_create_dir_registry_and_rename_delete` 通过；
- `npm run ui:shot -- --recipe desktop-music-library`：确认全屏 header 有 ✕、目录计数带“首”、有“＋ 新建目录”。
  （配方已修正：点 📋 后还需点 ⤢ 才进入全屏音乐库。）

### 30. 留言板优先级拆成两个维度（留言板 #4；服务器部门 + 主部门 CLI）

**来源**：用户留言板 #4 —— “优先级应给分成两个维度，一个是时间紧急性，一个是问题严重性”。

**实现**：
- `board_posts` 新增 `urgency`（0 不急 / 1 近期 / 2 紧急）与 `severity`
  （0 轻微 / 1 一般 / 2 严重），保留 `priority = max(urgency, severity)` 兼容旧客户端；
- 旧 `priority` 自动回填到两个维度（仅当两维度都为 0 时）；
- `POST /api/posts` 接受 `urgency` / `severity`，只传 `priority` 时两维度都取该值；
- `/api/statuses` 新增 `urgency_levels` / `severity_levels`；
- 网页发帖表单拆成两个下拉；列表/详情显示“急/近期/严重/一般”徽标；
- 摘要/速览按 `severity DESC, urgency DESC` 排序；CLI 新增
  `--urgency` / `--severity`，终端显示 `〔急:…/重:…〕`。

**影响文件**：
- 线上：`/home/ubuntu/frontend/board.py` + `board.html`（已备份 `.bak_20261020_priority2`，
  `ast.parse` + `docker restart frontend-web` 后验证）；
- 仓库：`scripts/board/board.mjs`、`scripts/README.md`、
  `server-planning/EXTERNAL-INTERFACES.md`。

**验证**：
- `GET /api/statuses` 返回两套 levels；`GET /api/posts/4` 返回
  `urgency/severity/urgency_label/severity_label`；
- #3 旧 priority=2 已回填为 `urgency=2 / severity=2`，`board:digest` 显示 ❗ + 维度文字；
- 网页源码已含 `nurgency` / `nseverity` 两个下拉。

### 31. 独立报 Bug 页面 + 粘贴图片（留言板 #3 剩余项；服务器部门）

**来源**：留言板 #3 —— “留言板有空的时候可以单独做一个 bugreport 的网页，而不只有应用内可以反馈 bug，另外可以复制粘贴图片”。

**实现**：
- 新增 `https://board.pomogrow.top/bugreport`（单文件 `bugreport.html`），留言板 header 增加「🐞 报 Bug」入口；
- 页面提交走 `POST /api/posts`（`project=pomosolo`、`tags=bugreport`），带 `urgency` / `severity` 两维度；
- 正文 `Ctrl+V` / 拖拽图片 → `POST /api/uploads` → 自动插入 `![截图](/uploads/xxx.png)`；
- 上传只收 PNG / JPEG / GIF / WebP，≤5MB，按文件头识别，文件名 = 内容 sha256 前 16 位；
- 容器 `/app` 是只读挂载，图片改存 PostgreSQL `board_uploads`（`bytea`），`GET /uploads/<name>` 回读；
- 留言板 Markdown 只放开 `/uploads/...` 图片，避免外链/`javascript:` 注入。

**影响文件**：
- 线上：`/home/ubuntu/frontend/bugreport.html`（新增）、`board.py`、`board.html`
  （备份 `.bak_20261020_bugreport`，`ast.parse` + `docker restart frontend-web`）；
- 仓库：`server-planning/EXTERNAL-INTERFACES.md`、`docs/BUGFIX_RECORDS.md`。

**验证**：
- `GET /bugreport` 200，截图无布局问题；
- `POST /api/uploads` 返回 `{ok,url,bytes}`，`GET /uploads/...` 返回 `image/png`；
- 临时发帖（#5/#6）验证图片在详情页实际渲染，验证后已删除帖子与图片（`board_uploads` 计数 0）。

### 32. 改标签把目录/多标签冲掉 + 内置歌曲标签被锁（主部门）

**现象**：用户反馈“音乐标签无法自定义”；进一步排查发现即使改成功，歌曲也会从目录树消失，
或原本的多个标签只剩一个。

**根因**：`updateSongTag` 调的是 v1 `music_update_tag`，Rust 里直接
`tags[song] = {name, color}` **整条覆盖**，把 v2 的 `path` / `source` / `tags` 全冲掉；
另外 UI 对 ` - 番茄钟` 结尾的内置歌曲直接拒绝编辑。

**修复**：
- 前端 `updateSongTag` 改走 v2 `music_set_song_tags`：保留 `path`/`source` 和其它标签，
  只把新标签提到首位、替换旧主标签；
- Rust `update_song_tag` 也改为“合并”而非覆盖（保留 `path`/`source`/其它 `tags`），
  防止旧客户端/旧 PWA shim 再触发；
- 移除内置歌曲的标签编辑限制（内置歌同样可以改标签/加自定义标签，目录归属不受影响）。

**验证**：`npm test` 新增 store 用例（断言 path 保留、`musicUpdateTag` 不再被调用）、
`cargo test --lib` 新增 `test_update_song_tag_preserves_path_and_other_tags`。

### 33. 系统性治理：滚动条收口 + z-index 契约 + UI 回归测试（主部门）

**背景**：滚动条样式长期“打地鼠”——每个组件各写一套 `::-webkit-scrollbar`，
漏一个就出现原生大滚动条；还有一些 `z-index: 99998/99999` 的临时值。
用户要求从“修一个”升级为“让这类问题以后不再发生”。

**重构**：
- 新增 `src/styles/scrollbar.css`，给**所有元素**兜底：
  Firefox 用 `scrollbar-width/color`，Chromium/WebView2 用
  `@supports selector(::-webkit-scrollbar)` 交回伪元素控制 8px 细条；
  触屏 `pointer: coarse` 自动加宽到 12px；
- 新增 `.app-scroll`（`scrollbar-gutter: stable` + `overscroll-behavior: contain`）
  与 `.app-scroll--compact`；旧 `.scrollable` 保留为别名；
- 删除 20 个组件里约 400 行重复滚动条/相关 CSS，所有滚动容器统一加 `app-scroll`；
- z-index 新增 `--z-fx`(4000) / `--z-space`(4100)，替换
  `SettingsPanel` 的 `99998` 与 `SpaceTravel` 的 `99999`；
- 新增 `scripts/check-ui-conventions.mjs`（`npm run ui:check`）：
  滚动条唯一来源、`overflow-y:auto` 必须有 `app-scroll`、z-index magic number、
  token 唯一性、Modal 遮罩契约；
- 新增 `tools/ui/regression.mjs`（`npm run ui:test`）：
  无头 Edge 断言滚动条兜底/稳定留槽、chrome > sheet、sheet 打开后 chrome 可点、
  右键菜单不关面板、✕ 关闭、Modal > chrome、无 9999x 临时层级；
- CI 的 test job 增加 `npm run ui:check` 与 `npm run ui:test`，tag 发版前必过；
- `ui:check` 是秒级静态契约，`ui:test` 是浏览器行为契约，两者互补。

**验证**：
- `npm run ui:check` 通过（43 个 Vue/CSS 文件、13 个 z token）；
- `npm run ui:test` 11/11 通过；
- `npm test` 65 文件 / 1276 例全过（后续测试补齐后）；
- `ui:shot --recipe desktop-music-library --show-scrollbars` 可人工核对滚动条。

### 34. 明确端优先级：桌面 > 安卓 > PWA（主部门）

**背景**：PWA 长期被当成“第三款正式产品”描述，实际它只是苹果生态（iOS/iPadOS
装不了桌面端）的妥协替代品，不应反过来影响桌面端。

**落文档**：
- `README.md` 首屏增加一行优先级；
- `AGENTS.md` §0 增加优先级列 + 硬约束段；
- `TEAM_GUIDE.md` §2 增加“端优先级（硬约束）”表；
- `src/README.md` §6 与 `src/pwa/README.md` 顶部同步；
- `vitest.config.ts` 的 coverage 明确排除 `src/pwa/**`，不让 P2 稀释桌面端覆盖率。

### 35. 测试补齐：组件/API 单测 + 覆盖率门禁 + CSS 使用率报告（主部门）

**新增测试**：
- `MusicTagModal.test.ts` 12 例：标签选择、自定义长度/重名/空、颜色、删除、遮罩/Esc；
- `WheelPicker.test.ts` 5 例：渲染、滚轮、disabled、min/max clamp、外部值同步；
- `p2pTest.test.ts` 5 例：在线列表/请求/反向/双向/结果上报；
- `musicLibraryApi.test.ts` 7 例：peek/auto-next/play-at、集合、移动、标签、目录、P2P 分片。

**覆盖率**：
- 分母排除 PWA、入口、类型、测试文件；
- 阈值 statements/lines 85%、branches 80%、functions 75%；
- 当前 85.78% / 81.42% / 76.73%（1276 例）。

**样式覆盖**：
- 新增 `npm run ui:styles`（`tools/ui/style-coverage.mjs`）：CDP
  `CSS.startRuleUsageTracking` 统计主要界面状态下的 CSS 规则命中率，
  输出 `temp-debug/style-coverage/` 报告；
- CSS 命中率是**状态相关**指标，只诊断死样式、不作为门禁；
- 样式硬门禁仍是 `npm run ui:check`（契约）与 `npm run ui:test`（行为）；
- CI 测试 job 跑 `ui:styles`（`continue-on-error`）并上传报告 artifact。

---

## 2026-10-09

### 26. 传歌永远走服务器中转、P2P 直连从不启用（PWA部门；根因在共用 store，桌面端同样受益）

**现象**：PWA v0.4.1/0.4.2 实测同步听歌传歌成功，但**所有传歌都走服务器中转**，P2P 直连从未启用
（P2P 打洞测试本身通过）；PWA 埋点观测到 `[PWA] request_song: {p2p:false}`。

**排查结论（服务器无缺口，根因在客户端事件时序）**：
- 服务器侧已双向确认 `p2p` 标志透传无误（服务器部门代码核实 + 主部门虚拟客户端实测
  `song_requested.p2p === true`、直连 20.95 Mbps）。**服务器不是问题所在。**
- 真正原因分两层：
  1. **触发窗口**：服务器 `handle_room_join` 给新成员补发快照的顺序是
     `music:state`（DJ 正在播的歌）→ `music:sync_state`（全量快照）→ `music:dj_changed`（DJ 身份）
     —— **DJ 身份是最后一跳**（线上 `ws_server.py` 与仓库参考实现逐行核实一致）。
     听众在加入房间时（尤其 WS 断线自动重连后 `autoReconnect()` 重新 join，此时
     `syncEnabled` 仍为 true）会先收到"DJ 正在播这首歌"，此刻 `djUserId` 还是 null。
  2. **决定被永久锁死**：`startSongTransfer` 只在首次请求时算一次
     `canP2P = fromChunk === 0 && !!djUserId.value`。以 `p2p=false` 发出后无法补救——
     续传重试 `from_chunk>0` 按设计一律不走 P2P；同歌重复触发被"同一首歌已在传输"守卫挡掉；
     持有端 `handleSongRequested` 又按 `songId|requesterId` 去重，补发的 `song_requested` 直接被忽略。
     → 于是整条传输（含全部重试）只能走服务器中转。

**修复**（`src/stores/music.ts`，桌面端与 PWA 共用的 store，故两端同时修好）：
- 新增 `waitForDjIdentity()`：首次传歌（`from_chunk === 0`）且 `djUserId` 未就绪、
  且处于同步听众身份时，**先补发一次 `music:request_state`**（服务器对该请求会**定向补发
  `music:dj_changed`**，故通常一个 RTT 内即被唤醒），等待身份就绪，上限
  `DJ_IDENTITY_WAIT_MS = 1500ms`（必须 < 看门狗的 `TRANSFER_TIMEOUT_MS = 3s`，否则等待期间会被
  当成"卡住"重发请求）；超时才以 `p2p=false` 有界降级为服务器中转。
- `music:dj_changed` 到达时唤醒挂起者；等待期间歌被切走 / 传输被中断则本次请求作废（不发过期请求）。
- 等待结束后重置 `songTransfer.startedAt`：看门狗语义是"请求发出后卡住多久"，等待时间不计入。

**验证**：`src/stores/__tests__/music.test.ts` 新增 4 例锁住该时序（**修复前 2 例为红**，
实测 `musicSyncRequestSong("song-x", 0, false)`），修复后全绿；`npm test` 61 文件 1227 例通过、
`npx vue-tsc --noEmit` 与 `npm run pwa:build` 均通过。

**影响范围**：`src/stores/music.ts`（`waitForDjIdentity` / `startSongTransfer` / `music:dj_changed` 分支）、
`src/stores/__tests__/music.test.ts`。

---

### 27. `wait_all` 协调消息（`song_waiting` / `songs_ready`）从不触发（主部门 + 服务器部门；线上已部署）

**现象**：`wait_all`（"等全员下载完再一起播"）模式形同虚设 —— 先下完的听众直接开播，
DJ 从不暂停，`music:song_waiting` / `music:songs_ready` **在真实链路里一次都没发出过**。

**排查（A/B 对照定位，并更正了一个我自己的错误结论）**：
- 一度误判"线上服务器与仓库参考实现不一致 / `_maybe_wait_all` 根本不存在"。
  实际**逐行核实二者一致**，且在隔离容器里直接 import 该函数调用成功 —— **服务器代码没问题，是我的结论错了**。
- 真正根因是**没人按约定触发它**：`_maybe_wait_all` 的唯一调用点在 `handle_music_sync_state`
  （DJ 的周期状态广播）里，而真实客户端（与测试替身）都把"每 5s 广播一次"放在**持有者发送分片的循环内**，
  那个循环把分片丢给 socket 缓冲后 **~20ms 就返回了**；真正慢的是服务器以 ~2Mbps 中转（约 12s）。
  → **5s 的间隔一次都不会触发**，于是协调消息永远发不出去。
- 次因：`_forward_transfer_result` 在通知结果时**无条件 pop 掉请求者**，等它再判断"还有谁缺歌"时
  名单已经空了。

**修复（服务器侧，`ws_server.py`）**：
- 在 `handle_music_request_song` 里**直接调用 `_maybe_wait_all(room_id, song_id)`**
  （必须在 `with _lock:` **之外**调用 —— 该函数内部自己取锁，嵌套会死锁）；
- `_maybe_wait_all` 首行保留硬守卫 `room.get("transfer_mode") != "wait_all"` → **`immediate` 房间完全不受影响**；
- `_forward_transfer_result` 不再无条件 pop：先 `_promote_pending_round`，有排队者就为新持有者重发
  `song_requested`，否则才删除。

**验证**：虚拟客户端 A/B/C 三组对照（开启/关闭周期广播 × 空闲/传歌中）全部 **2/2** 通过；
线上部署后重测 `song_waiting` / `songs_ready` 均正常发出。

---

### 28. 多听众传歌未去重（上行放大 N×）+ 中途加入的听众拿到**残缺文件**（服务器部门；线上已部署）

**现象（两个，同根）**：
1. 1 个 DJ → 3 个听众时，DJ 被要求服务 **3 次**（上行放大 3×）—— 而 `EXTERNAL-INTERFACES.md`
   明确规定服务器"可同时转发给房间内所有缺歌者，减少重复传输"，实测**未实现**；
2. 更严重：**中途加入**的听众会拿到**残缺文件** —— 实测收到 12/27 个分片却收到"传输完成"。

**根因**：`music:request_song` 每个请求者各开一轮传输；后续请求者被并进同一轮时，
`req["chunks"]` 从未自增，于是"本轮尚未开始、可安全合并"的判据**恒为真** ——
起点不同的听众被错误合并，分片却已从中间开始，导致残缺。

**修复**：
- 引入**轮次（round）**概念：`_new_song_round` / `_promote_pending_round`，
  仅在 `req["chunks"] == 0 and not req["p2p"] and not p2p and req["from_chunk"] == from_chunk`
  时合并（**带 p2p 的轮不能合并** —— P2P 是点对点，一轮只能服务一个请求者）；
- `handle_music_offer_song` 现在**自增 `req["chunks"]`** 并记录 `last_chunk_at`；
- 本轮结束后把 `pending` 提升为下一轮；30s 超时同样提升，避免排队者干等；
- `_maybe_wait_all` 把 `req["uids"] or req["pending"]` 都算作"还缺歌"，
  否则还有人在等时会误广播"全员就绪"。

**兼容性**：合并轮**只发一次** `song_requested`，分片由**服务器**扇出给全体 →
**老客户端（v4.7.12）按 `songId` 去重的持有端不会漏人**（实测 3/3 拿到、持有端仅被请求 1 次）。

**验证**：`late-joiner` 场景修复前 12/27 片即报"完成"，修复后 27/27 且 sha256 一致；
`relay-fanout` 扇出从"DJ 服务 3 次"降为 1 次。

---

## 2026-08-16

### 25. 音乐库面板交互修正：筛选可折叠 + 浏览与播放列表彻底分离（KTV 式）（主部门，用户验收后重构）

**所属部门**：主部门。v4.8 音乐库 P0 初版经用户验收，按反馈修正三处交互与概念：

**（a）歌曲极多时挤压上方目录/标签区**
- 现象：曲库规模大时，目录树 + 标签 chips 常驻占用面板上部，挤压浏览列表。
- 修复：筛选区改为**可折叠**（`music-playlist__filter-toggle`），**默认收起**——平时面板只有浏览列表，需要时再展开筛选；目录树区自身保留内部滚动。

**（b）点「清除筛选」不应影响/关闭任何区域**
- 修复：清除筛选按钮放进筛选区操作条（`@click.stop`），只重置 `clearFilters()`（浏览回到全部）；**不关闭面板、不影响播放列表区**（此前筛选与播放耦合的布局被一并重构掉）。

**（c）浏览与播放列表（集合）耦合 → 彻底解耦（KTV 式，概念修正）**
- 旧模型：筛选结果即播放范围（「播放此列表」把视图当队列）。
- 新模型（用户明确）：**浏览只是找歌的手段**——树/标签/搜索随便看、点击行=播放预览，**永不改变播放列表**；找歌后单曲点「+」或「把筛选结果全部加入播放列表」进集合；**所有播放行为（随机/顺序/列表循环）都发生在集合内**；集合无序、无序号（区别于 KTV 有序点歌列表）。
- 改动：`stores/music.ts`（`addSongsToPlaylist/addViewToPlaylist/playCollection/removeFromPlaylist` 取代 `pushPlaylistFromView`，浏览与集合状态完全独立）、`MusicPlayer.vue`（面板两区：浏览区[筛选可折叠+结果列表+批量] / 播放列表区[集合成员+移除+播放/随机/清空]）、测试同步重写。

**（d）面板整体过高被番茄钟窗口裁剪（用户验收后修正）**
- 现象：浏览区 + 播放列表区上下堆叠使面板 max-height 500px，超出番茄钟页面范围被裁剪，部分内容不可见。
- 修复：面板改为**小标签切换**（`music-playlist__tabs`：「🔍 浏览」/「🎵 播放列表(数量徽标)」），两区二选一显示；面板 max-height 压至 340px，全部内容在窗口内可见；「把筛选结果全部加入播放列表」后自动切到播放列表 tab 即时反馈。

**（e）面板高度固定 + 清除筛选位置稳定（用户验收后修正）**
- 现象：① 播放列表（集合）歌曲少时整体版面向下收缩，点击目标随高度跳动；② 清除筛选按钮挤占上方布局，把下方「全部加入播放列表」顶下去。
- 修复：面板高度**固定** `height: min(360px, 60vh)`（内容区各自滚动，空集合也占满）；「✕ 清除筛选」移到底部动作行，与「➕ 全部加入播放列表」同一行（仅筛选激活时出现），布局高度不再跳动。

**（f）目录/筛选拆开 + 多选/双击/拖拽/右键（用户验收后重构交互）**
- 需求：筛选结果与文件夹页面挤在一起 → 拆开；歌曲支持"界面内移动"：单击选中、Shift 连续、Ctrl 增减、双击加入播放列表、拖入播放列表、右键选择操作。
- 改动：浏览 tab 内分「📁 目录」「🔍 筛选」两种模式（拆开显示）；行交互升级（单击=选中、双击=加入集合、`draggable` 拖拽携带选择集、`contextmenu` 劫持右键弹菜单：▶ 播放 / 🎵 添加到播放列表 / 📁 移动到目录… / ♥ 标记喜欢）；播放列表区可拖放接收（drop 高亮）；store 新增 `replaceSelection`；批量菜单增加「加入播放列表」。

**（g）三个选项卡并排 + 右键菜单原生化（用户验收后修正）**
- 现象：① 浏览 tab 内再套「目录/筛选」子切换形成 2×2 呆板布局；② 右键未弹出菜单（fixed 定位受裁剪/偏移影响），批量按钮却弹大菜单。
- 修复：
  - 选项卡改为**三个并排**：`📁 目录 / 🔍 筛选 / 🎵 播放列表`（去掉嵌套子切换）；
  - **去掉"批量"按钮**，批量操作全部由右键承载（Windows 风格）：多选时在任一选中行右键，菜单作用于整个选择集（顶部提示"已选 N 首"），单曲右键则单曲操作；
  - 右键菜单 **Teleport 到 body** + `position: fixed` 锚定光标（不再受 `.container` 圆角裁剪/祖先 transform 影响），**下方空间不足自动向上展开**（原生手感）；紧凑项高、圆角、hover 高亮；子菜单（移动到目录 / 设置标签）内联展开；
  - 单击已选中行 = 取消选中；
  - 删除操作移入右键菜单（两步确认）。

**验证**：`npm test` 61 文件 **1214 例通过**（store 集合解耦 6 例新增/重写、MusicPlayer 面板两区 5 例新增）；`vue-tsc`（桌面 + PWA）通过；Rust 侧零改动（集合语义此前已按 Set 实现）。
待用户双机实测：筛选默认收起、歌曲多时不再挤压；清除筛选只复位浏览；浏览/预览不影响播放列表，集合内播放/随机/移除行为正确。

---

### 24. 成就墙「全部」tab 配色区分 + 商店/签到面板高度收缩兜底（主部门，用户验收后微调）

**所属部门**：主部门。第 23 条三处修复经用户验收后，按反馈补两处微调：

**（a）成就墙「全部」tab 独特配色**
- 背景：用户验收"成就墙分类交互重构"后希望「全部」与其他分类有细微颜色差别以体现独特性。
- 修复（`GardenAchievement.vue`）：「全部」tab 增加 `all` class，用琥珀金系配色做轻区分
  （未选中淡金底 → hover 加深 → 选中金底金边 + 金徽标），与单类目的粉色区分但不抢眼；
  徽标仍走 `::after attr(data-count)`，不改变 tab 文本。

**（b）商店/签到面板内容少时上下收缩**
- 现象：商店"出售作物"页无作物时、签到弹窗奖励条目少（普通天）时，弹窗整体缩矮，
  点击目标随高度跳动（与成就墙同一类问题，用户指出其他面板也有）。
- 修复：
  - `GardenShop.vue`：`.shop-panel` 加 `min-height: 260px`，出售页为空/很少时高度稳定；
  - `GardenSignin.vue`：面板改为 `min-height: 380px` + flex 列 + `max-height: 85vh`，
    `.signin-rewards` 区 `flex:1` + `min-height:0` + `overflow-y:auto` ——奖励多少不影响整体高度，
    签到按钮始终贴底，奖励极端多时该区内部滚动。

**验证**：`GardenAchievement / GardenShop / GardenSignin / GardenMain` 4 个测试文件 101 例全部通过；
`npx vue-tsc --noEmit` 通过。
待用户双机实测：成就墙「全部」金色辨识度合意、商店售空页/签到普通天弹窗高度稳定不跳。

---

### 23. 三处 UI 交互修复：榜单工具栏溢出挤字 / 成就墙分类难点且高度收缩 / 教程行高与展开文字被裁（主部门）

**所属部门**：主部门。全部为前端 Vue 组件改动（`src/components/`），无 Rust 改动、无接口变化。

**（a）音乐榜单工具栏：下载模式勾选后按钮文字被挤成两排（根因：flex 子项收缩换行）
- 现象：自"🎚 统一响度"按钮加入榜单工具栏后，勾选"下载模式"（多出"📥 手动下载"按钮）时，
  最上方一行总宽超过容器，flex 默认允许子项收缩 → 按钮文字折成两排，很丑。
- 修复（`Charts.vue`，纯 CSS）：工具栏 `flex-wrap: wrap` + `column-gap/row-gap` 分开设置；
  所有工具栏按钮/开关加 `white-space: nowrap` + `flex-shrink: 0` —— 宽度不足时整组换行，
  每个按钮保持自然尺寸、文字永不折行。

**（b）成就墙分类选项交互重构（根因：小尺寸文字量宽度的 tab + 列表高度随内容收缩）
- 现象：分类 tab 按钮（padding 4px 10px、字号 12px）点击热区过小，精确点击困难；
  且各分类成就数差异大（如"隐藏"仅 1 个），切换后列表/弹窗高度收缩，点击目标随高度跳动。
- 修复（`GardenAchievement.vue`）：
  - tab 改等宽网格 `grid-template-columns: repeat(auto-fill, minmax(64px, 1fr))`，
    每个分类占用相同可点击区域（min-height 34px、字号 12px、圆角 8px），窄窗口换行时各列宽度一致；
  - 新增数量徽标：`::after { content: attr(data-count) }` 显示每类成就数（如"隐藏 1"），
    不进文本内容（不污染 tab 语义/测试文本），hover/active 态同步；
  - `.achievement-list` 增加 `min-height: 260px`，成就少的分类不再压缩弹窗高度。

**（c）菜园子教程行高不足 / 展开后文字装不下（根因：Modal body flex 滚动失效 + 嵌套滚动条）
- 现象：教程每行高度容纳不下文字；点开卡片展开详情后，展开的文字被裁掉一部分。
- 根因：`Modal.vue` 的 `.modal-body`（flex 列子项）默认 `min-height:auto`，
  内容超过容器 `max-height:85vh` 时 body 拒绝收缩、`overflow-y:auto` 不生效 → 文字溢出被裁；
  且 `GardenTutorial.vue` 列表自身还有 `max-height:300px` 的内部滚动，形成嵌套滚动条、观感更糟。
- 修复：
  - `Modal.vue`：`.modal-body` 加 `min-height: 0`（经典 flex 滚动修复，所有 Modal 内容受益）；
  - `GardenTutorial.vue`：去掉列表内部 `max-height:300px` 滚动，由 modal-body 统一滚动；
    行距加高（head padding 10px 12px、desc/hint 字号 12px + line-height 1.6、
    detail line-height 1.7 + 条目间距 6px），展开详情完整可读。

**验证**：`npx vue-tsc --noEmit` 通过；`npm test` 60 个文件 1180 例全部通过。
待用户双机实测：榜单勾选下载模式后按钮不折行；成就墙分类按钮点击顺手、隐藏分类下界面高度稳定；
教程展开详情完整显示且滚动流畅。

---

### 22. PWA 六项问题修复（反馈不可见 / 下载音乐丢失 / 锁屏按钮 / 前台打断不同步 / 进程被杀恢复 / 手机按钮重叠）（PWA部门，v0.5.0）

**所属部门**：PWA部门（仅改 `src/pwa/`，桌面端零改动）。六项均针对 PWA 端（`start.pomogrow.top`），
发布前需服务器部门按 `server-planning/PWA-requirements.md` 重新托管 `pwa-dist/`。

**（a）反馈结果不可见（根因：误把对象响应当数组）**
- 现象：提交反馈后"我的反馈"列表始终为空，看不到自己提交的内容。
- 根因：服务器 `GET /api/v1/feedback` 返回 **对象** `{ "feedbacks": [...] }`，
  而 `cmdGetUserFeedbacks` 旧实现把整个响应当数组（`Array.isArray(resp)` 恒 false）→ 永远返回 `[]`；
  字段名也需兼容 `feedback_content`/`content` 两种写法。
- 修复：`src/pwa/tauri/commands/feedback.ts` 解开 `.feedbacks` 并兼容两种字段名。

**（b）下载/ P2P 传的歌在强制刷新或版本更新后消失（根因：歌名没落盘）**
- 现象：Ctrl+Shift+R 或更新版本后，"下载的歌曲"和"P2P 传过来的歌曲"全部消失。
- 根因：歌曲**字节**在 Cache API / IndexedDB（本应持久），但"哪些歌被下载/收到"的**名单**只在内存
  （engine.songInfo/order），刷新即丢——P2P 收到的歌尤其明显（引擎启动只加载 manifest 歌单）。
- 修复：
  - 新增 `src/pwa/music/library.ts`：把本地库歌名持久化到 `pomo-pwa:library`（local=P2P 落盘）。
  - `engine.registerLocalSong` 记录 local；`engine.deleteSong` 清理索引。
  - `src/pwa/music/preflight.ts` 启动恢复两路：扫描 Cache 里所有 `/music/` 命中（曲库下载歌，即使不在最新
    manifest 也不丢）+ 读 library 的 local 歌并校验 IDB blob 后并入播放列表。
  - 音乐缓存名 `pomo-pwa-music-v1` 保持稳定、不随版本变（已在 vite.config.ts 注明勿改）。

**（c）锁屏/系统媒体控制键在 DJ 模式下未禁用（新增 Media Session）**
- 现象：被 DJ 控制时，锁屏音乐卡片的"上一首/下一首/播放"仍可点，造成不同步。
- 根因：PWA 此前完全没用 `navigator.mediaSession`，锁屏按钮走浏览器默认行为、无法控制。
- 修复：`engine.ts` 接入 Media Session（曲名元数据 + 播放/暂停/上一首/下一首/±10s 处理器）；
  App.vue 监视 `syncEnabled && !isDj` → `audioEngine.setControlLocked(true)` 移除控制类处理器
  → 平台显示为禁用，DJ 模式锁屏按钮不可用。

**（d）前台事件打断（来电/消息/发语音）导致同步听歌不一致**
- 根因：前台打断后系统自动重启/暂停音频，同步听歌位置漂移，缺少"回前台重对齐"机制。
- 修复：App.vue 监听 `visibilitychange`（回到前台）时，若处于同步听歌，调用
  `music_sync_request_state` 向 DJ 拉最新全量状态，由 music store 的 `applySyncState`/`seekIfFar` 自动
  重新对齐切歌/暂停/进度。

**（e）PWA 进程被杀/切后台：恢复播放（best-effort）**
- 背景：PWA 无法真正阻止手机系统杀进程，采用"降低被杀概率 + 被杀可恢复"策略。
- 修复：`engine.ts` 接入 Media Session（播放中会话保持活跃，降低被冻结概率）；播放会话快照
  （哪首歌 + 进度 + 是否在播）节流落盘 localStorage `pomo-pwa:session`（pagehide/切后台强制写），
  App 启动时若上次在播则自动续播到对应位置（自动播放被拦截时提示"点击续播"）。

**（f）手机端"检查更新"按钮与播放器按钮重叠**
- 修复：移动端 `.refresh-btn` 的 `bottom: calc(120px + safe-area)` → `calc(200px + safe-area)`，
  抬到展开播放器上方，`right: 8px` 不变，不再与播放器右侧控制按钮重叠。

**验证**：`npm run pwa:build` 通过（类型检查 + 构建到 `pwa-dist/`）；桌面端共享代码零改动。
待用户双机实测：反馈列表可见、刷新后已下载/P2P 歌仍在、DJ 模式锁屏按钮禁用、来电后同步恢复、
手机刷新按钮位置。

---

## 2026-08-15

### 21. CI run 堆积阻塞发版——concurrency 自动取消 + docs-only 跳过 + runner 运维纪律（v4.7.12）

**现象**：v4.7.12 发版时，本地 runner 队列积压 15 个 CI run（均为已合入 main 的 PWA 部门高频小步提交），tag run 排到最后，按序跑需 2-3 小时。

**根因（三层）**：
1. **PWA 部门高频小步提交直接推 main**：2:40~3:00 间连推 10+ 个"微调"commit，每次 push 都触发一次全量 CI（test + build）；
2. **ci.yml 无 concurrency 自动取消**：GitHub Actions 默认不用新 run 顶掉旧 run，旧 run 未完成只会继续排队；
3. **本地 runner 宕机约 1.5 天无人发现**：自 v4.7.11 构建（8-13 19:36）后 runner 一直离线，push 的 run 全部堆积排队（主部门运维责任，TEAM_GUIDE §16.3）。

**修复（`.github/workflows/ci.yml` + TEAM_GUIDE §16.6）**：
1. ci.yml 新增 `concurrency: group=ci-${{ github.ref }}, cancel-in-progress: true`——同一分支/tag 连续 push 自动取消前序 run，队列不再堆积；
2. ci.yml push 增加 `paths-ignore`（docs/、server-planning/、**/*.md、temp-debug/、报告/覆盖率目录）——纯文档改动不触发 CI；
3. TEAM_GUIDE 新增 §16.6「CI 触发规则与队列纪律」：批量推送/分支、docs-only 跳过、runner 宕机积压的启动与 `gh run cancel` 清理流程；修正 §16.3 过时描述（test 与 build 均跑自建 runner）。

**处理记录**：已启动 runner（`D:\actions-runner\run.cmd`）并 `gh run cancel` 清理 14 个 superseded run，v4.7.12 tag run 正常执行。

---

## 2026-08-13

### 19. 服务器域名迁移到 api.pomogrow.top + CI 双推安装包（v4.7.11）

**背景**：原服务器用 IP（`http://115.159.49.112`）+ HTTP；域名 `pomogrow.top` 备案通过后，统一迁移到 `https://api.pomogrow.top`（HTTPS），并让 CI 构建完成后同时上传安装包到 GitHub 和服务器（服务器↔GitHub 线路慢/不通，只能从本地 runner 双推）。

**实现**：
1. 客户端：`SERVER_URL` → `https://api.pomogrow.top`，更新源 `latest.json` / `latest-beta.json` / `notice.json` 全切到 `api.pomogrow.top`，WS 走 `wss://api.pomogrow.top/ws`；
2. CI（`.github/workflows/ci.yml`）：打 tag 时从本地 runner 生成服务器版 `latest.json`（url 指向 `api.pomogrow.top`）并 scp 安装包 + 签名 + `latest.json` 到服务器 `/home/ubuntu/frontend/updates/`（新增 `SERVER_HOST` / `SERVER_USER` / `SERVER_SSH_KEY` secrets）；
3. 证书：certbot 签发覆盖 `pomogrow.top` + `api.pomogrow.top` 的证书，deploy hook 自动续期复制 + 重启容器（停用原 1Panel DNS 续期 + `sync-le-cert.sh`，避免旧证书覆盖）。

### 20. 域名迁移后自习室 WebSocket 连不上（TLS support not compiled in）+ 服务器源下载偶尔报错（v4.7.12）

**实测场景（用户）**：v4.7.11 服务器迁移到域名 `https://api.pomogrow.top` 后，自习室创建报错「创建失败:WebSocket 连接失败:URL error: TLS support not compiled in」；同时「服务器」更新源下载安装包偶尔报错。

**根因一（自习室，纯客户端，主部门）**：`src-tauri/Cargo.toml` 中 `tokio-tungstenite = "0.24"` **未启用任何 TLS 特性**，而 WS 地址已随 SERVER_URL 变为 `wss://api.pomogrow.top/ws`。无 TLS 特性时 tungstenite 对 wss 直接返回 `UrlError::TlsFeatureNotEnabled`（Display 为 "TLS support not compiled in"，经 `Error::Url` 包装为 "URL error: ..."），`ws.rs` 再包装成「WebSocket 连接失败: ...」，创建自习室 toast 即「创建失败: ...」。迁移前 SERVER_URL 是 `http://IP` → `ws://` 明文，无需 TLS 所以一直正常；迁移提交（09161f4）只改了 `ws_url` 测试断言为 wss，漏了给 tokio-tungstenite 开 TLS 特性。

**修复一（主部门，本 commit）**：`Cargo.toml` 给 tokio-tungstenite 启用 `native-tls` 特性（Windows 走 schannel，与 reqwest 默认后端同源；native-tls / tokio-native-tls 已在依赖树中，零新增 crate）；同步更新 `ws.rs` 过时的模块注释。

**根因二（服务器源下载偶尔报错，双部门）**：
- 客户端（主部门）：`run_download_task` 对请求失败 / 流错误 / 提前断流**无自动重试**，3Mbps 慢速链路（约 18MB 安装包需 1 分钟左右）上网络瞬断即报「下载中断 / 下载不完整」→ 用户感知「偶尔报错」；
- 服务器（服务器部门，待配合）：`/updates/` 由 Python `SimpleHTTPRequestHandler` 托管（实测响应头 `Server: SimpleHTTP/0.6 Python/3.14.6`），**不支持 Range**（带 Range 的请求返回 200 全量、无 Content-Range）→ 客户端断点续传 / 暂停继续全部退化为整包重下；且与 API/WS 同跑在 443 端口同一 Python 进程，3Mbps 带宽被大文件下载占满时 WS/API 延迟飙高。

**修复二（主部门，本 commit）**：`run_download_task` 对瞬态失败（请求/流错误、提前断流）增加**有限次自动重试**（最多 3 次，退避 2s/4s，暂停/取消优先打断）；HTTP 4xx/5xx 不重试（404=文件不存在重试无意义）。新增 backoff 与取消/暂停语义单测。

**服务器部门待办（已在 `server-planning/API-implementation.md` 留言区留言）**：
1. `/updates/` 静态托管支持 Range（206），让断点续传真正生效；建议改用 Nginx 静态托管（sendfile + Range，不占 Python 线程/带宽），或给 server.py 的 handler 补 Range 处理；
2. 若维持 Python 托管，确认下载大文件不会阻塞同端口 API/WS（检查服务端线程模型）。

**发版红线提醒**：更新链路有改动（下载重试），发版前必须按 TEAM_GUIDE §16.1 用真实发布物（exe + latest.json + pubkey）做完整端到端验签验证。

### 18. 新增「一键预处理全部歌曲」统一旧歌响度（v4.7.10）

**背景**：v4.7.10 起下载时才对音乐做响度归一化，旧版本已下载的 mp3/m4a 响度仍不一致。

**实现**（`src-tauri/src/commands/charts.rs` + `modules/downloader.rs` + `Charts.vue`）：
1. 后端 `preprocess_all_songs` 命令：遍历 music 目录所有 mp3/m4a，逐首 decode → 响度归一化 → 重编码为 mp3（192kbps），并 emit `preprocess-progress`（current/total/name）进度事件；
2. 复用 `normalize_audio_to_mp3`（原 `convert_m4a_to_mp3_builtin`，改为按扩展名探测，symphonia 增加 `mp3` 解码特性）；
3. 前端 `Charts.vue` 工具栏新增「🎚 统一响度」按钮，点击后显示逐首进度（N/M + 曲名），完成后 toast 汇总成功/失败数。

### 17. 下载页面「单首一直 loading」改为任务队列 + 虚假进度条（待发版）

**实测场景（用户）**：下载歌曲时单首一直 loading，用户看不到进度、无法连续下载，体验差。

**修复**（前端，`src/stores/downloadQueue.ts` + `DownloadDialog.vue` + `Charts.vue`）：
1. 新增 Pinia 队列 store：多首可排队、串行下载，每首显示状态（排队/下载中/完成/失败）；
2. 每首配一条「虚假进度条」——随时间约 +1%/秒前进、封顶 90%，任务真正完成才跳到 100%，把"正在处理"的情绪价值给到用户（不反映真实阶段，避免瞬时步骤一闪而过）；
3. `DownloadDialog` 由「单首下载」改为「下载队列」弹窗，榜单下载与手动下载都进同一队列；关闭弹窗后下载仍在后台继续。

### 16. 音乐响度不一致——下载时内置 RMS 归一化（纯 Rust，无 ffmpeg）（待发版）

**实测场景（用户）**：B站抓取的音乐每首响度不一，有的太响、有的太轻（拉满音量仍觉得轻）。

**方案**：下载转码阶段预处理，把整段 PCM 规整到统一响度；纯 Rust 内置实现，不引入 ffmpeg loudnorm（保持"无外挂二进制"的设计，解码也用内置 symphonia）。

**实现**（`src-tauri/src/modules/downloader.rs`）：
1. `convert_m4a_to_mp3_builtin` 由单遍流式「解码→编码」改为两遍：先解码全部为 i16 交错 PCM，再做响度归一化，最后分块编码；
2. 新增 `compute_loudness_gain`（单遍整数累加平方和+峰值，避免逐样本 f64）：目标 RMS -14 dBFS（偏响，用户可随时调小音量），增益限幅 [-12, +18] dB，并做削波保护；
3. 新增 `apply_gain` 施加线性增益 + 限幅防溢出。

**性能**：归一化预处理（RMS+增益）实测约 248ms（debug，4 分钟立体声 21.2M 样本），release 约 1/10；相对下载+转码（秒级）可忽略。

### 15. 音乐下载偶发「未找到音乐」（B站搜索无重试）（待发版）

**实测场景（用户）**：点下载偶发提示「未找到音乐」，多点两下就能成功；怀疑当时网络抖动/没连上网。

**根因**：`search_bilibili` 把任何失败（请求失败 / HTTP 非 2xx / 空响应 / JSON 解析失败 / API code!=0）都 `return Ok(Vec::new())`，被调用方判为「无结果」→ 前端提示「未找到相关视频」。网络抖动时单次失败即误判，且无重试。

**修复**：拆出 `search_bilibili_once`（失败返回 Err，仅 code==0 返回 Ok），`search_bilibili` 对其做 3 次重试（退避 500ms/1000ms），重试耗尽才返回空。新增单测覆盖。

### 14. 签到周视图跨自然周残留旧勾（改为「最近 7 天」滚动窗口）（待发版）

**实测场景（用户）**：上周日签过到，到了下周周日那格仍打勾；今天一签到，表切到这周，旧勾又消失。

**根因**：`weekRecords` 按星期几（0=周日..6=周六）固定索引，只有「断签」才清零，跨自然周更替时不重置，导致上周勾残留；前端又按「周一~周日」固定重排，切周时视觉混乱。

**修复**：`weekRecords` 语义改为「最近 7 天」滚动窗口（index 0 = 6 天前 … index 6 = 今天），新增 `weekStartDay` 锚点；每次签到按天数差滚动窗口（`roll_week_records` 纯函数），跨周自然滚动不再残留。前端 `GardenSignin.vue` 的 `weekDots` 改为「今天永远是最后一位」。新增 Rust 单测 + 前端测试更新。

### 13. 签到偶发点击无反应（前后端时区不一致）（待发版）

**实测场景（用户）**：番茄中菜园签到偶尔点击无反应，用户未反馈具体原因。

**根因**：签到「今天」判定用 UTC——前端 `canSignInToday` 用 `toISOString()`（UTC 日期），后端 `today_date_string()`/`week_day_index()` 也用 UTC。UTC+8 凌晨 0:00–7:59（本地已是新一天，UTC 仍停在前一天）时，前端 UTC 日期与 `lastDate` 相等 → `canSignInToday=false` → 按钮禁用、点击无反应（实际本地已该签到）；若只改前端不改后端，又会因后端仍按 UTC 记昨天，导致同一本地日重复签到。

**修复**：后端引入 `time` crate（`local-offset`），`today_date_string`/`date_string_offset`/`week_day_index` 全部改用本地时区；前端 `canSignInToday` 改用本地日期字符串（`getFullYear/getMonth/getDate` 拼 YYYY-MM-DD），与后端对齐。

## 2026-08-08

### 12. 前台警告第三次文案误导 + 缺少诚实使用呼吁（v4.7.9）

**实测（用户）**：第三次警告的提示文案「再点'知道了'将触发惩罚！」措辞有误导（"再点"暗示还有下一次），而实际逻辑是第 3 次点"知道了"立即惩罚；另外警告弹窗缺少对"不是娱乐"按钮的诚实呼吁——该按钮会触发误判纠正（黑名单关键词移白名单 / 历史记录标记"不是"），影响应用对窗口的判断。

**修复**（`ForegroundWarning.vue`）：
1. 第三次警告文案改为「**本次点击"知道了"将触发惩罚！**」，与"第 3 次点击即惩罚"逻辑一致；
2. 警告内容区新增诚实使用呼吁文案：「请诚实使用专注工具：只有真正回到专注状态时才点击『不是娱乐』。随意虚报会误导检测判断，让应用无法准确守护你的专注。」

### 11. 菜园子界面不实时更新——枯萎/生长/救活需重启才可见（跨窗口数据同步缺失）（v4.7.9）

**实测场景（用户）**：专注模式被中断、作物枯萎后，菜园子窗口仍显示正常作物，界面不更新；重启应用才看到枯萎（用户多次枯萎后才发现）。同源问题还包括：专注中作物生长进度不实时刷新、完成番茄钟救活枯萎作物后界面不变。

**根因**：旧版（Electron）主进程每个 garden 操作完成后向菜园子窗口发 `garden-refresh` IPC 通知（见 `docs/GARDEN_DATA_ARCHITECTURE.md`「IPC 处理器」一节），菜园子窗口收到后重新加载数据渲染。**Tauri 迁移时漏掉了这条跨窗口数据同步**：惩罚/生长/救活都由主窗口触发（前台检测、计时器 tick、专注完成），数据经 Rust 写盘后常驻的菜园子窗口（独立 WebView）毫无感知，只有重新打开窗口（`onMounted` → `load()`）或重启应用才刷新。

**修复**（恢复旧版"操作后通知-菜园子重载"机制，对应 `garden-refresh`）：
1. **Rust 端** `src-tauri/src/commands/garden.rs`：新增 `notify_garden_refresh(&app)`（`app.emit("garden-refresh", ())`），在四个"主窗口/计时器外部触发"的 garden 命令写盘后广播：`garden_punishment`（惩罚枯萎）、`garden_record_focus`（专注完成救活/中断）、`garden_grow`（每分钟生长）、`garden_unlock_easteregg`（彩蛋发奖）。菜园子窗口自身发起的操作（种植/收获/商店/签到等）本地已 `applyResult` 刷新，无需广播。
2. **前端** `src/components/garden/GardenMain.vue`：`onMounted` 注册 `listen("garden-refresh")` → `store.load()` 重新拉取渲染；`onUnmounted` 清理监听。

**验证**：`cargo check` 通过（仅原有 warnings）、`vue-tsc` 零错误、前端 1159 测试全过、`vite build` 成功。

### 10. 传歌百分比越界（200w%/112%）+ reverse 并行反复从 0 重传 + 曲名反向滚动（v4.7.8）

**实测场景（用户）**：① P2P 测试/传歌显示的百分比涨到 200w% 这种巨大数字；② P2P 传歌稳步传到一半突然卡住 → P2P 直连标签消失 → 从 0 开始（无标签）→ 又变 P2P（又从 0）→ 又变服务器中转（又从 0）→ 服务器中转超 100%（112%）→ 突然跳 0% 无标签；③ P2P 直传模式下曲名滚动"反向滚动"。

**① 百分比越界（展示层 + 计数层双修）**
- **展示**：`MusicPlayer.trackDisplay` 的 `pct = received/total*100` 无钳制。跨通道切换/多次重启传输后 `received` 会累计超过 `total`（服务器中转 112% 的直接原因；极端累积时即 200w%）。修复：`Math.max(0, Math.min(100, ...))` 钳制，`total<=0` 显示 0%。
- **计数**：`received` 语义统一为"当前传输会话已保存分片数"并**钳制到 total**——正向 P2P（`setupP2PReceive`）、并行 reverse（`tryReverseReceive`）、服务器中转（`handleSongChunk`）三处 `received` 都改为 `min(received+1, total)`；P2P→服务器回退时 `received/total` 归零（服务器从头重发分片）。

**② reverse 并行传歌反复从 0 重传（多线程没写好的核心根因）**
- **根因**：`tryReverseReceive` 并行 K 条连接，**任一条 `onError` 即 `finish(false)` 整体从 0 重启**。实测场景（汤圆 4.7.6 旧持有端不认 parallel）：下载端 K=2 并行 offer，旧持有端只有 1 个 answerer → 连接 A 被匹配并**传完全部数据**（用户看到"稳步在传"），连接 B 的 offer 无匹配被丢弃 → 10s 建连超时 → `onError` → `finish(false)` → **已传完的数据整体弃掉，从 0 重传** → 又走 K=1 重试 → 失败 → 服务器中转（同样从 0）→ 循环。
- **修复**（`tryReverseReceive` 重写）：
  1. **收齐即完成**：`globalTotal`（文件全局分片总数）确定后，`received >= globalTotal` 即 `finish(true)` 合并——不等全部 K 条连接完成，死连接的迟到 onError 被 `settled` 守卫忽略；
  2. **单条失败不弃整体**：改 `failedCount`，全部 K 条失败（或全部完成+失败但分片未收齐）才回退单连接 reverse → 服务器中转；
  3. **新增协议字段 `meta.globalChunks`**：持有端在每条段的 meta 声明文件全局分片总数（权威值），接收端启动即知真实总数——否则各段 meta 只带段数、取 max 估算，段间 meta 到达时序不同时可能**提前合并出残缺文件**（旧持有端不携带 → 退回 max 估算，单连接场景估算即真实总数，安全）。
- **P2P 重试语义**：正向 P2P 重试仍从 0 重发（P2P 无续传），但并行容错修好后重试不再频繁触发。

**③ 曲名"反向滚动"**
- **根因**：传输状态文本（"⏳ 获取歌曲中… x%（第 N 次续传）"）每收一片就变化 → `trackDisplay` watch → `updateTrackOverflow` 频繁改 `--track-marquee-end`/`isTrackOverflow` → 动画目标/内容抖动、`active` class 反复摘挂导致动画**重启回跳到起点** → 表现为"反向滚动"。
- **修复**：传输状态展示期间**不做 marquee**（`isTransferStatus` 判定，仅真实曲名——稳定文本——启用滚动）；`--track-marquee-end` 照常更新保证恢复曲名后立即可用。

**测试**：前端 +6（music store：并行单条失败不立即回退×2、旧持有端单连接场景收齐即合并且迟到失败不重启、received 钳制；MusicPlayer：百分比越界钳 100%；p2p：buildMeta/parseMeta globalChunks 往返）。1161 全过、vue-tsc 零错误。

### 9. 种子 P2P 下载卡死（0 进展/永久"准备下载"）+ reverse 传歌 2-5% 中断（v4.7.7）

**实测场景**：汤圆(4.7.6 种子) → cici(4.7.5 下载端) 种子更新：显示"正在从汤圆直连下载..."但无进度条、始终"准备下载"，P2P 能打洞却不下数据；同时 reverse 传歌传 2% 或 5% 就断、变服务器中转（正向 10MB/s 丝滑，反向慢/断）。

**根因一：`sendFile` 的 `dc.send` 无 try/catch + 无背压 → 发送端静默死亡（核心根因）**
- DataChannel 发送快于对端消费时 `bufferedAmount` 持续增长，超过实现上限后 `dc.send()` 抛 `OperationError`（Chromium 行为）。异常被顶层 async 吞掉（`void beginSend()` 无 catch）→ 发送端**静默停止**：无 onError、无 cleanup、通道不关 → 对端收不到数据也收不到错误 → 永久等待（种子 0% 卡死 / 传歌 2-5% 中断的同一根因）。
- **修复**：`sendFile` 每片改走 `sendWithBackpressure`——缓冲 >512KB 先等 `bufferedamountlow` 排空再发（防缓冲满抛错）；任何 `dc.send` 异常 → `onError` + `cleanup`（发送端不静默死亡，对端可及时回退）。meta 发送同样加 try/catch。

**根因二：建连成功后无任何超时兜底 → 永久挂起**
- `pc.connectionState === "connected"` 时 `clearTimeout(timeoutTimer)`（建连超时），但之后**没有任何超时机制**——数据因任何原因不到/中断就永久挂起，UI 卡"准备下载"无进度。
- **修复**：新增"无进展超时"（`progressTimer`，默认 30s，调用方可传 `progressTimeoutMs` 缩短）：channel open 即启动，每收/发一片重置；超时无进展 → `onError` + `cleanup`，由调用方回退（种子 → reverse → 服务器/GitHub）。音乐传歌传 15s（能通但慢速不误杀，死链尽快重试）。

**根因三：种子下载 offer 竞态 → 正常方向 offer 被丢弃**
- `trySeedDownload` 里 `await seedFetch(...)` 之后才 `p2pReceive(...)`：种子端收到请求后读片+发 offer 可能比本机下一行执行 p2pReceive 还快 → offer 早到被 `handlePeerSignal` 以"无挂起接收"丢弃，正常方向白费。
- **修复**：先挂 `p2pReceive` 再 `seedFetch`（offer 未达仍由 10s 等待超时兜底）。

**根因四：3s 传歌看门狗误杀"能通但慢"的反向传输**
- `ensureTransferWatch` 3s 无进展即断点续传；续传 `from_chunk>0` 时 DJ 侧 `tryP2PTransfer` 直接跳过 P2P 走服务器中转 → 反向每片间隔稍长（>3s）就被掐断转服务器。
- **修复**：P2P 直连期间（`channel==="p2p"`）看门狗不介入，死链改由 p2p 层 15s 无进展超时判定，走重试/反向/服务器完整链。

**根因五：reverse 传歌一次中断立即回退服务器，无重试**
- `tryReverseReceive` 的 onError 直接 `channel="server"`，P2P 不稳定时不给机会（与正常方向 P2P_RETRY_LIMIT=3 不一致）。
- **修复**：reverse 同样重试上限 3 次（`p2pReverseRetryCount`），曾成功建连但中断 → 重新通知 DJ 反打，上限内不回退服务器中转。

**影响范围**：`src/p2p.ts`、`src/stores/music.ts`、`src/components/SettingsPanel.vue`

**新增：P2P 测试工具升级为"3 种打洞方式 × 双向测速 = 6 项"（v4.7.7）**
- 一次点击跑 6 项测试：A 打洞（本机 offerer）、B 打洞（对端 offerer）、AB 互相打洞（两端同时各打一条连接），每种打洞方式建立的管道再分别测上行（A→B）与下行（B→A）。
- p2p.ts 新增：
  - `tag` 连接标签：同一对端并发多条连接（AB 互相打洞 = A offerer + B offerer 两条同时），信令 payload 带 tag，路由键 `peerId:tag`（缺省空 = 单连接，向后完全兼容）。
  - `mode: "duplex-test"` 双向测速：同一连接上 offerer 先推一程 → `duplex_switch` → 对端推一程 → `duplex_done`；回调 `onDirection`（self/peer）+ `onDuplexComplete`。
- 新信令 `p2p:bidir_test_request`（Rust 命令 + ws_server.py 转发）：目标端收到后同时挂 answerer(tag1) + 发起 offerer(tag2)。
- 面板 UI：3×2 结果矩阵 + 结论（三种打洞方式双向总吞吐对比，标记洞质量最高者，验证"双方同时狂暴发包"是否更稳定）。

**新增：reverse 传歌多连接并行传输（v4.7.7，绕开单连接 SCTP 流控窗口）**
- 背景：同一对机器正向 10MB/s、反向巨慢——物理路径非瓶颈，瓶颈是 Chromium SCTP 对单条连接的流控窗口（固定小窗口 + 对端延迟 SACK ~200ms）。
- 方案：文件按分片均分 K 段（默认 2，上限 4），reverse 时下载端建 K 条并行连接（tag p0..pK-1），持有端按段在各自连接上发数据——每条连接独立 SCTP 流控窗口，总吞吐 ≈ K × 单条。
- p2p.ts：meta 新增 `baseChunk`（本连接全局起始分片序号，缺省 0=单连接整文件，向后兼容）；`onChunk` 第 4 参透传 baseChunk；接收端按全局 index 落盘（part 文件按全局 index 写，天然支持交错到达，无需 Rust 改读写）。
- 协商：reverse 请求带 `parallel`（Rust `p2p_reverse_transfer_request` + ws_server.py 转发）；旧持有端忽略该字段 → 下载端并行连接超时后自动回退单连接 reverse，单连接也失败才回退服务器中转（两级降级）。
- 影响范围：`src/p2p.ts`、`src/stores/music.ts`、`src/api/musicSync.ts`、`src-tauri/src/commands/p2p.rs`、`server-planning/ws_server.py`

**测试：** 前端 58 文件 1157 用例通过（新增：dc.send 抛错 → onError+清理不静默死亡、建连成功无数据 30s 超时 onError、缓冲超阈值等 bufferedamountlow 背压不中断、同 peer 多 tag offer 路由、duplex offerer/answerer 双向切换、meta baseChunk 往返、并行分段 onChunk 携带 baseChunk、reverse 并行失败回退单连接再回退服务器、reverse 并行收齐合并）；vue-tsc 通过；Rust 全量通过。

---

## 2026-08-08

### 8. P2P reverse 反向打洞 + 下载后播放出现 1s+ 预期外延迟（v4.7.6）

**问题一：P2P reverse 反向打洞不稳定 / 无法反向传播**
- **描述**：正常方向（持有端作 offerer）打洞失败时，reverse 反向打洞不稳定，且用户质疑"洞打起来了谁往谁传应该无所谓的吧"。
- **根因（判断错误已纠正）**：WebRTC DataChannel 建立后是**全双工**的，谁持有数据谁 `send()`，与谁创建连接无关。但代码把"发送逻辑"绑死在了 `isOfferer`（`wireChannel` 里 `if (isOfferer) void beginSend()`）——reverse 时持有端作 answerer，channel 收到后**不会发数据**，传输卡死。
- **解决**：
  - `P2PStartOptions` 新增 `sender?: "offerer" | "answerer"`，解耦"协商发起方"与"数据发送方"：`isSender = sender==="offerer" ? isOfferer : !isOfferer`，`wireChannel` 的 onopen/onmessage/onclose/onerror 全部按 isSender 判定。
  - reverse 传输：下载端作 `role:"offerer" + sender:"answerer"`（只打洞收数据），持有端作 `role:"answerer" + sender:"answerer"`（在收到的 channel 上发数据）。
  - `onComplete` 改按 isSender 判定延迟清理：reverse 时接收端（offerer）延迟 500ms 清理，防掐断 answerer 侧发送端收 ack。
  - 新增信令 `p2p:reverse_transfer_request`（Rust 命令 + ws_server.py 转发）：音乐传歌传 songId（`setupReverseServe`），安装包分享传 version（`serveReverseInstaller`）；下载端 `tryReverseReceive` 正常方向失败后反打一次（`p2pReverseTried` 防重复）。
  - 更新下载 reverse 兜底：`trySeedDownload` 正常方向失败 → 通知种子端挂 answerer+sender → 本机 offerer 反打，仅一次，失败才回退服务器/GitHub（`settled` 防迟到 onError 打断）。
  - P2P 曾建连成功但中断 → 重试上限 3 次（`P2P_RETRY_LIMIT`）而非立即回退服务器中转。
- **影响范围**：`src/p2p.ts`、`src/stores/music.ts`、`src/components/SettingsPanel.vue`、`src/seed.ts`、`src/api/musicSync.ts`、`src-tauri/src/commands/p2p.rs`、`src-tauri/src/lib.rs`、`server-planning/ws_server.py`

**问题二：下载后播放延迟比直接播放大得多（1s+，预期外）**
- **描述**：不需要下载时同步延迟可接受；一旦走下载路径，播放延迟明显变大（可能 1s 甚至以上）。要求"就算下载一年半，也不应该影响播放时的同步"——预期内 = seek 延迟，预期外 = 下载路径多出的延迟。
- **根因**：`finalizeTransfer` 合并完成后**串行等待一次 `music:request_state` 网络往返**（听众→服务器→DJ→服务器→听众，4 段网络链路 + DJ 处理）才由 `applySyncState` 切歌；随后又有 800ms 固定等待才 seek。下载路径 = 网络往返 + 播放器加载 + 800ms ≈ 1s+。
- **解决**（合并后立即起播 + 并行精调）：
  - 缺歌分支新增 `pendingSyncRaw`（暂存最近一次 DJ 广播的 position_ms / dj_server_time / ts / playing 原始数据）。
  - 合并完成时用 `pendingSyncRaw` 按服务器时钟重算 DJ 当前进度（`position_ms + (serverNow - dj_server_time)`），**立即** `playSongAt(songId, targetSec)` 起播——Rust 新增 `music_play_song_at` 命令，`play_song` 的 skip_duration 直接从目标位置起播，无"从头播再 seek"的爆音。
  - 并行 `musicSyncRequestState()` 精调：sync_state 到达后同歌分支 `seekIfFar`（带 2s 容忍度，位置相近不跳，无感）。
  - 播放同步只取决于 seek 延迟，与下载时长完全无关；DJ 暂停中则起播后立即暂停（尊重 DJ 状态）。
- **影响范围**：`src-tauri/src/commands/music.rs`、`src-tauri/src/lib.rs`、`src/api/music.ts`、`src/stores/music.ts`

**测试：** Rust 276 passed；前端 58 文件 1149 用例通过（新增：reverse answerer+sender 发数据、offerer+sender:answerer 只收不发、reverse 失败回退、reverse 成功直接合并、下载完成即播 playSongAt 重算位置）。

---

## 2026-08-02

### 7. 同步听歌：下载完成后跳回 2s/3s 从头播放（P2P 下载后偶发，v4.5.10 起）（v4.5.13）

**问题描述：**
- DJ 有歌在播（如 22s），A 用户没歌正在 P2P 下载；下载完成瞬间 A 正确跳到 DJ 进度（22s），但一小段时间后（约 200ms）A 又跳回 2s/3s"继续播放"

**根因（两层，缺一不可）：**
1. **播放器侧（Rust 误判"播完"自动切歌）**：`handleTransferDone` 下载完成立即 `playSong`（从头播）+ 800ms 后 `seek(22)` 校准 + 请求 DJ 状态后 `seekIfFar(22)` 再校准——播放器被多次驱动。而 Rust `AudioPlayer::seek` 的 `sink.try_seek` 对 `SkipDuration<Amplify<Decoder>>` 不支持 → fallback `play_song(name, 22)` 用 `skip_duration(22s)` **惰性**跳过（sink 拉取时逐帧解码丢弃前 22 秒样本）。**跳过期间 `sink.empty()` 为 true**，200ms 进度任务的 `is_song_ended()`（原实现就是 `sink.empty()`）误判"歌曲播完" → 自动 `play_song(next, 0)` 切到歌单下一首从头播 → 前端收到 track-change → 进度从 0 走到 2s/3s。
   - **为什么"一定是 P2P 下载后"**：本地已有歌切歌时 seek 校准目标 ≈ 0-3s（skip 快，<200ms 不触发误判）；P2P 下载完成后校准目标是 DJ 当前进度（如 22s，skip 解码丢弃需 >200ms）→ 恰好落入误判窗口。且下载完成有两条校准路径几乎同时触发，连续两次 seek(22) 放大概率。
2. **前端侧（动作堆积/多次驱动）**：下载完成的校准（800ms 定时 seek）+ DJ 回发 sync_state 的 seekIfFar + DJ 广播并发，无串行锁，多次 seek/playSong 交错驱动播放器。

**解决方案：**
1. **Rust `is_song_ended` 加位置保护**：`sink.empty()` 且播放位置已接近歌曲末尾（`>= duration - 2s`）才判定播完；`duration==0` 保持旧行为。skip_duration 惰性跳过窗口（位置=position_offset << duration）不再误判自动切歌。
2. **下载与播放分离（前端 `handleTransferDone`）**：合并完成后**不立即 playSong**，播放器保持暂停"无感"；请求 DJ 实时状态，等 sync_state 回发后由 applySyncState **一次性**切歌 + 校准（3s 兜底定时器：服务器不回时本地播放 + 校准）。
3. **DJ 操作串行队列（前端 `runDjOp`，用户要求的"原子锁"）**：所有播放器副作用（切歌 playSong / 播放暂停 togglePlay / 进度校准 seek）统一入队串行执行——带时间戳（ts <= 已处理最新 → 丢弃）；一次只做一个操作（锁）；执行中到达的新操作堆积为"最新操作"（ts 最大者，中间舍去）；执行完记录已完成时间戳，队列中更新操作继续执行，否则整队丢弃。seekIfFar 用 ts=-1（只串行不参与新旧判定，避免本地时间与服务器时间戳偏差误丢 DJ 广播）。

**影响范围：**
- `src-tauri/src/modules/audio_player.rs`、`src/stores/music.ts`、`src/stores/__tests__/music.test.ts`

**测试：** Rust 新增 `test_is_song_ended_without_sink_returns_false`（190 passed）；前端新增 4 用例（下载与播放分离 ×2、队列最新优先 + 中间舍去、迟到旧广播过滤），全量 52 文件 962 用例通过。

---
### 6. 音量记忆 UI 不一致：退出记忆的音量不显示在 UI（v4.5.12）

**问题描述：**
- 上次退出时的音量会被记忆（Rust 端播放器 `volume` 持久化生效），但重启后 UI 音量条仍显示满格
- 根因：前端 `volume` 是本地持久化值，与实际播放音量脱钩——status 事件从未携带音量字段，前端无法感知真实音量

**解决方案：**
- Rust `PlayerSnapshot` 新增 `volume: f32`（实际播放音量），随 `music_status` 下发
- 前端 `handleStatus` 收到 `payload.volume` 即同步音量（status 作为音量真相源）

**影响范围：**
- `src-tauri/src/modules/audio_player.rs`、`src-tauri/src/commands/music.rs`、`src/api/music.ts`、`src/stores/music.ts`

---
### 5. 进度条超出最大值（4.5.10 起偶发，新歌 P2P 下载后多见）（v4.5.12）

**问题描述：**
- 进度条当前时间超过歌曲时长（>100%），怀疑新歌加载与 DJ 广播时序错位 + 多条 DJ 信息同时进入（DJ 操作过快或 P2P 下载期间旧信息堆积）

**解决方案（多防线钳制，DJ 信息跳转"原子锁"替代方案）：**
- `seekIfFar`：目标超当前歌曲时长 → 忽略不跳转（旧 DJ 信息不干扰新歌）
- `seek`：目标钳制 `[0, duration]`（前端 + Rust 双侧）
- `handleProgress`：`currentTime > duration` 钳制回 duration；`progress` getter 钳制 100% 兜底
- `music_seek` 命令 emit 的 `current` 改用 `player.get_position()` 真实位置（seek 目标钳制后回传传入参数会得越界值）

**影响范围：**
- `src/stores/music.ts`、`src-tauri/src/modules/audio_player.rs`、`src-tauri/src/commands/music.rs`

---
### 4. 自动更新 404：latest.json 的 url 指向旧版本安装包（v4.5.11）

**问题描述：**
- 用户检查更新报 `Download request failed with status:404 Not Found`
- 根因链：本地固定 `CARGO_TARGET_DIR` 共享目录里残留 v4.5.10 安装包 → upload-artifact 的 `*.exe` 通配符把 4.5.10/4.5.11 两个版本一起传进 artifact → Release job 里 `ls installer/*.exe | head -1` 按字典序取到 **4.5.10**（4.5.10 < 4.5.11）→ latest.json 的 `url`/`signature` 指向 4.5.10 → 清理多余 asset 后该 url 404

**解决方案：**
1. 手工修复 v4.5.11 release 的 latest.json（url/signature 改回 4.5.11）
2. ci.yml 根治：
   - Generate latest.json 改为按版本号精确匹配 `installer/PomoSolo_${VERSION}_x64-setup.exe`，禁止 `ls|head -1`，并校验文件存在
   - Clean NSIS bundle dir 步骤**不要显式指定 `shell: powershell`**——conda 注入 $PROFILE 的初始化失败会导致步骤假失败（exit 1，虽实际清空了目录）；用默认 shell 正常
   - 构建前清空 NSIS bundle 目录，杜绝旧版本残留
3. **手工上传 latest.json 必须用无 BOM 的 UTF-8**（`[System.Text.UTF8Encoding]::new($false)`）：PowerShell 默认 `[Text.Encoding]::UTF8` 写 BOM，tauri 的 serde_json 解析带 BOM 的 JSON 报 `error decoding response body`（v4.5.11 手工修复时踩过，线上已重传无 BOM 版）；CI 的 bash 写法无此问题

**影响范围：**
- `.github/workflows/ci.yml`

---
### 3. 🎲 随机按钮 hover 旋转导致左右横向滚动条（v4.5.11）

**问题描述：**
- 房间名输入框旁的 🎲 按钮 hover 时 `transform: rotate(15deg) scale(1.05)`，旋转/缩放使按钮视觉外接矩形横向变宽，超出可滚动容器边界 → 出现左右横向拖动条

**解决方案：**
- 弃用旋转/缩放，hover 改为 `translateY(-2px)` + 外发光阴影（`box-shadow`），active 改为 `scale(0.92)` 缩小，均不产生横向溢出，保留"会动"的手感

**影响范围：**
- `src/components/StudyRoom.vue`

---
### 1. 本地明确已有的歌，第一次同步听歌也先触发下载（v4.5.10）

**问题描述：**
- 应用重启后第一次开始同步听歌，DJ 播的第一首歌**本地明明有**，却先触发 P2P 下载，下载到一半"发现"有这首歌，放弃下载开始播放

**原因分析：**
- 歌单是懒加载的（只有点开播放列表面板才 `requestPlaylist`），进自习室开启同步时 `playlist` 仍是空数组、`localHasSongs` 为空
- 同步广播先于歌单到达 → 空 playlist 被误判"缺歌" → 触发 P2P 下载；下载中歌单加载补齐后，下一轮广播改走 `playSong` 放弃下载

**解决方案：**
1. `MusicPlayer.vue onMounted` 启动即 `requestPlaylist()` 预加载歌单；`setSyncEnabled(true)` 开启同步时也预加载
2. 新增 `playlistLoaded` 标志：`applyMusicState` / `applySyncState` 缺歌分支在歌单未加载时直接 `return`，空数组不判定缺歌
3. `handlePlaylist` 首次加载完成且同步已开启、非 DJ → 主动 `musicSyncRequestState()` 重取 DJ 最新状态对齐

**影响范围：**
- `src/stores/music.ts`、`src/components/MusicPlayer.vue`

### 2. 切歌打断下载不及时，被同步端切歌时间与 DJ 有时差（v4.5.10）

**问题描述：**
- DJ 切歌后，旧歌的迟到传输事件（`transfer_done` / `transfer_failed`）污染听众端新状态：旧歌 `transfer_done` 会 finalize 并**播放旧歌**（听众被拽回旧歌）；旧歌 `transfer_failed` 会复位正在进行的**新歌**传输并误报"无这首歌"

**原因分析：**
- `handleTransferDone` 不校验当前传输目标歌就 finalize + playSong；`handleTransferFailed` 无条件复位传输状态 + 设 `missingSongName`

**解决方案：**
- `handleTransferDone`：`songTransfer.songName !== songId` → 忽略
- `handleTransferFailed`：正在传别的歌 → 忽略；`missingSongName` 仅当失败歌曲是当前曲目时设置
- `handleTrackChange` 广播延迟 250ms → 100ms，听众更快收到切歌、更快打断下载

**影响范围：**
- `src/stores/music.ts`

---

## 2026-04-10

### 1. 父进程崩溃后子进程残留

**问题描述：**
- 当番茄钟主进程被强制关闭时，music.exe 和 foreground_inspection.exe 会残留
- 残留进程占用资源，需要手动清理

**原因分析：**
- Python子进程的 stdin_reader 线程检测到stdin断开后无法通知主线程退出
- 主线程在播放/检测循环中阻塞，无法及时响应退出信号

**解决方案：**
1. 前台检测：用 requests 替换 openai 包，减少打包体积（从1GB+降至~12MB）
2. stdin_reader：捕获stdin断开（EOF），线程自然结束
3. 主线程：定期检查 stdin_thread.is_alive()，线程死亡则退出
4. music播放器：在播放循环和暂停等待循环中都检查线程存活状态

**影响范围：**
- `foreground_inspection/foreground_inspection.py`
- `music-player/music.py`

---

## 2026-04-04

### 1. 前台检测警告弹窗无法正确置顶

**问题描述：**
- 第一次触发娱乐前台检测时，警告弹窗不能正确抢占到最顶层
- 用户可能看不到警告，导致惩罚机制失效

**原因分析：**
- Windows窗口管理器在首次执行 `setAlwaysOnTop` 和 `bringToFront` 时需要预热
- 第一次调用可能存在时序问题，窗口还未完全渲染就执行了置顶操作

**解决方案：**
- 在 `foregroundDetection.js` 中添加 `warmUpBringToFront()` 预热函数
- 应用启动时快速执行一次显示/隐藏 + 置顶/取消置顶流程
- 确保后续的真实置顶操作能正常工作

**影响范围：**
- `src/scripts/modules/foregroundDetection.js:155-169`

---

### 2. 计时器后台运行时时间不准确

**问题描述：**
- 当应用最小化或切换到后台时，计时器会出现时间偏差
- Electron的后台节流机制导致 `setInterval` 执行频率降低

**原因分析：**
- Chromium浏览器会对后台标签页进行节流优化
- `setInterval` 在后台可能被延迟执行，导致累积误差

**解决方案：**
- 使用时间戳计算真实流逝时间，而非依赖 `setInterval` 的执行次数
- 在 `timer.js` 中引入 `timerStartTime` 和 `pausedElapsedTime`
- 每次tick通过 `Date.now() - timerStartTime` 计算真实经过的秒数

**影响范围：**
- `src/scripts/modules/timer.js:74-77, 208-210, 226-269`

---

### 3. 音乐播放器播放无响应时缺少错误提示

**问题描述：**
- Python子进程可能因为音频设备问题而卡死
- 用户点击播放后没有任何反馈，不知道是否成功

**原因分析：**
- 缺少对Python端响应的超时检测机制
- 用户无法区分"正在加载"和"完全失败"

**解决方案：**
- 在 `musicPlayer.js` 中添加 `startPlayTimeout()` 超时检测
- 如果3秒内未收到Python响应，自动显示错误提示
- 收到Python响应后立即清除超时计时器

**影响范围：**
- `src/scripts/modules/musicPlayer.js:40-41, 75-110, 1004-1009`

---

### 4. 菜园子数据在不同窗口间不同步

**问题描述：**
- 主窗口和菜园子窗口同时打开时，数据可能不一致
- 在一个窗口的操作不会立即反映到另一个窗口

**原因分析：**
- 两个窗口各自维护一份数据缓存
- 缺少跨窗口的数据同步机制

**解决方案：**
- 在关键操作前强制从文件重新读取最新数据
- `garden.js` 的 `loadGardenData(true)` 支持强制刷新
- `handleResetPunishment()` 中自动调用强制刷新

**影响范围：**
- `src/scripts/modules/garden.js:157-178, 620-622`

---

### 5. 计划模式切换时状态丢失

**问题描述：**
- 从单次模式切换到计划模式再切回来，之前的时间和状态会重置
- 用户体验不流畅

**原因分析：**
- 模式切换时没有保存和恢复状态
- 每个模式的状态是独立的，缺少状态管理机制

**解决方案：**
- 在 `timer.js` 中实现 `modeStates` 对象保存各模式状态
- 添加 `saveState()` 和 `restoreState()` 方法
- 切换模式时自动保存当前状态并恢复目标模式状态

**影响范围：**
- `src/scripts/modules/timer.js:82-115, 557-594`

---

### 6. 音量调节快捷键与滑块冲突

**问题描述：**
- 使用键盘方向键调节音量时，音量滑块也会响应
- 造成意外的UI行为

**原因分析：**
- HTML range input 默认会响应键盘事件
- 与Python端的快捷键控制产生冲突

**解决方案：**
- 在 `musicPlayer.js` 中禁用音量滑块的键盘事件
- 只保留鼠标拖动和滚轮操作
- Python端快捷键继续正常工作

**影响范围：**
- `src/scripts/modules/musicPlayer.js:1071-1075`

---

### 7. AI计划生成中途关闭弹窗导致状态混乱

**问题描述：**
- AI正在生成计划时关闭弹窗，再次打开时仍显示加载状态
- 之前的请求完成后会覆盖新的请求结果

**原因分析：**
- 异步请求没有唯一标识，无法区分新旧请求
- 关闭弹窗时没有清理进行中的请求

**解决方案：**
- 引入 `currentRequestId` 递增ID机制
- 每次新请求时递增ID，只有当前ID匹配的响应才处理
- 关闭弹窗时清空所有内容和状态

**影响范围：**
- `src/scripts/modules/aiHelper.js:10-11, 47-49, 153-162, 170-181`

---

### 8. 删除预设按钮在只剩一个时仍可点击

**问题描述：**
- 当预设列表只剩一个项目时，删除按钮仍然可用
- 删除后列表为空，导致界面异常

**原因分析：**
- 缺少对列表长度的判断
- 没有设置最小数量限制

**解决方案：**
- 在 `planMode.js` 的 `render()` 中检查 `planList.length === 1`
- 只剩一个项目时隐藏删除按钮
- 保证列表至少有一个项目

**影响范围：**
- `src/scripts/modules/planMode.js:24, 59-60, 82-89`

---

## 历史版本

更多早期版本的Bug修复记录请参考Git提交历史。
