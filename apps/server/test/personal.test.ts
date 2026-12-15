import { expect, test } from "bun:test";

import { startTestServer, login, type TestServer } from "./helpers";

function api(server: TestServer, token: string, path: string, body?: unknown) {
  return server.fetch(
    new Request("http://noctis.test/api/noctis/v1/" + path, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
}

test("listening updates are idempotent and only count enough audio once", async () => {
  const server = await startTestServer();
  try {
    const { catalog } = server.services;
    const songId = await catalog.upsertSong({
      title: "Song",
      artist: "Name",
      duration: 100,
      source: { provider: "p", externalId: "1" },
    });
    const token = await login(server);
    const event = { songId, eventId: "one", outcome: "progress", heard: 10, duration: 100 };
    const post = (body: unknown) => api(server, token, "listening", body);
    const responses = await Promise.all([
      post(event),
      post(event),
      post({ ...event, heard: 99, outcome: "end" }),
    ]);
    expect(responses.map(r => r.status)).toEqual([200, 200, 200]);
    await post({ ...event, eventId: "two", heard: 3, outcome: "skip" });
    expect(await catalog.recentPlays(1, 10)).toHaveLength(1);
    const rows = await server.services.sql`SELECT outcome FROM listening_events ORDER BY event_id`;
    expect(rows.map((row: { outcome: string }) => row.outcome)).toEqual(["end", "skip"]);
    expect(await catalog.personal.stats(1)).toMatchObject({
      plays: 1,
      completed: 1,
      skipped: 1,
      seconds: 102,
    });
    const bad = await post({ ...event, heard: -1 });
    expect(bad.status).toBe(422);
    const missing = await post({ ...event, eventId: "bad", songId: "missing" });
    expect(missing.status).toBe(404);
    const anonymous = await api(server, "", "library");
    expect(anonymous.ok).toBe(false);
    const profile = await catalog.personal.profile(1);
    expect(profile.artists[Object.keys(profile.artists)[0]]).toBe(0);
  } finally {
    await server.close();
  }
});

test("saved editions, follows, negative feedback and source choices are private across restarts", async () => {
  const server = await startTestServer();
  try {
    const { catalog, accounts } = server.services;
    await accounts.create("other", "another-strong-password");
    const token = await login(server);
    const other = await login(server, "other", "another-strong-password");
    const recordingMbid = crypto.randomUUID();
    const ids = [];
    for (const key of ["a", "b", "c", "d", "e"]) {
      ids.push(
        await catalog.upsertSong({
          title: key,
          artist: key === "d" ? "Avoid" : "Name",
          album: key,
          additionalArtists: key === "e" ? ["Avoid"] : [],
          identity: {
            recordingMbid: ["a", "b"].includes(key) ? recordingMbid : undefined,
            releaseId: key,
          },
          source: { provider: "p", externalId: key },
        }),
      );
    }
    const [a, b, c, d] = ids;
    const [first, avoid] = await catalog.songs([a, d]);
    async function change(kind: string, id: string, enabled = true, choice?: string) {
      const response = await api(server, token, "library", { kind, id, enabled, choice });
      expect(response.status).toBe(200);
    }
    await change("save", a);
    await change("save", b);
    server.services.providers.define("p", { name: "Music", clientService: "test-service" }, "test");
    const payload = { service: "test-service", ids: ["a", "c", "missing"] };
    const imported = await api(server, other, "library/import", payload);
    expect(await imported.json()).toEqual({ added: 2 });
    const repeated = await api(server, other, "library/import", payload);
    expect(await repeated.json()).toEqual({ added: 0 });
    const unchanged = await api(server, token, "library/import", { ...payload, ids: ["a"] });
    expect(await unchanged.json()).toEqual({ added: 0 });
    await catalog.personal.change(2, "save", a, false);
    await catalog.personal.change(2, "save", c, false);
    await change("album", first.album_id);
    await change("follow", first.artist_id);
    await change("source", b, true, "default");
    await change("block", avoid.artist_id);
    await server.restart();
    const library = await api(server, token, "library");
    const body = (await library.json()) as {
      saved: { id: string }[];
      albums: unknown[];
      following: unknown[];
      entries: unknown[];
    };
    expect(body.saved.map(song => song.id)).toEqual([b]);
    expect(body.albums).toHaveLength(1);
    expect(body.following).toHaveLength(1);
    expect(body.entries).toContainEqual(
      expect.objectContaining({ kind: "source", choice: "default" }),
    );
    const privateResponse = await api(server, other, "library");
    expect(await privateResponse.json()).toMatchObject({
      saved: [],
      albums: [],
      following: [],
      entries: [],
    });
    const recommend = () => server.services.recommender.recommend({ user: 1, limit: 10 });
    const initial = await recommend();
    expect(initial.sort()).toEqual([b, c].sort());
    await change("dislike", a);
    expect(await recommend()).toEqual([c]);
    await change("dislike", c);
    expect(await recommend()).toEqual([]);
    expect(await server.services.catalog.personal.allowedIds(1, ids)).toEqual([]);
    await change("dislike", c, false);
    await change("block", avoid.artist_id, false);
    expect(await recommend()).toContain(d);
    await change("dislike", b, false);
    expect(await recommend()).toContain(b);
    await server.services.catalog.removeSources("p");
    expect(await recommend()).toEqual([]);
    const unavailable = await api(server, token, "library");
    expect(await unavailable.json()).toMatchObject({ saved: [expect.objectContaining({ id: b })] });
  } finally {
    await server.close();
  }
});

test("the built-in ranking learns genres and tags and omits recent recordings", async () => {
  const server = await startTestServer();
  try {
    const { catalog, recommender } = server.services;
    const ids = [];
    for (const key of ["seed", "match", "other"]) {
      ids.push(
        await catalog.upsertSong({
          title: key,
          artist: key,
          genre: key === "other" ? "Rock" : "Jazz",
          tags: key === "other" ? [] : ["Bop"],
          source: { provider: "p", externalId: key },
        }),
      );
    }
    await catalog.scrobble(1, ids[0]);
    const result = await recommender.recommend({ user: 1, limit: 3 });
    expect(result).toEqual(ids.slice(1));
    await catalog.personal.change(1, "follow", (await catalog.song(ids[2]))!.artist_id, true);
    expect(await recommender.recommend({ user: 1, limit: 1 })).toEqual([ids[2]]);
  } finally {
    await server.close();
  }
});
