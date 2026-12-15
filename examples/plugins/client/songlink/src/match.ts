interface Track {
  trackId: number;
  trackName: string;
  artistName: string;
  collectionName?: string;
  trackTimeMillis?: number;
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function isTrack(value: unknown): value is Track {
  if (!value || typeof value !== "object") return false;
  const track = value as Partial<Track>;
  return (
    typeof track.trackId === "number" &&
    Number.isSafeInteger(track.trackId) &&
    track.trackId > 0 &&
    typeof track.trackName === "string" &&
    typeof track.artistName === "string" &&
    (track.collectionName === undefined || typeof track.collectionName === "string") &&
    (track.trackTimeMillis === undefined || typeof track.trackTimeMillis === "number")
  );
}

export function matchTrack(
  song: { title: string; artists: { name: string }[]; album?: { name: string }; duration?: number },
  data: unknown,
): Track | undefined {
  if (!data || typeof data !== "object" || !("results" in data) || !Array.isArray(data.results)) {
    throw new Error("Invalid iTunes response");
  }
  const title = normalize(song.title);
  const artist = normalize(song.artists[0]?.name ?? "");
  if (!artist || !title) return;
  const album = normalize(song.album?.name ?? "");
  let best: Track | undefined;
  let bestScore = -1;
  for (const track of data.results.filter(isTrack)) {
    if (normalize(track.trackName) !== title) continue;
    const credit = normalize(track.artistName);
    if (
      credit !== artist &&
      !track.artistName.split(/, | & | feat\. /i).some(name => normalize(name) === artist)
    )
      continue;
    const difference =
      song.duration && track.trackTimeMillis
        ? Math.abs(song.duration - track.trackTimeMillis / 1000)
        : undefined;
    if (difference !== undefined && difference > 6) continue;
    const score =
      (album && album === normalize(track.collectionName ?? "") ? 10 : 0) +
      (credit === artist ? 2 : 0) +
      (difference === undefined ? 0 : 7 - difference);
    if (score > bestScore) {
      best = track;
      bestScore = score;
    }
  }
  return best;
}
