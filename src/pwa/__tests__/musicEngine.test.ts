/**
 * PWA 音乐引擎回归测试
 *
 * 覆盖：播放集合（active queue）顺序/循环/随机/清空/删除/刷新收敛，
 * 主标签更新后 emitPlaylist 不回退 + 刷新后从 localStorage 元数据恢复，
 * 旧清单对象 tag 归一化、多值标签/目录透传。
 *
 * 运行：npx vitest run src/pwa/__tests__/musicEngine.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../music/idb", () => ({
  idbGetBlob: vi.fn(async () => null),
  idbDeleteSong: vi.fn(async () => {}),
  idbSaveChunk: vi.fn(async () => {}),
  idbAssembleBlob: vi.fn(async () => null),
}));

interface EngineInternal {
  pickNextIndex(auto: boolean): number;
  advance(): Promise<void>;
  audio: HTMLAudioElement;
}

async function loadEngine() {
  const { audioEngine } = await import("../music/engine");
  const bus = await import("../eventBus");
  const cmds = await import("../tauri/commands/music");
  return { audioEngine, bus, cmds, internal: audioEngine as unknown as EngineInternal };
}

const TRACKS = ["a.mp3", "b.mp3", "c.mp3", "d.mp3"].map((name) => ({
  name,
  source: "library" as const,
}));

function emittedPlaylists(bus: { on: (e: string, h: (p: unknown) => void) => () => void }) {
  const events: Array<{
    songs?: Array<{ name: string; tag: string | null; tagColor: string | null; tags: string[]; path: string }>;
    current_song?: string;
  }> = [];
  bus.on("music-playlist", (payload) => events.push(payload as (typeof events)[number]));
  return events;
}

describe("PWA 音乐引擎：播放集合（active queue）", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
    vi.clearAllMocks();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("顺序模式下 next/prev/自动推进只在播放集合内选歌，不越界到全库", async () => {
    const { audioEngine, cmds, internal } = await loadEngine();
    audioEngine.setPlaylist(TRACKS);
    await cmds.cmdMusicSetPlayMode({ mode: "order" });
    // 用户把播放集合设为 [b, d]
    await cmds.cmdMusicSetPlaylist({ songs: ["b.mp3", "d.mp3"] });
    expect(audioEngine.getActiveQueue()).toEqual(["b.mp3", "d.mp3"]);

    await cmds.cmdMusicPlaySong({ songName: "b.mp3" });
    expect(audioEngine.currentName).toBe("b.mp3");

    await cmds.cmdMusicNext();
    expect(audioEngine.currentName).toBe("d.mp3");
    // 集合内回绕到 b，而不是全库的 c/a
    await cmds.cmdMusicNext();
    expect(audioEngine.currentName).toBe("b.mp3");
    // 上一首也只在集合内：b 的上一首是 d（集合最后一首）
    await cmds.cmdMusicPrev();
    expect(audioEngine.currentName).toBe("d.mp3");

    // 自动播完推进（ended → advance）同样只在集合内
    await internal.advance();
    expect(audioEngine.currentName).toBe("b.mp3");
  });

  it("随机模式只在播放集合内抽歌（集合 2 首时必然切到另一首）", async () => {
    const { audioEngine, cmds } = await loadEngine();
    audioEngine.setPlaylist(TRACKS);
    await cmds.cmdMusicSetPlayMode({ mode: "shuffle" });
    await cmds.cmdMusicSetPlaylist({ songs: ["b.mp3", "d.mp3"] });
    await cmds.cmdMusicPlaySong({ songName: "b.mp3" });

    for (let i = 0; i < 8; i++) {
      const before = audioEngine.currentName;
      await cmds.cmdMusicNext();
      const after = audioEngine.currentName;
      expect(["b.mp3", "d.mp3"]).toContain(after);
      expect(after).not.toBe(before);
    }
  });

  it("单曲循环自动播完重复当前歌；当前歌不在集合内时回落到集合第一首", async () => {
    const { audioEngine, cmds, internal } = await loadEngine();
    audioEngine.setPlaylist(TRACKS);
    await cmds.cmdMusicSetPlayMode({ mode: "loop" });
    await cmds.cmdMusicSetPlaylist({ songs: ["b.mp3", "d.mp3"] });

    await cmds.cmdMusicPlaySong({ songName: "d.mp3" });
    await internal.advance();
    expect(audioEngine.currentName).toBe("d.mp3");

    // 播放集合外的 a：loop 自动推进按桌面语义回落到集合第一首 b
    await cmds.cmdMusicPlaySong({ songName: "a.mp3" });
    await internal.advance();
    expect(audioEngine.currentName).toBe("b.mp3");
  });

  it("清空播放集合：自动播完停止，手动切歌回落全库", async () => {
    const { audioEngine, cmds, internal } = await loadEngine();
    audioEngine.setPlaylist(TRACKS);
    await cmds.cmdMusicSetPlayMode({ mode: "order" });
    await cmds.cmdMusicSetPlaylist({ songs: ["b.mp3", "d.mp3"] });
    await cmds.cmdMusicPlaySong({ songName: "b.mp3" });

    await cmds.cmdMusicClearPlaylist();
    expect(audioEngine.getActiveQueue()).toEqual([]);

    // 自动播完：不自动切歌（停在当前歌）
    const before = audioEngine.currentName;
    await internal.advance();
    expect(audioEngine.currentName).toBe(before);

    // 手动下一首：回落全库（b 的全库下一首是 c）
    await cmds.cmdMusicNext();
    expect(audioEngine.currentName).toBe("c.mp3");
  });

  it("播放集合去重、过滤不存在的歌；删除/刷新时集合收敛且当前歌按曲名重新定位", async () => {
    const { audioEngine, cmds } = await loadEngine();
    audioEngine.setPlaylist(TRACKS);
    await cmds.cmdMusicSetPlayMode({ mode: "order" });
    await cmds.cmdMusicSetPlaylist({ songs: ["b.mp3", "b.mp3", "不存在.mp3", "c.mp3"] });
    expect(audioEngine.getActiveQueue()).toEqual(["b.mp3", "c.mp3"]);

    await cmds.cmdMusicPlaySong({ songName: "b.mp3" });
    // 删除集合内的非当前歌 c：集合收敛为 [b]
    expect(await audioEngine.deleteSong("c.mp3")).toBe(true);
    expect(audioEngine.getActiveQueue()).toEqual(["b.mp3"]);
    await cmds.cmdMusicNext();
    expect(audioEngine.currentName).toBe("b.mp3");

    // 刷新歌单（c 被移除）：当前歌 b 按下标重定位，不能沿用旧下标指到别的歌
    await cmds.cmdMusicSetPlaylist({ songs: ["b.mp3"] });
    audioEngine.setPlaylist([
      { name: "b.mp3", source: "library" },
      { name: "d.mp3", source: "library" },
    ]);
    expect(audioEngine.currentName).toBe("b.mp3");
    expect(audioEngine.getActiveQueue()).toEqual(["b.mp3"]);

    // 当前歌从刷新后的歌单中消失：index 复位为 -1，不残留旧下标
    audioEngine.setPlaylist([{ name: "d.mp3", source: "library" }]);
    expect(audioEngine.currentName).toBeNull();
  });

  it("删除当前歌时集合剔除该歌；集合被剔空后自动切歌停止", async () => {
    const { audioEngine, cmds, internal } = await loadEngine();
    audioEngine.setPlaylist(TRACKS);
    await cmds.cmdMusicSetPlayMode({ mode: "order" });
    await cmds.cmdMusicSetPlaylist({ songs: ["b.mp3"] });
    await cmds.cmdMusicPlaySong({ songName: "b.mp3" });

    expect(await audioEngine.deleteSong("b.mp3")).toBe(true);
    expect(audioEngine.getActiveQueue()).toEqual([]);
    expect(audioEngine.currentName).toBeNull();

    // 手动播一首集合外的歌后，集合已清空 → 自动播完不再切歌
    await cmds.cmdMusicPlaySong({ songName: "a.mp3" });
    await internal.advance();
    expect(audioEngine.currentName).toBe("a.mp3");
  });

  it("首次播放（toggle）在有播放集合时从集合第一首起播", async () => {
    const { audioEngine, cmds } = await loadEngine();
    audioEngine.setPlaylist(TRACKS);
    await cmds.cmdMusicSetPlaylist({ songs: ["c.mp3", "d.mp3"] });
    await cmds.cmdMusicTogglePlay();
    expect(audioEngine.currentName).toBe("c.mp3");
  });
});

describe("PWA 音乐引擎：标签与歌单元数据", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
    vi.clearAllMocks();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("music_set_song_tags 后主标签/多标签立即生效，requestPlaylist 不会回退到旧标签", async () => {
    const { audioEngine, bus, cmds } = await loadEngine();
    audioEngine.setPlaylist([
      { name: "a.mp3", source: "bundled", tag: "学习", color: "#aaa" },
    ]);
    const events = emittedPlaylists(bus);

    const res = await cmds.cmdMusicSetSongTags({ song: "a.mp3", tags: ["运动", "学习"] });
    expect(res.success).toBe(true);

    // 模拟 store 随后 requestPlaylist() → music_get_playlist
    await cmds.cmdMusicGetPlaylist();
    const last = events[events.length - 1];
    const song = last.songs![0];
    expect(song.tag).toBe("运动");
    expect(song.tags).toEqual(["运动", "学习"]);
    // 本地 meta 也已写入
    const meta = JSON.parse(localStorage.getItem("pomo-pwa:music-meta") || "{}");
    expect(meta.tags["a.mp3"]).toMatchObject({ name: "运动" });
    expect(meta.multiTags["a.mp3"]).toEqual(["运动", "学习"]);
  });

  it("刷新（重新加载引擎 + 旧 manifest）后仍从 localStorage 元数据读出更新后的标签", async () => {
    const first = await loadEngine();
    first.audioEngine.setPlaylist([
      { name: "a.mp3", source: "bundled", tag: "学习", color: null },
    ]);
    await first.cmds.cmdMusicSetSongTags({ song: "a.mp3", tags: ["运动"] });

    // 模拟刷新：重新 import 引擎与命令（内存 override 清空），manifest 仍是旧标签
    vi.resetModules();
    const second = await loadEngine();
    second.audioEngine.setPlaylist([
      { name: "a.mp3", source: "bundled", tag: "学习", color: null },
    ]);
    const events = emittedPlaylists(second.bus);
    await second.cmds.cmdMusicGetPlaylist();
    const song = events[events.length - 1].songs![0];
    expect(song.tag).toBe("运动");
    expect(song.tags).toEqual(["运动"]);
  });

  it("清空标签时回退为「自定义」，不会回到 manifest 旧标签", async () => {
    const { audioEngine, bus, cmds } = await loadEngine();
    audioEngine.setPlaylist([{ name: "a.mp3", source: "bundled", tag: "学习" }]);
    const events = emittedPlaylists(bus);
    await cmds.cmdMusicSetSongTags({ song: "a.mp3", tags: [] });
    await cmds.cmdMusicGetPlaylist();
    expect(events[events.length - 1].songs![0].tag).toBe("自定义");
  });

  it("清空标签后不继承 manifest 旧标签的颜色", async () => {
    const { audioEngine, bus, cmds } = await loadEngine();
    audioEngine.setPlaylist([
      { name: "a.mp3", source: "bundled", tag: "运动", color: "#ff9664" },
    ]);
    const events = emittedPlaylists(bus);
    await cmds.cmdMusicSetSongTags({ song: "a.mp3", tags: [] });
    await cmds.cmdMusicGetPlaylist();
    const song = events[events.length - 1].songs![0];
    expect(song.tag).toBe("自定义");
    expect(song.tagColor).toBeNull();
    expect(song.tags).toEqual([]);
  });

  it("旧清单里的对象 tag 在 emit 时被归一化（不渲染成 JSON 对象）", async () => {
    const { audioEngine, bus, cmds } = await loadEngine();
    // 模拟历史 manifest：tag 被错误写成 {name,color} 对象；多值 tags/path 由新清单提供
    audioEngine.setPlaylist([
      {
        name: "legacy.mp3",
        source: "library",
        tag: { name: "运动", color: "#ff9664" } as unknown as string,
        color: null,
      },
      {
        name: "v2.mp3",
        source: "bundled",
        tag: "主题曲",
        color: null,
        tags: ["主题曲", "学习"],
        path: "内置",
      },
    ]);
    const events = emittedPlaylists(bus);
    await cmds.cmdMusicGetPlaylist();
    const songs = events[events.length - 1].songs!;
    const legacy = songs.find((s) => s.name === "legacy.mp3")!;
    expect(legacy.tag).toBe("运动");
    expect(legacy.tagColor).toBe("#ff9664");
    expect(legacy.tags).toEqual(["运动"]);

    const v2 = songs.find((s) => s.name === "v2.mp3")!;
    expect(v2.tag).toBe("主题曲");
    expect(v2.tags).toEqual(["主题曲", "学习"]);
    expect(v2.path).toBe("内置");
  });

  it("更新主标签后 emit 优先使用元数据颜色（含 customTags 回退）", async () => {
    const { audioEngine, bus, cmds } = await loadEngine();
    audioEngine.setPlaylist([{ name: "a.mp3", source: "library", tag: null }]);
    await cmds.cmdMusicAddCustomTag({ tagName: "专注", color: "#123456" });
    const events = emittedPlaylists(bus);
    await cmds.cmdMusicSetSongTags({ song: "a.mp3", tags: ["专注"] });
    await cmds.cmdMusicGetPlaylist();
    const song = events[events.length - 1].songs![0];
    expect(song.tag).toBe("专注");
    expect(song.tagColor).toBe("#123456");
  });

  it("清单里的目录可被重命名/删除（按引擎路径收敛，刷新后不回退）", async () => {
    const { audioEngine, bus, cmds } = await loadEngine();
    audioEngine.setPlaylist([
      { name: "b1.mp3", source: "bundled", tag: "主题曲", color: null, path: "内置" },
      { name: "b2.mp3", source: "bundled", tag: "学习", color: null, path: "内置" },
      { name: "other.mp3", source: "library", tag: null, path: "我的目录" },
    ]);
    const events = emittedPlaylists(bus);
    await cmds.cmdMusicGetPlaylist();
    expect(events[events.length - 1].songs!.find((s) => s.name === "b1.mp3")!.path).toBe("内置");

    // 重命名清单里的目录：只写 meta 不够，必须把清单路径也迁移到 meta
    const res = await cmds.cmdMusicRenameDir({ oldPath: "内置", newName: "内置迁移" });
    expect(res.success).toBe(true);
    await cmds.cmdMusicGetPlaylist();
    let songs = events[events.length - 1].songs!;
    expect(songs.find((s) => s.name === "b1.mp3")!.path).toBe("内置迁移");
    expect(songs.find((s) => s.name === "b2.mp3")!.path).toBe("内置迁移");
    expect(songs.find((s) => s.name === "other.mp3")!.path).toBe("我的目录");

    // 删除目录：歌曲归「未分类」（显式 "" 覆盖清单路径）
    const del = await cmds.cmdMusicDeleteDir({ path: "内置迁移" });
    expect(del.success).toBe(true);
    await cmds.cmdMusicGetPlaylist();
    songs = events[events.length - 1].songs!;
    expect(songs.find((s) => s.name === "b1.mp3")!.path).toBe("");
    expect(songs.find((s) => s.name === "b2.mp3")!.path).toBe("");
  });
});
