import { expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { parseManifest, writePluginArchive } from "@noctis/plugin-core";

import { crawlPage } from "../../../examples/plugins/server/bandcamp-indexer/src/bandcamp";
import { scheduleFor } from "../../../examples/plugins/server/bandcamp-indexer/src/server";
import { PluginJobs } from "../src/plugins/jobs";
import { login, startTestServer, statusOf, type TestServer } from "./helpers";

const EXAMPLE = path.join(import.meta.dir, "../../../examples/plugins/server/bandcamp-indexer");
const ROUTE = "/api/plugins/bandcamp-indexer";
const ARTIST = "https://fixture.bandcamp.com";
const RECOMMENDATION = "https://related.bandcamp.com/album/signal";

function album(artist: string, title: string, id: number, artistCredit?: string): Response {
  const metadata = JSON.stringify({
    artist,
    art_id: 12,
    album_release_date: "25 Oct 2024 00:00:00 GMT",
    current: { title },
    trackinfo: [
      { track_id: id, title: `Track ${id}`, duration: 123, artist: artistCredit, track_num: 1 },
      { track_id: 999, title: "Hidden track", private: true },
    ],
  })
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;");
  return new Response(`<script data-tralbum="${metadata}"></script>
    <a href="${RECOMMENDATION}?from=footer-cc-a123">Recommended release</a>`);
}

async function indexed(
  server: TestServer,
  provider: string,
  id: string,
): Promise<string | undefined> {
  const [stored] = await server.services.sql<{ song_id: string }[]>`
    SELECT song_id FROM song_sources WHERE provider = ${provider} AND external_id = ${id}`;
  return stored?.song_id;
}

async function startIndexer() {
  return startTestServer({}, async dataDirectory => {
    const directory = path.join(dataDirectory, "plugins");
    await mkdir(directory, { recursive: true });
    const build = await Bun.build({
      entrypoints: [path.join(EXAMPLE, "src/server.ts")],
      target: "bun",
    });
    const manifestFile = Bun.file(path.join(EXAMPLE, "metadata.json"));
    const manifest = parseManifest(await manifestFile.json());
    const archive = writePluginArchive({ manifest, server: await build.outputs[0].text() });
    await Bun.write(path.join(directory, "bandcamp-indexer.noctis"), archive);
  });
}

test("imports an artist, resumes its discovery queue and indexes a public recommendation", async () => {
  const priorInterval = process.env.BANDCAMP_CRAWL_INTERVAL_MS;
  process.env.BANDCAMP_CRAWL_INTERVAL_MS = "1000";
  let server: TestServer | undefined;
  const fetched: string[] = [];
  const fetchFixture = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    fetched.push(url);
    if (url.endsWith("/discover/1/discover_web")) return Response.json({ results: [] });
    if (url.endsWith("/bcsearch_public_api/1/autocomplete_elastic")) {
      const query = JSON.parse(String(init?.body)) as { search_text: string };
      if (query.search_text === "Discography Artist") {
        return Response.json({
          auto: {
            results: [
              {
                type: "b",
                id: 880,
                name: "Discography Artist",
                item_url_root: "https://discography.bandcamp.com",
              },
              {
                type: "a",
                id: 881,
                name: "First",
                band_name: "Discography Artist",
                item_url_path: "https://discography.bandcamp.com/album/first",
              },
            ],
          },
        });
      }
      return Response.json({
        auto: {
          results: [
            {
              type: "a",
              id: 777,
              name: "Search Seed",
              band_name: "New Artist",
              item_url_path: ARTIST + "/album/search-seed",
            },
          ],
        },
      });
    }
    if (url === ARTIST + "/album/search-seed") return album("New Artist", "Search Seed", 777);
    if (url === "https://discography.bandcamp.com/music") {
      return new Response(
        '<a href="/album/first">First</a><a href="/album/second">Second</a><a href="/album/third">Third</a>',
      );
    }
    if (url === "https://discography.bandcamp.com/album/first")
      return album("Discography Artist", "First", 881);
    if (url === "https://discography.bandcamp.com/album/second")
      return album("Discography Artist", "Second", 882);
    if (url === "https://discography.bandcamp.com/album/third")
      return album("Discography Artist", "Third", 883);
    if (url === ARTIST + "/music") return new Response('<a href="/album/fixture">Release</a>');
    if (url === ARTIST + "/album/fixture")
      return album("Fixture & Friends", "Fixture album", 11, "Guest");
    if (url === RECOMMENDATION) return album("Another artist", "Signal", 12);
    if (url === "https://related.bandcamp.com/music")
      return new Response('<a href="/album/signal">Release</a>');
    throw new Error(`Unexpected Bandcamp URL ${url}`);
  };
  const upstream = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fetchFixture, { preconnect: fetch.preconnect }),
  );

  try {
    server = await startIndexer();
    let token = await login(server);
    const call = (route: string, url?: string, authorized = true): Promise<Response> =>
      server!.fetch(
        new Request(`http://noctis.test${ROUTE}${route}`, {
          method: url ? "POST" : "GET",
          headers: {
            ...(authorized ? { authorization: `Bearer ${token}` } : {}),
            ...(url ? { "content-type": "application/json" } : {}),
          },
          body: url ? JSON.stringify({ url }) : undefined,
        }),
      );

    expect(await statusOf(call("/status", undefined, false))).toBe(403);
    expect(await statusOf(call("/import", ARTIST, false))).toBe(403);
    expect(await statusOf(call("/import", "http://localhost/music"))).toBe(400);
    expect(await statusOf(call("/import", "https://fixture.bandcamp.com.example.net/music"))).toBe(
      400,
    );
    expect(await statusOf(call("/import", ARTIST))).toBe(202);
    for (let attempt = 0; attempt < 100; attempt++) {
      const reply = await call("/status");
      const status = (await reply.json()) as { visited: number };
      if (status.visited > 0) break;
      await Bun.sleep(25);
    }
    await server.restart();
    token = await login(server);

    for (let attempt = 0; attempt < 200; attempt++) {
      if (await indexed(server, "bandcamp", "bandcamp:track:12")) break;
      await Bun.sleep(25);
    }

    expect(fetched.filter(url => url === ARTIST + "/music")).toHaveLength(1);
    expect(await indexed(server, "bandcamp", "bandcamp:track:12")).toBeDefined();
    expect(await indexed(server, "bandcamp", "bandcamp:track:999")).toBeUndefined();
    const id = await indexed(server, "bandcamp", "bandcamp:track:11");
    expect(await server.services.catalog.song(id!)).toMatchObject({
      artist_name: "Guest",
      album_name: "Fixture album",
      year: 2024,
      duration: 123,
    });
    const albumRow = await server.services.catalog.song(id!);
    expect(await server.services.catalog.album(albumRow!.album_id)).toMatchObject({
      artist_name: "Fixture & Friends",
    });
    expect(server.services.providers.get("bandcamp")).toMatchObject({
      clientService: "bandcamp",
      clientPlugin: "bandcamp",
    });
    const progressive = (query: string, extra = "") =>
      server!.fetch(
        new Request(
          `http://noctis.test/rest/search3?${new URLSearchParams({ apiKey: token, f: "json", query, noctisProgressive: "1" })}${extra}`,
        ),
      );
    const lookups = () => fetched.filter(url => url.includes("autocomplete_elastic")).length;
    await progressive("private query", "&noctisLocal=1");
    expect(lookups()).toBe(0);
    const results = await Promise.all(
      ["Search Seed", "Search Seed", "Discography Artist"].map(query => progressive(query)),
    );
    for (const result of results)
      expect(await result.json()).toMatchObject({ "subsonic-response": { noctisIndexing: true } });
    const search = await server.fetch(
      new Request(
        `http://noctis.test/rest/search3?${new URLSearchParams({ apiKey: token, f: "json", query: "Search Seed" })}`,
      ),
    );
    expect(await search.json()).toMatchObject({
      "subsonic-response": {
        searchResult3: { album: [expect.objectContaining({ name: "Search Seed" })] },
      },
    });
    expect(await indexed(server, "bandcamp", "bandcamp:track:777")).toBeDefined();
    expect(lookups()).toBe(2);
    const proxy = await call("/search?q=Search%20Seed&type=a");
    expect(await proxy.json()).toMatchObject({ results: [{ name: "Search Seed" }] });
    const artistSearch = await server.fetch(
      new Request(
        `http://noctis.test/rest/search3?${new URLSearchParams({ apiKey: token, f: "json", query: "Discography Artist" })}`,
      ),
    );
    const result = (await artistSearch.json()) as {
      "subsonic-response": { searchResult3: { album: { name: string }[] } };
    };
    expect(result["subsonic-response"].searchResult3.album.map(item => item.name).sort()).toEqual([
      "First",
      "Second",
      "Third",
    ]);
  } finally {
    await server?.close();
    upstream.mockRestore();
    if (priorInterval === undefined) delete process.env.BANDCAMP_CRAWL_INTERVAL_MS;
    else process.env.BANDCAMP_CRAWL_INTERVAL_MS = priorInterval;
  }
}, 15_000);

const attribute = (data: unknown) =>
  JSON.stringify(data).replaceAll("&", "&amp;").replaceAll('"', "&quot;");

test("keeps group punctuation, credits and label ownership separate and skips drafts", async () => {
  const signal = new AbortController().signal;
  const group = "Earth, Wind & Fire";
  const credit = group + " feat. Guest";
  async function parse(owner: object, draft = false) {
    const data = {
      artist: credit,
      current: { title: "Example", id: 12, is_draft: draft },
      trackinfo: [
        { track_id: 1, title: "Song" },
        { track_id: 2, title: "Unlisted", is_draft: true },
      ],
    };
    const request = Object.assign(
      async () =>
        new Response(
          `<script data-band="${attribute(owner)}" data-tralbum="${attribute(data)}"></script><a class="tag">soul</a>`,
        ),
      { preconnect: fetch.preconnect },
    );
    const page = await crawlPage(ARTIST + "/album/example", signal, request);
    return page.songs;
  }
  expect(await parse({ id: 9, name: group })).toMatchObject([
    {
      artist: group,
      displayArtist: credit,
      identity: { artistId: "9", releaseId: "album:12" },
      tags: ["soul"],
    },
  ]);
  const [hosted] = await parse({ id: 10, name: "Label", is_label: true });
  expect(hosted.identity?.labelId).toBe("10");
  expect(hosted.identity?.artistId).toBeUndefined();
  expect(hosted.displayArtist).toBe(credit);
  expect(await parse({ id: 9, name: group }, true)).toHaveLength(0);
  const links = Array.from({ length: 125 }, (_, n) => `<a href="/album/${n}">Release</a>`).join("");
  const grid = JSON.stringify([
    { page_url: "/album/1" },
    { page_url: "/album/hidden" },
    { page_url: "/track/extra" },
    { page_url: "https://other.bandcamp.com/album/stray" },
    { page_url: "/music" },
  ]).replaceAll('"', "&quot;");
  const request = Object.assign(
    async () => new Response(`<ol data-client-items="${grid}">${links}</ol>`),
    { preconnect: fetch.preconnect },
  );
  const page = await crawlPage(ARTIST + "/music", signal, request);
  expect(page.releases).toHaveLength(127);
  expect(page.releases).toContain(ARTIST + "/album/hidden");
  expect(page.releases).toContain(ARTIST + "/track/extra");
});

test("discovery finds an artist and a later rescan adds only the new release", async () => {
  const prior = process.env.BANDCAMP_CRAWL_INTERVAL_MS;
  const discover = process.env.BANDCAMP_DISCOVER;
  process.env.BANDCAMP_CRAWL_INTERVAL_MS = "1000";
  process.env.BANDCAMP_DISCOVER = "true";
  let server: TestServer | undefined;
  let updated = false;
  async function fixture(input: Parameters<typeof fetch>[0]) {
    const url = String(input);
    if (url.endsWith("/discover/1/discover_web"))
      return Response.json({ results: [{ itemUrl: ARTIST + "/album/first" }] });
    if (url === ARTIST + "/music")
      return new Response(
        '<a href="/album/first">First</a>' + (updated ? '<a href="/album/second">Second</a>' : ""),
      );
    if (url === ARTIST + "/album/first") return album("Artist", "First", 1);
    if (url === ARTIST + "/album/second") return album("Artist", "Second", 2);
    return new Response("", { status: 404 });
  }
  const upstream = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fixture, { preconnect: fetch.preconnect }),
  );
  try {
    server = await startIndexer();
    const { sql, catalog } = server.services;
    for (let i = 0; i < 120; i++) {
      const [row] = await sql`SELECT completed FROM plugin_jobs WHERE key=${ARTIST + "/music"}`;
      if (row?.completed) break;
      await Bun.sleep(50);
    }
    expect(await catalog.providerCounts("bandcamp")).toMatchObject({ recordings: 1, albums: 1 });
    updated = true;
    const visited =
      await sql`UPDATE plugin_jobs SET due=0 WHERE key=${ARTIST + "/music"} AND completed IS NOT NULL RETURNING key`;
    expect(visited).toHaveLength(1);
    for (let i = 0; i < 120; i++) {
      if (await indexed(server, "bandcamp", "bandcamp:track:2")) break;
      await Bun.sleep(50);
    }
    expect(await catalog.providerCounts("bandcamp")).toMatchObject({
      recordings: 2,
      albums: 2,
      sources: 2,
      extraSourceLinks: 0,
    });
  } finally {
    await server?.close();
    upstream.mockRestore();
    if (prior === undefined) delete process.env.BANDCAMP_CRAWL_INTERVAL_MS;
    else process.env.BANDCAMP_CRAWL_INTERVAL_MS = prior;
    if (discover === undefined) delete process.env.BANDCAMP_DISCOVER;
    else process.env.BANDCAMP_DISCOVER = discover;
  }
}, 15_000);

test("Bandcamp finishes known groups before discovery and reserves slots for new releases", async () => {
  const server = await startTestServer();
  try {
    const jobs = new PluginJobs(server.services.sql, "bandcamp-indexer");
    const later = Date.now() + 86_400_000;
    await jobs.enqueue([
      { key: "new/album/a", bucket: "new", due: 0 },
      { key: "partial/album/one", bucket: "partial", completed: 1, due: later },
      { key: "partial/music", bucket: "partial" },
      { key: "started/music", bucket: "started", completed: 2, due: later },
      { key: "started/album/a", bucket: "started" },
      { key: "started/album/b", bucket: "started" },
      { key: "known/music", bucket: "known", completed: 1, due: 0 },
      { key: "manual", bucket: "manual", priority: 2 },
    ]);
    async function take(turn: number, key: string, preferred?: string) {
      const job = await jobs.claim(0, 120_000, false, scheduleFor(turn, preferred));
      expect(job?.key).toBe(key);
      await jobs.finish(job!, 1, later);
      return job!;
    }
    await take(0, "manual");
    await take(1, "started/album/a");
    const refreshed = await take(4, "known/music");
    expect(refreshed.rescan).toBe(true);
    await jobs.enqueue([
      { key: "known/album/update", bucket: "known", origin: scheduleFor(4).updateOrigin },
    ]);
    await take(5, "known/album/update");
    await jobs.enqueue([{ key: "known/album/older", bucket: "known" }]);
    await take(6, "started/album/b", "started");
    await take(7, "known/album/older", "started");
    await take(7, "partial/music");
    await take(8, "new/album/a");
  } finally {
    await server.close();
  }
});
