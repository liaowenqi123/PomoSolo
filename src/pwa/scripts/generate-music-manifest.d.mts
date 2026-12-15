/**
 * 类型声明：供 vitest 测试直接 import 生成器纯函数（脚本本身是 .mjs，不参与 vue-tsc 检查）。
 */
export interface NormalizedSongRecord {
  tags: string[];
  tag: string | null;
  color: string | null;
  path: string;
}

export interface ManifestSongEntry {
  name: string;
  source: "bundled" | "library";
  tag: string | null;
  color: string | null;
  tags: string[];
  path: string;
}

export const BUNDLED: Set<string>;

export function normalizeSongRecord(
  value: unknown,
  customTags?: Record<string, unknown>,
): NormalizedSongRecord;

export function buildManifestSongs(
  files: string[],
  rawTags?: Record<string, unknown>,
): ManifestSongEntry[];
