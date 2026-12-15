/**
 * 音乐清单生成器纯函数回归测试（tags.json 三种形状）
 *
 * 复现：tags.json 同时存在字符串 / {name,color} / {tags,path,source} 三种记录时，
 * 旧生成器把对象直接写进 manifest.tag → 内置曲标签渲染成 JSON、筛选/查色失效。
 * 修复：buildManifestSongs 统一归一化为字符串 tag（+ 多值 tags / 颜色 / 目录）。
 * 端到端 CLI + 临时 fixture 测试见 temp-debug/pwa-manifest.test.ts。
 *
 * 运行：npx vitest run src/pwa/__tests__/generateManifest.test.ts
 */
import { describe, it, expect } from "vitest";
import {
  buildManifestSongs,
  normalizeSongRecord,
} from "../scripts/generate-music-manifest.mjs";

const BUNDLED_A = "番茄小宇宙 - 番茄钟.mp3";
const BUNDLED_B = "番茄倒数快一点 - 番茄钟.mp3";

describe("normalizeSongRecord", () => {
  it("字符串 / 旧对象 {name,color} / v2 {tags,path,source} 三种形状", () => {
    expect(normalizeSongRecord("学习", { 学习: "#aaa" })).toEqual({
      tags: ["学习"],
      tag: "学习",
      color: "#aaa",
      path: "",
    });
    expect(normalizeSongRecord({ name: "运动", color: "#123456" })).toEqual({
      tags: ["运动"],
      tag: "运动",
      color: "#123456",
      path: "",
    });
    expect(
      normalizeSongRecord(
        { tags: ["学习", "运动"], path: "我的目录", source: "download" },
        { 学习: "#aaa" },
      ),
    ).toEqual({
      tags: ["学习", "运动"],
      tag: "学习",
      color: "#aaa",
      path: "我的目录",
    });
  });

  it("无记录 / 坏记录 / 空 tags 不产生对象标签", () => {
    expect(normalizeSongRecord(undefined)).toEqual({ tags: [], tag: null, color: null, path: "" });
    expect(normalizeSongRecord(123)).toEqual({ tags: [], tag: null, color: null, path: "" });
    expect(normalizeSongRecord({ tags: [], path: "空目录" })).toEqual({
      tags: [],
      tag: null,
      color: null,
      path: "空目录",
    });
  });
});

describe("buildManifestSongs", () => {
  it("内置曲排前；对象记录输出字符串 tag；_customTags 不成为歌曲", () => {
    const songs = buildManifestSongs(
      [BUNDLED_A, BUNDLED_B, "旧字符串歌.mp3", "旧对象歌.mp3", "新结构歌.mp3", "坏记录歌.mp3", "tags.json"],
      {
        _customTags: { 自定义: "#8c8c8c", 学习: "#aaaaaa" },
        [BUNDLED_A]: "学习",
        [BUNDLED_B]: { path: "内置", source: "builtin", tags: ["运动", "主题曲"] },
        "旧字符串歌.mp3": "休息",
        "旧对象歌.mp3": { name: "运动", color: "#123456" },
        "新结构歌.mp3": { tags: ["学习", "运动"], path: "我的目录", source: "download" },
        "坏记录歌.mp3": 123,
      },
    );

    // 所有 tag 必须是字符串或 null（修复前对象会直接进 manifest.tag）
    for (const s of songs) {
      expect(typeof s.tag === "string" || s.tag === null).toBe(true);
      expect(Array.isArray(s.tags)).toBe(true);
    }
    expect(songs.slice(0, 2).every((s) => s.source === "bundled")).toBe(true);

    const byName = new Map(songs.map((s) => [s.name, s]));
    expect(byName.get(BUNDLED_A)).toMatchObject({
      source: "bundled",
      tag: "学习",
      color: "#aaaaaa",
      tags: ["学习"],
      path: "",
    });
    expect(byName.get(BUNDLED_B)).toMatchObject({
      source: "bundled",
      tag: "运动",
      color: null,
      tags: ["运动", "主题曲"],
      path: "内置",
    });
    expect(byName.get("旧字符串歌.mp3")).toMatchObject({ tag: "休息", tags: ["休息"] });
    expect(byName.get("旧对象歌.mp3")).toMatchObject({
      tag: "运动",
      color: "#123456",
      tags: ["运动"],
    });
    expect(byName.get("新结构歌.mp3")).toMatchObject({
      tag: "学习",
      color: "#aaaaaa",
      tags: ["学习", "运动"],
      path: "我的目录",
    });
    expect(byName.get("坏记录歌.mp3")).toMatchObject({ tag: null, tags: [] });
    expect(byName.has("_customTags")).toBe(false);
    expect(byName.has("tags.json")).toBe(false);
  });
});
