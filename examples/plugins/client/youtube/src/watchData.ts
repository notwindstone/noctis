import {
  type Helpers,
  type Innertube,
  Parser,
  ReloadContinuationItemsCommand,
  type YT,
  YTNodes,
} from "youtubei.js";

import { type Video, toVideo, VIDEO_ID } from "./catalog";
import type { Page } from "./paging";

export type Rating = "like" | "dislike" | null;
export interface WatchPage extends Page<Video> {
  autoplayId?: string;
  rating: Rating;
}

function relatedPage(yt: Innertube, nodes: Helpers.YTNode[], id: string): Page<Video> {
  const items: Video[] = [];
  let continuation: YTNodes.ContinuationItem | undefined;
  for (const original of nodes) {
    const node = original instanceof YTNodes.RichItem ? original.content : original;
    if (node instanceof YTNodes.ContinuationItem) continuation = node;
    if (
      node instanceof YTNodes.CompactVideo ||
      node instanceof YTNodes.LockupView ||
      node instanceof YTNodes.Video ||
      node instanceof YTNodes.ReelItem ||
      node instanceof YTNodes.ShortsLockupView
    ) {
      const item = toVideo(node);
      if (item && item.id !== id) items.push(item);
    }
  }
  const endpoint = continuation?.endpoint;
  return {
    items,
    next: endpoint
      ? async () => {
          const result = await endpoint.call(yt.actions, { parse: true });
          const action =
            result.on_response_received_endpoints?.firstOfType(
              YTNodes.AppendContinuationItemsAction,
            ) ??
            result.on_response_received_actions?.firstOfType(YTNodes.AppendContinuationItemsAction);
          return relatedPage(yt, action?.contents ?? [], id);
        }
      : undefined,
  };
}

export async function fetchWatchPage(yt: Innertube, id: string): Promise<WatchPage> {
  const response = await yt.actions.execute("/next", { videoId: id, parse: true });
  const result = response.contents?.item();
  if (!(result instanceof YTNodes.TwoColumnWatchNextResults)) return { items: [], rating: null };
  const nodes =
    result.secondary_results?.firstOfType(YTNodes.ItemSection)?.contents ??
    result.secondary_results ??
    [];
  const primary = result.results?.firstOfType(YTNodes.VideoPrimaryInfo);
  const old = primary?.menu?.top_level_buttons.firstOfType(YTNodes.SegmentedLikeDislikeButton);
  const modern = primary?.menu?.top_level_buttons.firstOfType(
    YTNodes.SegmentedLikeDislikeButtonView,
  );
  const status = modern?.like_button?.like_status_entity?.like_status;
  let rating: Rating = null;
  if (
    status === "LIKE" ||
    (old?.like_button instanceof YTNodes.ToggleButton && old.like_button.is_toggled)
  )
    rating = "like";
  if (
    status === "DISLIKE" ||
    (old?.dislike_button instanceof YTNodes.ToggleButton && old.dislike_button.is_toggled)
  )
    rating = "dislike";
  const autoplayId: unknown = result.autoplay?.sets?.[0]?.autoplay_video?.payload.videoId;
  return {
    ...relatedPage(yt, nodes, id),
    rating,
    autoplayId:
      typeof autoplayId === "string" && VIDEO_ID.test(autoplayId) && autoplayId !== id
        ? autoplayId
        : undefined,
  };
}

export type CommentSort = "TOP_COMMENTS" | "NEWEST_FIRST";

export interface CommentEntry {
  view: YTNodes.CommentView;
  thread?: YTNodes.CommentThread;
}

function readComments(nodes: readonly Helpers.YTNode[]): CommentEntry[] {
  const comments = new Map<string, CommentEntry>();
  for (const node of nodes) {
    if (node instanceof YTNodes.CommentThread && node.comment) {
      comments.set(node.comment.comment_id, { view: node.comment, thread: node });
    } else if (node instanceof YTNodes.CommentView && !comments.has(node.comment_id)) {
      comments.set(node.comment_id, { view: node });
    }
  }
  return [...comments.values()];
}

type CommentPage = Page<CommentEntry> & { canPost: boolean };

export function commentsPage(comments: YT.Comments): CommentPage {
  return {
    items: readComments(comments.contents),
    next: comments.has_continuation
      ? async () => commentsPage(await comments.getContinuation())
      : undefined,
    canPost: Boolean(comments.header?.create_renderer),
  };
}

function usable(
  endpoint: YTNodes.NavigationEndpoint | undefined,
): endpoint is YTNodes.NavigationEndpoint {
  return Boolean(endpoint?.command || endpoint?.metadata.api_url);
}

function replyContinuation(nodes: readonly Helpers.YTNode[]) {
  for (const node of nodes) {
    if (node instanceof YTNodes.ContinuationItem) {
      const button = node.button?.endpoint;
      if (usable(button)) return button;
      if (usable(node.endpoint)) return node.endpoint;
    }
    if (node instanceof YTNodes.ContinuationItemView && usable(node.endpoint)) return node.endpoint;
  }
}

function replyPage(
  yt: Innertube,
  nodes: readonly Helpers.YTNode[],
  fallback?: YTNodes.NavigationEndpoint,
): Page<CommentEntry> {
  const endpoint = replyContinuation(nodes) ?? fallback;
  return {
    items: readComments(nodes),
    next: endpoint
      ? async () => {
          const { data } = await endpoint.call(yt.actions);
          const {
            onResponseReceivedEndpoints,
            onResponseReceivedActions,
            onResponseReceivedCommands,
            frameworkUpdates,
            ...rest
          } = data;
          const batch = frameworkUpdates?.entityBatchUpdate;
          // YouTube.js only hydrates comment text and authors in the endpoints array.
          const response = Parser.parseResponse({
            ...rest,
            onResponseReceivedEndpoints: [
              ...(onResponseReceivedEndpoints ?? []),
              ...(onResponseReceivedActions ?? []),
              ...(onResponseReceivedCommands ?? []),
            ],
            frameworkUpdates: {
              ...frameworkUpdates,
              entityBatchUpdate: { ...batch, mutations: batch?.mutations ?? [] },
            },
          });
          const actions = response.on_response_received_endpoints ?? [];
          const contents = actions.flatMap(action => {
            if (
              action instanceof YTNodes.AppendContinuationItemsAction ||
              action instanceof ReloadContinuationItemsCommand
            ) {
              return action.contents ?? [];
            }
            return [];
          });
          return replyPage(yt, contents);
        }
      : undefined,
  };
}

export async function fetchReplies(
  yt: Innertube,
  thread: YTNodes.CommentThread,
): Promise<Page<CommentEntry>> {
  const replies = thread.comment_replies_data;
  if (!replies) return { items: [] };
  const button = replies.view_replies?.endpoint;
  const page = replyPage(
    yt,
    [...replies.sub_threads, ...replies.contents],
    usable(button) ? button : undefined,
  );
  // A thread can contain replies inline, a cursor to their first page, or both.
  if (page.items.length === 0 && page.next) return page.next();
  return page;
}
