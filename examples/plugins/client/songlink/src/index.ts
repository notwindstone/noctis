import type { ActionEntry, PluginScope, Song } from "./host";
import { matchTrack } from "./match";

export default function songlink({ Plugin, Noctis }: PluginScope): void {
  const { http, snackbar, ui } = Noctis.libs;
  const menu = Noctis.ActionCollections.songMenu;
  const entry: ActionEntry<{ item: Song }> = {
    id: "songlink",
    action: "songlink.share",
    label: "Share via Songlink",
    icon: "share",
    group: "share",
    visible: ({ item }) => item.source === "noctis-server" && !item.isVideo,
  };
  let lookup = 0;

  async function copy(url: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      snackbar.notify("Songlink copied");
    } catch {
      ui.showTextDialog({
        title: "Copy this link",
        initial: url,
        confirmLabel: "Done",
        onConfirm: () => {},
      });
    }
  }

  function attach(): void {
    Plugin.registerAction<{ item: Song }>(entry.action, async ({ item, handlers }) => {
      const current = ++lookup;
      const artist = item.artists[0]?.name.trim();
      if (!artist || !item.title.trim()) {
        handlers.error("Songlink needs both a title and an artist");
        return false;
      }
      handlers.pending();
      snackbar.notify("Finding a Songlink match…");
      try {
        const parameters = new URLSearchParams({
          term: artist + " " + item.title,
          entity: "song",
          country: "US",
          limit: "25",
        });
        const { status, data } = await http.request(
          "https://itunes.apple.com/search?" + parameters,
        );
        if (current !== lookup) return;
        if (status !== 200) throw new Error("iTunes search failed");
        const track = matchTrack(item, data);
        if (!track) {
          handlers.error("No close match in the US iTunes catalog");
          return false;
        }
        snackbar.dismissSnackbar();
        const url = "https://song.link/i/" + track.trackId;
        const title = [track.trackName, track.artistName, track.collectionName]
          .filter(Boolean)
          .join(" • ");
        ui.showChoice({
          title,
          value: "",
          options: [
            ...(typeof navigator.share === "function"
              ? [{ value: "share", label: "Share link", icon: "share" as const }]
              : []),
            { value: "copy", label: "Copy link", description: url, icon: "link" },
            { value: "open", label: "Open Songlink", icon: "external" },
          ],
          onSelect(value) {
            if (current !== lookup) return;
            if (value === "open") ui.openLink(url);
            if (value === "copy") void copy(url);
            if (value === "share")
              void navigator.share({ title, url }).catch(error => {
                if (error.name !== "AbortError") void copy(url);
              });
          },
        });
        handlers.success();
      } catch {
        if (current !== lookup) return;
        handlers.error("Couldn’t search iTunes. Try again later.");
        return false;
      }
    });
    const index = menu.findIndex(action => action.id === "copy-link");
    menu.splice(index === -1 ? menu.length : index + 1, 0, entry as ActionEntry);
  }

  Plugin.subscribe("lifecycle::disable", () => {
    lookup++;
    Plugin.unregisterAction(entry.action);
    const index = menu.indexOf(entry as ActionEntry);
    if (index !== -1) menu.splice(index, 1);
  });
  Plugin.subscribe("lifecycle::dirty-enable", attach);
  attach();
}
