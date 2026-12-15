import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { parseManifest, writePluginArchive } from "@noctis/plugin-core";

import { login, startTestServer, statusOf, wav, type TestServer } from "./helpers";

const LOCAL_LIBRARY = nodePath.join(import.meta.dir, "../../../examples/plugins/server/local-library");

let server: TestServer;
let key = "";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;

const rest = (
  endpoint: string,
  params: Record<string, string | string[]> = {},
  init: RequestInit = {},
) => {
  const url = new URL(`http://noctis.test/rest/${endpoint}`);
  for (const [name, value] of Object.entries(params))
    for (const item of [value].flat()) url.searchParams.append(name, item);
  return server.fetch(new Request(url.href, init));
};
const json = async (
  endpoint: string,
  params: Record<string, string | string[]> = {},
  apiKey = key,
): Promise<Body> => {
  const response = await rest(endpoint, { f: "json", ...(apiKey ? { apiKey } : {}), ...params });
  return ((await response.json()) as { "subsonic-response": Body })["subsonic-response"];
};
async function errorCodeOf(reply: Promise<Body>): Promise<number> {
  const { error } = await reply;
  return error.code;
}

const noctis = (path: string, init: RequestInit & { token?: string; json?: unknown } = {}) =>
  server.fetch(
    new Request(`http://noctis.test/api/noctis/v1${path}`, {
      ...init,
      body: init.json === undefined ? init.body : JSON.stringify(init.json),
      headers: {
        ...(init.json === undefined ? {} : { "content-type": "application/json" }),
        ...(init.token === "" ? {} : { authorization: `Bearer ${init.token ?? key}` }),
      },
    }),
  );

beforeAll(async () => {
  server = await startTestServer({}, async dataDir => {
    const music = nodePath.join(dataDir, "music", "Mitsukiyo", "Blue Archive OST");
    await mkdir(music, { recursive: true });
    await writeFile(
      nodePath.join(music, "01 Luminous Memory.wav"),
      wav({
        INAM: "Luminous Memory",
        IART: "Mitsukiyo",
        IPRD: "Blue Archive OST",
        IGNR: "Soundtrack",
        ICRD: "2021",
        ITRK: "1",
      }),
    );
    await writeFile(
      nodePath.join(music, "02 Unwelcome School.wav"),
      wav({
        INAM: "Unwelcome School",
        IART: "Mitsukiyo",
        IPRD: "Blue Archive OST",
        IGNR: "Soundtrack",
        ICRD: "2021",
        ITRK: "2",
      }),
    );
    await writeFile(nodePath.join(music, "cover.jpg"), "JPEGDATA");
    await mkdir(nodePath.join(dataDir, "music", "Other"), { recursive: true });
    await writeFile(
      nodePath.join(dataDir, "music", "Other", "Night Drive.wav"),
      wav({
        INAM: "Night Drive",
        IART: "Someone Else",
        IPRD: "Roads",
        IGNR: "Synthwave",
        ICRD: "1986",
      }),
    );
    process.env.LOCAL_LIBRARY_DIRS = nodePath.join(dataDir, "music");

    await mkdir(nodePath.join(dataDir, "plugins"), { recursive: true });
    // The real local-library plugin, built from its source.
    const built = await Bun.build({
      entrypoints: [nodePath.join(LOCAL_LIBRARY, "src/server.ts")],
      target: "bun",
      format: "esm",
      external: ["elysia"],
    });
    await writeFile(
      nodePath.join(dataDir, "plugins", "local-library.noctis"),
      writePluginArchive({
        manifest: parseManifest(
          await Bun.file(nodePath.join(LOCAL_LIBRARY, "metadata.json")).json(),
        ),
        server: await built.outputs[0].text(),
      }),
    );
    // A service plugin: one song also found locally (they merge), one only it has, an
    // OpenSubsonic extension, and hooks.
    await writeFile(
      nodePath.join(dataDir, "plugins", "fakemusic.noctis"),
      writePluginArchive({
        manifest: parseManifest({
          name: "Fake Music",
          type: "unrestricted",
          side: "server",
          version: "1.0.0",
        }),
        server: `export default async ({ Plugin, Noctis }) => {
          Plugin.defineProvider('fakemusic', {
            name: 'Fake Music',
            clientService: 'youtube-music',
            clientPlugin: 'youtube-music',
            stream: async ({ source }) => new Response('FAKEAUDIO-' + source.external_id, { headers: { 'content-type': 'audio/webm' } }),
          })
          await Noctis.catalog.upsertSong({ title: 'Luminous Memory', artist: 'Mitsukiyo', album: 'Blue Archive OST',
            source: { provider: 'fakemusic', externalId: 'yt-123', contentType: 'audio/webm', suffix: 'webm', bitrate: 160 } })
          // A provider only clients can play: no stream().
          Plugin.defineProvider('clientonly', { name: 'Client only', clientService: 'client-only-service', clientPlugin: 'client-only' })
          await Noctis.catalog.upsertSong({ title: 'Night Drive', artist: 'Someone Else', album: 'Roads', disc: 1,
            source: { provider: 'clientonly', externalId: 'co-1' } })
          await Noctis.catalog.upsertSong({ title: 'Only Online', artist: 'Mitsukiyo', album: 'Singles',
            source: { provider: 'fakemusic', externalId: 'yt-456', contentType: 'audio/webm', suffix: 'webm', bitrate: 160 } })
          Plugin.subsonic.extension('noctisHello', [1])
          Plugin.subsonic.endpoint('getNoctisHello', ({ user, can }) => ({ hello: { user: user.name, admin: can('*') } }))
          Plugin.permissions.define('fakemusic.premium', 'Lossless from Fake Music')
          Plugin.subscribe('hook::onSubsonic::after', (call) => { if (call.endpoint === 'ping') call.response.pluginWasHere = true })
          Plugin.subscribe('hook::onSources::after', (result) => {
            result.sources.push({ key: 'mirror:1', provider: 'mirror', name: 'A mirror', externalId: '1', stream: null,
              clientService: 'mirror-service', clientPlugin: 'mirror', install: null, lossless: false })
          })
          Plugin.subscribe('hook::onRecommend::after', async (result) => {
            const id = (await Noctis.catalog.search('Only Online', { artist: [0, 0], album: [0, 0], song: [1, 0] })).songs[0]?.id
            if (id) result.songIds = [id, ...result.songIds.filter((other) => other !== id)]
          })
        }`,
      }),
    );
  });
  // Wait for the local library's startup scan.
  while (
    server.services.scanners.status().scanning ||
    server.services.scanners.status().count === 0
  )
    await Bun.sleep(20);
  key = await login(server);
});

afterAll(async () => {
  // Restarting the fixture can start a background scan that still needs the database.
  while (server.services.scanners.status().scanning) await Bun.sleep(20);
  delete process.env.LOCAL_LIBRARY_DIRS;
  await server.close();
});

describe("auth", () => {
  test("only API keys: legacy Subsonic auth is refused", async () => {
    const reply = await json("ping");
    expect(reply.status).toBe("ok");
    expect(await errorCodeOf(json("ping", { u: "sensei", p: "correct-horse" }, ""))).toBe(42);
    expect(
      await errorCodeOf(
        json("ping", { u: "sensei", p: `enc:${Buffer.from("correct-horse").toString("hex")}` }, ""),
      ),
    ).toBe(42);
    expect(await errorCodeOf(json("ping", { u: "sensei", t: "abc", s: "salt" }, ""))).toBe(42);
    expect(await errorCodeOf(json("ping", { u: "sensei" }))).toBe(42);
    expect(await errorCodeOf(json("ping", {}, "nk_nope"))).toBe(44);
    expect(await errorCodeOf(json("ping", {}, ""))).toBe(10);
  });

  test("no JSONP", async () => {
    const response = await rest("ping", { apiKey: key, f: "jsonp", callback: "steal" });
    expect(response.headers.get("content-type")).toContain("xml");
  });

  test("extensions are listed without auth, including a plugin's", async () => {
    const body = await json("getOpenSubsonicExtensions", {}, "");
    expect(body.openSubsonic).toBe(true);
    expect(body.openSubsonicExtensions.map((ext: { name: string }) => ext.name)).toEqual([
      "apiKeyAuthentication",
      "formPost",
      "indexBasedQueue",
      "noctis",
      "noctisHello",
    ]);
  });

  test("sessions: logout and password changes revoke them", async () => {
    const extra = await login(server);
    const reply = await json("ping", {}, extra);
    expect(reply.status).toBe("ok");
    await noctis("/auth/logout", { method: "POST", token: extra });
    expect(await errorCodeOf(json("ping", {}, extra))).toBe(44);

    await noctis("/admin/users", {
      method: "POST",
      json: { username: "hoshino", password: "whale-and-shark", groups: ["users"] },
    });
    const hers = await login(server, "hoshino", "whale-and-shark");
    const reply3 = await json("ping", {}, hers);
    expect(reply3.status).toBe("ok");
    await noctis("/admin/users/hoshino", { method: "PATCH", json: { password: "a-new-password" } });
    expect(await errorCodeOf(json("ping", {}, hers))).toBe(44);
  });
});

describe("groups and permissions", () => {
  test("a user with fewer permissions, and the admin API", async () => {
    // A group that may browse but not download.
    expect(
      await statusOf(
        noctis("/admin/groups/listeners", {
          method: "PUT",
          json: { description: "Browse and stream", permissions: ["library.read", "stream"] },
        }),
      ),
    ).toBe(200);
    expect(
      await statusOf(
        noctis("/admin/groups/bad", { method: "PUT", json: { permissions: ["nope"] } }),
      ),
    ).toBe(400);
    await noctis("/admin/users", {
      method: "POST",
      json: { username: "arona", password: "shittim-chest", groups: ["listeners"] },
    });
    const arona = await login(server, "arona", "shittim-chest");

    const reply = await json("search3", { query: "Unwelcome" });
    const song = reply.searchResult3.song[0];
    expect(await statusOf(rest("stream", { id: song.id, apiKey: arona }))).toBe(200);
    expect(await errorCodeOf(json("download", { id: song.id }, arona))).toBe(50);
    expect(await errorCodeOf(json("star", { id: song.id }, arona))).toBe(50);
    expect(await statusOf(noctis("/admin/users", { token: arona }))).toBe(403);

    const response2 = await noctis("/me", { token: arona });
    const me = (await response2.json()) as Body;
    expect(me.groups).toEqual(["listeners"]);
    const response3 = await noctis("/admin/permissions");
    const permissions = ((await response3.json()) as { name: string }[]).map(
      permission => permission.name,
    );
    expect(permissions).toContain("fakemusic.premium");
    expect(permissions).toContain("local-library.manage");
    const reply4 = await json("getNoctisHello");
    expect(reply4.hello).toEqual({ user: "sensei", admin: true });
  });

  test("admins can't lock themselves out", async () => {
    expect(
      await statusOf(
        noctis("/admin/users/sensei", { method: "PATCH", json: { groups: ["users"] } }),
      ),
    ).toBe(400);
    expect(await statusOf(noctis("/admin/groups/admins", { method: "DELETE" }))).toBe(400);
  });
});

describe("browsing", () => {
  test("artists, albums and merged songs", async () => {
    const reply = await json("getArtists");
    const artists = reply.artists.index.flatMap((index: Body) =>
      index.artist.map((artist: Body) => artist.name),
    );
    expect(artists).toEqual(["Mitsukiyo", "Someone Else"]);
    const reply2 = await json("search3", { query: "Mitsukiyo" });
    const mitsukiyo = reply2.searchResult3.artist[0];
    const { artist } = await json("getArtist", { id: mitsukiyo.id });
    expect(artist.album.map((album: Body) => album.name).sort()).toEqual([
      "Blue Archive OST",
      "Singles",
    ]);
    const ost = artist.album.find((album: Body) => album.name === "Blue Archive OST");
    const { album } = await json("getAlbum", { id: ost.id });
    expect(album.song.map((song: Body) => `${song.track} ${song.title}`)).toEqual([
      "1 Luminous Memory",
      "2 Unwelcome School",
    ]);
    expect(album.year).toBe(2021);
    // The local lossless WAV beats the plugin's 160 kbps source.
    expect(album.song[0].suffix).toBe("wav");
  });

  test("lists, genres, random songs, search, XML", async () => {
    const reply = await json("getAlbumList2", { type: "alphabeticalByName", size: "10" });
    expect(reply.albumList2.album.map((album: Body) => album.name)).toEqual([
      "Blue Archive OST",
      "Roads",
      "Singles",
    ]);
    const reply2 = await json("getAlbumList2", {
      type: "byYear",
      fromYear: "1980",
      toYear: "1990",
    });
    expect(reply2.albumList2.album.map((album: Body) => album.name)).toEqual(["Roads"]);
    const reply3 = await json("getGenres");
    expect(reply3.genres.genre.map((genre: Body) => genre.value)).toEqual([
      "Soundtrack",
      "Synthwave",
    ]);
    const reply4 = await json("getRandomSongs", { size: "50" });
    expect(reply4.randomSongs.song).toHaveLength(4);
    const reply5 = await json("search3", { query: "drive" });
    expect(reply5.searchResult3.song[0].title).toBe("Night Drive");
    // Words can come from different fields: artist and title, in any order.
    const { searchResult3: mixed } = await json("search3", { query: "mitsukiyo memory" });
    expect(mixed.song.map((song: Body) => song.title)).toEqual(["Luminous Memory"]);
    const reply7 = await json("search3", { query: "school unwelcome mitsukiyo" });
    expect(reply7.searchResult3.song.map((song: Body) => song.title)).toEqual(["Unwelcome School"]);
    const reply8 = await json("search3", { query: "mitsukiyo nothing-like-this" });
    expect(reply8.searchResult3.song ?? []).toEqual([]);
    const response = await rest("getGenres", { apiKey: key });
    const xml = await response.text();
    expect(xml).toContain('<genre songCount="2" albumCount="1">Soundtrack</genre>');
  });
});

describe("media", () => {
  test("a local file, with Range", async () => {
    const reply = await json("search3", { query: "Unwelcome" });
    const song = reply.searchResult3.song[0];
    const full = await rest("stream", { id: song.id, apiKey: key });
    const { byteLength: size } = await full.arrayBuffer();
    expect(size).toBe(song.size);
    const part = await rest(
      "stream",
      { id: song.id, apiKey: key },
      { headers: { range: "bytes=0-99" } },
    );
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 0-99/${size}`);
  });

  test("cover art from the album folder", async () => {
    const reply = await json("search3", { query: "Luminous" });
    const song = reply.searchResult3.song[0];
    const response = await rest("getCoverArt", { id: song.coverArt, apiKey: key });
    expect(await response.text()).toBe("JPEGDATA");
  });

  test("cover art asked for again comes from memory, the same bytes and type", async () => {
    const reply = await json("search3", { query: "Luminous" });
    const song = reply.searchResult3.song[0];
    const first = await rest("getCoverArt", { id: song.coverArt, apiKey: key });
    const again = await rest("getCoverArt", { id: song.coverArt, apiKey: key, size: "64" });
    expect(await again.text()).toBe(await first.text());
    expect(again.headers.get("content-type")).toBe(first.headers.get("content-type"));
    expect(again.headers.get("cache-control")).toContain("max-age");
  });

  test("one exact source", async () => {
    const reply = await json("search3", { query: "Luminous" });
    const song = reply.searchResult3.song[0];
    const response = await rest("stream", { id: song.id, apiKey: key, source: "fakemusic:yt-123" });
    expect(await response.text()).toBe("FAKEAUDIO-yt-123");
    expect(await errorCodeOf(json("stream", { id: song.id, source: "nope:1" }))).toBe(70);
  });
});

describe("play queues and bookmarks", () => {
  test("save and restore a queue", async () => {
    const reply = await json("getAlbumList2", { type: "alphabeticalByName" });
    const songs = reply.albumList2.album;
    const reply2 = await json("getAlbum", { id: songs[0].id });
    const tracks = reply2.album.song.map((song: Body) => song.id);
    expect(await json("getPlayQueue")).not.toHaveProperty("playQueue");
    await json("savePlayQueue", {
      id: tracks,
      current: tracks[1],
      position: "42000",
      c: "test-client",
    });
    const { playQueue: queue } = await json("getPlayQueue");
    expect(queue.entry.map((song: Body) => song.id)).toEqual(tracks);
    expect(queue.current).toBe(tracks[1]);
    expect(queue.position).toBe(42_000);
    expect(queue.changedBy).toBe("test-client");

    // By index: the same song twice is fine.
    await json("savePlayQueueByIndex", {
      id: [tracks[0], tracks[0], tracks[1]],
      currentIndex: "1",
      position: "5",
    });
    const { playQueueByIndex: byIndex } = await json("getPlayQueueByIndex");
    expect(byIndex.currentIndex).toBe(1);
    expect(byIndex.entry).toHaveLength(3);
    expect(
      await errorCodeOf(json("savePlayQueueByIndex", { id: tracks[0], currentIndex: "4" })),
    ).toBe(0);
  });

  test("bookmarks", async () => {
    const reply = await json("search3", { query: "Night Drive" });
    const song = reply.searchResult3.song[0];
    await json("createBookmark", { id: song.id, position: "90500", comment: "the drop" });
    const reply2 = await json("getBookmarks");
    let bookmarks = reply2.bookmarks.bookmark;
    expect(bookmarks).toHaveLength(1);
    expect(bookmarks[0]).toMatchObject({
      position: 90_500,
      comment: "the drop",
      username: "sensei",
    });
    expect(bookmarks[0].entry.id).toBe(song.id);
    await json("createBookmark", { id: song.id, position: "1000" });
    const reply3 = await json("getBookmarks");
    expect(reply3.bookmarks.bookmark[0].position).toBe(1000);
    await json("deleteBookmark", { id: song.id });
    const reply4 = await json("getBookmarks");
    bookmarks = reply4.bookmarks.bookmark ?? [];
    expect(bookmarks).toHaveLength(0);
    expect(await errorCodeOf(json("createBookmark", { id: "so-nope", position: "1" }))).toBe(70);
  });
});

describe("annotation and playlists", () => {
  test("star, scrobble, playlists", async () => {
    const reply = await json("getRandomSongs", { size: "10" });
    const songs = reply.randomSongs.song as Body[];
    await json("star", { id: songs[0].id, albumId: songs[0].albumId });
    const { starred2: starred } = await json("getStarred2");
    expect(starred.song[0].id).toBe(songs[0].id);
    await json("scrobble", { id: songs[1].id });
    await json("scrobble", { id: songs[1].id, submission: "false" });
    const reply3 = await json("getSong", { id: songs[1].id });
    expect(reply3.song.playCount).toBe(1);
    const { playlist: created } = await json("createPlaylist", {
      name: "Mix",
      songId: [songs[0].id, songs[1].id],
    });
    await json("updatePlaylist", {
      playlistId: created.id,
      songIdToAdd: songs[2].id,
      songIndexToRemove: "0",
    });
    const reply5 = await json("getPlaylist", { id: created.id });
    expect(reply5.playlist.entry.map((song: Body) => song.id)).toEqual([songs[1].id, songs[2].id]);
    await json("deletePlaylist", { id: created.id });
    const reply6 = await json("getPlaylists");
    expect(reply6.playlists.playlist ?? []).toHaveLength(0);
  });
});

describe('sources ("Play from")', () => {
  test("every source of a song, plus what plugins add", async () => {
    const reply = await json("search3", { query: "Luminous" });
    const song = reply.searchResult3.song[0];
    const response = await noctis(`/songs/${song.id}/sources`);
    const body = (await response.json()) as Body;
    expect(body.stream).toBe(`/rest/stream?id=${song.id}`);
    expect(
      body.sources.map((source: Body) => [
        source.provider,
        source.lossless,
        source.clientService,
        source.clientPlugin,
        Boolean(source.stream),
      ]),
    ).toEqual([
      ["local", true, null, null, true],
      ["fakemusic", false, "youtube-music", "youtube-music", true],
      ["mirror", false, "mirror-service", "mirror", false],
    ]);
    expect(body.sources[1].stream).toBe(`/rest/stream?id=${song.id}&source=fakemusic%3Ayt-123`);
    // The local source id doesn't reveal server paths.
    expect(body.sources[0].externalId).toMatch(
      /^[0-9a-f]{10}\/Mitsukiyo\/Blue Archive OST\/01 Luminous Memory\.wav$/,
    );
  });

  test("client-only providers: listed for Noctis clients, never streamed by the server", async () => {
    const reply = await json("search3", { query: "Night Drive" });
    const song = reply.searchResult3.song[0];
    const response = await noctis(`/songs/${song.id}/sources`);
    const body = (await response.json()) as Body;
    const clientOnly = body.sources.find((source: Body) => source.provider === "clientonly");
    expect(clientOnly).toMatchObject({
      stream: null,
      clientService: "client-only-service",
      clientPlugin: "client-only",
    });
    expect(await errorCodeOf(json("stream", { id: song.id, source: "clientonly:co-1" }))).toBe(70);
  });

  test("many songs at once", async () => {
    const reply = await json("getRandomSongs", { size: "10" });
    const ids = (reply.randomSongs.song as Body[]).map(song => song.id);
    const response = await noctis("/sources", {
      method: "POST",
      json: { ids: [...ids, "so-nope"] },
    });
    const body = (await response.json()) as Body;
    expect(Object.keys(body.songs).sort()).toEqual([...ids].sort());
    expect(await statusOf(noctis("/sources", { method: "POST", token: "", json: { ids } }))).toBe(
      401,
    );
  });
});

describe("plugins", () => {
  test("extension endpoint, hooks on responses and recommendations", async () => {
    const reply = await json("ping");
    expect(reply.pluginWasHere).toBe(true);
    const response = await noctis("/recommendations?limit=3");
    const body = (await response.json()) as { songs: Body[] };
    expect(body.songs[0].title).toBe("Only Online");
    expect(await statusOf(noctis("/recommendations", { token: "" }))).toBe(401);
  });

  test("local library: admin-only directories, rescans keep the catalog consistent", async () => {
    const response = await server.fetch(
      new Request("http://noctis.test/api/plugins/local-library/directories"),
    );
    expect(response.status).toBe(403);
    const response2 = await server.fetch(
      new Request("http://noctis.test/api/plugins/local-library/directories", {
        headers: { authorization: `Bearer ${key}` },
      }),
    );
    const listed = (await response2.json()) as Body;
    expect(listed.directories).toEqual([nodePath.join(server.dataDir, "music")]);
    expect(await server.services.catalog.counts()).toEqual({ songs: 4, albums: 3, artists: 2 });
    await rm(nodePath.join(server.dataDir, "music", "Other"), { recursive: true });
    await json("startScan");
    while (server.services.scanners.status().scanning) await Bun.sleep(20);
    await Bun.sleep(50);
    // Night Drive's local file is gone, but the song stays: a plugin also provides it.
    expect(await server.services.catalog.counts()).toEqual({ songs: 4, albums: 3, artists: 2 });
    const reply = await json("search3", { query: "Night Drive" });
    const nightDrive = reply.searchResult3.song[0];
    const sources2 = await server.services.catalog.sources(nightDrive.id);
    expect(sources2.map(source => source.provider)).toEqual(["clientonly"]);
  });
});

describe("guests", () => {
  test("instances without accounts: browse and stream, nothing per-user", async () => {
    await server.restart({ NOCTIS_GUEST_ACCESS: "true" });
    const reply = await json("ping", {}, "");
    expect(reply.status).toBe("ok");
    const reply2 = await json("search3", { query: "Luminous" }, "");
    const song = reply2.searchResult3.song[0];
    expect(await statusOf(rest("stream", { id: song.id }))).toBe(200);
    expect(await errorCodeOf(json("star", { id: song.id }, ""))).toBe(50);
    expect(await errorCodeOf(json("getPlayQueue", {}, ""))).toBe(50);
    expect(await errorCodeOf(json("download", { id: song.id }, ""))).toBe(50);
    const response2 = await noctis("/me", { token: "" });
    expect(((await response2.json()) as Body).guest).toBe(true);
  });
});
