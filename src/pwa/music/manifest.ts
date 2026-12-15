/**
 * 音乐清单加载
 *
 * 清单由 pwa/scripts/generate-music-manifest.mjs 从 music-player/music/ + tags.json 生成，
 * 随 PWA 构建产物发布（public/music-manifest.json）。
 * 运行期：内置 3 首主题曲 + 服务器曲库（/music）——服务器曲库是否在线取决于服务器部门
 * 是否已按 server-planning/PWA-requirements.md 托管，清单本身始终可用。
 *
 * 部门：PWA部门 —— 2026-08 PWA 第一版
 */

import { MANIFEST_URL } from "../config";
import type { ManifestSong, MusicManifest } from "./types";

/** 内置曲目（永远离线可用）：3 首番茄钟主题曲 */
export const BUNDLED_TRACK_NAMES = new Set([
  "番茄倒数快一点 - 番茄钟.mp3",
  "番茄小宇宙 - 番茄钟.mp3",
  "Tick Tock, Take Control - 番茄钟.mp3",
]);

export interface NormalizedSongTag {
  /** 主标签（字符串；无标签为 null） */
  tag: string | null;
  /** 标签颜色（记录显式颜色优先） */
  color: string | null;
  /** 多值标签（无标签为空数组） */
  tags: string[];
}

/**
 * 运行时归一化歌曲标签，兼容旧清单/旧 tags.json 的三种形状：
 * - 字符串："学习"
 * - 旧对象：{ name: "运动", color: "#ff9664" }
 * - v2 对象：{ tags: ["学习", "运动"], ... }（清单里拆成 tag + tags）
 * 同时容忍 `tag` 仍是对象的历史清单（避免把对象当标签名渲染成 JSON/查色失效）。
 */
export function normalizeManifestSongTag(
  song: { tag?: unknown; color?: unknown; tags?: unknown } | null | undefined,
): NormalizedSongTag {
  if (!song || typeof song !== "object") return { tag: null, color: null, tags: [] };
  const rawTag = song.tag;
  let tag: string | null = null;
  let color: string | null = typeof song.color === "string" && song.color ? song.color : null;

  if (typeof rawTag === "string") {
    if (rawTag.trim()) tag = rawTag.trim();
  } else if (rawTag && typeof rawTag === "object") {
    const obj = rawTag as { name?: unknown; color?: unknown };
    if (typeof obj.name === "string" && obj.name.trim()) tag = obj.name.trim();
    if (!color && typeof obj.color === "string" && obj.color.trim()) {
      color = obj.color.trim();
    }
  }

  let tags: string[] = [];
  if (Array.isArray(song.tags)) {
    tags = song.tags
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .map((t) => t.trim());
  }
  if (tags.length === 0 && tag) tags = [tag];
  if (!tag && tags.length > 0) tag = tags[0];
  return { tag, color, tags };
}

/** 加载音乐清单（失败时抛错，由调用方兜底到空歌单） */
export async function loadManifest(): Promise<MusicManifest> {
  const resp = await fetch(MANIFEST_URL, { cache: "no-cache" });
  if (!resp.ok) throw new Error(`音乐清单加载失败 HTTP ${resp.status}`);
  const data = (await resp.json()) as MusicManifest;
  if (!data || !Array.isArray(data.songs)) {
    return { version: Number(data?.version) || 1, songs: [] };
  }
  const songs = data.songs
    .filter((s) => s && typeof s.name === "string" && s.name.length > 0)
    .map((s) => {
      const { tag, color, tags } = normalizeManifestSongTag(s);
      const source: ManifestSong["source"] =
        s.source === "bundled" || s.source === "local" ? s.source : "library";
      const song: ManifestSong = {
        ...s,
        source,
        tag,
        color,
        tags,
        path: typeof s.path === "string" ? s.path : "",
      };
      return song;
    });
  return { version: Number(data.version) || 1, songs };
}

export const EMPTY_MANIFEST: MusicManifest = { version: 1, songs: [] };
