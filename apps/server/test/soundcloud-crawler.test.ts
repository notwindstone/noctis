import { expect, spyOn, test } from "bun:test";
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";

import { login, startTestServer, statusOf, type TestServer } from "./helpers";

const EXAMPLE = path.join(import.meta.dir, "../../../examples/plugins/server/soundcloud-indexer");
const ROUTE = "/api/plugins/soundcloud-indexer";
const TRACK = { kind: "track", sharing: "public" };

function call(
  server: TestServer,
  route: string,
  token?: string,
  body?: unknown,
): Promise<Response> {
  const headers = token ? { authorization: `Bearer ${token}` } : undefined;
  return server.fetch(
    new Request(
      `http://noctis.test${ROUTE}${route}`,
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

async function waitForVisit(server: TestServer, token: string, visited: number): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const response = await call(server, "/crawl/status", token);
    const state = (await response.json()) as { visited: number; enabled: boolean };
    if (state.enabled && state.visited >= visited) return;
    await Bun.sleep(50);
  }
  throw new Error("SoundCloud crawler did not finish in time");
}

test("crawls from a playlist through artists, albums and recommendations and resumes the saved queue", async () => {
  const priorCrawl = process.env.SOUNDCLOUD_CRAWL;
  const priorInterval = process.env.SOUNDCLOUD_CRAWL_INTERVAL_MS;
  process.env.SOUNDCLOUD_CRAWL = "true";
  process.env.SOUNDCLOUD_CRAWL_INTERVAL_MS = "1000";

  const source = { ...TRACK, id: 90, title: "Crawl seed", user: { id: 9002 } };
  const albumTrack = { ...TRACK, id: 91, title: "Crawl album", user: { id: 9003 } };
  const related = { ...TRACK, id: 92, title: "Crawl related", user: { id: 9004 } };
  const repost = { ...TRACK, id: 93, title: "Crawl repost", user: { id: 9007 } };
  const requests: string[] = [];
  const fetchResource = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin === "https://soundcloud.com") {
      return new Response(`client_id:"${"a".repeat(32)}"`);
    }
    expect(url.origin).toBe("https://api-v2.soundcloud.com");
    requests.push(url.pathname);
    if (url.pathname === "/resolve") return Response.json({ kind: "playlist", id: 9001 });
    if (url.pathname === "/playlists/9001") return Response.json({ tracks: [source] });
    if (url.pathname === "/users/9002/albums") {
      return Response.json({ collection: [{ kind: "playlist", id: 9005 }] });
    }
    if (url.pathname === "/users/9002/playlists_without_albums") {
      return Response.json({ collection: [{ kind: "playlist", id: 9006, sharing: "private" }] });
    }
    if (url.pathname === "/stream/users/9002/reposts")
      return Response.json({ collection: [{ track: repost }] });
    if (url.pathname === "/playlists/9005") return Response.json({ tracks: [albumTrack] });
    if (url.pathname === "/tracks/90/related") return Response.json({ collection: [related] });
    if (
      url.pathname.startsWith("/users/") ||
      url.pathname.startsWith("/stream/users/") ||
      url.pathname.endsWith("/related")
    ) {
      return Response.json({ collection: [] });
    }
    throw new Error(`Unexpected request for ${url.pathname}`);
  };
  const upstream = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fetchResource, { preconnect: fetch.preconnect }),
  );

  let server: TestServer | undefined;
  try {
    server = await startTestServer({}, async dataDirectory => {
      const directory = path.join(dataDirectory, "plugins");
      await mkdir(directory, { recursive: true });
      await cp(EXAMPLE, path.join(directory, "soundcloud-indexer"), { recursive: true });
    });
    let token = await login(server);
    expect(await statusOf(call(server, "/crawl/status"))).toBe(403);
    expect(
      await statusOf(
        call(server, "/import", token, { url: "https://soundcloud.com/fixture/sets/seed" }),
      ),
    ).toBe(202);
    await waitForVisit(server, token, 1);

    await server.restart();
    token = await login(server);
    await waitForVisit(server, token, 8);
    expect(requests).toContain("/users/9003/tracks");
    expect(requests).not.toContain("/playlists/9006");
    expect(requests.filter(requestPath => requestPath === "/playlists/9001")).toHaveLength(2);

    const search = await server.services.catalog.search("crawl", {
      artist: [0, 0],
      album: [0, 0],
      song: [10, 0],
    });
    expect(search.songs.map(song => song.title).sort()).toEqual([
      "Crawl album",
      "Crawl related",
      "Crawl repost",
      "Crawl seed",
    ]);
  } finally {
    await server?.close();
    upstream.mockRestore();
    if (priorCrawl === undefined) delete process.env.SOUNDCLOUD_CRAWL;
    else process.env.SOUNDCLOUD_CRAWL = priorCrawl;
    if (priorInterval === undefined) delete process.env.SOUNDCLOUD_CRAWL_INTERVAL_MS;
    else process.env.SOUNDCLOUD_CRAWL_INTERVAL_MS = priorInterval;
  }
}, 35_000);
