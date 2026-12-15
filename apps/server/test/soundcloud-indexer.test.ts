import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";

import { login, startTestServer, statusOf, type TestServer } from "./helpers";

const EXAMPLE = path.join(import.meta.dir, "../../../examples/plugins/server/soundcloud-indexer");
const ROUTE = "/api/plugins/soundcloud-indexer";
const API = "https://api-v2.soundcloud.com";
const CLIENT_ID = "a".repeat(32);
const TITLE = "Fixture Signal";
const TRACK = {
  kind: "track",
  id: 21,
  title: TITLE,
  sharing: "public",
  publisher_metadata: { artist: "Fixture Artist", album_title: "Fixture Album" },
  duration: 30_000,
  full_duration: 142_000,
  artwork_url: "https://i1.sndcdn.com/artworks-fixture-large.jpg",
  genre: "Ambient",
  tag_list: 'instrumental "field recordings" instrumental',
};

let server: TestServer;
let token: string;

beforeAll(async () => {
  server = await startTestServer({}, async dataDirectory => {
    const directory = path.join(dataDirectory, "plugins");
    await mkdir(directory, { recursive: true });
    await cp(EXAMPLE, path.join(directory, "soundcloud-indexer"), { recursive: true });
  });
  token = await login(server);
});

afterAll(async () => {
  await server?.close();
});

function call(route: string, body?: unknown, bearer = token): Promise<Response> {
  const headers = bearer ? { authorization: `Bearer ${bearer}` } : undefined;
  return server.fetch(
    new Request(
      `http://noctis.test${route}`,
      body === undefined
        ? { headers }
        : {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    ),
  );
}

async function finished(): Promise<{ state: string; indexed: number; error: string | null }> {
  for (let attempt = 0; attempt < 120; attempt++) {
    const response = await call(`${ROUTE}/status`);
    const status = (await response.json()) as {
      state: string;
      indexed: number;
      error: string | null;
    };
    if (status.state !== "running") return status;
    await Bun.sleep(25);
  }
  throw new Error("SoundCloud import did not finish in time");
}

function mockSoundCloud(
  respond: (url: URL) => Response,
): ReturnType<typeof spyOn<typeof globalThis, "fetch">> {
  const mockFetch = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin === "https://soundcloud.com") {
      return new Response('<script src="https://a-v2.sndcdn.com/assets/fixture.js"></script>');
    }
    if (url.origin === "https://a-v2.sndcdn.com") return new Response(`client_id:"${CLIENT_ID}"`);
    expect(url.origin).toBe(API);
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    return respond(url);
  };
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(mockFetch, { preconnect: fetch.preconnect }),
  );
}

test("guards the import and status routes and validates seeds", async () => {
  expect(await statusOf(call(`${ROUTE}/status`, undefined, ""))).toBe(403);
  expect(await statusOf(call(`${ROUTE}/import`, { query: "ambient" }, ""))).toBe(403);
  for (const body of [
    {},
    { query: " " },
    { url: "https://example.com/fixture" },
    { url: "https://soundcloud.com/fixture/private/s-secret" },
    { url: "https://soundcloud.com/fixture", query: "ambient" },
  ]) {
    expect(await statusOf(call(`${ROUTE}/import`, body))).toBe(400);
  }
  expect(await statusOf(call(`${ROUTE}/import`, { query: "ambient", limit: 501 }))).toBe(422);
});

test("indexes paginated public metadata, deduplicates tracks and advertises the SoundCloud client source", async () => {
  const upstream = mockSoundCloud(url => {
    if (url.searchParams.has("cursor")) {
      return Response.json({ collection: [TRACK, { ...TRACK, id: 22, title: "Fixture Echo" }] });
    }
    expect(url.pathname).toBe("/search/tracks");
    expect(url.searchParams.get("q")).toBe("fixture");
    return Response.json({
      collection: [TRACK, { ...TRACK, id: 99, sharing: "private" }],
      next_href: `${API}/search/tracks?cursor=next&client_id=stale`,
    });
  });
  try {
    expect(await statusOf(call(`${ROUTE}/import`, { query: "fixture", limit: 2 }))).toBe(202);
    expect(await statusOf(call(`${ROUTE}/import`, { query: "fixture" }))).toBe(409);
    expect(await finished()).toEqual({ state: "completed", indexed: 2, error: null });

    const search = await call(`/rest/search3?apiKey=${token}&query=fixture%20signal&f=json`);
    const body = (await search.json()) as {
      "subsonic-response": { searchResult3: { song: { id: string }[] } };
    };
    const [song] = body["subsonic-response"].searchResult3.song;
    expect(song).toMatchObject({
      title: TITLE,
      artist: "Fixture Artist",
      album: "Fixture Album",
      duration: 142,
      genre: "Ambient",
    });

    const indexed = await server.services.catalog.song(song.id, 0);
    expect(indexed?.tags).toEqual(["instrumental", "field recordings"]);
    expect(indexed?.cover).toBe("https://i1.sndcdn.com/artworks-fixture-t500x500.jpg");

    const sources = await call(`/api/noctis/v1/songs/${song.id}/sources`);
    expect(await sources.json()).toMatchObject({
      stream: null,
      sources: [
        {
          provider: "soundcloud",
          externalId: "soundcloud:21",
          clientService: "soundcloud",
          clientPlugin: "soundcloud",
        },
      ],
    });

    expect(await statusOf(call(`${ROUTE}/import`, { query: "fixture", limit: 1 }))).toBe(202);
    expect(await finished()).toMatchObject({ state: "completed", indexed: 1 });
    expect(await server.services.catalog.sources(song.id)).toHaveLength(1);
  } finally {
    upstream.mockRestore();
  }
});

test("resolves a playlist and hydrates track stubs", async () => {
  const upstream = mockSoundCloud(url => {
    switch (url.pathname) {
      case "/resolve": {
        expect(url.searchParams.get("url")).toBe("https://soundcloud.com/fixture/sets/list");
        return Response.json({ kind: "playlist", id: 63 });
      }
      case "/playlists/63": {
        return Response.json({ tracks: [{ id: TRACK.id }] });
      }
      case "/tracks": {
        expect(url.searchParams.get("ids")).toBe(String(TRACK.id));
        return Response.json([TRACK]);
      }
      default: {
        throw new Error(`Unexpected request for ${url.pathname}`);
      }
    }
  });
  try {
    expect(
      await statusOf(
        call(`${ROUTE}/import`, {
          url: "https://soundcloud.com/fixture/sets/list?utm_source=share",
        }),
      ),
    ).toBe(202);
    expect(await finished()).toEqual({ state: "completed", indexed: 1, error: null });
  } finally {
    upstream.mockRestore();
  }
});

test("fills the catalog from an authorized Noctis search when enabled", async () => {
  const previous = process.env.SOUNDCLOUD_INDEX_SEARCHES;
  process.env.SOUNDCLOUD_INDEX_SEARCHES = "true";
  try {
    await server.restart();
  } finally {
    if (previous === undefined) delete process.env.SOUNDCLOUD_INDEX_SEARCHES;
    else process.env.SOUNDCLOUD_INDEX_SEARCHES = previous;
  }
  token = await login(server);

  let searches = 0;
  const upstream = mockSoundCloud(url => {
    searches++;
    expect(url.pathname).toBe("/search/tracks");
    expect(url.searchParams.get("q")).toBe("Fixture Discovery");
    return Response.json({
      collection: [{ ...TRACK, id: 23, title: "Fixture Discovery" }],
      next_href: `${API}/search/tracks?cursor=next`,
    });
  });
  try {
    const search = (): Promise<Response> =>
      call(`/rest/search3?apiKey=${token}&query=Fixture%20Discovery&f=json`);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await search();
      expect(await response.json()).toMatchObject({
        "subsonic-response": {
          searchResult3: { song: [expect.objectContaining({ title: "Fixture Discovery" })] },
        },
      });
    }
    expect(searches).toBe(1);
    expect(await finished()).toEqual({ state: "completed", indexed: 1, error: null });
  } finally {
    upstream.mockRestore();
  }
});

test("repairs joined credits by source without changing song IDs and keeps known comma names intact", async () => {
  const damagedCredit = "Example Producer, Example Guest";
  const songId = await server.services.catalog.upsertSong({
    title: "Featured track",
    artist: damagedCredit,
    source: { provider: "soundcloud", externalId: "soundcloud:707" },
  });
  const featured = {
    ...TRACK,
    id: 707,
    title: "Featured track",
    user: { username: "Example Producer" },
    publisher_metadata: { artist: damagedCredit },
  };
  const comma = {
    ...TRACK,
    id: 708,
    title: "Solo track",
    user: { username: "Tyler, The Creator" },
    publisher_metadata: { artist: "Tyler, The Creator" },
  };
  const upstream = mockSoundCloud(() => Response.json({ collection: [featured, comma] }));
  try {
    expect(await statusOf(call(`${ROUTE}/import`, { query: "featured track" }))).toBe(202);
    await finished();

    const song = await call(`/rest/getSong?apiKey=${token}&id=${songId}&f=json`);
    expect(await song.json()).toMatchObject({
      "subsonic-response": {
        song: {
          id: songId,
          displayArtist: damagedCredit,
          artists: [{ name: "Example Producer" }, { name: "Example Guest" }],
        },
      },
    });
    const artists = await server.services.catalog.artists();
    expect(artists.map(artist => artist.name)).toContain("Tyler, The Creator");
    expect(artists.map(artist => artist.name)).not.toContain(damagedCredit);
    const guest = artists.find(artist => artist.name === "Example Guest");
    expect(guest?.album_count).toBe(1);
    expect(await server.services.catalog.artistAlbums(guest!.id)).toHaveLength(1);
    const results = await server.services.catalog.search("featured track", {
      artist: [0, 0],
      album: [0, 0],
      song: [10, 0],
    });
    expect(results.songs.map(result => result.id)).toEqual([songId]);
  } finally {
    upstream.mockRestore();
  }
});
