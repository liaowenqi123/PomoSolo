/**
 * 音乐清单与歌曲类型
 * 部门：PWA部门 —— 2026-08 PWA 第一版
 */

export interface ManifestSong {
  /** 歌名（含扩展名，与桌面端一致，如 "番茄小宇宙 - 番茄钟.mp3"） */
  name: string;
  /**
   * bundled=内置离线曲目（/tracks）；library=服务器托管曲库（/music）；
   * local=P2P 收到后落盘的本地歌曲（IDB blob，运行时由 engine.registerLocalSong 登记，
   * 清单本身不会产生该值）。
   */
  source: "bundled" | "library" | "local";
  /**
   * 主标签（学习/运动/休息/主题曲…）。
   * 构建脚本已把 tags.json 的三种历史形状（字符串 / {name,color} / {tags,path,source}）
   * 归一化为字符串；运行时读取仍会再兜底一次（见 manifest.ts normalizeManifestSongTag）。
   */
  tag?: string | null;
  /** 标签颜色 */
  color?: string | null;
  /** 多值标签（tags.json v2 的 tags；缺省时由 tag 推导） */
  tags?: string[];
  /** 目录归属（tags.json v2 的 path；"" = 未分类） */
  path?: string;
}

export interface MusicManifest {
  version: number;
  songs: ManifestSong[];
}
