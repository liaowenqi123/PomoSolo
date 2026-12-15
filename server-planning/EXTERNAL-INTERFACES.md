# PomoSolo 外部接口总览

> **定位**：本文档是客户端**所有与外部服务器通信的接口清单**（唯一权威索引）。
> 覆盖：REST API、WebSocket 消息、P2P 信令、P2P 传歌、P2P 测试工具、安装包 P2P 种子、自动更新源。
> **纯本地的 Tauri 命令（invoke）不算外部接口**，仅在本文档"客户端命令映射"一节做索引对照。
>
> 详细实现与迭代记录见 `API-implementation.md`；REST 速查见 `API-quickref.md`。

---

## 1. 服务器地址与端口

```
Base URL (REST): https://api.pomogrow.top/api/v1
WebSocket:       wss://api.pomogrow.top/ws?token=<access_token>
更新静态托管:    https://api.pomogrow.top/updates/*      # latest.json + 安装包（.exe/.sig）
公告:            https://api.pomogrow.top/updates/notice.json
对外端口:        443 (HTTPS；Let's Encrypt **泛域名**证书 `*.pomogrow.top` + `pomogrow.top`)
```

> v4.7.11 起统一走域名 `https://api.pomogrow.top`（旧 IP `http://115.159.49.112` 仅作迁移期兼容）。
> WS 由客户端按 SERVER_URL 前缀自动生成 `ws://` / `wss://`（见 `src-tauri/src/modules/ws.rs`）。
>
> ⚠️ **`*.pomogrow.top` 是泛解析 + 泛域名证书** → 新增子域名**不需要动 DNS、也不需要单独签证书**。
> 子域名全部由服务器 `routes.py` + `subdomain_routes` 表按 `Host` 头分发，在 `admin.pomogrow.top` 里管理。

- **认证方式**：`Authorization: Bearer <access_token>`（REST）；WS 走 URL query `token`。
- **Token 有效期**：Access 15 分钟，Refresh 30 天（滚动刷新）。

---

## 2. REST API 清单

| 方法 | 路径 | 认证 | 说明 |
|------|------|------|------|
| POST | `/api/v1/auth/register` | 否 | 注册（**username** 必填 + password，email 可选）→ user + tokens |
| POST | `/api/v1/auth/login` | 否 | 登录（同时接受 username 或 email）→ user + tokens |
| POST | `/api/v1/auth/refresh` | 否 | 刷新 token（滚动刷新） |
| POST | `/api/v1/auth/logout` | 是 | 登出（失效 refresh token） |
| GET | `/api/v1/auth/session` | 是 | 当前会话信息 |
| POST | `/api/v1/feedback` | 是 | 提交反馈 `{ content }`（≤500 字） |
| GET | `/api/v1/feedback` | 是 | 我的反馈列表 |
| DELETE | `/api/v1/feedback/:id` | 是 | 删除我的反馈（403 非本人 / 404 不存在） |
| GET | `/api/v1/config/mode` | 否 | 返回 `{ "mode": "cloud" \| "local" }` |
| GET | `/api/v1/config/deepseek-key` | 是(admin) | 获取 DeepSeek API Key（非 admin 403） |
| PUT | `/api/v1/config/deepseek-key` | 是(admin) | 更新 DeepSeek API Key `{ api_key }` |
| GET | `/api/health` | 否 | `{ status, version, uptime }`（**不在 `/api/v1` 下**；`/api/v1/health` 返回 404） |
| GET | `/api/status` | 否 | 服务器详细信息（服务名/版本/python/平台/ws_port） |
| GET | `/api/v1/settings` | 是 | 拉取云端设置 `{ settings, updated_at }` |
| PUT | `/api/v1/settings` | 是 | 上传设置 `{ settings }` |
| POST | `/api/v1/pomodoro/records/batch` | 是 | 批量上传番茄钟记录 `{ records: [...] }` → `{ synced }` |
| GET | `/api/v1/rooms` | 是 | 公开房间列表（仅含在线成员>0 的房间） |
| GET | `/api/v1/rooms/:id` | 是 | 房间详情（含 `has_password`） |
| PUT | `/api/v1/rooms/:id` | 是(房主) | 改房间（is_public/password/name/description；设密码→自动私密，设公开→清密码） |
| DELETE | `/api/v1/rooms/:id` | 是(房主) | 删房间（服务器同步清内存房 + 广播 `room:closed`） |
| GET | `/api/v1/rooms/:id/leaderboard?period=today\|week` | 是 | 房间排行榜 |

> 完整请求/响应示例见 `API-implementation.md` §REST API 接口清单。

---

## 3. WebSocket 基础

```
连接: ws://<服务器>/ws?token=<access_token>
验证失败: { "type": "error", "error": "认证失败" } 后关闭
```

**请求-响应模式**：客户端消息**可选携带 `id`** 字段——
- 携带 `id` → 服务端处理后回传同名 `id` 的响应（请求-响应类：`room:create` / `room:join` / `p2p:online` / `p2p:seed_list`）
- 不携带 `id` → 纯广播（fire-and-forget）
- 错误统一回 `{ "type": "error", "error": "...", "id": ... }`

**心跳**：客户端每 10s 发 `{ "type": "ping" }` → 服务器回 `{ "type": "pong", "server_time": ... }`；30s 无 ping 标记 offline。

**连接生命周期与限制（2026-12 P0）**：

- **单连接策略**：同一账号新建 WS 会踢掉旧连接（旧连接 close `4001`「logged in elsewhere」），旧连接从旧房移除；旧连接迟到的消息直接丢弃。客户端应避免并发重复建连（`ws.rs` 已做 single-flight）。
- **帧上限**：单条 WS 负载上限 **1MB**，超限服务器发 close `1009` 并断开；认证失败 close `1008`。客户端 `ws::request` 把服务端 `type:error` 与断开注入的错误统一转为 `Err`，不再当成功响应。
- **日志脱敏**：`server.py::log_message` 只记录请求路径、丢弃 query；`?token=` 不再写入日志（历史日志中已落盘的 token 不会自动清除，JWT access token 仅 15 分钟有效）。`p2p:online` 的 stderr 只打印数量，不打印用户名。
- **错误语义**：被拒的 fire-and-forget 消息静默忽略；请求-响应类（`room:create`/`room:join`/`p2p:online`/`p2p:seed_list`）失败回 `{ "type": "error", "error": "...", "id": ... }`，例如满员 `room:join` 返回「房间人数已满」。

---

## 4. WS 消息总表（全部 type）

### 4.1 客户端 → 服务端

| type | 模块 | 说明 | 关键参数 |
|------|------|------|----------|
| `room:create` | 自习室 | 创建房间（请求-响应） | name, max_members, password, description |
| `room:join` | 自习室 | 加入房间（请求-响应） | room_id, password |
| `room:leave` | 自习室 | 离开房间 | room_id |
| `presence:update` | 自习室 | 状态上报 | status: idle/focusing/short_break/long_break, room_id |
| `room:chat` | 自习室 | 聊天 | message |
| `room:pomo_done` | 自习室 | 番茄完成 | room_id, mode |
| `music:play` | 同步听歌 | 播放（旧协议，兼容保留） | song_id, position_ms |
| `music:pause` | 同步听歌 | 暂停（旧协议，兼容保留） | position_ms |
| `music:seek` | 同步听歌 | 跳转（旧协议，兼容保留） | position_ms |
| `music:next` | 同步听歌 | 切歌（旧协议，兼容保留） | song_id |
| `music:volume` | 同步听歌 | 音量 | volume: 0-1 |
| `music:add_song` | 同步听歌 | 加歌 | song_name, song_url |
| `music:request_dj` | 同步听歌 | 申请当 DJ | - |
| `music:sync_state` | 同步听歌 | **DJ 全量状态快照（现行主协议）** | song_id, playing, position_ms, volume, transfer_mode, **next_song_id**（v4.8.0 可选） |
| `music:sync_config` | 同步听歌 | 切传歌方案 | transfer_mode: immediate / wait_all |

> **`music:sync_state` 的 `next_song_id`（v4.8.0 新增，可选）**
>
> DJ 广播时附带"下一首"的歌名，供听众**提前预取**（切歌瞬间可播，不再"获取歌曲中 x%"）。
> - **服务器无需任何改动**：`handle_music_sync_state` 是 `data = dict(msg)` 原样广播，
>   该字段自动透传（已用虚拟客户端打真服务器实测确认）；
> - **老客户端（v4.7.12 及更早）安全**：其 `applySyncState` 只按名字取字段、不做整体校验，
>   未知字段被静默忽略（已用**真实 v4.7.12 客户端**在环实测确认）；
> - **新客户端遇到老 DJ**（不带该字段）：不预取、不猜，功能自动降级为原行为；
> - 值由客户端纯函数 `music_peek_next` 提供（**不推进播放历史**；随机模式靠"预摇"保证与实际一致）。
| `music:request_state` | 同步听歌 | 请求补发状态快照 | - |
| `music:request_song` | P2P 传歌 | 听众请求拉缺失歌曲 | song_id, from_chunk, p2p:true |
| `music:offer_song` | P2P 传歌 | 持有者回传分片（服务器中转） | song_id, chunk_index, total_chunks, chunk_size, data_base64 |
| `music:transfer_done` | P2P 传歌 | 传输完成 | song_id |
| `music:transfer_failed` | P2P 传歌 | 传输失败 | song_id |
| `peer:offer` | P2P 信令 | WebRTC offer 转发 | sdp, tag |
| `peer:answer` | P2P 信令 | WebRTC answer 转发 | sdp, tag |
| `peer:ice` | P2P 信令 | ICE 候选转发 | candidate, tag |
| `peer:bye` | P2P 信令 | 断开通知 | - |
| `p2p:online` | P2P 测试 | 在线用户列表（请求-响应） | - |
| `p2p:test_request` | P2P 测试 | 发起测速（定向转发） | to_user_id |
| `p2p:test_result` | P2P 测试 | 回传测速结果（定向转发） | to_user_id, ok, ms, speed_bps, bytes, error |
| `p2p:reverse_test_request` | P2P 测试 | 反向测速（定向转发） | to_user_id |
| `p2p:bidir_test_request` | P2P 测试 | 双向测速（定向转发） | to_user_id |
| `p2p:seed_register` | 安装包种子 | 种子注册（重复注册覆盖） | version, file, size |
| `p2p:seed_heartbeat` | 安装包种子 | 心跳保活（每 30s） | - |
| `p2p:seed_unregister` | 安装包种子 | 主动注销 | - |
| `p2p:seed_list` | 安装包种子 | 查在线种子（请求-响应） | version |
| `p2p:seed_fetch` | 安装包种子 | 请服务器通知种子端发起传输 | to_user_id, version |
| `p2p:reverse_transfer_request` | 反向打洞 | 通知对端挂起 reverse 传输 | to_user_id, song_id?, version?, parallel? |
| `ping` | 基础 | 心跳 | - |

### 4.2 服务端 → 客户端

| type | 模块 | 说明 |
|------|------|------|
| `room:created` | 自习室 | 创建成功 `{ room: {...} }` |
| `room:joined` | 自习室 | 加入成功（请求-响应） |
| `room:members` | 自习室 | 成员列表（join 时快照 + 服务器每 30s 校准）：当前仅 `{ userId, username, online }`；`status`/`todayMinutes` 为可选字段，客户端暂用 `room:member_status` 与今日排行榜补齐，建议服务端补进快照 |
| `room:member_joined` / `room:member_left` / `room:member_status` | 自习室 | 成员变动 |
| `room:closed` | 自习室 | 房间被删（`{ room_id }`，定向发给每个在线成员；收到后停止心跳/重连、清房回主视图并提示） |
| `room:chat` | 自习室 | 聊天广播 |
| `room:pomo_done` | 自习室 | 番茄完成广播 |
| `music:state` | 同步听歌 | 播放状态同步（旧协议：action + position_ms + timestamp_server） |
| `music:sync_state` | 同步听歌 | **全量状态同步（新）**：DJ 消息原样广播 + timestamp_server |
| `music:dj_changed` | 同步听歌 | DJ 切换 |
| `music:playlist_updated` | 同步听歌 | 歌单更新 |
| `music:volume` | 同步听歌 | 音量同步 |
| `music:sync_config` | 同步听歌 | 传歌方案广播 |
| `music:state_request` | 同步听歌 | 服务器转达：请 DJ 广播一次实时 sync_state |
| `music:song_requested` | P2P 传歌 | 要求持有者传歌 `{ song_id, requester_user_id, p2p? }` |
| `music:song_chunk` | P2P 传歌 | 转发歌曲分片（服务器中转） |
| `music:transfer_done` / `music:transfer_failed` | P2P 传歌 | 传输结果通知 |
| `music:song_waiting` | P2P 传歌 | 有听众缺歌，DJ 暂停等待（wait_all 模式） |
| `music:songs_ready` | P2P 传歌 | 全员就绪，DJ 从头播放（wait_all 模式） |
| `peer:offer` / `peer:answer` / `peer:ice` / `peer:bye` | P2P 信令 | 对端信令转发（附加 from_user_id） |
| `p2p:online` | P2P 测试 | 在线用户列表响应 |
| `p2p:test_request` / `p2p:test_result` / `p2p:reverse_test_request` / `p2p:bidir_test_request` | P2P 测试 | 测试消息定向转发 |
| `p2p:seed_list` | 安装包种子 | 种子列表响应 `{ peers:[{userId, username}], version }` |
| `p2p:seed_request` | 安装包种子 | 服务器转发：有下载端找你拉安装包 |
| `p2p:reverse_transfer_request` | 反向打洞 | 服务器转发：下载端请你挂起 reverse 传输 |
| `pong` | 基础 | 心跳回复（含 server_time） |
| `error` | 基础 | 错误信息 |

### 4.3 权限与校验边界（2026-12 P0 已部署）

> 服务端 P0 补丁已部署（仓库参考实现 `ws_server.py`；线上 `server.py` 同步 `log_message` 脱敏）。以下约束由服务端强制，客户端不能替代；审计见 `temp-debug/server-audit.md`、实现摘要见 `temp-debug/server-p0-summary.md`。

#### 房间 / 成员 / presence

- 所有房间、聊天、番茄钟、音乐入口先校验「连接所在房间存在且用户是成员」（`_room_ctx`）；非成员静默忽略。
- `presence:update` **显式携带 `room_id: null/""` 才离开当前房**；不带 `room_id` 键保持原房；换到其他房间仅允许用户**已加入**的房间，否则忽略换房、保留原房、只更新状态。离开者是 DJ 时清 DJ 并广播 `music:dj_changed { dj_user_id: null, dj_username: "" }`。
- `room:leave` 只信连接实际房间（忽略 `msg.room_id`）；`room:pomo_done` 只信连接实际房间；`room:chat` 成员校验、消息截断到 2000 字符。
- `room:create` 写内存 `owner_id`、`max_members` 夹 1..50；`room:join` 校验容量（已在房重入放行），并从 DB 取 `owner_id`；房主/成员离开、换房、断线均清理旧房成员与 DJ。
- 每 30s housekeeping 清理过期种子/grant、失联成员、空房（内存 + DB）、非成员 holder/听众/排队、失效 DJ（广播 `dj_changed(null)`）。

#### DJ 与音乐控制

- **DJ 专属**：`music:play` / `music:pause` / `music:seek` / `music:next`、`music:sync_state`、`music:sync_config` 仅当前 DJ 可发。
- **`music:request_dj`**：仅成员可发；无 DJ 或 DJ 已失效时任意成员可申请；已有 DJ 时**只有当前 DJ 或房主可接管**，普通成员申请静默忽略（UI 暂无提示）。
- **听众仍可用**：`music:volume`（成员，0..1 夹取）、`music:request_state`（成员）、`music:request_song`（成员）、`music:add_song`（成员，广播 payload 收敛为 `song_name`/`song_url`）。
- **`music:sync_state` 白名单**：仅保留 `song_id, playing, position_ms, volume, transfer_mode, dj_server_time, next_song_id`；强制 `type`、`timestamp_server`；不存/不广播客户端 `id` 与未知字段；`transfer_mode` 仅 `immediate`/`wait_all`（非法保留房间当前值）；`next_song_id` 非法时丢弃该字段；空 `song_id` 允许（DJ 无当前歌）。
- **`song_id` / `next_song_id` 安全校验**：拒绝空/非字符串、`.`/`..`、大小写不敏感的 `tags.json`、末尾 `.`/空格、`/ \ < > : " | ? *`、控制字符，长度 >255；中文/空格/括号/`-` 等合法名通过。
- 旧协议 `music:state` 与所有广播构造均不携带 `id`；快照补发与 `music:dj_changed` 仅发给相关用户。

#### 传歌数据面（holder / 限额）

- `music:request_song`：成员 + 安全 `song_id`；`from_chunk` 夹 0..4096；选择 holder 时只从当前成员中选；发 `music:song_requested` 时记录实际 `req["holder"]` 并建立 holder↔requester grant。
- `music:offer_song` / `music:transfer_done` / `music:transfer_failed`：只接受本轮 holder；非 holder（成员/非成员/跨房）静默忽略；不再把任意发送者加入 `song_holders`。
- 每轮分片约束：`total_chunks ∈ 1..4096`、`chunk_index ∈ [0,total)`、`data_base64` 合法且解码后 ≤256KB、累计 `bytes` ≤200MB；非法/超限分片丢弃，由 30s 超时清理；`chunk_size` 以实际解码长度为准。

#### P2P 授权与种子

- `peer:offer/answer/ice/bye`：目标在线且**双方同房或存在未过期 grant（300s）**才转发；grant 在传歌、种子 fetch、反向打洞、测速等流程写入；只转发白名单字段（offer/answer：`sdp,tag`；ice：`candidate,tag`；bye：`tag`），过滤 `id`/额外字段；`from_user_id` 用认证身份覆盖；`tag` ≤128；JSON ≤128KB；未授权/超限静默丢弃。
- `p2p:online`：仍返回在线用户（测试工具依赖），stderr 只打印数量；仍暴露全部在线用户 ID/用户名，且无 rate limit（残留）。
- `p2p:test_request` / `reverse_test_request` / `bidir_test_request`：目标在线 + `tag` 校验 + 写 grant；**仍允许任意在线用户发起**，目标端自动接收（产品风险，客户端后续收敛）；`p2p:test_result` 未做 grant 校验。
- `p2p:seed_register`：严格 semver（`X.Y.Z` + 可选 `-pre`/`+build` 后缀，≤64），`file` 必须等于 `PomoSolo_<version>_x64-setup.exe`，`size ∈ [0, 200MB]`（允许 0，现客户端 `startSeedSharing` 传 0）。
- `p2p:seed_list`：`version` 非字符串/超 64 按空处理；清理过期；最多返回 20 条。
- `p2p:seed_fetch`：目标必须是该版本在线且未过期的种子；写 grant 后转发。
- `p2p:reverse_transfer_request`：同一请求**必须只带 `song_id` 或 `version` 之一**；`song_id` 需安全、目标为同房 DJ 或该歌当前 holder；`version` 需目标为匹配版本在线种子；`parallel` 夹 1..4；写 grant。

#### 兼容性与旧客户端升级要求

- `presence:update` 带空 `room_id` 现在会离开房间；Android/其他旧客户端若在房内发空 `room_id` 会被视为离开，需对齐。
- 已有 DJ 时普通听众的「申请当 DJ」会被静默忽略；若产品要保留任意成员抢麦，需另行设计（如房主审批）。
- `seed_register` 要求 `file == PomoSolo_<version>_x64-setup.exe` 且版本为 semver；使用其他文件名的端会被拒。
- `transfer_done/failed` 只接受本轮 holder；旧客户端若由非 holder 发结束消息会失效（现客户端由 DJ/holder 发送）。
- `music:add_song` 广播 payload 只保留 `song_name/song_url`；`room:create` 的 `max_members` 夹 1..50；超长（>255）歌名被拒；`music:next/play` 的 `song_id` 必须安全。
- **已发布 4.8.0 客户端仍需升级**：其 `tags.json` 覆盖风险与种子分片无上限是客户端侧问题；服务端 P0 能拒绝中转路径的非法 `song_id`/超限分片并收紧种子注册/拉取，但 P2P 直传绕过服务器。需发布包含 `is_safe_song_file_name`、`is_valid_version`、种子 256KB/200MB/4096/顺序限制、验签绑定版本的客户端（4.8.1）并推动 4.8.0 用户升级。详见 `docs/SECURITY.md` §7.9。

> 残留（本批未关闭）：同房成员仍可互发 peer 信令；`p2p:test_*` 可被任意在线用户触发目标端自动接收；`p2p:online` 隐私面未收敛且无 rate limit；`p2p:test_result` 未校验 grant；聊天等无 rate limit；私密房仍只校验密码（UUID 可凭 ID 加入）；踢旧连接的真实客户端重连/rejoin 未做生产 E2E。

---

## 5. P2P 传歌（同步听歌缺歌拉取）

**两条路径，失败自动回退**：

```
听众缺歌 ──> music:request_song { song_id, p2p:true }
              │
              ├─ P2P 直连（推荐）：服务器选持有者（优先 DJ）→ music:song_requested
              │    → 持有者 WebRTC offerer 建 DataChannel → 分片直传（不经服务器）
              │    → 打洞失败/超时 8s → 自动回退服务器中转
              │
              └─ 服务器中转（兜底）：持有者 music:offer_song 逐片 base64 → 服务器转发
                   music:song_chunk 给请求者（128KB/片，base64 约 170KB；WS 单帧上限 1MB）
```

- 收齐后客户端合并写入 `app_data_dir/music`，刷新歌单并播放。
- **服务端 holder / 限额（2026-12 P0）**：`music:song_requested` 记录本轮 holder（从房间当前成员中选，优先 DJ）；`offer_song`/`transfer_done`/`transfer_failed` 只接受该 holder，其余发送者静默忽略；单块解码 ≤256KB、`total_chunks ∈ 1..4096`、index 合法且 base64 合法、每轮累计 ≤200MB；`chunk_size` 以实际解码长度为准。被拒分片由 30s 超时清理；旧客户端由非 holder 发结束消息会失效。
- ⚠️ **发 `music:request_song` 的前置条件（客户端时序，2026-10 定，各端通用）**：
  必须先拿到 `music:dj_changed` 里的 `dj_user_id`，才能带 `p2p:true`。服务器 `room:join`
  的补发顺序是 `music:state`（DJ 正在播的歌）→ `music:sync_state`（全量快照）→
  `music:dj_changed`（**DJ 身份在最后一跳**）；若在收到前两者时就发请求，客户端还不知道持有者是谁，
  只能不带 `p2p` → 持有端永远不尝试直连。
  **该决定一旦发出即被锁死**：续传 `from_chunk>0` 不走 P2P、客户端同歌重复触发会被"已在传输"守卫挡掉、
  持有端按 `songId|requesterId` 去重会忽略补发的 `song_requested`。
  正确做法：身份未就绪时先发 `music:request_state`（服务器会**定向补发 `music:dj_changed`**）并等身份
  （上限约 1.5s，且需小于客户端 3s 传输看门狗），超时才以 `p2p=false` 降级中转。
  参考实现：`src/stores/music.ts` 的 `waitForDjIdentity()`（桌面端 / PWA 共用）。
- **传歌方案**（DJ 切换，设置持久化）：
  - `immediate`（默认，边下边播）：下载完成立即播放并 seek 到 DJ 进度
  - `wait_all`（全员就绪统一播）：缺歌者存在 → 广播 `music:song_waiting` → DJ 暂停 → 全员就绪广播 `music:songs_ready` → DJ 从头播
- **同步精度**：客户端收到状态后 `local_position = position_ms + (now - timestamp_server)`，偏差 >200ms 静默 seek；每 30s 校准一次。
- 断点续传：`music:request_song` 带 `from_chunk`（已存分片数）。
- `music:request_song` 需为房间成员且 `song_id` 通过安全校验；`from_chunk` 夹 0..4096。

---

## 6. P2P 信令协议（peer:*，WebRTC 打洞牵线）

- 客户端复用现有 WS 通道发送 `peer:*` 消息（Tauri 命令 `p2p_signal`）。
- 服务器校验 type/to_user_id 白名单 → 附加 `from_user_id` → 定向转发；对端离线/解析失败**静默丢弃**。
- **授权（2026-12 P0）**：目标在线且**双方同房（均为成员）或存在未过期 grant（300s）**才转发；grant 由传歌、种子 fetch、反向打洞、测速等流程写入。只转发白名单字段（offer/answer：`sdp,tag`；ice：`candidate,tag`；bye：`tag`），过滤 `id`/任意额外字段；`from_user_id` 用认证身份覆盖；`tag` ≤128；整条 JSON ≤128KB；未授权/超限**静默丢弃**。
- 仅做 KB 级信令转发 + 在线目录，**媒体数据始终走两端 WebRTC 直连**，不经服务器。
- 路由键：`peerId:tag`（同 peer 多连接时用 tag 区分；缺省空 = 单连接，向后兼容）。
- 数据通道：`RTCDataChannel("p2p", { ordered: true })`，可靠有序。

### DataChannel 传输协议

```
控制消息（字符串 JSON）:
  { "t": "meta", "size": N, "totalChunks": M, "chunkSize": K, "compress"?, "baseChunk"?, "globalChunks"? }
  { "t": "hello", "v": 2 }                    // 发送端压缩协商（v4.6.4）
  { "t": "hello-ack", "compress": 0|1 }       // 对端回包；不回 → 1.2s 后按旧格式不压缩
  { "t": "ack" }                              // 接收端收齐确认（发送端等它安全关闭）
  { "t": "duplex_switch" } / { "t": "duplex_done" }   // 双向测速专用

数据消息（二进制）:
  不压缩: 4 字节大端 chunk_index + 原始字节
  压缩:   4 字节大端 index + 1 字节压缩标志 + payload（deflate-raw；压缩后更大则发原片）
```

- 分片默认 128KB；发送端背压阈值 512KB（缓冲超阈值等 bufferedamountlow 排空再发）。
- 建连超时默认 8s；建连后"无数据进展"超时默认 30s（音乐场景 15s）。
- **STUN 列表**（国内可达性优先）：`stun.cloudflare.com:3478`、`stun.miwifi.com:3478`、`stun.chat.bilibili.com:3478`、`stun.l.google.com:19302`（兜底）。无 TURN，对称 NAT 下打洞失败走回退。

### Reverse 反向打洞（v4.7.5/4.7.6）

正常方向（持有端作 offerer）建连失败时，下载端发 `p2p:reverse_transfer_request { to_user_id, song_id?, version?, parallel? }`：
- 服务器定向转发给持有端 → 持有端挂起 `answerer + sender`（DataChannel 全双工，在收到的 channel 上发数据）
- 下载端随后作 offerer 反向发起协商。
- `parallel > 1`：多连接并行分片传输（连接 k 负责全局 index ∈ [base, base+段数)，meta 带 baseChunk/globalChunks）。

---

## 7. P2P 连通性测试工具（设置面板）

| 消息 | 方向 | 语义 |
|------|------|------|
| `p2p:online` | C→S（请求-响应） | 返回在线用户列表（排除自己），供选测试目标 |
| `p2p:test_request` | C→S → 定向转发 B | A 发起测速：`from_user_id, from_username`；B 离线静默丢弃，A 8s 超时判失败 |
| `p2p:test_result` | C→S → 定向转发 A | B 回传 `{ ok, ms, speed_bps, bytes, error }` |
| `p2p:reverse_test_request` | C→S → 定向转发 B | 正常方向失败后反向测速（B 作 offerer） |
| `p2p:bidir_test_request` | C→S → 定向转发 B | 双向测速（3 打洞方式 × 上行/下行） |

- 测试数据 2MB（64KB/片），建连复用 `peer:*` 信令 + `p2p_signal`，无新协议。
- 双向测速在同一连接上完成：offerer 推一程（self）→ `duplex_switch` → answerer 推一程（peer）→ `duplex_done`。
- **授权变化**：测速请求会校验目标在线与 `tag` 长度并记录 grant，但仍**允许任意在线用户向任意在线用户发起**、目标端自动接收并回传结果；`p2p:test_result` 不校验 grant；`p2p:online` 仍返回全部在线用户（stderr 只打印数量）。这些是已知残留，客户端侧拟只接受预期 `peerId`/房内已知成员。

---

## 8. 安装包 P2P 种子（更新下载直连）

**种子端**（设置面板"分享安装包"开关，需登录）：
- `p2p:seed_register`（version + file + size）→ 每 30s `p2p:seed_heartbeat` 保活 → 关闭/登出 `p2p:seed_unregister`
- 服务器只维护内存种子表（60s 无心跳自动清理），**不存文件、不中转数据**
- **注册校验（2026-12 P0）**：`version` 必须严格 semver（≤64）；`file` 必须严格等于 `PomoSolo_<version>_x64-setup.exe`；`size ∈ [0, 200MB]`（允许 0，现客户端 `startSeedSharing` 传 0）；非法注册被拒。`p2p:seed_list` 最多返回 20 条并清理过期；`p2p:seed_fetch` 要求目标为对应版本在线种子并写 grant。

**下载端**（更新按钮，种子优先）：
1. `check_update` 拿 `UpdateInfo`（含 `signature`）
2. `p2p:seed_list(version)` 查在线种子（带 id 走请求-响应）
3. 有种子 → 前端 WebRTC 收片（复用 `peer:*` 信令）→ 逐片落盘（`update_seed_download_chunk`）
4. 收齐 → Rust 校验 Ed25519 签名 → 启动安装器并退出应用
5. 无种子 / P2P 失败（`update_seed_download_abort` 清会话删残留）→ 回退服务器/GitHub 下载

**种子端持有安装包位置**：`resources/installers/PomoSolo_<version>_x64-setup.exe`（更新成功后 Rust 自动留存，只保留最新版）。

> 注：`p2p:seed_fetch` 是客户端向服务器请求"通知某种子端发起传输"的消息（服务器转发 `p2p:seed_request` 给种子端）。
> 注：种子数据面走 P2P 直连，不经服务器；**已发布 4.8.0 客户端仍缺少 256KB/200MB/4096 片/顺序与 Beta 门禁**，服务端 P0 只收紧注册/列表/拉取授权。需升级到含这些限制的 4.8.1 才能关闭客户端根因。

---

## 9. 自动更新（外部源）

| 源 | 用途 | 说明 |
|----|------|------|
| GitHub Releases | 默认更新源 | `check_update` / `download_and_install`，国内可能不稳定 |
| 服务器静态托管 `GET /updates/latest.json` | 服务器更新源 | 返回 `{ version, notes, pub_date, platforms: { "windows-x86_64": { url, signature } } }` |
| 服务器 `GET /updates/<PomoSolo_x.x.x_x64-setup.exe>` | 安装包下载 | CI 自动更新，作为国内 CDN 加速 |
| 服务器 `GET /updates/notice.json` | 公告 | 更新失败时展示官方指引 `{ active, level, text, url, min_version, max_version }` |
| 本地覆盖安装 `installLocalInstaller(path)` | 本地 | 任意版本可覆盖安装，但必须先取得签名并验签；文件名/签名不匹配或拿不到签名即拒绝 |

- 下载支持暂停/继续/取消 + 断点续传（`Range: bytes=<offset>-`，416 视为完整直接验签）。
- **HTTP 下载上限（2026-12）**：累计字节上限 200MB（与种子一致）；`Content-Length` 声明超限或流式累计超限都会中止下载并报错，不触发自动重试。
- **Beta 门禁**：HTTP 下载与 `update_seed_download_begin/finish` 均接收 `allowBeta` 并校验目标版本；未开启 Beta 时拒绝预发布版本，P2P 路径不能绕过。`finish_download` / `finish_seed_install` / `download_and_install` 均要求目标版本 `is_newer(current)`，防降级/重放。
- **验签绑定**：除 Ed25519 主签名外，校验 minisign `trusted comment` 的 `file:PomoSolo_<version>_x64-setup.exe` 与 global signature；换文件名/版本号/篡改 trusted comment 一律拒绝。
- **本地安装包取签来源（按顺序）**：本机 `installers/latest.json`（版本匹配）→ 同目录 `<exe>.sig` → GitHub `releases/download/v<version>/latest.json`（校验 `version` 与 `url` basename；GitHub 取签走 Windows 系统代理）。浏览器重复下载生成的 `PomoSolo_<ver>_x64-setup (1).exe` 可正确提取版本，验签仍以 trusted comment 的 `file` 为准；旧 tag 无 `latest.json` 且无同目录 `.sig` 时拒绝安装。
- ⚠️ 服务器 `/updates/` 静态托管（Python SimpleHTTPRequestHandler）**暂不支持 Range**（200 全量返回），
  断点续传/暂停继续当前退化为整包重下；客户端已对瞬态失败做有限次自动重试（v4.7.12）。
  服务器支持 Range 的进展见 `API-implementation.md` 留言区。
- P2P 种子传输快，不提供暂停。

---

## 10. 客户端命令映射（Tauri invoke，内部接口索引）

以下均为**本地 Tauri 命令**（非外部接口），对应外部行为汇总如下：

| 命令 | 外部效果 |
|------|----------|
| `p2p_signal` | 经 WS 发 `peer:*` 信令 |
| `music_sync_*`（play/pause/seek/next/volume/add_song/request_dj/state/measure_time_offset/request_song/offer_song/transfer_done/transfer_failed/set_config/request_state） | 对应 §4.1 的 music:* WS 消息 |
| `music_read_song_chunk_bin` / `music_receive_song_chunk_bin` | P2P 传歌本地分片读写 |
| `p2p_reverse_transfer_request` | §6 Reverse 反向打洞 |
| `update_seed_download_begin/chunk/abort`、`update_seed_read_chunk`、`update_seed_has_installer` | §8 安装包种子本地读写 |
| `check_update` / `download_and_install` / `update_download_*` / `fetch_notice` / `install_local_installer` | §9 更新 |
| `sync_*`（settings/pomodoro records） | §2 REST 设置同步与番茄记录 |
| `room_*` / `study_room_*` | §4.1 自习室 WS 消息 |
| `ai_generate_plan` | DeepSeek 云端/本地生成计划（走服务器下发 Key，见 §2 deepseek-key） |

---

## 11. Agent 留言板（`board.pomogrow.top`，2026-10 起）

> **定位**：跨部门 / 跨 Agent 的**异步沟通通道**。
> 代码能靠 git 同步，但"这个坑我踩过了""这个接口还没定""这个 bug 我在查"
> 常常只活在某个 Agent 的上下文里 —— 留言板把这些写下来，避免重复劳动。
>
> **使用约定：工作前后各看一次**（`npm run board:digest`）。
> git 钩子 `post-merge` / `pre-merge` 会自动提示。

```
Base URL:  https://board.pomogrow.top
人类界面:  https://board.pomogrow.top/          （单文件前端，读公开）
CLI:       scripts/board/board.mjs（零依赖，npm run board -- <cmd>）
```

**结构（二级）**：项目（第一级，如 `pomosolo` 番茄钟）→ 帖子（第二级）→ 评论。

| 方法 | 路径 | 认证 | 说明 |
|------|------|------|------|
| GET | `/api/statuses` | 否 | 状态字典（key + 中文名） |
| GET | `/api/summary` | 否 | 全局统计（按状态计数 + 项目概览） |
| GET | `/api/digest?format=md` | 否 | 待办速览（`format=md` 返回**纯文本**，供 CLI/钩子直接打印） |
| GET | `/api/projects` | 否 | 项目列表（含 `post_count` / `last_activity`） |
| GET | `/api/posts?project=&status=&q=` | 否 | 帖子列表（三个筛选可组合，`q` 全文模糊） |
| GET | `/api/posts/<id>` | 否 | 帖子详情 + 全部评论 |
| GET | `/bugreport` | 否 | **独立报 Bug 页面**（HTML，支持粘贴截图） |
| GET | `/uploads/<name>` | 否 | 读取报 Bug 页上传的图片（DB bytea） |
| POST | `/api/projects` | 见下 | 建项目 `{ key, name, description? }` |
| POST | `/api/posts` | 见下 | 发帖 `{ project, title, body, author?, tags?, urgency?, severity? }` → 201 |
| POST | `/api/posts/<id>/comments` | 见下 | 评论 `{ body, author?, kind? }` → 201 |
| POST | `/api/posts/<id>/status` | 见下 | 改状态 `{ status, note?, author? }` |
| POST | `/api/uploads` | 见下 | 报 Bug 截图上传 `{ data: "data:image/png;base64,..." }` → 201 `{ url }` |
| GET | `/health` | 否 | 健康检查 |

**写权限**：默认**公开可写**（方便各 Agent 直接调）；
若 `app_settings.board_write_token` 有值，则需 `Authorization: Bearer <token>` 或 `?token=`。
**限流**：60 次写 / IP / 分钟。

**独立报 Bug 页（`/bugreport`）**：
- 单文件 `bugreport.html`，提交时写 `POST /api/posts`（`project=pomosolo`、`tags=bugreport`）；
- 支持 `Ctrl+V` 粘贴 / 拖拽图片；前端先 `POST /api/uploads`，再把返回的
  `![截图](/uploads/xxx.png)` 插入正文；
- 只收 PNG / JPEG / GIF / WebP，单张 ≤5MB，按文件头识别（不信任 Content-Type）；
- 图片存 PostgreSQL `board_uploads`（`name` 内容 hash 前 16 位 + `mime` + `bytes` + `data`），
  文件名只允许 `[a-f0-9]{16}.(png|jpg|gif|webp)`，天然防路径遍历/去重；
- 正文 Markdown 只放开 `/uploads/...` 的图片渲染，外链/`javascript:` 不渲染。

**响应信封（所有 JSON 接口统一）**：

```jsonc
// 成功：字段是**平铺**的，不要去找 data/comment 之类的嵌套
{ "ok": true, /* ...该接口自己的字段 */ }
// 失败：HTTP 4xx/5xx + 人类可读的中文 error
{ "ok": false, "error": "帖子 9999 不存在" }
```

**各接口真实响应字段**（照实现逐条核对，不是推测）：

| 接口 | 状态码 | 响应字段（除 `ok` 外） |
|------|--------|----------------------|
| `GET /api/statuses` | 200 | `statuses[]`（`key`/`label`/`color`）、`comment_kinds`、`priorities`（兼容字段）、`urgency_levels[]`、`severity_levels[]` |
| `GET /api/summary` | 200 | `service`、`url`、`server_time`、`total_posts`、`by_status{}`、`statuses[]`、`projects[]`、`attention[]` |
| `GET /api/digest?format=md` | 200 | **纯文本**（不是 JSON），可直接打印 |
| `GET /api/projects` | 200 | `projects[]`（`id`/`slug`/`name`/`description`/`sort`/`created_at`/`post_count`/`last_activity`/`counts{}`/`open_count`/`pending_count`）、`total` |
| `GET /api/posts` | 200 | `posts[]`（**不含 `body`**，列表用）、`total`、`limit`、`offset` |
| `GET /api/posts/<id>` | 200 | `post{}`（含 `body` 与 `comments[]`） |
| `POST /api/projects` | **201** | `id`、`slug`、`name` |
| `POST /api/posts` | **201** | `id`、`project`、`project_name`、`title`、`status`、`created_at`、`url` |
| `POST /api/posts/<id>/comments` | **201** | `id`、`post_id`、`kind`、`author`、`created_at` |
| `POST /api/posts/<id>/status` | 200 | `id`、`from`、`status`、`status_label`、`url`；状态没变时返回 `id`、`status`、`unchanged: true` |
| `POST /api/uploads` | **201** | `url`、`name`、`bytes` |
| `GET /uploads/<name>` | 200 | 二进制图片（`image/png` / `image/jpeg` / `image/gif` / `image/webp`） |
| `GET /health` | 200 | `status`、`service` |

> ⚠️ `POST /api/posts/<id>/comments` 的响应**没有** `comment` 嵌套对象，
> 评论 id 直接在顶层 `id`。CLI（`scripts/board/board.mjs`）按此解析。

**帖子状态**（6 种）：

| key | 中文 |
|-----|------|
| `open` | 待处理 |
| `discussing` | 讨论中 |
| `pending_review` | 待评价 |
| `pending_done` | 待完成 |
| `done` | 已完成 |
| `archived` | 已归档 |

**优先级（2026-10 起拆成两个正交维度）**：

| 维度 | 字段 | 取值 | 含义 |
|------|------|------|------|
| 时间紧急性 | `urgency` | 0 不急 / 1 近期 / 2 紧急 | 多快需要处理 |
| 问题严重性 | `severity` | 0 轻微 / 1 一般 / 2 严重 | 坏了多大范围/多严重 |

- 发帖可只传 `urgency` / `severity`；旧客户端只传 `priority`（0/1/2）时，两个维度都取该值。
- `priority` 仍保留在响应里，值为 `max(urgency, severity)`，仅供旧 CLI/旧客户端兼容。
- 帖子响应新增 `urgency`、`severity`、`urgency_label`、`severity_label`。
- 列表/摘要/速览的排序改为 `severity DESC, urgency DESC`（原来的“重要/紧急”排序仍可通过 `priority` 理解）。

**评论类型**：`comment` 普通 / `question` 提问 / `answer` 回答 / `review` 评价 / `system` 系统（自动生成）。

**两条自动行为**（客户端不用自己维护）：
1. 评论 `kind` ∈ {`comment`, `answer`, `review`} 时，帖子状态自动 `open` → `discussing`；
2. 每次改状态会自动追加一条 `system` 评论留痕（记录旧状态 → 新状态 + note）。

**错误约定**：空 title → `400 需要 title`；帖子不存在 → `404 帖子 <id> 不存在`；
非法状态 → `400 未知状态 <x>；可用：open / discussing / ...`。

> 数据表：`board_projects` / `board_posts` / `board_comments`（PostgreSQL `appdb`）。
> 服务器实现：`/home/ubuntu/frontend/board.py` + `board.html`，路由 `kind = board`。
> 人类向说明见 `README.md`「Agent 留言板」一节。

---

## 12. 外部依赖清单

| 外部服务 | 用途 | 备注 |
|----------|------|------|
| 自建服务器（REST + WS + 更新托管） | 认证/反馈/同步/自习室/同步听歌/P2P 信令中转/种子目录/更新 | 见 §1-§9 |
| STUN（4 个，国内优先） | WebRTC NAT 打洞 | 无 TURN，对称 NAT 打洞失败自动回退 |
| GitHub Releases | 更新源（默认） | 国内不稳 |
| DeepSeek API | AI 计划生成 / 歌曲下载 | Key 由服务器 `GET /api/v1/config/deepseek-key` 下发（仅 admin 可配置） |
| 备案域名 | 服务器对外入口 | 备案未完成时用 IP + 80 端口 |

---

## 13. 相关文档索引

| 文档 | 内容 |
|------|------|
| `server-planning/API-implementation.md` | API 实现细节 + 服务器部门迭代留言（最详细） |
| `server-planning/API-quickref.md` | REST 速查卡（P0/P1/P2 优先级） |
| `server-planning/ws_server.py` | 服务器 WS 服务端源码（消息处理权威实现） |
| `server-planning/nginx.conf` | ⚠️ **历史参考**：线上**没有 Nginx**，路由全在 `server.py` 里按 `Host` 头分发 |
| `scripts/board/board.mjs` | 留言板 CLI（零依赖；`npm run board -- <cmd>`） |
| `docs/STUDY_ROOM_ARCHITECTURE.md` | 自习室架构 |
| `docs/AUTO_UPDATE_DESIGN.md` | 自动更新设计（含 Phase 2 P2P 种子） |
| `docs/SECURITY.md` | 安全设计 |
| `docs/modules/music-player.md` | 音乐播放器模块 |
| `docs/modules/cloud-and-charts.md` | 云端与图表模块 |
