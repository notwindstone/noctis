import type { Catalog, SongInput } from "../../../../../../apps/server/src/catalog/catalog";
import { artworkAt, numericId, SOURCE, trackId } from "./public";
import type { PublicApi } from "./server-api";

export interface Resource {
  kind?: string;
  id?: number | string;
  sharing?: string;
  title?: string;
  user_id?: number | string;
  user?: { id?: number | string; username?: string; avatar_url?: string };
  publisher_metadata?: { artist?: string; album_title?: string; isrc?: string };
  artwork_url?: string | null;
  release_date?: string | null;
  duration?: number;
  full_duration?: number;
  genre?: string;
  tag_list?: string;
  tracks?: Resource[];
}

export interface ResourcePage<T = Resource> {
  collection: T[];
  next_href?: string | null;
}

export function isPublic(resource: Resource): boolean {
  return !resource.sharing || resource.sharing === "public";
}

const FEATURE = /\s+(?:featuring|feat\.?|ft\.?)\s+/i;

function artistCredit(
  track: Resource,
): Pick<SongInput, "artist" | "additionalArtists" | "displayArtist"> {
  const uploader = track.user?.username?.trim();
  const credit = track.publisher_metadata?.artist?.trim();
  if (!credit || credit.toLowerCase() === uploader?.toLowerCase()) {
    return { artist: uploader || "Unknown artist" };
  }

  // SoundCloud stores credited artists as free text, including comma-separated names.
  // Keep the uploader's exact artist name intact when it contains a comma.
  if (!FEATURE.test(credit) && (!uploader || !credit.startsWith(uploader + ", ")))
    return { artist: credit };
  const creditParts = credit.split(FEATURE);
  const titleHasMultipleGuests = /\b(?:feat\.|ft\.|featuring)\s+[^)]*\s&\s/i.test(
    track.title ?? "",
  );
  const names = creditParts.flatMap((part, index) => {
    if (part.toLowerCase() === uploader?.toLowerCase()) return [part];
    const separator = index > 0 && titleHasMultipleGuests ? /,\s+|\s+(?:and|&)\s+/i : /,\s+/;
    return part
      .split(separator)
      .map(name => name.trim())
      .filter(Boolean);
  });
  const [artist, ...additionalArtists] = names;
  return artist && additionalArtists.length > 0
    ? { artist, additionalArtists, displayArtist: credit }
    : { artist: credit };
}

function songOf(track: Resource): SongInput | undefined {
  const id = numericId(track.id);
  const title = track.title?.trim();
  if (track.kind !== "track" || !id || !title || !isPublic(track)) return undefined;

  const duration = track.full_duration ?? track.duration;
  const cover = URL.parse(track.artwork_url || track.user?.avatar_url || "");
  const tags = [...(track.tag_list ?? "").matchAll(/"([^"]+)"|([^\s"]+)/g)].map(
    match => match[1] ?? match[2],
  );
  return {
    title,
    ...artistCredit(track),
    identity: { isrcs: track.publisher_metadata?.isrc ? [track.publisher_metadata.isrc] : [] },
    album: track.publisher_metadata?.album_title?.trim() || undefined,
    year:
      track.release_date && /^\d{4}/.test(track.release_date)
        ? Number(track.release_date.slice(0, 4))
        : undefined,
    duration: duration && Number.isFinite(duration) && duration > 0 ? duration / 1000 : undefined,
    cover:
      cover?.protocol === "https:" && cover.hostname.endsWith(".sndcdn.com")
        ? artworkAt(cover.href)
        : undefined,
    genre: track.genre?.trim() || undefined,
    tags: [...new Set(tags)],
    source: { provider: SOURCE, externalId: trackId(id) },
  };
}

export function createTrackIndexer(
  catalog: Pick<Catalog, "upsertSong">,
): (track: Resource) => Promise<boolean> {
  const seen = new Set<string>();
  return async track => {
    const song = songOf(track);
    if (!song || seen.has(song.source.externalId)) return false;
    await catalog.upsertSong(song, { matchSource: true });
    seen.add(song.source.externalId);
    return true;
  };
}

export async function hydrateTracks(
  api: PublicApi,
  tracks: Resource[],
  signal: AbortSignal,
): Promise<Resource[]> {
  const ids = [
    ...new Set(
      tracks.filter(track => !track.title && isPublic(track)).map(track => numericId(track.id)),
    ),
  ].filter(Boolean);
  if (ids.length === 0) return tracks;
  const full = await api<Resource[]>("/tracks", signal, { ids: ids.join(",") });
  const byId = new Map(full.map(track => [numericId(track.id), track]));
  return tracks.map(track => (isPublic(track) ? (byId.get(numericId(track.id)) ?? track) : track));
}
