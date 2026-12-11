import { type Helpers, type Innertube, Misc, YTNodes } from "youtubei.js";

import type { YouTubeClient } from "./client";
import type { Page } from "./paging";

interface BrowseItem {
  id: string;
  title: string;
  thumbnail?: string;
  details?: string;
}

export type Channel = BrowseItem;
export interface Video extends BrowseItem {
  duration?: string;
  channel?: Channel;
}
export type Playlist = BrowseItem;

export type Card =
  | (Video & { kind: "video" })
  | (Playlist & { kind: "playlist" })
  | (Channel & { kind: "channel" });
export type Collection = Exclude<Card, { kind: "video" }>;
export const VIDEO_ID = /^[\w-]{11}$/;
const CHANNEL_ID = /^UC[\w-]{22}$/;
const PLAYLIST_ID = /^[\w-]+$/;

export function toAuthor(
  id: unknown,
  title: string | undefined,
  thumbnail?: string,
): Channel | undefined {
  if (typeof id === "string" && CHANNEL_ID.test(id) && title) return { id, title, thumbnail };
}

export function itemFromLink(input: string): Card | undefined {
  if (!/^https?:\/\//i.test(input)) return undefined;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }

  const [, page, pathId] = url.pathname.split("/");
  let id: string | null | undefined;
  if (url.hostname === "youtu.be") id = page;
  else if (
    ["www.youtube.com", "youtube.com", "m.youtube.com", "music.youtube.com"].includes(url.hostname)
  ) {
    if (page === "watch") id = url.searchParams.get("v");
    else if (["shorts", "live", "embed"].includes(page)) id = pathId;
    else if (page === "playlist") {
      const list = url.searchParams.get("list");
      if (list && PLAYLIST_ID.test(list)) return { id: list, title: "Playlist", kind: "playlist" };
    } else if (page === "channel" && CHANNEL_ID.test(pathId)) {
      return { id: pathId, title: "Channel", kind: "channel" };
    } else if (page.startsWith("@") && page.length > 1) {
      return { id: page, title: page, kind: "channel" };
    }
  }
  if (id && VIDEO_ID.test(id)) return { id, title: "YouTube video", kind: "video" };
}

function metadataParts(lockup: YTNodes.LockupView) {
  return (
    lockup.metadata?.metadata?.metadata_rows
      .flatMap(row => row.metadata_parts ?? [])
      .flatMap(part => (part.text ? [part.text] : [])) ?? []
  );
}

function detailsFor(lockup: YTNodes.LockupView) {
  return metadataParts(lockup)
    .map(part => part.toString())
    .filter(Boolean)
    .join(" • ");
}

function lockupThumbnail(lockup: YTNodes.LockupView) {
  const image = lockup.content_image;
  return image instanceof YTNodes.ThumbnailView
    ? image.image[0]?.url
    : image?.primary_thumbnail?.image[0]?.url;
}

type VideoNode =
  | YTNodes.CompactVideo
  | YTNodes.GridVideo
  | YTNodes.LockupView
  | YTNodes.PlaylistPanelVideo
  | YTNodes.PlaylistVideo
  | YTNodes.ReelItem
  | YTNodes.ShortsLockupView
  | YTNodes.Video
  | YTNodes.WatchCardCompactVideo;
type PlaylistNode = YTNodes.GridPlaylist | YTNodes.GridShow | YTNodes.LockupView | YTNodes.Playlist;

export function toVideo(node: VideoNode): Video | undefined {
  if (node instanceof YTNodes.LockupView) {
    const id = node.content_id;
    const title = node.metadata?.title?.toString();
    if (!id || !VIDEO_ID.test(id) || !title) return undefined;
    const channel = metadataParts(node)
      .flatMap(part => part.runs ?? [])
      .filter(run => run instanceof Misc.TextRun)
      .map(run => toAuthor(run.endpoint?.payload.browseId, run.text))
      .find(Boolean);
    return {
      id,
      title,
      thumbnail: lockupThumbnail(node),
      details: detailsFor(node),
      duration: node.duration.text,
      channel,
    };
  }
  if (node instanceof YTNodes.ShortsLockupView) {
    const id: unknown = node.on_tap_endpoint?.payload.videoId;
    const title = node.overlay_metadata.primary_text?.toString();
    if (typeof id !== "string" || !VIDEO_ID.test(id) || !title) return undefined;
    return {
      id,
      title,
      thumbnail: node.thumbnail[0]?.url,
      details: node.overlay_metadata.secondary_text?.toString(),
    };
  }
  const id = ("video_id" in node && node.video_id) || ("id" in node && node.id);
  const title = node.title.toString();
  if (
    !id ||
    !VIDEO_ID.test(id) ||
    !title ||
    (node instanceof YTNodes.PlaylistVideo && node.is_playable === false)
  )
    return undefined;
  const duration = "duration" in node ? node.duration?.text : undefined;
  const author = "author" in node ? node.author : undefined;
  const channel =
    typeof author === "object"
      ? toAuthor(author.id, author.name, author.thumbnails[0]?.url)
      : undefined;
  return {
    id,
    title,
    thumbnail: "thumbnails" in node ? node.thumbnails[0]?.url : undefined,
    details: typeof author === "string" ? author : author?.name,
    duration,
    channel,
  };
}

function toPlaylist(node: PlaylistNode): Playlist | undefined {
  if (node instanceof YTNodes.LockupView) {
    const id = node.content_id;
    const title = node.metadata?.title?.toString();
    if (!id || !PLAYLIST_ID.test(id) || !title) return undefined;
    return { id, title, thumbnail: lockupThumbnail(node), details: detailsFor(node) };
  }
  if (
    !(node instanceof YTNodes.GridPlaylist || node instanceof YTNodes.Playlist) ||
    !PLAYLIST_ID.test(node.id)
  )
    return undefined;
  return {
    id: node.id,
    title: node.title.toString(),
    thumbnail: node.thumbnails[0]?.url,
    details: node.video_count?.toString(),
  };
}

function channelsFrom(feed: Feed) {
  const channels: Channel[] = [];
  for (const node of feed.channels) {
    const channel = toAuthor(node.id, node.author.name, node.author.thumbnails[0]?.url);
    if (!channel) continue;
    const count = node instanceof YTNodes.Channel ? node.subscriber_count : node.subscribers;
    channels.push({ ...channel, details: count?.toString() });
  }
  for (const node of feed.memo.getType(YTNodes.ListItemView)) {
    const channel = toAuthor(
      node.renderer_context?.command_context?.on_tap?.payload.browseId ??
        node.trailing_buttons[0]?.channel_id,
      node.title?.toString(),
      node.leading_image[0]?.url ?? node.leading_accessory?.image[0]?.url,
    );
    if (channel) channels.push({ ...channel, details: node.subtitle?.toString() });
  }
  for (const node of feed.memo.getType(YTNodes.LockupView)) {
    if (node.content_type !== "CHANNEL") continue;
    const channel = toAuthor(
      node.content_id,
      node.metadata?.title?.toString(),
      lockupThumbnail(node),
    );
    if (channel) channels.push({ ...channel, details: detailsFor(node) });
  }
  return channels;
}

export const searchFilters = [
  { id: "video", title: "Videos" },
  { id: "playlist", title: "Playlists" },
  { id: "channel", title: "Channels" },
] as const;
export type SearchFilter = (typeof searchFilters)[number]["id"];

export const channelTabs = [
  { id: "videos", title: "Videos" },
  { id: "shorts", title: "Shorts" },
  { id: "live", title: "Live" },
  { id: "playlists", title: "Playlists" },
] as const;
export type ChannelTab = (typeof channelTabs)[number]["id"];

export type FeedTarget =
  | "home"
  | "subscriptions"
  | "subscribed-channels"
  | "playlists"
  | "history"
  | { query: string; filter: SearchFilter }
  | { playlistId: string }
  | { channelId: string; tab?: ChannelTab };

interface Feed {
  videos: VideoNode[];
  playlists: PlaylistNode[];
  channels: (YTNodes.Channel | YTNodes.GridChannel)[];
  memo: Pick<Helpers.Memo, "getType">;
  items?: VideoNode[];
  has_continuation: boolean;
  getContinuation(): Promise<Feed>;
}

export interface CollectionHeader extends Omit<BrowseItem, "title"> {
  title?: string;
  description?: string;
  channel?: Channel;
  channelTabs?: ChannelTab[];
  activeTab?: ChannelTab;
}

export interface CatalogPage extends Page<Card> {
  header?: CollectionHeader;
}

function readPage(feed: Feed, kind: Card["kind"]): Page<Card> {
  const items: Card[] = [];
  switch (kind) {
    case "playlist": {
      for (const node of feed.playlists) {
        const playlist = toPlaylist(node);
        if (playlist) items.push({ ...playlist, kind });
      }
      break;
    }
    case "channel": {
      for (const channel of channelsFrom(feed)) items.push({ ...channel, kind });
      break;
    }
    case "video": {
      for (const node of feed.items ?? feed.videos) {
        const video = toVideo(node);
        if (video) items.push({ ...video, kind });
      }
      break;
    }
  }
  return {
    items,
    next: feed.has_continuation
      ? async () => readPage(await feed.getContinuation(), kind)
      : undefined,
  };
}

async function channelPage(
  yt: Innertube,
  target: { channelId: string; tab?: ChannelTab },
): Promise<CatalogPage> {
  let id: unknown = target.channelId;
  if (target.channelId.startsWith("@")) {
    const endpoint = await yt.resolveURL(`https://www.youtube.com/${target.channelId}`);
    id = endpoint.payload.browseId;
  }
  if (typeof id !== "string" || !CHANNEL_ID.test(id))
    throw new Error("Channel could not be found.");
  const channel = await yt.getChannel(id);
  const tabs: ChannelTab[] = [];
  if (channel.has_videos) tabs.push("videos");
  if (channel.has_shorts) tabs.push("shorts");
  if (channel.has_live_streams) tabs.push("live");
  if (channel.has_playlists) tabs.push("playlists");
  const tab = target.tab && tabs.includes(target.tab) ? target.tab : tabs[0];
  const getTab = {
    videos: () => channel.getVideos(),
    shorts: () => channel.getShorts(),
    live: () => channel.getLiveStreams(),
    playlists: () => channel.getPlaylists(),
  };
  const page = readPage(
    tab ? await getTab[tab]() : channel,
    tab === "playlists" ? "playlist" : "video",
  );
  return {
    ...page,
    header: {
      id,
      title: channel.metadata.title,
      description: channel.metadata.description,
      thumbnail: channel.metadata.avatar?.[0]?.url ?? channel.metadata.thumbnail?.[0]?.url,
      channelTabs: tabs,
      activeTab: tab,
    },
  };
}

export async function fetchFeed(client: YouTubeClient, target: FeedTarget): Promise<CatalogPage> {
  const yt = await client.getYouTube();
  if (typeof target === "object") {
    if ("channelId" in target) return channelPage(yt, target);
    if ("query" in target)
      return readPage(await yt.search(target.query, { type: target.filter }), target.filter);
    const playlist = await yt.getPlaylist(target.playlistId);
    const details = playlist.info;
    return {
      ...readPage(playlist, "video"),
      header: {
        id: target.playlistId,
        title: details.title,
        description: details.description,
        thumbnail: details.thumbnails?.[0]?.url,
        details: details.total_items,
        channel: toAuthor(details.author?.id, details.author?.name),
      },
    };
  }
  switch (target) {
    case "home": {
      return readPage(await yt.getHomeFeed(), "video");
    }
    case "subscriptions": {
      return readPage(await yt.getSubscriptionsFeed(), "video");
    }
    case "subscribed-channels": {
      return readPage(await yt.getChannelsFeed(), "channel");
    }
    case "playlists": {
      return readPage(await yt.getPlaylists(), "playlist");
    }
    case "history": {
      return readPage(await yt.getHistory(), "video");
    }
  }
}
