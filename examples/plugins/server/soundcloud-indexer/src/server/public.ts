export const SOURCE = "soundcloud";
export const API = "https://api-v2.soundcloud.com";
const WEB = "https://soundcloud.com/";

/** The public client ID used by SoundCloud's web app. */
export async function discoverClientId(read: (url: string) => Promise<string>): Promise<string> {
  const html = await read(WEB);
  const inline = /client_id[:=]"([A-Za-z0-9]{32})"/.exec(html)?.[1];
  if (inline) return inline;

  const scripts = [
    ...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g),
  ].reverse();
  for (const [, script] of scripts) {
    const found = /client_id:"([A-Za-z0-9]{32})"/.exec(await read(script))?.[1];
    if (found) return found;
  }
  throw new Error("Couldn't find SoundCloud's client ID in its web app");
}

/** SoundCloud artwork at 500 pixels. */
export function artworkAt(url: string): string {
  return url.replace(
    /-(large|t\d+x\d+|crop|original|small|tiny|badge|mini)\.(jpg|png)$/,
    "-t500x500.$2",
  );
}

export const trackId = (id: number | string): string => `${SOURCE}:${id}`;

export function numericId(id: number | string | undefined): string | undefined {
  if (typeof id === "number" && !Number.isSafeInteger(id)) return undefined;
  const value = String(id);
  return /^[1-9]\d*$/.test(value) ? value : undefined;
}

export function publicPermalink(input: string): string | undefined {
  const url = URL.parse(input);
  if (
    !url ||
    !["https://soundcloud.com", "https://www.soundcloud.com"].includes(url.origin) ||
    url.username ||
    url.password
  )
    return undefined;
  // Canonical profiles, tracks and sets. Private share paths have an extra segment.
  if (!/^\/[^/]+(?:\/(?:sets\/)?[^/]+)?\/?$/.test(url.pathname)) return undefined;
  return `https://soundcloud.com${url.pathname}`;
}
