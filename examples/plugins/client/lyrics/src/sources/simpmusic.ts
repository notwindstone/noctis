import { finishTimes, parseAny } from "../parse";
import type { LyricsSource, Query } from "../types";
import { hasNativeHttp, http } from "../util";

interface Track {
  duration?: number;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

/** SimpMusic's YouTube-ID catalogue, one of ArchiveTune's native providers. */
export const simpmusic: LyricsSource = {
  id: "simpmusic",
  name: "SimpMusic",
  description: "YouTube-ID lyrics catalogue. Needs the app (not the browser).",
  native: true,
  async get(query: Query) {
    if (!hasNativeHttp()) throw new Error("SimpMusic blocks browsers (CORS); it works in the apps");
    if (!query.song.id || (query.song.source && query.song.source !== "youtube-music")) return null;
    const reply = await http(
      `https://api-lyrics.simpmusic.org/v1/${encodeURIComponent(query.song.id)}`,
    );
    if (reply.status !== 200) return null;
    const tracks = [
      ...((
        reply.data as {
          success?: boolean;
          data?: Track[];
        }
      )?.data ?? []),
    ].sort(
      (a, b) =>
        Math.abs((a.duration ?? 0) - (query.duration ?? 0)) -
        Math.abs((b.duration ?? 0) - (query.duration ?? 0)),
    );
    const track = tracks[0];
    const raw = track?.syncedLyrics ?? track?.plainLyrics;
    if (!raw) return null;
    const parsed = parseAny(raw);
    return parsed.lines.length > 0
      ? {
          source: "simpmusic",
          sourceName: "SimpMusic",
          lines: parsed.sync === "none" ? parsed.lines : finishTimes(parsed.lines, query.duration),
          sync: parsed.sync,
        }
      : null;
  },
};
