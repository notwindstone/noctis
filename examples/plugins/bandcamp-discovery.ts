export const SEARCH_URL = "https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic";

export interface SearchHit {
  type: "a" | "b" | "t";
  id: number;
  name: string;
  band_name?: string;
  art_id?: number;
  item_url_path?: string;
  item_url_root?: string;
}

export function searchBody(query: string, filter = ""): object {
  return { search_text: query, search_filter: filter, fan_id: null, full_page: false };
}

export function searchHits(data: unknown): SearchHit[] {
  const results = (data as { auto?: { results?: SearchHit[] } } | null)?.auto?.results;
  if (!Array.isArray(results)) throw new TypeError("Bandcamp search did not return results");
  return results.filter(
    hit =>
      ["a", "b", "t"].includes(hit?.type) &&
      Number.isSafeInteger(hit.id) &&
      typeof hit.name === "string",
  );
}
