import type { Route } from "../../../../../apps/client/src/navigation";
import { Noctis } from "../../youtube-music/src/host";
import type { Card, Collection, Video } from "./catalog";

export const COLLECTION_SCREEN = "YouTubeCollection";
export const WATCH_SCREEN = "YouTubeWatch";
export type GetNextVideo = (id: string) => Promise<Video | undefined>;

export interface WatchRoute {
  video: Video;
  getNext?: GetNextVideo;
}

// Custom names are resolved through the component registry at runtime.
export function openCollection(collection: Collection) {
  void Noctis.libs.navigation.navigate({ name: COLLECTION_SCREEN, collection } as unknown as Route);
}

export function openVideo(video: Video, getNext?: GetNextVideo) {
  void Noctis.libs.navigation.navigate({ name: WATCH_SCREEN, video, getNext } as unknown as Route);
}

export function openCard(card: Card) {
  if (card.kind === "video") openVideo(card);
  else openCollection(card);
}
