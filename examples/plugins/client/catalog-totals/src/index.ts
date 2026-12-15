import type { PluginScope } from "./host";

const SECTION = "catalog-totals";
const METRICS = [
  { id: "songs", icon: "music", title: "Songs" },
  { id: "artists", icon: "person", title: "Artists" },
  { id: "albums", icon: "album", title: "Albums" },
] as const;

interface IndexStatus {
  queued: number;
  running: number;
  retrying: number;
  failed: number;
  processed: number;
  pagesLastHour: number;
  lastSuccess: number | null;
  failures: { error: string }[];
  recent: { key: string }[];
  catalog: {
    recordings: number;
    albums: number;
    artists: number;
    sources: number;
    extraSourceLinks: number;
  };
}

type Totals = Record<(typeof METRICS)[number]["id"], number>;

export default function catalogTotals({ Plugin, Noctis }: PluginScope): void {
  const { ref, watch } = Noctis.packages.vue;
  const { navigation, server } = Noctis.libs;
  const indexStatus = ref<IndexStatus>();
  const totals = ref<Totals>();
  const loading = ref(false);
  const error = ref("");
  let stopWatching: (() => void) | undefined;
  let requestId = 0;

  const canRefresh = (): boolean =>
    Boolean(server.serverUrl.value) &&
    server.serverKind.value === "noctis" &&
    server.serverStatus.value !== "connecting";

  async function refresh(): Promise<void> {
    if (!canRefresh() || loading.value) return;
    const id = ++requestId;
    loading.value = true;
    error.value = "";
    try {
      const { library } = await server.serverRequest<{ library?: Totals }>("/api/noctis/v1/info");
      if (id !== requestId) return;
      if (
        !library ||
        METRICS.some(({ id: key }) => !Number.isSafeInteger(library[key]) || library[key] < 0)
      ) {
        error.value = "This server did not report catalog totals.";
        return;
      }
      totals.value = library;
      const stats = await server
        .serverRequest<IndexStatus>("/api/plugins/bandcamp-indexer/status")
        .catch(() => null);
      if (id === requestId) indexStatus.value = stats?.catalog ? stats : undefined;
    } catch {
      if (id === requestId) error.value = "Could not load catalog totals.";
    } finally {
      if (id === requestId) loading.value = false;
    }
  }

  function reset(): void {
    requestId++;
    totals.value = undefined;
    indexStatus.value = undefined;
    loading.value = false;
    error.value = "";
  }

  function attach(): void {
    Plugin.defineSection(
      { id: SECTION, icon: "library", title: "Catalog totals", placement: "main" },
      [
        Noctis.group(
          "totals",
          METRICS.map(metric => ({
            ...metric,
            get value(): string {
              return (
                totals.value?.[metric.id].toLocaleString(Noctis.libs.i18n.language.value) ?? "—"
              );
            },
          })),
        ),
        {
          id: "bandcamp-status",
          type: "note",
          get hidden() {
            return !indexStatus.value;
          },
          get text() {
            const stats = indexStatus.value;
            if (!stats) return "";
            const { catalog } = stats;
            const last = stats.lastSuccess ? new Date(stats.lastSuccess).toLocaleString() : "Never";
            return [
              "Bandcamp indexing",
              `${catalog.recordings} recordings • ${catalog.albums} albums • ${catalog.artists} artists • ${catalog.sources} sources`,
              `${stats.queued} pending • ${stats.running} running • ${stats.retrying} retrying • ${stats.failed} failed`,
              `${stats.pagesLastHour} pages in the last hour • ${stats.processed} tracks processed including repeats`,
              `${catalog.extraSourceLinks} extra source links to review`,
              `Last successful scan • ${last}`,
              ...stats.recent.slice(0, 3).map(item => item.key),
              ...stats.failures.slice(0, 3).map(item => item.error),
            ].join("\n");
          },
        },
        Noctis.group("actions", [
          {
            id: "refresh",
            icon: "refresh",
            title: "Refresh totals",
            get disabled(): boolean {
              return loading.value || !canRefresh();
            },
            onClick: refresh,
          },
        ]),
        {
          id: "status",
          type: "note",
          get hidden(): boolean {
            return !this.text;
          },
          get text(): string {
            if (!server.serverUrl.value) return "Connect to a Noctis server in Settings → Server.";
            if (loading.value || server.serverStatus.value === "connecting")
              return "Loading catalog totals…";
            if (server.serverKind.value === "opensubsonic")
              return "Catalog totals require a Noctis server.";
            if (server.serverKind.value !== "noctis")
              return "Connect to a Noctis server in Settings → Server.";
            return error.value;
          },
        },
      ],
    );
    stopWatching = watch(
      [
        (): boolean => {
          const route = navigation.currentEntry.value.route;
          return route.name === "settings-page" && route.page === SECTION;
        },
        server.serverUrl,
        () =>
          Noctis.libs.accounts.accountEntries.value.find(([id]) => id === "noctis-server")?.[1]
            .account.signedIn,
        canRefresh,
      ],
      ([open]) => {
        reset();
        if (open) void refresh();
      },
      { immediate: true },
    );
  }

  function detach(): void {
    stopWatching?.();
    stopWatching = undefined;
    reset();
    Plugin.removeSection(SECTION);
  }

  Plugin.subscribe("lifecycle::disable", detach);
  Plugin.subscribe("lifecycle::dirty-enable", attach);
  attach();
}
