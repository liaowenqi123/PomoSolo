/**
 * 生成音乐清单（music-manifest.json）
 *
 * 输入：music-player/music/*.mp3 + music-player/music/tags.json
 * 输出：src/pwa/public/music-manifest.json
 *
 * 规则：
 * - 3 首番茄钟主题曲 → source: "bundled"（内置离线）
 * - 其余曲目 → source: "library"（服务器曲库，托管于 start.pomogrow.top/music/）
 * - 标签取 tags.json（fallback 空）
 *
 * tags.json 单曲记录兼容三种历史形状（与桌面端 audio_player.rs 的 parse_song_record 对齐）：
 *   1) 字符串：`"学习"`
 *   2) 旧对象：`{ name: "运动", color: "#ff9664" }`
 *   3) v2 对象：`{ tags: ["学习", "运动"], path: "内置", source: "builtin" }`
 * 统一归一化为字符串主标签 `tag` + 多值 `tags` + 颜色 `color` + 目录 `path`，
 * 避免把对象直接写进 manifest 导致内置曲标签渲染成 JSON。
 *
 * 部门：PWA部门 —— 2026-08 PWA 第一版
 */
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 本脚本位于 <仓库根>/src/pwa/scripts/，上溯三级到仓库根
const ROOT = path.resolve(__dirname, "../../..");
const MUSIC_DIR = path.join(ROOT, "music-player", "music");
const OUT_DIR = path.join(__dirname, "..", "public");
const OUT_FILE = path.join(OUT_DIR, "music-manifest.json");

export const BUNDLED = new Set([
  "番茄倒数快一点 - 番茄钟.mp3",
  "番茄小宇宙 - 番茄钟.mp3",
  "Tick Tock, Take Control - 番茄钟.mp3",
]);

const isNonEmptyString = (v) => typeof v === "string" && v.trim().length > 0;

/**
 * 归一化单个 tags.json 歌曲记录。
 * @param {unknown} value tags.json 中某首歌的值
 * @param {Record<string, unknown>} customTags `_customTags`（标签名 → 颜色）
 * @returns {{ tags: string[], tag: string | null, color: string | null, path: string }}
 */
export function normalizeSongRecord(value, customTags = {}) {
  let tags = [];
  let color = null;
  let path = "";

  if (typeof value === "string") {
    if (value.trim()) tags = [value.trim()];
  } else if (value && typeof value === "object" && !Array.isArray(value)) {
    if (Array.isArray(value.tags)) {
      tags = value.tags.filter(isNonEmptyString).map((t) => t.trim());
    } else if (isNonEmptyString(value.name)) {
      // 旧对象 { name, color }：name 视为唯一标签
      tags = [value.name.trim()];
    }
    if (typeof value.path === "string") path = value.path;
    if (isNonEmptyString(value.color)) color = value.color.trim();
  }

  const tag = tags.length > 0 ? tags[0] : null;
  // 记录里没显式颜色时回退到 _customTags（与桌面端 get_playlist_with_tags 一致）
  if (!color && tag && isNonEmptyString(customTags[tag])) {
    color = customTags[tag].trim();
  }
  return { tags, tag, color, path };
}

/**
 * 根据文件列表 + tags.json 内容构建清单歌曲数组（纯函数，便于测试）。
 * @param {string[]} files 音乐目录中的文件名
 * @param {Record<string, unknown>} rawTags tags.json 解析结果
 */
export function buildManifestSongs(files, rawTags = {}) {
  const tagsObject =
    rawTags && typeof rawTags === "object" && !Array.isArray(rawTags) ? rawTags : {};
  const customTags =
    tagsObject._customTags && typeof tagsObject._customTags === "object"
      ? tagsObject._customTags
      : {};

  return files
    .filter((f) => typeof f === "string" && f.toLowerCase().endsWith(".mp3"))
    .map((name) => {
      const record = normalizeSongRecord(tagsObject[name], customTags);
      return {
        name,
        source: BUNDLED.has(name) ? "bundled" : "library",
        tag: record.tag,
        color: record.color,
        tags: record.tags,
        path: record.path,
      };
    })
    .sort((a, b) => {
      // 内置曲目排最前，其余按名字
      if (a.source !== b.source) return a.source === "bundled" ? -1 : 1;
      return a.name.localeCompare(b.name, "zh");
    });
}

/** 解析命令行参数（供测试用临时 fixture 目录，默认仍是仓库内路径） */
export function parseArgs(argv = []) {
  const opts = { musicDir: MUSIC_DIR, tagsFile: null, outFile: OUT_FILE };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--music-dir" && next) {
      opts.musicDir = path.resolve(next);
      i += 1;
    } else if (arg === "--tags-file" && next) {
      opts.tagsFile = path.resolve(next);
      i += 1;
    } else if (arg === "--out" && next) {
      opts.outFile = path.resolve(next);
      i += 1;
    }
  }
  if (!opts.tagsFile) opts.tagsFile = path.join(opts.musicDir, "tags.json");
  return opts;
}

export async function main(opts = parseArgs(process.argv.slice(2))) {
  let files = [];
  try {
    files = await readdir(opts.musicDir);
  } catch (e) {
    console.warn(`[manifest] 读取音乐目录失败，生成空清单: ${opts.musicDir}`, e.message);
  }

  let tags = {};
  try {
    tags = JSON.parse(await readFile(opts.tagsFile, "utf-8"));
  } catch {
    /* 无 tags.json 时全部无标签 */
  }

  const songs = buildManifestSongs(files, tags);
  const manifest = { version: Date.now(), songs };
  await mkdir(path.dirname(opts.outFile), { recursive: true });
  await writeFile(opts.outFile, JSON.stringify(manifest, null, 2), "utf-8");
  console.log(
    `[manifest] 已生成 ${opts.outFile}: ${songs.length} 首（bundled ${songs.filter((s) => s.source === "bundled").length} / library ${songs.filter((s) => s.source === "library").length}）`,
  );
  return manifest;
}

// 直接执行脚本时运行；被测试 import 时不自动改写仓库清单
const isDirectRun =
  !!process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  main().catch((e) => {
    console.error("[manifest] 生成失败:", e);
    process.exit(1);
  });
}
