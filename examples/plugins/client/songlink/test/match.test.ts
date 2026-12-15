import { expect, test } from "bun:test";

import { matchTrack } from "../src/match";

const song = {
  title: "Night Sky",
  artists: [{ name: "Lúna" }],
  duration: 200,
  album: { name: "Stars" },
};
const track = {
  trackName: "Night Sky",
  artistName: "Luna",
  trackId: 123,
  trackTimeMillis: 201_000,
};

test("prefers the album match over a compilation", () => {
  const album = { ...track, trackId: 456, collectionName: "Stars" };
  expect(matchTrack(song, { results: [track, album] })).toEqual(album);
});

test("rejects covers, alternate versions and invalid IDs", () => {
  expect(
    matchTrack(song, {
      results: [
        { ...track, artistName: "Luna Tribute" },
        { ...track, trackName: "Night Sky (Live)" },
        { ...track, trackTimeMillis: 230_000 },
        { ...track, trackId: "123" },
      ],
    }),
  ).toBeUndefined();
});

test("allows a joint credit without duration metadata", () => {
  const duet = { ...track, artistName: "Luna & Sol", trackTimeMillis: undefined };
  expect(matchTrack(song, { results: [duet] })).toEqual(duet);
});

test("distinguishes an empty search from a failed response", () => {
  expect(matchTrack(song, { results: [] })).toBeUndefined();
  expect(() => matchTrack(song, "unavailable")).toThrow();
});
