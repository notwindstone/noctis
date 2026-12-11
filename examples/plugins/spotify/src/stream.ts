import { Noctis, type Song, type StreamInfo } from './host'
import { DESKTOP_UA, gateHeaders, trackIdOf, WEBGATE } from './api'

/**
 * Audio, from Spotify itself (the way its web player gets it) — no more matching on
 * YouTube Music:
 *
 * - The web player's media API (track-playback/v1/media) lists the renditions of a
 *   track: clear MP3s and DRM-protected MP4s (AAC) and FLAC.
 * - Clear MP3: storage-resolve answers a direct CDN URL. Plays anywhere, and downloads.
 * - DRM MP4/FLAC: the file is CMAF (fragmented MP4) served from a CDN; the seektable
 *   describes its byte ranges (an init segment of `offset` bytes, then one range per
 *   segment). The whole file is fetched, joined into one blob, and Widevine decrypts
 *   it: the stream carries `drm` with the PSSH init data and the license endpoint, and
 *   the player's MediaKeys do the rest. Devices without a content decryption module
 *   (Android's WebView has none) fall back to the clear MP3.
 */

const { StreamError } = Noctis.libs.stream
const { ref } = Noctis.packages.vue
const { request, fetchRange } = Noctis.libs.http

/** Media type of each file format the web player knows (see its bundles). */
const MP3 = 'audio/mpeg'
const AAC = 'audio/mp4; codecs="mp4a.40.2"'
const FLAC = 'audio/mp4; codecs="flac"'
const FORMAT_MIME: Record<number, string> = {
  3: MP3, 4: MP3, 5: MP3, 6: MP3,
  10: AAC, 11: AAC, 12: AAC, 13: AAC, 14: AAC, 15: AAC,
  17: FLAC,
}

/** What the last play resolved to and why not better, shown in Settings → Spotify. */
export const streamReport = ref('Nothing played yet')
/** Play the clear MP3 even where DRM is possible (also the only downloadable kind). */
export const preferClear = ref(false)

export function initStreamPrefs(pluginStorage: { get<T>(key: string, fallback?: T): T | undefined }) {
  preferClear.value = pluginStorage.get('prefer-clear', false) ?? false
}

export function setPreferClear(value: boolean, storage: { set(key: string, value: unknown): void }) {
  preferClear.value = value
  storage.set('prefer-clear', value)
}

/* ------------------------------------------------------------------ *
 * Media: the renditions of a track
 * ------------------------------------------------------------------ */

interface FileEntry {
  file_id?: string
  file_url?: string
  url?: string
  format?: number | string
  bitrate?: number
  audio_quality?: string
  gain_db?: number
  hifi_status?: Record<string, unknown>
}

interface MediaManifest {
  file_ids_mp3?: FileEntry[]
  file_urls_mp3?: FileEntry[]
  file_ids_mp4?: FileEntry[]
  file_ids_mp4_cbcs?: FileEntry[]
  file_ids_mp4_dual?: FileEntry[]
  file_ids_mp4flac?: FileEntry[]
  manifest_urls_audio_ad?: FileEntry[]
}

interface MediaError {
  code?: string | number
  message?: string
}

interface MediaItem {
  manifest?: MediaManifest
  error?: MediaError
}

interface MediaResponse {
  media?: Record<string, MediaItem & { item?: MediaItem }>
  error?: MediaError
  message?: string
}

async function mediaDoc(trackUri: string): Promise<MediaManifest> {
  const params = new URLSearchParams([
    // These are the manifest field names used by Spotify's web player. The
    // MP3/MP4 enum labels are rejected by the media endpoint as invalid formats.
    ['manifestFileFormat', 'file_ids_mp3'],
    ['manifestFileFormat', 'file_urls_mp3'],
    ['manifestFileFormat', 'file_ids_mp4'],
    ['manifestFileFormat', 'file_ids_mp4flac'],
    ['manifestFileFormat', 'manifest_urls_audio_ad'],
  ])
  const response = await request(`${WEBGATE}/track-playback/v1/media/${trackUri}?${params}`, {
    headers: await gateHeaders(),
  })
  const body = response.data as MediaResponse | string | null | undefined
  if (response.status !== 200) {
    const detail = typeof body === 'string' ? body : body?.message ?? body?.error?.message
    throw new StreamError(`Spotify's media API answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
  }
  const data = typeof body === 'string' ? undefined : body
  const media = data?.media?.[trackUri]
  const error = media?.error ?? media?.item?.error ?? data?.error
  // Spotify's current web player keeps the manifest beside the track item;
  // older responses put it directly on the media entry.
  const manifest: MediaManifest | undefined = media?.item?.manifest ?? media?.manifest
  if (!manifest) {
    const keys = Object.keys(data ?? {})
    const mediaKeys = Object.keys(data?.media ?? {})
    Noctis.writeLog('spotify', 'warn', `[stream] No manifest for ${trackUri}; response keys=${keys.join(',')}, media keys=${mediaKeys.join(',')}, item keys=${Object.keys(media?.item ?? {}).join(',')}, error=${JSON.stringify(error ?? null).slice(0, 300)}`)
    throw new StreamError(
      `Spotify has no audio for this track${error?.code ? ` (${error.code})` : ''}` + (error?.message ? `: ${error.message}` : ''),
    )
  }
  return manifest
}

/** A CDN URL for a file id: a direct https: link, valid for the ttl. */
async function cdnUrl(fileId: string, format: number): Promise<{ url: string; ttl: number }> {
  const response = await request(
    `${WEBGATE}/storage-resolve/v2/files/audio/interactive/${format}/${fileId}?version=10000000&product=9&platform=39&alt=json`,
    { headers: await gateHeaders() },
  )
  const data = response.data as { cdnurl?: string[]; ttl?: number | string } | undefined
  const url = data?.cdnurl?.find(Boolean)
  if (response.status !== 200 || !url) throw new StreamError(`Spotify's storage resolve answered HTTP ${response.status} with no file`)
  return { url, ttl: Number(data?.ttl ?? 3600) }
}

/** The file's size, for downloads and progress bars; absent when the CDN won't say. */
async function contentLengthOf(url: string): Promise<number | undefined> {
  try {
    const response = await request(url, { method: 'HEAD' })
    const length = Number(response.headers['content-length'])
    return response.status < 400 && length > 0 ? length : undefined
  } catch {
    return undefined
  }
}

const bitrateOf = (entry: FileEntry) => Number(entry.bitrate ?? 0)
/** The rendition closest to what the app asks for: the cheapest in data saver mode. */
const chooseByBitrate = (entries: FileEntry[], efficient: boolean) =>
  [...entries].sort((a, b) => (efficient ? bitrateOf(a) - bitrateOf(b) : bitrateOf(b) - bitrateOf(a)))[0]

const labelOf = (entry: FileEntry) => {
  const kbps = Number(entry.bitrate ?? 0)
  const format = Number(entry.format ?? 0)
  const name = format === 17 ? 'FLAC' : (format >= 10 ? 'MP4' : 'MP3')
  return kbps > 0 ? `${name} ${Math.round(kbps / 1000)} kbps` : name
}

/* ------------------------------------------------------------------ *
 * Clear MP3: a direct URL, like any podcast file
 * ------------------------------------------------------------------ */

async function clearStream(entry: FileEntry): Promise<StreamInfo> {
  const directUrl = entry.file_url ?? entry.url
  if (directUrl) {
    return {
      url: directUrl,
      mimeType: MP3,
      bitrate: bitrateOf(entry) || 160_000,
      contentLength: await contentLengthOf(directUrl),
      loudnessDb: entry.gain_db === undefined ? undefined : Number(entry.gain_db),
      expiresAt: Date.now() + 30 * 60_000,
    }
  }
  if (!entry.file_id) throw new StreamError('the rendition has no file id or URL')
  const format = Number(entry.format ?? 5) || 5
  const { url, ttl } = await cdnUrl(entry.file_id, format)
  return {
    url,
    mimeType: FORMAT_MIME[format] ?? MP3,
    bitrate: bitrateOf(entry) || 160_000,
    contentLength: await contentLengthOf(url),
    loudnessDb: entry.gain_db === undefined ? undefined : Number(entry.gain_db),
    expiresAt: Date.now() + ttl * 1000 - 60_000,
  }
}

/* ------------------------------------------------------------------ *
 * DRM MP4/FLAC: CMAF from the CDN, decrypted by the player's Widevine
 * ------------------------------------------------------------------ */

/** Whether this environment can open Widevine sessions at all (browsers and the
 * desktop shell can; Android's WebView can't). Asked once per run. */
let emeProbe: Promise<boolean> | null = null
export function emeAvailable(): Promise<boolean> {
  if (typeof navigator.requestMediaKeySystemAccess !== 'function') return Promise.resolve(false)
  emeProbe ??= navigator
    .requestMediaKeySystemAccess('com.widevine.alpha', [
      {
        initDataTypes: ['cenc'],
        audioCapabilities: [{ contentType: AAC, robustness: 'SW_SECURE_CRYPTO' }, { contentType: AAC }],
        distinctiveIdentifier: 'optional',
        persistentState: 'optional',
        sessionTypes: ['temporary'],
      },
    ])
    .then(
      () => true,
      () => false,
    )
  return emeProbe
}

interface Seektable {
  seektableVersion: number
  pssh?: { widevine?: string }
  offset?: number
  timescale?: number
  end_time_millis?: number
  segments?: { size?: number; duration?: number }[]
}

async function seektableOf(fileId: string): Promise<Seektable> {
  const response = await request(`https://seektables.spotifycdn.com/v1/seektable/${fileId}`, {
    headers: { 'user-agent': DESKTOP_UA },
  })
  const table = response.data as Seektable | undefined
  if (response.status !== 200 || !table?.segments) throw new StreamError(`Spotify's seektable answered HTTP ${response.status}`)
  if (Number(table.seektableVersion) !== 2) throw new StreamError(`Unsupported seektable version ${table.seektableVersion}`)
  return table
}

/** Where the license server is today (Spotify moves it around through "melody"). */
let licenseUrl: { url: string; expiresAt: number } | null = null
async function resolveLicenseUrl(): Promise<string> {
  if (licenseUrl && licenseUrl.expiresAt > Date.now() + 60_000) return licenseUrl.url
  try {
    // Spotify rejects the empty SDK identity as deprecated. These values match
    // the Harmony web player that owns the track-playback API.
    const response = await request(`${WEBGATE}/melody/v1/license_url?keysystem=com.widevine.alpha&mediatype=audio&sdk_name=harmony&sdk_version=4.81.1`, {
      headers: await gateHeaders(),
    })
    const data = response.data as { uri?: string; expires?: number | string } | undefined
    const uri = String(data?.uri ?? '')
    if (response.status === 200 && uri) {
      const url = /^https?:/.test(uri) ? uri : `${WEBGATE}/${uri.replace(/^\/+/, '')}`
      licenseUrl = { url, expiresAt: Date.now() + Number(data?.expires ?? 600) * 1000 }
      return url
    }
  } catch (error) {
    Noctis.writeLog('spotify', 'warn', `[stream] License URL lookup failed: ${(error as Error).message}`)
    /* melody is an indirection; the fixed endpoint is only a last-resort fallback */
  }
  return `${WEBGATE}/widevine-license/v1/audio/license`
}

const KEEP = 4
/** Whole protected files joined in memory, most recent first; the rest are revoked. */
const assembled = new Map<string, StreamInfo>()

function keep(key: string, info: StreamInfo) {
  assembled.delete(key)
  assembled.set(key, info)
  for (const [old, value] of assembled) {
    if (assembled.size <= KEEP) break
    URL.revokeObjectURL(value.url)
    assembled.delete(old)
  }
}

function bytesFromBase64(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.codePointAt(i)!
  return bytes.buffer
}

/** Join the init segment and exact media-segment ranges from Spotify's seektable. */
async function joinedBlob(url: string, table: Seektable, mimeType: string): Promise<{ url: string; size: number }> {
  const offset = Math.max(0, Number(table.offset ?? 0))
  const segments = table.segments ?? []
  const parts: Uint8Array<ArrayBuffer>[] = []
  const fetchPart = async (start: number, length: number) => {
    if (length <= 0) return
    const result = await fetchRange(url, start, start + length - 1)
    const raw = result.bytes ?? (result.base64 ? bytesFromBase64(result.base64) : new ArrayBuffer(0))
    if ((result.status !== 200 && result.status !== 206) || raw.byteLength < length) {
      throw new StreamError(`Spotify's file server answered HTTP ${result.status} for bytes ${start}-${start + length - 1}`)
    }
    // Some CDN edges ignore Range and return the whole file with HTTP 200.
    const bytes = new Uint8Array(raw, raw.byteLength === length ? 0 : Math.min(start, raw.byteLength), length)
    parts.push(bytes)
  }
  await fetchPart(0, offset)
  let start = offset
  for (const segment of segments) {
    const length = Math.max(0, Number(segment.size ?? 0))
    await fetchPart(start, length)
    start += length
  }
  const size = parts.reduce((sum, part) => sum + part.byteLength, 0)
  if (!size) throw new StreamError('Spotify returned an empty protected file')
  return { url: URL.createObjectURL(new Blob(parts, { type: mimeType })), size }
}

async function protectedStream(entry: FileEntry): Promise<StreamInfo> {
  const fileId = String(entry.file_id ?? '')
  if (!fileId) throw new StreamError('the rendition has no file id')
  const format = Number(entry.format ?? 15) || 15
  const mimeType = FORMAT_MIME[format] ?? AAC

  const [table, cdn] = await Promise.all([seektableOf(fileId), cdnUrl(fileId, format)])
  const initData = String(table.pssh?.widevine ?? '')
  if (!initData) throw new StreamError('the seektable carries no Widevine init data')

  const file = await joinedBlob(cdn.url, table, mimeType)
  return {
    url: file.url,
    mimeType,
    bitrate: bitrateOf(entry) || 256_000,
    contentLength: file.size,
    loudnessDb: entry.gain_db === undefined ? undefined : Number(entry.gain_db),
    expiresAt: Date.now() + Math.min(cdn.ttl * 1000 - 60_000, 20 * 60_000),
    drm: {
      system: 'com.widevine.alpha',
      initData,
      licenseUrl: await resolveLicenseUrl(),
      licenseHeaders: await gateHeaders(),
      certificateUrl: `${WEBGATE}/widevine-license/v1/application-certificate`,
    },
  }
}

/* ------------------------------------------------------------------ *
 * Resolution
 * ------------------------------------------------------------------ */

export async function resolveStream({ song, efficient }: { song: Song; efficient: boolean }): Promise<StreamInfo> {
  const trackId = trackIdOf(song)
  const cacheKey = `${trackId}:${efficient}:${preferClear.value ? 'clear' : 'auto'}`
  const cached = assembled.get(cacheKey)
  if (cached && cached.expiresAt > Date.now() + 20_000) return cached

  const manifest = await mediaDoc(song.id)
  const mp3Entries = [...(manifest.file_ids_mp3 ?? []), ...(manifest.file_urls_mp3 ?? [])]
  const mp4Entries = [...(manifest.file_ids_mp4 ?? []), ...(manifest.file_ids_mp4_cbcs ?? []), ...(manifest.file_ids_mp4_dual ?? [])]
  const flacEntries = manifest.file_ids_mp4flac ?? []
  const adEntries = manifest.manifest_urls_audio_ad ?? []
  const failures: string[] = []

  Noctis.writeLog('spotify', 'info', `[stream] ${song.id} manifest: ${Object.entries(manifest).map(([key, value]) => `${key}=${Array.isArray(value) ? value.length : typeof value}`).join(', ')}`)

  // The DRM rendition Spotify would serve first: FLAC when the account has it, else MP4.
  const protectedEntry = !efficient && flacEntries.length > 0 ? flacEntries[0] : chooseByBitrate(mp4Entries, efficient)
  const canDecrypt = await emeAvailable()

  if (!preferClear.value && protectedEntry) {
    if (canDecrypt) {
      try {
        const info = await protectedStream(protectedEntry)
        keep(cacheKey, info)
        streamReport.value = `DRM-protected ${labelOf(protectedEntry)} (Widevine)`
        return info
      } catch (error) {
        failures.push(`${labelOf(protectedEntry)}: ${(error as Error).message}`)
      }
    } else {
      failures.push(`${labelOf(protectedEntry)}: this device has no content decryption module`)
    }
  }

  const mp3 = chooseByBitrate(mp3Entries, efficient)
  if (mp3) {
    try {
      const info = await clearStream(mp3)
      const why = preferClear.value ? null : (failures[0] ?? (protectedEntry ? 'the DRM rendition failed' : 'no DRM rendition on offer'))
      streamReport.value = `Clear MP3 ${labelOf(mp3)}${why ? ` — DRM skipped: ${why}` : ''}`
      return info
    } catch (error) {
      failures.push(`MP3: ${(error as Error).message}`)
    }
  }

  if (adEntries.length > 0) {
    failures.push('Spotify returned an ad manifest instead of a direct track rendition')
  }

  streamReport.value = `No audio: ${failures.join('; ') || 'Spotify listed no renditions'}`
  Noctis.writeLog('spotify', 'warn', `[stream] No playable rendition for ${song.id}; manifest fields=${Object.entries(manifest).map(([key, value]) => `${key}:${Array.isArray(value) ? value.length : typeof value}`).join(',') || 'empty'}, DRM entries=${mp4Entries.length + flacEntries.length}, MP3 entries=${mp3Entries.length}, ad entries=${adEntries.length}`)
  throw new StreamError(
    failures.length > 0
      ? `Spotify's audio could not be played (${failures.join('; ')})`
      : (mp4Entries.length + flacEntries.length > 0
        ? 'Spotify only provided DRM-protected audio for this account; the device could not decrypt it.'
        : 'Spotify has no audio for this track. It may be unavailable in your region or restricted for this account.'),
  )
}
