import { createColdStartToken } from "bgutils-js/webpo";
import { SabrStream } from "googlevideo/sabr-stream";
import { buildSabrFormat } from "googlevideo/utils";
import type { Innertube, YT } from "youtubei.js";

import { ytFetch } from "../../youtube-music/src/http";
import { poTokenBytesFor, poTokenFor } from "../../youtube-music/src/potoken";

const BUFFER_AHEAD = 35;
const BUFFER_BEHIND = 45;

function waitFor(target: EventTarget, name: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const cleanup = () => {
      target.removeEventListener(name, onEvent);
      target.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("The device could not decode this video."));
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    target.addEventListener(name, onEvent);
    target.addEventListener("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function bufferedAt(ranges: TimeRanges, time: number, through = time) {
  for (let index = 0; index < ranges.length; index++) {
    if (ranges.start(index) <= time + 0.1 && ranges.end(index) >= through - 0.1) return true;
  }
  return false;
}

async function appendTrack(
  video: HTMLVideoElement,
  buffer: SourceBuffer,
  track: ReadableStream<ArrayBufferView>,
  signal: AbortSignal,
  onAppend: () => void,
) {
  const reader = track.getReader();
  try {
    while (!signal.aborted) {
      const { buffered } = buffer;
      const trimTo = video.currentTime - BUFFER_BEHIND;
      if (buffered.length > 0 && buffered.start(0) < trimTo - 10) {
        buffer.remove(0, trimTo);
        await waitFor(buffer, "updateend", signal);
      }
      if (bufferedAt(buffered, video.currentTime, video.currentTime + BUFFER_AHEAD)) {
        await waitFor(video, "timeupdate", signal);
        continue;
      }
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      buffer.appendBuffer(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength) as BufferSource,
      );
      await waitFor(buffer, "updateend", signal);
      onAppend();
    }
  } finally {
    reader.releaseLock();
  }
}

function sabrSource(info: YT.VideoInfo) {
  const url = info.streaming_data?.server_abr_streaming_url;
  const config =
    info.player_config?.media_common_config?.media_ustreamer_request_config
      ?.video_playback_ustreamer_config;
  return url && config ? { url, config } : undefined;
}

function mediaUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || !/(^|\.)googlevideo\.com$/.test(url.hostname))
    throw new Error("YouTube returned an invalid video stream.");
  return url;
}

function assertPlayable(info: YT.VideoInfo) {
  const status = info.playability_status;
  if (status?.status !== "OK")
    throw new Error(status?.reason || "YouTube did not make this video available.");
}

function resolution(format: { height?: number; width?: number; qualityLabel?: string }) {
  const match = /^(\d+)p/.exec(format.qualityLabel ?? "");
  if (match) return Number(match[1]);
  return Math.min(format.height ?? 0, format.width ?? Infinity);
}

export function videoSources(yt: Innertube, info: YT.VideoInfo, video: HTMLVideoElement) {
  const data = info.streaming_data;
  const hls = video.canPlayType("application/vnd.apple.mpegurl")
    ? data?.hls_manifest_url
    : undefined;
  // Safari provides ManagedMediaSource on iPhone.
  const Media =
    window.MediaSource ??
    (window as Window & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
  const sabr = yt.session.player && Media ? sabrSource(info) : undefined;
  const formats = sabr
    ? (data?.adaptive_formats
        .map(buildSabrFormat)
        .filter(format => format.mimeType && Media?.isTypeSupported(format.mimeType)) ?? [])
    : [];
  const audioFormat = formats
    .filter(format => format.hasAudio && !format.hasVideo && !format.isDrc && !format.isVb)
    .sort(
      (a, b) =>
        Number(Boolean(b.isOriginal)) - Number(Boolean(a.isOriginal)) || b.bitrate - a.bitrate,
    )[0];
  const adaptive = new Map<number, (typeof formats)[number]>();
  const progressive = new Map<number, NonNullable<typeof data>["formats"][number]>();
  if (audioFormat) {
    for (const format of formats) {
      if (!format.hasVideo || format.hasAudio || format.isHdr) continue;
      const height = resolution(format);
      if (height && format.bitrate > (adaptive.get(height)?.bitrate ?? 0))
        adaptive.set(height, format);
    }
  }
  for (const format of data?.formats ?? []) {
    if (!format.has_audio || !format.has_video || !video.canPlayType(format.mime_type)) continue;
    const height = resolution({
      height: format.height,
      width: format.width,
      qualityLabel: format.quality_label,
    });
    if (format.bitrate > (progressive.get(height)?.bitrate ?? 0)) progressive.set(height, format);
  }
  const qualities = [...new Set([...adaptive.keys(), ...progressive.keys()])]
    .filter(Boolean)
    .sort((a, b) => b - a);
  const preferred = adaptive.size > 0 ? [...adaptive.keys()] : qualities;
  const defaultQuality = hls
    ? undefined
    : [...preferred].sort((a, b) => Math.abs(a - 720) - Math.abs(b - 720))[0];
  return { hls, Media, sabr, audioFormat, adaptive, progressive, qualities, defaultQuality };
}

interface PlaybackOptions {
  quality?: number;
  startAt: number;
  signal: AbortSignal;
  onError: (message: string) => void;
}

export async function playVideo(
  yt: Innertube,
  info: YT.VideoInfo,
  video: HTMLVideoElement,
  sources: ReturnType<typeof videoSources>,
  options: PlaybackOptions,
) {
  assertPlayable(info);
  const id = info.basic_info.id;
  if (!id) throw new Error("YouTube did not identify this video.");
  const { signal, onError } = options;
  const { hls, Media, sabr, audioFormat, adaptive, progressive, defaultQuality } = sources;
  const player = yt.session.player;
  const live = Boolean(info.basic_info.is_live);
  const startAt = live ? 0 : options.startAt;
  if (hls && options.quality === undefined) {
    video.src = mediaUrl(hls).href;
    if (startAt > 0) video.currentTime = startAt;
    return;
  }

  const quality = options.quality ?? defaultQuality ?? 0;
  const videoFormat = adaptive.get(quality);
  if (!sabr || !videoFormat?.mimeType || !audioFormat?.mimeType || !player || !Media) {
    const format = progressive.get(quality);
    if (!format) throw new Error("YouTube did not offer a video format this device can play.");
    const [url, token] = await Promise.all([format.decipher(player), poTokenFor(id)]);
    if (signal.aborted) return;
    const streamUrl = mediaUrl(url);
    streamUrl.searchParams.set("pot", token);
    video.src = streamUrl.href;
    if (startAt > 0) video.currentTime = startAt;
    return;
  }

  const streamUrl = mediaUrl(await player.decipher(sabr.url)).href;
  if (signal.aborted) return;
  const source = new Media();
  const url = URL.createObjectURL(source);
  const liveDvr = Boolean(info.basic_info.is_post_live_dvr);
  const duration =
    info.basic_info.duration ||
    Math.max(videoFormat.approxDurationMs, audioFormat.approxDurationMs) / 1000;
  const context = yt.session.context.client;
  let stopStream: (() => void) | undefined;
  signal.addEventListener(
    "abort",
    () => {
      stopStream?.();
      URL.revokeObjectURL(url);
    },
    { once: true },
  );
  const opened = waitFor(source, "sourceopen", signal);
  video.disableRemotePlayback = true;
  video.src = url;
  if (startAt > 0) video.currentTime = startAt;
  await opened;

  const videoBuffer = source.addSourceBuffer(videoFormat.mimeType);
  const audioBuffer = source.addSourceBuffer(audioFormat.mimeType);
  if (live || duration > 0) source.duration = live ? Infinity : duration;

  let liveStarted = false;
  let requestedTime: number | undefined = startAt;
  function updateBufferedRange() {
    if (requestedTime !== undefined && bufferedAt(video.buffered, requestedTime))
      requestedTime = undefined;
    if (!live || video.buffered.length === 0 || source.readyState !== "open") return;
    const start = video.buffered.start(0);
    const end = video.buffered.end(video.buffered.length - 1);
    source.setLiveSeekableRange?.(start, end);
    if (!liveStarted) {
      liveStarted = true;
      if (video.currentTime < start) video.currentTime = start;
    }
  }

  const start = (time?: number) => {
    requestedTime = time;
    stopStream?.();
    if (source.readyState === "open") {
      if (videoBuffer.updating) videoBuffer.abort();
      if (audioBuffer.updating) audioBuffer.abort();
    }
    const controller = new AbortController();
    const stream = new SabrStream({
      videoId: id,
      serverAbrStreamingUrl: streamUrl,
      videoPlaybackUstreamerConfig: sabr.config,
      clientInfo: {
        clientName: 1,
        clientVersion: context.clientVersion,
        osName: context.osName,
        osVersion: context.osVersion,
      },
      formats: [videoFormat, audioFormat],
      poToken: createColdStartToken(""),
      fetchFunction: ytFetch,
      videoHighWaterMark: 4 * 1024 * 1024,
      callbacks: {
        onMintPoToken: () => poTokenBytesFor(id),
        async onReloadPlayerResponse() {
          const next = await yt.getBasicInfo(id, { po_token: createColdStartToken("") });
          assertPlayable(next);
          const updated = sabrSource(next);
          if (!updated) throw new Error("YouTube did not renew this video stream.");
          return {
            serverAbrStreamingUrl: mediaUrl(await player.decipher(updated.url)).href,
            videoPlaybackUstreamerConfig: updated.config,
          };
        },
      },
    });
    stopStream = () => {
      controller.abort();
      void stream.abort().catch(() => {});
    };

    const tracks = stream.start({
      videoFormat,
      audioFormat,
      startTimeMs: time === undefined ? undefined : Math.round(time * 1000),
      isPostLiveDvr: liveDvr,
      maxRetries: 3,
    });
    void Promise.all([
      appendTrack(video, videoBuffer, tracks.videoStream, controller.signal, updateBufferedRange),
      appendTrack(video, audioBuffer, tracks.audioStream, controller.signal, updateBufferedRange),
    ])
      .then(() => {
        if (!controller.signal.aborted && source.readyState === "open") source.endOfStream();
      })
      .catch(() => {
        if (!controller.signal.aborted) onError("YouTube interrupted this video stream.");
      });
  };

  video.addEventListener(
    "seeking",
    () => {
      const time = video.currentTime;
      if (
        !live &&
        (requestedTime === undefined || Math.abs(requestedTime - time) > 0.1) &&
        !bufferedAt(video.buffered, time)
      )
        start(time);
    },
    { signal },
  );
  start(startAt || undefined);
}
