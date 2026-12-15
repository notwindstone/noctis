import { setTimeout as sleep } from "node:timers/promises";

import type { SongInput } from "../../../../../apps/server/src/catalog/catalog";

export const PROVIDER = "bandcamp";
const RECOMMENDATION_LIMIT = 8;

interface Track {
  isrc?: string;
  artist_id?: number;
  id?: number;
  track_id?: number;
  title?: string;
  artist?: string | null;
  duration?: number | null;
  track_num?: number | null;
  private?: boolean | null;
  is_draft?: boolean;
  unreleased_track?: boolean;
}

interface Release {
  band_id?: number;
  label_id?: number;
  id?: number;
  artist?: string;
  art_id?: number;
  is_draft?: boolean;
  is_private_stream?: boolean;
  tralbum_subscriber_only?: boolean;
  album_url?: string;
  album_release_date?: string;
  trackinfo?: Track[];
  current?: {
    id?: number;
    title?: string;
    artist?: string | null;
    private?: boolean | null;
    is_draft?: boolean;
    killed?: boolean | null;
    release_date?: string;
  };
}

export class BandcampError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter = 0,
  ) {
    super(message);
  }
}

export function publicUrl(input: string, base?: string): string | undefined {
  const url = URL.parse(input, base);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password)
    return undefined;
  if (!/^[a-z0-9][a-z0-9-]*\.bandcamp\.com$/.test(url.hostname)) return undefined;
  const path = url.pathname.replace(/\/$/, "") || "/music";
  if (path !== "/music" && !/^\/(?:album|track)\/[a-z0-9-]+$/i.test(path)) return undefined;
  return url.origin + path;
}

const entities: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

function decodeAttribute(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (original, entity: string) => {
    if (!entity.startsWith("#")) return entities[entity.toLowerCase()] ?? original;
    const point = Number(entity.replace(/^#x/i, "0x").replace(/^#/, ""));
    return point <= 1_114_111 ? String.fromCodePoint(point) : original;
  });
}

function pageData<T>(html: string, attribute: "data-tralbum" | "data-band"): T | undefined {
  const match = html.match(new RegExp(`\\s${attribute}="([^"]*)"`));
  if (match) return JSON.parse(decodeAttribute(match[1])) as T;
}

function publicLinks(html: string, page: string): { releases: string[]; recommended: string[] } {
  const releases = new Set<string>();
  const origin = new URL(page).origin;
  const recommended = new Set<string>();
  const discography = page.endsWith("/music");
  function addLink(value: string) {
    const link = URL.parse(value, page);
    if (!link || !/^\/(album|track)\//.test(link.pathname)) return;
    const url = publicUrl(link.href);
    if (!url || url === page) return;
    if (link.searchParams.get("from")?.startsWith("footer-")) recommended.add(url);
    else if (discography && link.origin === origin && !link.searchParams.has("action"))
      releases.add(url);
  }
  // Bandcamp renders only the first part of a large grid as links.
  if (discography) {
    for (const [, attribute] of html.matchAll(/\sdata-client-items="([^"]+)"/gi)) {
      let items: unknown;
      try {
        items = JSON.parse(decodeAttribute(attribute));
      } catch {
        continue;
      }
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (typeof item?.page_url === "string") addLink(item.page_url);
      }
    }
  }
  for (const [, attribute] of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/gi))
    addLink(decodeAttribute(attribute));
  return {
    releases: [...releases],
    recommended: [...recommended].slice(0, RECOMMENDATION_LIMIT),
  };
}

function isPrivate(release: Release): boolean {
  return Boolean(
    release.is_draft ||
    release.current?.is_draft ||
    release.current?.private ||
    release.current?.killed ||
    release.is_private_stream ||
    release.tralbum_subscriber_only,
  );
}

async function readPage(
  url: string,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<{ html: string; url: string }> {
  for (let redirects = 0; redirects < 4; redirects++) {
    signal.throwIfAborted();
    const response = await request(url, {
      headers: { accept: "text/html", "user-agent": "Noctis Bandcamp Indexer/1.0" },
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.status >= 300 && response.status < 400) {
      const redirect = publicUrl(response.headers.get("location") ?? "", url);
      await response.body?.cancel();
      if (!redirect || redirect === url)
        throw new Error("Bandcamp redirected outside a public release or discography");
      url = redirect;
      await sleep(1000, undefined, { signal });
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      const retryHeader = response.headers.get("retry-after") ?? "";
      const retryAfter = /^\d+$/.test(retryHeader)
        ? Number(retryHeader) * 1000
        : Date.parse(retryHeader) - Date.now();
      throw new BandcampError(
        `Bandcamp returned HTTP ${response.status}`,
        response.status,
        Number.isFinite(retryAfter) ? retryAfter : 0,
      );
    }
    const html = await response.text();
    if (/<title>\s*Client Challenge/i.test(html)) {
      throw new BandcampError("Bandcamp returned a browser challenge", 403);
    }
    return { html, url };
  }
  throw new Error("Bandcamp redirected too many times");
}

function startsWithArtist(credit: string, name: string): boolean {
  return (
    credit.toLowerCase() === name.toLowerCase() ||
    (credit.toLowerCase().startsWith(name.toLowerCase()) &&
      /^(?:, | (?:feat\.?|featuring|&|and) )/i.test(credit.slice(name.length)))
  );
}

function songOf(
  track: Track,
  release: Release,
  artist: string,
  identity: NonNullable<SongInput["identity"]>,
): SongInput | undefined {
  const id = track.track_id ?? track.id;
  const rawTitle = track.title?.trim();
  const prefix = track.artist?.trim();
  const title =
    prefix && rawTitle?.startsWith(prefix + " - ")
      ? rawTitle.slice(prefix.length + 3).trim()
      : rawTitle;
  if (
    !id ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    !title ||
    track.private ||
    track.is_draft ||
    track.unreleased_track
  )
    return undefined;
  const displayArtist = track.artist?.trim() || release.artist?.trim() || artist;
  const primary =
    identity.albumArtistId && startsWithArtist(displayArtist, artist) ? artist : displayArtist;
  const date = release.album_release_date ?? release.current?.release_date;
  const year = date ? new Date(date).getUTCFullYear() : Number.NaN;
  return {
    title,
    artist: primary,
    displayArtist,
    additionalArtists: [],
    identity: {
      ...identity,
      artistId:
        track.artist_id?.toString() ?? (primary === artist ? identity.albumArtistId : undefined),
      isrcs: track.isrc ? [track.isrc] : [],
    },
    album: release.current?.title?.trim(),
    albumArtist: artist,
    track: track.track_num ?? undefined,
    year: Number.isFinite(year) ? year : undefined,
    duration: track.duration && track.duration > 0 ? track.duration : undefined,
    cover: release.art_id ? `https://f4.bcbits.com/img/a${release.art_id}_10.jpg` : undefined,
    source: { provider: PROVIDER, externalId: `${PROVIDER}:track:${id}` },
  };
}

export interface CrawlPage {
  songs: SongInput[];
  releases: string[];
  related: string[];
}

export async function crawlPage(
  url: string,
  signal: AbortSignal,
  request = fetch,
): Promise<CrawlPage> {
  const page = await readPage(url, signal, request);
  const links = publicLinks(page.html, page.url);
  if (page.url.endsWith("/music")) {
    return { songs: [], releases: links.releases, related: links.recommended };
  }

  let releasePage = page;
  let release = pageData<Release>(page.html, "data-tralbum");
  if (!release?.trackinfo || isPrivate(release)) {
    return { songs: [], releases: [], related: [] };
  }
  const artistPage = new URL("/music", page.url).href;
  const related = [artistPage, ...links.recommended];
  let onlyTrack: number | undefined;
  const albumUrl = release.album_url && publicUrl(release.album_url, page.url);
  if (page.url.includes("/track/") && albumUrl && albumUrl !== page.url) {
    onlyTrack = release.current?.id ?? release.id;
    related.unshift(albumUrl);
    await sleep(1000, undefined, { signal });
    const album = await readPage(albumUrl, signal, request);
    const complete = pageData<Release>(album.html, "data-tralbum");
    if (complete?.trackinfo && !isPrivate(complete)) {
      release = complete;
      releasePage = album;
    }
  }

  const owner = pageData<{ name?: string; id?: number; is_label?: boolean }>(
    releasePage.html,
    "data-band",
  );
  const credit =
    release.artist?.trim() ||
    release.current?.artist?.trim() ||
    (!owner?.is_label && owner?.name?.trim());
  if (!credit) return { songs: [], releases: [], related };
  const ownerId = owner?.id ?? release.band_id;
  const labelId = release.label_id ?? (owner?.is_label ? ownerId : undefined);
  const ownerName = owner?.name?.trim();
  const creditedOwner =
    ownerId && ownerId !== labelId && ownerName && startsWithArtist(credit, ownerName);
  const albumArtistId = creditedOwner ? String(ownerId) : undefined;
  const artist = creditedOwner ? ownerName : credit;
  const releaseId = release.current?.id ?? release.id;
  const identity = {
    ownerId: ownerId?.toString(),
    labelId: labelId?.toString(),
    albumArtistId,
    releaseId: releaseId
      ? `${releasePage.url.includes("/album/") ? "album" : "track"}:${releaseId}`
      : releasePage.url,
  };
  const tags = [
    ...releasePage.html.matchAll(/<a\b[^>]*\bclass="[^"]*\btag\b[^"]*"[^>]*>([^<]{1,100})<\/a>/gi),
  ]
    .map(match => decodeAttribute(match[1]).trim())
    .filter(Boolean);
  const songs = (release.trackinfo ?? [])
    .filter(track => !onlyTrack || (track.track_id ?? track.id) === onlyTrack)
    .map(track => songOf(track, release, artist, identity))
    .filter(song => song !== undefined)
    .map(song => ({ ...song, tags: [...new Set(tags)] }));
  return { songs, releases: [], related };
}
