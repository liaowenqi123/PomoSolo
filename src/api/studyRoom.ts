/**
 * 自习室 API
 *
 * 对应 Electron 旧版 studyRoom.js + studyRoomSync.js 的 IPC 部分。
 *
 * 命令命名（Rust 端 snake_case）：
 * - study_room_get_active
 * - study_room_create
 * - study_room_join
 * - study_room_leave
 * - study_room_get_ranking
 * - study_room_get_members
 * - study_room_upload_stats   （上传今日专注统计，番茄钟完成时调用）
 * - study_room_update_status  （心跳 ping；带 status 时上报 presence:update 专注状态）
 */
import { invoke } from "@tauri-apps/api/core";

// ===== 类型定义 =====

/** 自习室信息 */
export interface StudyRoom {
  /** 自习室唯一 ID */
  id: string;
  /** 自习室名称 */
  name: string;
  /** 描述（可选） */
  description?: string;
  /** 创建者用户 ID（房主判断） */
  ownerId?: string;
  /** 创建者用户名 */
  creatorName?: string;
  /** 当前成员数 */
  memberCount?: number;
  /** 是否公开 */
  isPublic?: boolean;
  /** 是否设置了加入密码（私密房间判断是否需要密码） */
  hasPassword?: boolean;
}

/** 自习室成员 */
export interface StudyRoomMember {
  /** 用户 ID（服务器 UUID 字符串） */
  userId: string;
  /** 用户名 */
  username: string;
  /** 今日专注时长（分钟） */
  todayMinutes?: number;
  /** 是否在线 */
  online?: boolean;
  /** 专注状态：idle / focusing / short_break / long_break（WS 实时推送；room:members 若携带则优先展示） */
  status?: string;
}

/** 自习室专注状态（与服务器 presence:update 协议一致） */
export type StudyRoomPresenceStatus =
  | "idle"
  | "focusing"
  | "short_break"
  | "long_break";

/** 排名条目 */
export interface StudyRoomRankingEntry {
  /** 用户名 */
  username: string;
  /** 今日专注时长（分钟） */
  todayMinutes: number;
  /** 排名序号（1 开始） */
  rank: number;
}

// ===== 命令调用 =====

/**
 * 获取活跃的自习室列表。
 * 后端：`study_room_get_active(public_only: bool) -> Result<Vec<StudyRoom>, String>`
 *
 * @param publicOnly 是否只返回公开自习室（默认 true）
 */
export function studyRoomGetActive(publicOnly = true): Promise<StudyRoom[]> {
  return invoke<StudyRoom[]>("study_room_get_active", {
    publicOnly,
  });
}

/**
 * 创建自习室。
 * 后端：`study_room_create(name, description, password) -> Result<StudyRoom, String>`
 * 通过 WebSocket room:create 发送；password 非空时为私密房间。
 */
export function studyRoomCreate(
  name: string,
  description: string,
  password = "",
): Promise<StudyRoom> {
  return invoke<StudyRoom>("study_room_create", { name, description, password });
}

/**
 * 加入自习室。
 * 后端：`study_room_join(room_id, password) -> Result<(), String>`
 * 私密房间需传入密码，密码错误返回"房间密码错误"。
 */
export function studyRoomJoin(roomId: string, password = ""): Promise<void> {
  return invoke<void>("study_room_join", { roomId, password });
}

/**
 * 退出自习室。
 * 后端：`study_room_leave(room_id: String) -> Result<(), String>`
 */
export function studyRoomLeave(roomId: string): Promise<void> {
  return invoke<void>("study_room_leave", { roomId });
}

/**
 * 获取自习室详情（含 ownerId，用于房主判断）。
 * 后端：`study_room_get_detail(room_id: String) -> Result<StudyRoom, String>`
 */
export function studyRoomGetDetail(roomId: string): Promise<StudyRoom> {
  return invoke<StudyRoom>("study_room_get_detail", { roomId });
}

/**
 * 删除自习室（仅房主）。
 * 后端：`study_room_delete(room_id: String) -> Result<bool, String>`
 */
export function studyRoomDelete(roomId: string): Promise<boolean> {
  return invoke<boolean>("study_room_delete", { roomId });
}

/** 房间更新字段（可只传需要修改的项） */
export interface StudyRoomUpdatePayload {
  /** 是否公开（公开会自动清空密码） */
  isPublic?: boolean;
  /** 新名称 */
  name?: string;
  /** 新描述 */
  description?: string;
  /** 加入密码（非空设置密码时自动转为私密；传空字符串清空密码） */
  password?: string;
}

/**
 * 更新自习室（仅房主）：公开/私密切换、名称、描述、密码。
 * 后端：`study_room_update(room_id, is_public, name, description, password) -> Result<bool, String>`
 */
export function studyRoomUpdate(
  roomId: string,
  payload: StudyRoomUpdatePayload,
): Promise<boolean> {
  return invoke<boolean>("study_room_update", { roomId, ...payload });
}

/**
 * 获取自习室今日排名。
 * 后端：`study_room_get_ranking(room_id: String) -> Result<Vec<StudyRoomRankingEntry>, String>`
 */
export function studyRoomGetRanking(
  roomId: string,
): Promise<StudyRoomRankingEntry[]> {
  return invoke<StudyRoomRankingEntry[]>("study_room_get_ranking", { roomId });
}

/**
 * 获取自习室在线成员列表。
 * 后端：`study_room_get_members(room_id: String) -> Result<Vec<StudyRoomMember>, String>`
 *
 * 返回服务器最近一次 `room:members` 推送快照（join 快照 + 每 30s 校准），
 * 用于判断自己是否仍在房间成员列表（掉线自愈）与展示真实成员；
 * 不会再触发 `presence:update`（旧行为每 15s 把专注状态重置为 idle）。
 */
export function studyRoomGetMembers(
  roomId: string,
): Promise<StudyRoomMember[]> {
  return invoke<StudyRoomMember[]>("study_room_get_members", { roomId });
}

/**
 * 上传今日专注统计（番茄钟完成时调用）。
 * 后端：`study_room_upload_stats(room_id, today_minutes, today_count) -> Result<bool, String>`
 *
 * 每用户每天一条记录，已有则覆盖（非累加）。
 */
export function studyRoomUploadStats(
  roomId: string,
  todayMinutes: number,
  todayCount: number,
): Promise<boolean> {
  return invoke<boolean>("study_room_upload_stats", {
    roomId,
    todayMinutes,
    todayCount,
  });
}

/**
 * 心跳 / 专注状态上报。
 * 后端：`study_room_update_status(room_id: String, status: Option<String>) -> Result<bool, String>`
 *
 * - 不传 `status`：发送 `ping` 心跳（保持 WS 活跃，不改服务端记录的专注状态）
 * - 传 `status`：发送 `presence:update { room_id, status }`，由计时器状态驱动
 */
export function studyRoomUpdateStatus(
  roomId: string,
  status?: StudyRoomPresenceStatus,
): Promise<boolean> {
  const args: { roomId: string; status?: StudyRoomPresenceStatus } = { roomId };
  if (status !== undefined) args.status = status;
  return invoke<boolean>("study_room_update_status", args);
}
