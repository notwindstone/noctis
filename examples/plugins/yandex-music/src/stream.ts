import { Noctis, type Song, type StreamInfo } from './host'
import { api, numericTrackId, token, type Raw } from './api'

/**
 * Audio. Two flows, both ending in a plain https: URL an <audio> element plays:
 *
 * - get-file-info (signed in, preferred): the desktop app's flow — an HMAC-signed
 *   request that answers with direct file URLs (mp3/aac raw, or FLAC with Plus).
 * - download-info (fallback, works signed out): the classic flow — variants list, then
 *   an XML with host/path/ts/s, signed with the known salt into a get-mp3 URL.
 *
 * Both are built fresh at resolve time (links are short-lived), so the player always
 * gets a working URL. The CDN serves plain bytes, so playback and ranged downloads
 * need nothing special.
 */

const { StreamError } = Noctis.libs.stream
const { http } = Noctis.libs
const { ref } = Noctis.packages.vue

const DESKTOP_CLIENT = 'YandexMusicDesktopAppWindows/5.95.0'
const DESKTOP_SIGN_KEY = 'kzqU4XhfCaY6B6JTHODeq5'
const ANDROID_CLIENT = 'YandexMusicAndroid/24023621'
const ANDROID_SIGN_KEY = 'p93jhgh689SBReK6ghtw62'
const DOWNLOAD_SALT = 'XGRlBW9FXlekgbPrRHuSiA'

const MIME_BY_CODEC: Record<string, string> = {
  mp3: 'audio/mpeg',
  aac: 'audio/aac',
  'he-aac': 'audio/aac',
  flac: 'audio/flac',
  'flac-mp4': 'audio/mp4',
  'aac-mp4': 'audio/mp4',
  'he-aac-mp4': 'audio/mp4',
}

const mimeOf = (codec: string) => MIME_BY_CODEC[codec] ?? 'audio/mpeg'

async function hmacSha256(key: string, message: string): Promise<string> {
  const encoder = new TextEncoder()
  const keyBytes = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', keyBytes, encoder.encode(message))
  return btoa(String.fromCodePoint(...new Uint8Array(signature)))
}

/* ------------------------------------------------------------------ *
 * md5 — only for the download-info sign (no Web Crypto equivalent)
 * ------------------------------------------------------------------ */

function md5(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const withPadding = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6)
  withPadding.set(bytes)
  withPadding[bytes.length] = 0x80
  const view = new DataView(withPadding.buffer)
  view.setUint32(withPadding.length - 8, bitLen >>> 0, true)
  view.setUint32(withPadding.length - 4, Math.floor(bitLen / 2 ** 32), true)

  const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
             5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
             4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
             6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21]
  const K = new Uint32Array(64)
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32)

  let a0 = 0x67_45_23_01
  let b0 = 0xEF_CD_AB_89
  let c0 = 0x98_BA_DC_FE
  let d0 = 0x10_32_54_76
  for (let chunk = 0; chunk < withPadding.length; chunk += 64) {
    const M = new Uint32Array(16)
    for (let i = 0; i < 16; i++) M[i] = view.getUint32(chunk + i * 4, true)
    let A = a0
    let B = b0
    let C = c0
    let D = d0
    for (let i = 0; i < 64; i++) {
      let F: number
      let g: number
      if (i < 16) {
        F = (B & C) | (~B & D)
        g = i
      } else if (i < 32) {
        F = (D & B) | (~D & C)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        F = B ^ C ^ D
        g = (3 * i + 5) % 16
      } else {
        F = C ^ (B | ~D)
        g = (7 * i) % 16
      }
      F = (F + A + K[i] + M[g]) >>> 0
      A = D
      D = C
      C = B
      B = (B + ((F << S[i]) | (F >>> (32 - S[i])))) >>> 0
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }
  // The digest is each word's bytes, least significant first.
  return [a0, b0, c0, d0].map((v) => [0, 8, 16, 24].map((shift) => ((v >>> shift) & 0xFF).toString(16).padStart(2, '0')).join('')).join('')
}

/* ------------------------------------------------------------------ *
 * Flow A: get-file-info (signed in, direct URLs, includes FLAC)
 * ------------------------------------------------------------------ */

/** The Android client requests FLAC/FLAC-in-MP4 before the lossy formats. */
const ALL_CODECS = ['flac', 'flac-mp4', 'mp3', 'aac', 'he-aac', 'aac-mp4', 'he-aac-mp4']

async function getFileInfo(trackId: string, quality: string, codecs: string[], transport: string, client = ANDROID_CLIENT, signKey = ANDROID_SIGN_KEY): Promise<Raw | null> {
  const timestamp = Math.floor(Date.now() / 1000)
  const message = `${timestamp}${trackId}${quality}${codecs.join('')}${transport}`
  const signature = await hmacSha256(signKey, message)
  const sign = signature.slice(0, -1)
  try {
    const result = await api<Raw>('/get-file-info', {
      ts: timestamp,
      trackId,
      quality,
      codecs: codecs.join(','),
      transports: transport,
      sign,
    }, { headers: { 'x-yandex-music-client': client } })
    const info = result?.downloadInfo ?? result ?? null
    if (info?.url || info?.urls?.length) return info
  } catch {
    return null
  }
  return null
}

/* ------------------------------------------------------------------ *
 * Encrypted files (transport "encraw"): high qualities are served only this way.
 * The file is AES-128-CTR with a zero counter and a hex key in the answer, so it's
 * fetched whole, decrypted with Web Crypto and played from a blob.
 * ------------------------------------------------------------------ */

const KEEP = 4
const decrypted = new Map<string, { url: string; size: number; mimeType: string; bitrate: number }>()

function keep(id: string, entry: { url: string; size: number; mimeType: string; bitrate: number }) {
  decrypted.delete(id)
  decrypted.set(id, entry)
  for (const [old, value] of decrypted) {
    if (decrypted.size <= KEEP) break
    URL.revokeObjectURL(value.url)
    decrypted.delete(old)
  }
}

async function decryptedBlob(url: string, keyHex: string, mimeType: string): Promise<Blob> {
  const response = await fetch(url)
  if (!response.ok) throw new StreamError(`Yandex Music's file server answered HTTP ${response.status}`)
  const encrypted = await response.arrayBuffer()
  const keyBytes = new Uint8Array((keyHex.match(/../g) ?? []).map((byte) => Number.parseInt(byte, 16)))
  if (keyBytes.length !== 16) throw new StreamError(`Yandex returned an invalid AES key (${keyBytes.length} bytes)`)
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-CTR', false, ['decrypt'])
  // Yandex's Python clients pass a 12-byte zero nonce to AES-CTR; Web Crypto
  // represents the same nonce plus a four-byte zero initial counter as 16 bytes.
  const plain = await crypto.subtle.decrypt({ name: 'AES-CTR', counter: new Uint8Array(16), length: 128 }, key, encrypted)
  return new Blob([plain], { type: mimeType })
}

/* ------------------------------------------------------------------ *
 * Flow B: download-info + signed XML (works signed out, mp3/aac)
 * ------------------------------------------------------------------ */

interface Variant {
  codec: string
  bitrate: number
  downloadInfoUrl: string
  direct: boolean
  preview: boolean
}

async function downloadInfoVariants(numericId: string): Promise<Variant[]> {
  const list = await api<Raw[]>(`/tracks/${numericId}/download-info`)
  return (list ?? [])
    .filter((v: Raw) => v?.download_info_url)
    .map((v: Raw) => ({
      codec: String(v.codec ?? 'mp3'),
      bitrate: Number(v.bitrate_in_kbps ?? v.bitrateInKbps ?? 0),
      downloadInfoUrl: String(v.download_info_url ?? v.downloadInfoUrl),
      direct: Boolean(v.direct),
      preview: Boolean(v.preview),
    }))
}

async function directLinkFromXml(xmlUrl: string): Promise<string> {
  const response = await http.request(xmlUrl, { headers: { 'user-agent': 'Yandex-Music-API' } })
  const xml = String(response.data ?? '')
  const tag = (name: string) => new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1]
  const host = tag('host')
  const path = tag('path')
  const ts = tag('ts')
  const s = tag('s')
  if (!host || !path || !ts || !s) throw new StreamError('Yandex Music did not return the audio link')
  const sign = md5(DOWNLOAD_SALT + path.slice(1) + s)
  return `https://${host}/get-mp3/${sign}/${ts}${path}`
}

async function directFromDownloadInfo(numericId: string, efficient: boolean): Promise<StreamInfo | null> {
  const variants = await downloadInfoVariants(numericId)
  const playable = variants.filter((v) => !v.preview)
  const pool = playable.length > 0 ? playable : variants
  const wanted = pool.filter((v) => v.codec === 'mp3' || v.codec === 'aac')
  if (wanted.length === 0) return null
  const rank = (v: Variant) => (efficient ? v.bitrate : -v.bitrate)
  const chosen = [...wanted].sort((a, b) => rank(a) - rank(b))[0]
  const url = chosen.direct ? chosen.downloadInfoUrl : await directLinkFromXml(chosen.downloadInfoUrl)
  return { url, mimeType: mimeOf(chosen.codec), bitrate: chosen.bitrate * 1000, expiresAt: Date.now() + 10 * 60_000 }
}

/* ------------------------------------------------------------------ *
 * Resolution
 * ------------------------------------------------------------------ */

const cacheExpiresSoon = () => Date.now() + 20 * 60_000

export async function resolveStream({ song, efficient }: { song: Song; efficient: boolean }): Promise<StreamInfo> {
  const numericId = numericTrackId(song.id)
  const cached = decrypted.get(`${numericId}:${efficient}:${preferLossless.value}`)
  if (cached) {
    return { url: cached.url, mimeType: cached.mimeType, bitrate: cached.bitrate, contentLength: cached.size, expiresAt: cacheExpiresSoon() }
  }

  // Try lossless first and only accept a FLAC response before falling back to HQ.
  if (token.value) {
    const attempts: { quality: string; codecs: string[]; transport: string; client?: string; signKey?: string }[] = []
    if (!efficient) {
      if (preferLossless.value) {
        attempts.push(
          { quality: 'lossless', codecs: ['flac', 'flac-mp4'], transport: 'encraw', client: ANDROID_CLIENT, signKey: ANDROID_SIGN_KEY },
          { quality: 'lossless', codecs: ['flac', 'flac-mp4'], transport: 'encraw', client: DESKTOP_CLIENT, signKey: DESKTOP_SIGN_KEY },
        )
      }
      attempts.push(
        { quality: 'hq', codecs: ALL_CODECS, transport: 'encraw' },
      )
    }
    attempts.push(
      { quality: efficient ? 'nq' : 'hq', codecs: ['mp3', 'aac'], transport: 'raw' },
    )
    for (const attempt of attempts) {
      const info = await getFileInfo(numericId, attempt.quality, attempt.codecs, attempt.transport, attempt.client, attempt.signKey)
      const url = info?.url ?? (info?.urls ?? [])[0]
      if (!info || !url) continue
      const codec = String(info.codec ?? attempt.codecs[0])
      if (attempt.quality === 'lossless' && !codec.startsWith('flac')) {
        continue
      }
      const bitrate = Number(info.bitrate || 0) * 1000 || (codec.startsWith('flac') ? 900_000 : (attempt.quality === 'hq' ? 320_000 : 128_000))
      if (info.key) {
        try {
          const mimeType = mimeOf(codec)
          const blob = await decryptedBlob(url, String(info.key), mimeType)
          const entry = { url: URL.createObjectURL(blob), size: blob.size, mimeType, bitrate }
          keep(`${numericId}:${efficient}:${preferLossless.value}`, entry)
          return { url: entry.url, mimeType, bitrate, contentLength: entry.size, expiresAt: cacheExpiresSoon() }
        } catch {
          continue
        }
      }
      return { url, mimeType: mimeOf(codec), bitrate, expiresAt: Date.now() + 20 * 60_000 }
    }
  }

  // Fallback (and the only path signed out): the classic download-info flow.
  const direct = await directFromDownloadInfo(numericId, efficient)
  if (direct) {
    return direct
  }
  throw new StreamError(
    token.value
      ? 'Yandex Music has no audio for this track (check your Plus subscription or its availability in your region)'
      : 'Without signing in, Yandex Music only gives 30-second previews. Sign in to the plugin to play whole tracks',
  )
}

export const preferLossless = ref(true)

export function initStreamPrefs(pluginStorage: { get<T>(key: string, fallback?: T): T | undefined }) {
  preferLossless.value = pluginStorage.get('prefer-lossless', true) ?? true
}
