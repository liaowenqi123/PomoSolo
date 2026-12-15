/**
 * PWA 音乐清单运行时归一化测试
 *
 * 复现：历史 manifest 里部分歌曲的 tag 是 {name,color} 对象；旧代码把它当标签名直接渲染/比较。
 * 修复：loadManifest 与 emitPlaylist 都走 normalizeManifestSongTag 归一化。
 *
 * 运行：npx vitest run src/pwa/__tests__/manifest.test.ts
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { loadManifest, normalizeManifestSongTag } from "../music/manifest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("normalizeManifestSongTag", () => {
  it("字符串 / 旧对象 {name,color} / v2 tags 数组 / 对象 tag 全部归一化", () => {
    expect(normalizeManifestSongTag({ tag: "学习" })).toEqual({
      tag: "学习",
      color: null,
      tags: ["学习"],
    });
    expect(normalizeManifestSongTag({ tag: { name: "运动", color: "#ff9664" } })).toEqual({
      tag: "运动",
      color: "#ff9664",
      tags: ["运动"],
    });
    expect(
      normalizeManifestSongTag({ tag: null, tags: ["学习", "运动"], color: "#123456" }),
    ).toEqual({
      tag: "学习",
      color: "#123456",
      tags: ["学习", "运动"],
    });
    expect(normalizeManifestSongTag({})).toEqual({ tag: null, color: null, tags: [] });
    expect(normalizeManifestSongTag(undefined)).toEqual({ tag: null, color: null, tags: [] });
  });
});

describe("loadManifest", () => {
  it("加载时归一化对象 tag、多值标签、目录，并过滤非法项", async () => {
    const raw = {
      version: 7,
      songs: [
        { name: "old.mp3", source: "library", tag: { name: "运动", color: "#ff9664" } },
        {
          name: "v2.mp3",
          source: "bundled",
          tag: null,
          tags: ["主题曲", "学习"],
          path: "内置",
        },
        { name: "str.mp3", source: "unknown-source", tag: "学习" },
        { name: "", source: "library", tag: "坏" },
        null,
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(raw), { status: 200 })),
    );
    const manifest = await loadManifest();
    expect(manifest.version).toBe(7);
    expect(manifest.songs.map((s) => s.name)).toEqual(["old.mp3", "v2.mp3", "str.mp3"]);

    const old = manifest.songs.find((s) => s.name === "old.mp3")!;
    expect(old.tag).toBe("运动");
    expect(old.color).toBe("#ff9664");
    expect(old.tags).toEqual(["运动"]);

    const v2 = manifest.songs.find((s) => s.name === "v2.mp3")!;
    expect(v2.tag).toBe("主题曲");
    expect(v2.tags).toEqual(["主题曲", "学习"]);
    expect(v2.path).toBe("内置");
    // 非法 source 收敛为 library（避免 songUrl 行为漂移）
    expect(manifest.songs.find((s) => s.name === "str.mp3")!.source).toBe("library");
  });

  it("清单结构异常时返回空歌单，不抛错", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    const manifest = await loadManifest();
    expect(manifest.songs).toEqual([]);
  });
});
