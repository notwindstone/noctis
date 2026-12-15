import { SEARCH_URL, searchBody, searchHits, type SearchHit } from "../../../bandcamp-discovery";
import { BandcampError, publicUrl } from "./bandcamp";

async function requestJson(
  url: string,
  body: object,
  signal: AbortSignal,
  request: typeof fetch,
): Promise<unknown> {
  const response = await request(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new BandcampError(`Bandcamp returned HTTP ${response.status}`, response.status);
  }
  return response.json();
}

export async function searchBandcamp(
  query: string,
  filter: string,
  signal: AbortSignal,
  request = fetch,
): Promise<SearchHit[]> {
  return searchHits(await requestJson(SEARCH_URL, searchBody(query, filter), signal, request));
}

export async function discoverBandcamp(signal: AbortSignal, request = fetch): Promise<string[]> {
  const result = (await requestJson(
    "https://bandcamp.com/api/discover/1/discover_web",
    {
      tag_norm_names: [],
      category_id: 0,
      geoname_id: 0,
      slice: "top",
      time_facet_id: null,
      cursor: "*",
      size: 12,
      include_result_types: ["a"],
    },
    signal,
    request,
  )) as { results?: { itemUrl?: string; item_url?: string; isAlbumPreorder?: boolean }[] };
  if (!Array.isArray(result.results))
    throw new TypeError("Bandcamp discovery did not return releases");
  return result.results
    .filter(item => !item.isAlbumPreorder)
    .map(item => publicUrl(item.itemUrl ?? item.item_url ?? ""))
    .filter(url => url !== undefined);
}

const normalize = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export function exactArtistPage(query: string, hits: SearchHit[]): string | undefined {
  const wanted = normalize(query);
  const match = hits.find(hit => hit.type === "b" && normalize(hit.name) === wanted);
  if (match?.item_url_root) return publicUrl(match.item_url_root);

  const release = hits.find(hit => hit.band_name && normalize(hit.band_name) === wanted);
  const origin = release?.item_url_root ?? URL.parse(release?.item_url_path ?? "")?.origin;
  return origin ? publicUrl(origin) : undefined;
}

export function searchTargets(query: string, hits: SearchHit[]): string[] {
  const wanted = normalize(query);
  function score(hit: SearchHit): number {
    const title = normalize(hit.name);
    const artist = normalize(hit.band_name ?? "");
    if (hit.type !== "b" && (`${artist} ${title}` === wanted || `${title} ${artist}` === wanted))
      return 4;
    if (hit.type !== "b" && title === wanted) return 3;
    if (hit.type !== "b" && artist === wanted) return 2;
    return hit.type === "b" ? 0 : 1;
  }
  const ranked = [...hits];
  ranked.sort((a, b) => score(b) - score(a));
  const targets = ranked
    .map(hit => publicUrl(hit.item_url_path ?? hit.item_url_root ?? ""))
    .filter(url => url !== undefined);
  return [...new Set(targets)];
}
