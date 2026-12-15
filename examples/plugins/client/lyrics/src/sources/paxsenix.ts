import { finishTimes, parseAny } from "../parse";
import { settings } from "../state";
import type { LyricsSource, Query } from "../types";
import { asText, cleanTitle, hasNativeHttp, http } from "../util";

function extract(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value))
    return value
      .map(entry => extract(entry))
      .filter(Boolean)
      .join("\n");
  if (!value || typeof value !== "object") return "";
  const object = value as Record<string, unknown>;
  for (const key of [
    "lyrics",
    "lrc",
    "content",
    "data",
    "text",
    "plainLyrics",
    "syncedLyrics",
    "line",
    "lyric",
  ]) {
    const result = extract(object[key]);
    if (result) return result;
  }
  return "";
}

/** Paxsenix wraps Apple Music, Spotify, Musixmatch and other catalogues behind one API. */
export const paxsenix: LyricsSource = {
  id: "paxsenix",
  name: "Paxsenix",
  description: "Multi-catalogue lyrics proxy. Needs an API key from Paxsenix.",
  native: true,
  async get(query: Query) {
    const key = settings.paxsenixKey.trim();
    if (!key) return null;
    if (!hasNativeHttp()) throw new Error("Paxsenix needs the app HTTP client");
    const params = new URLSearchParams({
      q: `${cleanTitle(query.title)} ${query.artists[0] ?? ""}`,
    });
    if (query.duration) params.set("d", String(Math.round(query.duration)));
    const reply = await http(`https://api.paxsenix.org/lyrics/lrcget?${params}`, {
      headers: { authorization: `Bearer ${key}` },
    });
    if (reply.status === 404) return null;
    if (reply.status < 200 || reply.status >= 300)
      throw new Error(`Paxsenix answered ${reply.status}`);
    const raw = extract(reply.data) || asText(reply.data);
    const parsed = parseAny(raw);
    return parsed.lines.length > 0
      ? {
          source: "paxsenix",
          sourceName: "Paxsenix",
          lines: parsed.sync === "none" ? parsed.lines : finishTimes(parsed.lines, query.duration),
          sync: parsed.sync,
        }
      : null;
  },
};
