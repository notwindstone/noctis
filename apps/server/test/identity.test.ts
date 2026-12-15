import { expect, test } from "bun:test";

import { reviewRecording } from "../src/catalog/recording-review";
import { PluginJobs } from "../src/plugins/jobs";
import { startTestServer, login } from "./helpers";

const recordingMbid = "01020304-1111-4444-8888-0123456789ab";
const track = { title: "Signal", artist: "Earth, Wind & Fire", duration: 122, album: "Session" };
const identity = { recordingMbid, isrcs: ["US-ABC-22-00001", "usabc2200001", "bad"] };

test("concurrent release imports share recording sources and preserve song references", async () => {
  const server = await startTestServer();
  try {
    const { catalog } = server.services;
    const input = {
      ...track,
      identity: { ...identity, releaseId: "original" },
      source: { provider: "p", externalId: "A" },
    };
    const ids = await Promise.all(Array.from({ length: 6 }, () => catalog.upsertSong(input)));
    expect(new Set(ids).size).toBe(1);
    const id = ids[0];
    const edition = await catalog.upsertSong({
      ...input,
      identity: { ...identity, releaseId: "second" },
      source: { provider: "p", externalId: "a" },
    });
    expect(edition).not.toBe(id);
    const song = await catalog.song(id);
    expect(song?.isrcs).toEqual(["USABC2200001"]);
    const other = await catalog.song(edition);
    expect(other?.album_id).not.toBe(song?.album_id);
    expect(other?.recording_id).toBe(song?.recording_id);
    const match = await catalog.upsertSong({
      ...track,
      identity: { isrcs: identity.isrcs },
      source: { provider: "q", externalId: "2" },
    });
    expect(await catalog.sources(match)).toHaveLength(3);
    const live = await catalog.upsertSong({
      ...track,
      duration: 160,
      identity: { isrcs: identity.isrcs },
      source: { provider: "q", externalId: "3" },
    });
    expect(await catalog.sources(live)).toHaveLength(1);
    const conflict = await catalog.upsertSong({
      ...input,
      identity: { ...identity, recordingMbid: crypto.randomUUID() },
      source: { provider: "q", externalId: "4" },
    });
    expect(await catalog.sources(conflict)).toHaveLength(1);
    await catalog.star(1, [id], true);
    await catalog.setRating(1, id, 4);
    await catalog.scrobble(1, id);
    await catalog.saveBookmark(1, id, 450);
    const playlist = await catalog.createPlaylist(1, "Saved", [id]);
    await catalog.savePlayQueue(1, {
      songIds: [id],
      currentIndex: 0,
      positionMs: 1,
      changedBy: "test",
    });
    expect(await catalog.upsertSong({ ...input, artist: "Corrected", title: "Updated" })).toBe(id);
    await catalog.removeSources("p");
    await server.restart();
    const after = server.services.catalog;
    expect(await after.song(id, 1)).toMatchObject({
      recording_id: song?.recording_id,
      rating: 4,
      play_count: 1,
      title: "Updated",
    });
    expect(await after.playlistSongIds(playlist)).toEqual([id]);
    expect(await after.playQueue(1)).toMatchObject({ song_ids: [id] });
    expect(await after.bookmarks(1)).toHaveLength(1);
    expect(await after.sources(id)).toHaveLength(1);
    expect(await after.auditIdentity()).toEqual([]);
    const token = await login(server);
    const response = await server.fetch(
      new Request("http://noctis.test/api/noctis/v1/songs/" + id + "/sources", {
        headers: { authorization: "Bearer " + token },
      }),
    );
    expect(await response.json()).toMatchObject({
      recordingId: song?.recording_id,
      song: { musicBrainzId: recordingMbid },
    });
  } finally {
    await server.close();
  }
});

test("homonyms, compilation artists and ambiguous listings stay separate", async () => {
  const server = await startTestServer();
  try {
    const { catalog } = server.services;
    for (const key of ["a", "b"]) {
      await catalog.upsertSong({
        ...track,
        albumArtist: "Compilation",
        identity: { artistId: key, releaseId: "r" },
        source: { provider: "fixture", externalId: key },
      });
    }
    const artists = await catalog.artists();
    expect(artists.filter(artist => artist.name === track.artist)).toHaveLength(2);
    for (const artist of artists) expect(await catalog.artistAlbums(artist.id)).toHaveLength(1);
    expect(await catalog.providerCounts("fixture")).toMatchObject({ recordings: 2, albums: 1 });
  } finally {
    await server.close();
  }
});

test("jobs survive restart, rotate groups, reclaim expired leases and fence stale workers", async () => {
  const server = await startTestServer();
  try {
    let jobs = new PluginJobs(server.services.sql, "fixture");
    const items = Array.from({ length: 1200 }, (_, index) => ({
      key: String(index),
      bucket: "large",
    }));
    await jobs.enqueue([...items, { key: "other", bucket: "small" }]);
    await jobs.enqueue(items);
    await server.restart();
    jobs = new PluginJobs(server.services.sql, "fixture");
    expect(await jobs.status()).toMatchObject({ queued: 1201 });
    const first = await jobs.claim();
    const second = await jobs.claim();
    expect(first?.bucket).not.toBe(second?.bucket);
    await jobs.enqueue([{ key: "urgent", bucket: "small", priority: 2 }]);
    const claimed = await Promise.all([jobs.claim(2), jobs.claim(2)]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    const current = claimed.find(Boolean)!;
    await jobs.release(current, { message: "later", retryAt: Date.now() });
    const expired = await jobs.claim(2, 0);
    const renewed = await jobs.claim(2);
    expect(renewed?.attempts).toBe(1);
    await jobs.finish(expired!, 7, Date.now() + 10_000);
    expect(await jobs.pending(["urgent"])).toBe(true);
    await jobs.finish(renewed!, 1, Date.now() + 10_000);
    expect(await jobs.status()).toMatchObject({ visited: 1, processed: 1 });
  } finally {
    await server.close();
  }
});

test("HTTP recommendation models rank recordings and invalid responses fall back", async () => {
  let preferred = "";
  let invalid = false;
  const worker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/manifest")
        return Response.json({ tasks: ["recommend"] });
      const body = (await request.json()) as { candidates: { id: string }[] };
      preferred = body.candidates.at(-1)!.id;
      return Response.json({ recordingIds: [invalid ? "invalid" : preferred] });
    },
  });
  const server = await startTestServer({ NOCTIS_RECOMMENDATION_URL: worker.url.href });
  try {
    const { catalog, recommender } = server.services;
    for (const key of ["a", "b", "c"]) {
      await catalog.upsertSong({
        ...track,
        title: key,
        source: { provider: "fixture", externalId: key },
      });
    }
    const ids = await recommender.recommend({ user: 1, limit: 3 });
    const first = await catalog.song(ids[0]);
    expect(first?.recording_id).toBe(preferred);
    invalid = true;
    const fallback = await recommender.recommend({ user: 1, limit: 3 });
    expect(fallback).toHaveLength(3);
    expect(fallback).not.toContain("invalid");
  } finally {
    worker.stop(true);
    await server.close();
  }
});

test("upgrade preserves legacy song links and flags conflicting provider evidence", async () => {
  const server = await startTestServer();
  try {
    const { catalog, sql } = server.services;
    const first = await catalog.upsertSong({
      ...track,
      source: { provider: "musicbrainz", externalId: recordingMbid },
    });
    const second = await catalog.upsertSong({
      ...track,
      album: "Single",
      source: { provider: "legacy", externalId: "2" },
    });
    await sql`INSERT INTO song_sources(song_id,provider,external_id) VALUES (${second},'musicbrainz',${recordingMbid})`;
    await catalog.star(1, [first], true);
    const playlist = await catalog.createPlaylist(1, "Legacy", [first, second]);
    // Restore the version 2 schema in this disposable database.
    await sql.unsafe(`ALTER TABLE songs DROP COLUMN recording_id;
    ALTER TABLE song_sources DROP COLUMN identity;
    DROP TABLE listening_events,library_preferences,recording_changes,reviewed_credits,recording_isrcs,recordings,provider_releases,provider_artists,plugin_jobs,plugin_job_groups;
    DELETE FROM schema_migrations WHERE version>2`);
    await server.restart();
    const updated = server.services.catalog;
    const [a, b] = await updated.songs([first, second], 1);
    expect(a.recording_id).toBe(b.recording_id);
    expect(a.starred).toBeTruthy();
    expect(await updated.playlistSongIds(playlist)).toEqual([first, second]);
    const audit = await updated.auditIdentity();
    expect(audit).toContainEqual(expect.objectContaining({ id: first, playlists: 1, stars: 1 }));
    await server.restart();
    expect(await server.services.catalog.song(first)).toMatchObject({
      recording_id: a.recording_id,
    });
  } finally {
    await server.close();
  }
});

test("review previews, merges, splits and reverses without changing saved song IDs", async () => {
  const server = await startTestServer();
  try {
    const { sql, catalog } = server.services;
    const [a, b] = await Promise.all(
      ["a", "b"].map(key =>
        catalog.upsertSong({
          ...track,
          album: key,
          identity: { releaseId: key },
          source: { provider: "p", externalId: key },
        }),
      ),
    );
    const playlist = await catalog.createPlaylist(1, "Keep", [a, b]);
    const [first, second] = await catalog.songs([a, b], 1);
    const decision = {
      action: "merge" as const,
      from: first.recording_id,
      into: second.recording_id,
      reason: "same recording",
    };
    await reviewRecording(sql, decision);
    expect(await catalog.sources(a)).toHaveLength(1);
    const merged = await reviewRecording(sql, decision, true);
    expect(await catalog.sources(a)).toHaveLength(2);
    const split = await reviewRecording(
      sql,
      { action: "split", from: second.recording_id, songs: [b], reason: "edition" },
      true,
    );
    expect(await catalog.sources(a)).toHaveLength(1);
    await expect(
      reviewRecording(sql, { action: "undo", change: merged.change }, true),
    ).rejects.toThrow("changed");
    await reviewRecording(sql, { action: "undo", change: split.change }, true);
    await reviewRecording(sql, { action: "undo", change: merged.change }, true);
    expect(await catalog.sources(b)).toHaveLength(1);
    expect(await catalog.playlistSongIds(playlist)).toEqual([a, b]);
    await expect(
      reviewRecording(sql, { action: "undo", change: merged.change }, true),
    ).rejects.toThrow("reversed");
  } finally {
    await server.close();
  }
});

test("album version markers prevent an ISRC match and the audit lists both editions", async () => {
  const server = await startTestServer();
  try {
    const { catalog } = server.services;
    for (const album of ["Original", "Original (2024 Remaster)"]) {
      await catalog.upsertSong({
        ...track,
        album,
        identity: { isrcs: identity.isrcs, releaseId: album },
        source: { provider: "p", externalId: album },
      });
    }
    const groups = await catalog.recordingCandidates();
    expect(groups).toHaveLength(1);
    expect(groups[0].listings).toHaveLength(2);
    expect(groups[0].listings[0].recordingId).not.toBe(groups[0].listings[1].recordingId);
  } finally {
    await server.close();
  }
});

test("reviewed contributors survive a rescan and a changed credit needs a fresh review", async () => {
  const server = await startTestServer();
  try {
    const { catalog, sql } = server.services;
    const input = {
      ...track,
      displayArtist: "Ensemble, Guest",
      artist: "Ensemble",
      identity: { releaseId: "record" },
      source: { provider: "p", externalId: "track" },
    };
    const song = await catalog.upsertSong(input);
    const original = await catalog.song(song);
    const credits = [
      { id: original!.artist_id, name: "Ensemble" },
      { id: "ar-guest", name: "Guest" },
    ];
    await sql`INSERT INTO reviewed_credits VALUES ('p','track',${input.displayArtist},(${JSON.stringify(credits)}::text)::jsonb)`;
    for (let i = 0; i < 2; i++) expect(await catalog.upsertSong(input)).toBe(song);
    const rescanned = await catalog.song(song);
    expect(rescanned?.additional_artists).toEqual(credits.slice(1));
    expect(await catalog.auditIdentity()).toHaveLength(0);
    await catalog.upsertSong({ ...input, displayArtist: "Ensemble, Other" });
    const changed = await catalog.song(song);
    expect(changed?.additional_artists).toHaveLength(0);
    expect(await catalog.auditIdentity()).toHaveLength(1);
  } finally {
    await server.close();
  }
});
