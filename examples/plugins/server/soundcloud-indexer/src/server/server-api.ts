import { setTimeout as sleep } from "node:timers/promises";

import { API, discoverClientId } from "./public";

const WEEK = 7 * 24 * 3_600_000;

export type PublicApi = <T>(
  path: string,
  signal: AbortSignal,
  parameters?: Record<string, string>,
) => Promise<T>;

export class SoundCloudError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function createPublicApi(): PublicApi {
  let client: { id: string; expires: number } | undefined;
  let nextRequest = 0;
  let rateLimitedUntil = 0;
  let requests: Promise<unknown> = Promise.resolve();
  const rateLimitError = "SoundCloud rate limited the import (HTTP 429); retry later";

  async function request(
    url: URL | string,
    accept: string,
    signal: AbortSignal,
  ): Promise<Response> {
    if (Date.now() < rateLimitedUntil) throw new SoundCloudError(rateLimitError, 429);
    await sleep(Math.max(0, nextRequest - Date.now()), undefined, { signal });
    nextRequest = Date.now() + 500;
    return fetch(url, {
      headers: { accept },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
  }

  async function fetchJson<T>(
    path: string,
    signal: AbortSignal,
    parameters: Record<string, string> = {},
  ): Promise<T> {
    const url = new URL(path, API);
    if (url.protocol !== "https:" || url.origin !== API || url.username || url.password) {
      throw new Error("SoundCloud returned a pagination URL outside its web API");
    }
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);

    for (let attempt = 0; ; attempt++) {
      if (!client || client.expires <= Date.now()) {
        const id = await discoverClientId(async script => {
          const response = await request(script, "text/html, */*", signal);
          if (response.ok) return response.text();
          await response.body?.cancel();
          return "";
        });
        client = { id, expires: Date.now() + WEEK };
      }
      url.searchParams.set("client_id", client.id);
      const response = await request(url, "application/json", signal);
      if (response.ok) return (await response.json()) as T;
      await response.body?.cancel();

      if ((response.status === 401 || response.status === 403) && attempt === 0) {
        client = undefined;
        continue;
      }

      if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after");
        const delay =
          retryAfter && /^\d+$/.test(retryAfter)
            ? Number(retryAfter) * 1000
            : Date.parse(retryAfter ?? "") - Date.now();
        rateLimitedUntil = Date.now() + (Number.isFinite(delay) && delay > 0 ? delay : 60_000);
        throw new SoundCloudError(rateLimitError, 429);
      }
      throw new SoundCloudError(
        `SoundCloud answered HTTP ${response.status} for ${url.pathname}`,
        response.status,
      );
    }
  }

  // Keep the 500 ms interval and client ID refresh shared by imports and background jobs.
  return <T>(
    path: string,
    signal: AbortSignal,
    parameters?: Record<string, string>,
  ): Promise<T> => {
    const result = requests.then(() => fetchJson<T>(path, signal, parameters));
    requests = result.catch(() => {});
    return result;
  };
}
