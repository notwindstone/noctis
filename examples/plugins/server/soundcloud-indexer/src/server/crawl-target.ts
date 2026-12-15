import { numericId } from "./public";
import { SoundCloudError, type PublicApi } from "./server-api";
import { hydrateTracks, isPublic, type Resource, type ResourcePage } from "./tracks";

export interface CrawlTarget {
  kind: "artist" | "playlist" | "related";
  id: string;
}

export const targetKey = ({ kind, id }: CrawlTarget): string => `${kind}:${id}`;

export function artistTarget(id: Resource["id"]): CrawlTarget[] {
  const value = numericId(id);
  return value ? [{ kind: "artist", id: value }] : [];
}

export function playlistTarget(resource: Resource): CrawlTarget[] {
  const id = numericId(resource.id);
  return resource.kind === "playlist" && isPublic(resource) && id ? [{ kind: "playlist", id }] : [];
}

export function trackOwner(track: Resource): CrawlTarget[] {
  return artistTarget(track.user?.id ?? track.user_id);
}

export function trackRadio(track: Resource): CrawlTarget[] {
  const id = numericId(track.id);
  return id ? [{ kind: "related", id }] : [];
}

/** Fetch one bounded batch from the public web API. Releases are SoundCloud playlists. */
export async function discover(
  { kind, id }: CrawlTarget,
  api: PublicApi,
  signal: AbortSignal,
): Promise<{ tracks: Resource[]; targets: CrawlTarget[] }> {
  async function collection<T = Resource>(
    path: string,
    limit: number,
    optional = false,
  ): Promise<T[]> {
    try {
      const page = await api<ResourcePage<T>>(path, signal, {
        limit: String(limit),
        linked_partitioning: "1",
      });
      return page.collection.slice(0, limit);
    } catch (error) {
      if (optional && error instanceof SoundCloudError && [404, 410].includes(error.status))
        return [];
      throw error;
    }
  }

  if (kind === "artist") {
    const tracks = await collection(`/users/${id}/tracks`, 25);
    const targets: CrawlTarget[] = [];
    for (const endpoint of ["albums", "playlists_without_albums"]) {
      const sets = await collection(`/users/${id}/${endpoint}`, 6, true);
      targets.push(...sets.flatMap(set => playlistTarget(set)));
    }
    const reposts = await collection<{ track?: Resource; playlist?: Resource }>(
      `/stream/users/${id}/reposts`,
      15,
      true,
    );
    for (const repost of reposts) {
      if (repost.track) tracks.push(repost.track);
      if (repost.playlist) targets.push(...playlistTarget(repost.playlist));
    }
    return { tracks, targets };
  }
  if (kind === "playlist") {
    const playlist = await api<Resource>(`/playlists/${id}`, signal, { representation: "full" });
    if (!isPublic(playlist)) return { tracks: [], targets: [] };
    const tracks = await hydrateTracks(api, (playlist.tracks ?? []).slice(0, 50), signal);
    return { tracks, targets: trackOwner(playlist) };
  }
  return { tracks: await collection(`/tracks/${id}/related`, 25), targets: [] };
}
