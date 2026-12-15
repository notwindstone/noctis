import dislikeFilled from "@material-symbols/svg-400/rounded/thumb_down-fill.svg?raw";
import dislikeOutlined from "@material-symbols/svg-400/rounded/thumb_down.svg?raw";
import likeFilled from "@material-symbols/svg-400/rounded/thumb_up-fill.svg?raw";
import likeOutlined from "@material-symbols/svg-400/rounded/thumb_up.svg?raw";

import { Noctis, type PluginScope } from "../../youtube-music/src/host";
import Browse from "./Browse.vue";
import type { Collection } from "./catalog";
import { createClient } from "./client";
import { COLLECTION_SCREEN, WATCH_SCREEN, type WatchRoute } from "./routes";
import Watch from "./Watch.vue";

import styles from "./styles.css?raw";

const ID = "youtube";
const { defineComponent, h } = Noctis.packages.vue;
const iconPath = (svg: string) => /<path\b[^>]*\bd="([^"]+)"/.exec(svg)?.[1] ?? "";

export default function youtube({ Plugin }: PluginScope) {
  const client = createClient(Plugin);
  const { libs } = Noctis;
  const style = document.createElement("style");
  style.textContent = styles;
  let removeAccount: (() => void) | undefined;

  const BrowseScreen = defineComponent(() => () => h(Browse, { client }));
  const CollectionScreen = defineComponent(
    (props: { route: { collection: Collection } }) => () =>
      h(Browse, { client, collection: props.route.collection }),
    { props: ["route"] },
  );
  const WatchScreen = defineComponent(
    (props: { route: WatchRoute; screenKey: number }) => () => h(Watch, { ...props, client }),
    { props: ["route", "screenKey"] },
  );

  function attach() {
    document.head.append(style);
    Noctis.registerIcon("youtube-like", iconPath(likeOutlined), iconPath(likeFilled));
    Noctis.registerIcon("youtube-dislike", iconPath(dislikeOutlined), iconPath(dislikeFilled));
    removeAccount = libs.accounts.registerAccount(ID, {
      name: "YouTube",
      icon: "play",
      account: client.account,
    });
    Plugin.registerComponent(COLLECTION_SCREEN, CollectionScreen);
    Plugin.registerComponent(WATCH_SCREEN, WatchScreen);
    Plugin.defineSection({ id: ID, icon: "play", title: "YouTube", placement: "main" }, [
      { type: "component", id: "browse", component: BrowseScreen },
    ]);
  }

  function detach() {
    client.cancelSignIn();
    removeAccount?.();
    Plugin.removeSection(ID);
    Plugin.restoreComponent(WATCH_SCREEN);
    Plugin.restoreComponent(COLLECTION_SCREEN);
    delete Noctis.icons["youtube-like"];
    delete Noctis.icons["youtube-dislike"];
    style.remove();
  }

  Plugin.subscribe("lifecycle::disable", detach);
  Plugin.subscribe("lifecycle::dirty-enable", attach);
  attach();
}
