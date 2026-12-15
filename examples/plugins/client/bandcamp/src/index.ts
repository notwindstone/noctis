import { SEARCH_URL, searchBody, searchHits, type SearchHit } from "../../../bandcamp-discovery";
import { offerMatches } from "../../matched-playback";
import {
  albumId,
  artistDisco,
  artistId,
  artAt,
  BandcampError,
  embedAlbum,
  kindOf,
  permalinkOf,
  rawId,
  refreshStream,
  rememberPermalink,
  requestPage,
  SOURCE,
  tagSearch,
  toAlbumItem,
  toSong,
  trackId,
  type EmbedAlbum,
} from "./api";
import type {
  ArtistPage,
  CollectionPage,
  HomeResult,
  Item,
  PluginScope,
  QueuePage,
  RadioSeed,
  SearchResult,
  Section,
  ServiceDefinition,
  Song,
  StreamInfo,
} from "./host";
import { Noctis } from "./host";

const { StreamError } = Noctis.libs.stream;

// A neutral UA: over HTTP/2, 'Mozilla/*' user agents get Fastly's Client Challenge
// on Bandcamp's shared domain, any other UA passes (a quirk of their bot filter).
const UA_H = { "user-agent": "Noctis/1.0 (Bandcamp plugin)", accept: "text/html,*/*" };

/** Home sections from tags people actually browse. */
const GENRES = [
  { tag: "electronic", title: "Electronic" },
  { tag: "hip-hop-rap", title: "Hip-Hop" },
  { tag: "rock", title: "Rock" },
  { tag: "ambient", title: "Ambient" },
  { tag: "jazz", title: "Jazz" },
  { tag: "experimental", title: "Experimental" },
  { tag: "metal", title: "Metal" },
  { tag: "folk", title: "Folk" },
  { tag: "punk", title: "Punk" },
  { tag: "soul-r-b", title: "Soul & R&B" },
];

const section = (
  id: string,
  title: string,
  items: (Item | null)[],
  layout: Section["layout"] = "carousel",
  strapline?: string,
): Section[] => {
  const list = items.filter((item): item is Item => item !== null);
  return list.length > 0 ? [{ id, title, items: list, layout, strapline }] : [];
};

const embedCache = new Map<string, EmbedAlbum>();
const remember = (key: string, embed: EmbedAlbum) => {
  embedCache.delete(key);
  embedCache.set(key, embed);
  for (const old of embedCache.keys()) {
    if (embedCache.size <= 24) break;
    embedCache.delete(old);
  }
};

/** An EmbedAlbum for "bandcamp:album:N" or "bandcamp:track:N" ids. */
async function embedOf(id: string): Promise<EmbedAlbum> {
  const kind = kindOf(id) === "track" ? "track" : "album";
  const key = `${kind}:${rawId(id)}`;
  const cached = embedCache.get(key);
  if (cached) return cached;
  const embed = await embedAlbum(rawId(id), kind as "album" | "track");
  remember(key, embed);
  return embed;
}

async function getCollection({ id }: { id: string }): Promise<CollectionPage> {
  const embed = await embedOf(id);
  rememberPermalink(id, embed.linkback);
  const songs = embed.tracks.map(track => toSong(embed, track));
  return {
    id,
    kind: "album",
    title: embed.title || embed.artist,
    subtitle: [embed.artist, embed.publishDate?.match(/\d{4}/)?.[0]].filter(Boolean).join(" • "),
    thumbnail: artAt(embed.artId),
    artists: [
      {
        ...(embed.subdomain ? { id: artistId(embed.subdomain) } : {}),
        name: embed.artist || "Unknown artist",
      },
    ],
    year: embed.publishDate?.match(/\d{4}/)?.[0],
    songs,
    hasMore: false,
    sections: [],
  };
}

async function getArtist({ id }: { id: string }): Promise<ArtistPage> {
  const subdomain = rawId(id);
  const disco = await artistDisco(subdomain);
  const items: (Item | null)[] = disco.albums.map(
    entry =>
      ({
        type: "album",
        source: SOURCE,
        id: entry.kind === "album" ? albumId(entry.id) : trackId(entry.id),
        title: entry.title,
        artists: [{ id: artistId(subdomain), name: disco.name }],
        thumbnail: artAt(entry.artId),
      }) as Item,
  );
  return {
    id,
    name: disco.name,
    description: disco.bio,
    thumbnail: artAt(disco.artId),
    sections: section("all", "Discography", items, "list"),
  };
}

const SEARCH_TYPES: Record<string, { label: string; param: string }> = {
  all: { label: "All", param: "" },
  album: { label: "Albums", param: "a" },
  artist: { label: "Artists", param: "b" },
  song: { label: "Tracks", param: "t" },
};

function searchItem(hit: SearchHit): Item | null {
  const subdomain = /^https:\/\/([a-z0-9-]+)\.bandcamp\.com(?:\/|$)/i.exec(
    hit.item_url_root ?? hit.item_url_path ?? "",
  )?.[1];
  if (hit.type === "b") {
    if (!subdomain) return null;
    const id = artistId(subdomain);
    rememberPermalink(id, hit.item_url_root);
    return { type: "artist", source: SOURCE, id, name: hit.name, thumbnail: artAt(hit.art_id) };
  }
  if (hit.type === "a") {
    const album = toAlbumItem(hit.id, hit.name, hit.band_name ?? "", hit.art_id, subdomain);
    rememberPermalink(album.id, hit.item_url_path);
    return album;
  }
  const id = trackId(hit.id);
  rememberPermalink(id, hit.item_url_path);
  return {
    type: "song",
    source: SOURCE,
    id,
    title: hit.name,
    artists: [{ name: hit.band_name ?? "Unknown artist" }],
    thumbnail: artAt(hit.art_id),
  };
}

async function lookup(query: string, filter: string): Promise<SearchHit[]> {
  const { server } = Noctis.libs;
  if (server.serverKind.value === "noctis" && server.serverUrl.value) {
    const parameters = new URLSearchParams({ q: query });
    if (filter) parameters.set("type", filter);
    try {
      const response = await server.serverRequest<{ results: SearchHit[] }>(
        `/api/plugins/bandcamp-indexer/search?${parameters}`,
      );
      return response.results;
    } catch (error) {
      if (!(error instanceof server.ServerError) || ![401, 403, 404].includes(error.status))
        throw error;
    }
  }

  const response = (await requestPage(SEARCH_URL, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(searchBody(query, filter)),
  })) as { status?: number; data?: unknown };
  if (response.status !== 200)
    throw new BandcampError(`Bandcamp search answered HTTP ${response.status}`);
  return searchHits(response.data);
}

async function searchQuery({
  query,
  type,
}: {
  query: string;
  type: string;
}): Promise<SearchResult> {
  const wanted = SEARCH_TYPES[type]?.param ?? "";
  // A leading # switches from music search to tag suggestions.
  if (query.trim().startsWith("#")) {
    const tags = await tagSearch(query.trim().slice(1));
    return {
      sections: section(
        "tags",
        "Tags",
        tags.map(
          tag =>
            ({
              type: "playlist",
              source: SOURCE,
              id: `${SOURCE}:tag:${tag.norm}`,
              title: `#${tag.name}`,
              subtitle: `${new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(tag.count)} releases`,
            }) as Item,
        ),
        "list",
      ),
      items: [],
      hasMore: false,
    };
  }
  const text = query.trim();
  if (text.length < 2) return { sections: [], items: [], hasMore: false };
  const hits = await lookup(text, wanted);
  return {
    sections: [],
    items: hits.map(hit => searchItem(hit)).filter(item => item !== null),
    hasMore: false,
  };
}

async function getTagListing({ id }: { id: string }): Promise<CollectionPage> {
  const tag = rawId(id);
  const response = (await requestPage(`https://bandcamp.com/tag/${encodeURIComponent(tag)}`, {
    headers: UA_H,
  }).catch(() => null)) as { status?: number; data?: unknown } | null;
  const html = String(response?.data ?? "");
  const albums: Item[] = [];
  for (const match of html.matchAll(
    /data-item-id="album-(\d+)"[\s\S]{0,3000}?<a[^>]+href="https:\/\/([a-z0-9-]+)\.bandcamp\.com(\/album\/[^"]+)"[\s\S]{0,1500}?<p[^>]*class="[^"]*title[^"]*"[^>]*>\s*([^<]{1,200}?)\s*</g,
  )) {
    const artId = /img src="[^"]*img\/a(\d+)_/.exec(match[0])?.[1];
    albums.push(
      toAlbumItem(match[1], match[4].trim(), match[2], artId ? Number(artId) : undefined, match[2]),
    );
    if (albums.length >= 40) break;
  }
  if (albums.length === 0) {
    throw new BandcropTagError(tag);
  }
  return {
    id,
    kind: "playlist",
    title: `#${tag}`,
    subtitle: `${albums.length} releases`,
    artists: [],
    songs: [],
    hasMore: false,
    sections: section("albums", "Albums", albums, "list"),
  };
}

class BandcropTagError extends BandcampError {
  constructor(tag: string) {
    super(
      `Bandcamp bot-checks its #${tag} page for apps, so it may only open in a browser. Search and artist pages still work here`,
    );
  }
}

/** Verified streamable albums (embed-checked; artist, title and art come live
 * from Bandcamp at load time). */
const FEATURED = [
  "bandcamp:album:1349219244", // C418 — Minecraft - Volume Alpha
  "bandcamp:album:251082545", // TENGGER — Earthing
  "bandcamp:album:2492763022", // TENGGER
  "bandcamp:album:270284268", // Cloudkicker — Solitude
  "bandcamp:album:3270222563", // Cloudkicker — Things You Can't Change
  "bandcamp:album:2520712207", // Cloudkicker — 2026_folder1
  "bandcamp:album:1594691916", // Boards of Canada — Free Remixes (Vol 2)
  "bandcamp:album:3075750591", // Massive Attack — Free Remixes (Vol 1)
];

const settled = async <T>(promise: Promise<T>): Promise<T | null> => {
  try {
    return await promise;
  } catch {
    return null;
  }
};

async function loadHome(): Promise<HomeResult> {
  const results = await Promise.all(
    FEATURED.map(async id => {
      const embed = await settled(embedOf(id));
      if (!embed?.linkback && !embed) return null;
      rememberPermalink(id, embed.linkback);
      return toAlbumItem(
        embed.albumId,
        embed.title || embed.artist,
        embed.artist,
        embed.artId,
        embed.subdomain || undefined,
      );
    }),
  );
  const featured = results.filter((item): item is Item => item !== null);
  return {
    sections: [
      ...section("featured", "Featured releases", featured),
      ...section(
        "genres",
        "Browse tags",
        GENRES.map(
          genre =>
            ({
              type: "playlist",
              source: SOURCE,
              id: `${SOURCE}:tag:${genre.tag}`,
              title: genre.title,
              subtitle: `#${genre.tag}`,
            }) as Item,
        ),
        "carousel",
      ),
    ],
    filters: [],
    selectedFilter: null,
    hasMore: false,
  };
}

function shuffle<T>(list: T[]): T[] {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const swap = copy[i];
    copy[i] = copy[j];
    copy[j] = swap;
  }
  return copy;
}

async function artistSongs(subdomain: string): Promise<Song[]> {
  const disco = await artistDisco(subdomain);
  const songs: Song[] = [];
  for (const entry of disco.albums.slice(0, 12)) {
    try {
      const embed = await embedAlbum(entry.id, entry.kind);
      songs.push(...embed.tracks.filter(track => track.file).map(track => toSong(embed, track)));
    } catch {
      // removed / purchase-only releases: skip
    }
    if (songs.length >= 60) break;
  }
  return songs;
}

const queue = {
  async start({ playlistId }: { playlistId?: string }): Promise<QueuePage> {
    const value = String(playlistId ?? "");
    if (value.startsWith("artist-shuffle:")) {
      const songs = await artistSongs(value.slice("artist-shuffle:".length));
      return { songs: shuffle(songs) };
    }
    return { songs: [] };
  },
  async radio(seed: RadioSeed): Promise<QueuePage> {
    // A radio from any seed: play the seed, then more from its artist.
    const [first] = seed.kind === "song" ? [seed.song] : [];
    if (first) {
      const subdomain = first.artists
        ?.find(artist => artist.id?.startsWith(`${SOURCE}:artist:`))
        ?.id?.split(":")
        .pop();
      const tracks = subdomain ? await artistSongs(subdomain) : [];
      const more = tracks.filter(song => song.id !== first.id);
      return { songs: [first, ...shuffle(more)] };
    }
    const album = seed.kind === "album" ? seed.album : null;
    const collection = seed.kind === "playlist" ? seed.playlist : album;
    if (collection) {
      const page = await getCollection({ id: collection.id });
      return { songs: page.songs };
    }
    return { songs: [] };
  },
};

function expiry(url: string) {
  const seconds = Number(new URL(url).searchParams.get("ts"));
  return seconds > 0 ? seconds * 1000 : Date.now() + 60 * 60_000;
}

async function resolveStream({ song }: { song: Song }): Promise<StreamInfo> {
  const id = rawId(song.id);
  if (!/^\d+$/.test(id)) throw new StreamError("Invalid Bandcamp track ID");
  // Server songs keep the server album ID when the player switches sources.
  const album = song.album?.id;
  const cached = album?.match(/^bandcamp:album:(\d+)$/)?.[1];
  let file = cached
    ? embedCache.get(`album:${cached}`)?.tracks.find(track => String(track.id) === id)?.file
    : undefined;
  if (!file || expiry(file) <= Date.now() + 60_000) {
    const embed = await embedAlbum(id, "track");
    file = embed.tracks.find(track => String(track.id) === id)?.file;
    rememberPermalink(song.id, embed.linkback);
  }
  if (!file) throw new StreamError("This track has no public Bandcamp stream");
  if (expiry(file) <= Date.now() + 60_000) {
    file = (await refreshStream(file)) ?? undefined;
    if (!file || expiry(file) <= Date.now())
      throw new StreamError("Bandcamp couldn't renew this stream");
  }
  return { url: file, mimeType: "audio/mpeg", bitrate: 128_000, expiresAt: expiry(file) };
}

async function playbackSearch(query: string, fallback: boolean, title: string): Promise<Song[]> {
  if (fallback && (title === query || title.length < 2)) return [];
  const hits = await lookup((fallback ? title : query).slice(0, 200), "t");
  return hits.map(hit => searchItem(hit)).filter((item): item is Song => item?.type === "song");
}

const service: ServiceDefinition = {
  name: "Bandcamp",
  icon: "camping",
  home: { load: loadHome },
  search: {
    filters: [
      { id: "all", label: "All" },
      { id: "album", label: "Albums" },
      { id: "artist", label: "Artists" },
      { id: "song", label: "Tracks" },
    ],
    query: searchQuery,
  },
  albums: { get: getCollection },
  playlists: { get: getTagListing },
  artists: { get: getArtist },
  queue,
  streams: { resolve: resolveStream },
  links: {
    share: item =>
      permalinkOf(item.id) ??
      (item.type === "artist" ? `https://${rawId(item.id)}.bandcamp.com` : undefined),
  },
  thumbnails: {
    resize: (url, size) =>
      /f4\.bcbits\.com\/img\/a\d+_/.test(url) ? artAt(/a(\d+)_/.exec(url)?.[1], size) : undefined,
  },
};

export default function bandcamp({ Plugin }: PluginScope) {
  let stopMatching: (() => void) | undefined;
  const attach = () => {
    Plugin.defineService(SOURCE, service);
    stopMatching ??= offerMatches(Noctis, SOURCE, playbackSearch);
  };
  const detach = () => {
    stopMatching?.();
    stopMatching = undefined;
    Plugin.removeService(SOURCE);
  };
  Plugin.subscribe("lifecycle::disable", detach);
  Plugin.subscribe("lifecycle::dirty-enable", attach);
  attach();
}
