import { Innertube, Log, Platform, UniversalCache } from "youtubei.js";

import type { AccountInfo } from "../../../../../apps/client/src/models";
import { Noctis, type PluginScope } from "../../youtube-music/src/host";
import { ytFetch } from "../../youtube-music/src/http";

const { computed, ref, shallowRef } = Noctis.packages.vue;
const { auth, native, preferences, snackbar, ui } = Noctis.libs;
const ORIGIN = "https://www.youtube.com";
const SIGN_IN_URL = `https://accounts.google.com/ServiceLogin?service=youtube&continue=${encodeURIComponent(`${ORIGIN}/`)}`;
const HAS_SESSION_COOKIE = /(?:^|;\s*)SAPISID=[^;\s]+/;

type Session = { cookie: string; info: AccountInfo | null };

interface AccountMenu {
  responseContext?: { mainAppWebResponseContext?: { loggedOut?: boolean } };
  actions?: {
    openPopupAction?: {
      popup?: {
        multiPageMenuRenderer?: {
          header?: {
            activeAccountHeaderRenderer?: {
              accountName?: { simpleText?: string; runs?: { text: string }[] };
              channelHandle?: { runs?: { text: string }[] };
              accountPhoto?: { thumbnails?: { url: string }[] };
            };
          };
        };
      };
    };
  }[];
}

/** Use the native transport for account requests and keep the cookie on YouTube. */
function youtubeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!native.isDesktop && !native.isNative)
    throw new Error("YouTube accounts are available in the Noctis apps.");
  const url = new URL(input instanceof Request ? input.url : input.toString());
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  if (url.origin !== ORIGIN) {
    headers.delete("cookie");
    headers.delete("authorization");
  }
  return ytFetch(input, { ...init, headers });
}

function makeSession(cookie: string | undefined, player: boolean) {
  return Innertube.create({
    cookie,
    lang: preferences.contentLanguage.value,
    location: preferences.contentCountry.value,
    retrieve_player: player,
    cache: player ? new UniversalCache(true) : undefined,
    fetch: youtubeFetch,
  });
}

export function createClient(Plugin: PluginScope["Plugin"]) {
  Log.setLevel(Log.Level.NONE);
  Platform.shim.eval = data => new Function(data.output)();

  const stored = Plugin.storage.get<Session>("session");
  const session = shallowRef<Session | null>(
    stored && HAS_SESSION_COOKIE.test(stored.cookie) ? stored : null,
  );
  const signedIn = computed(() => session.value !== null);
  const region = computed(
    () => `${preferences.contentLanguage.value}:${preferences.contentCountry.value}`,
  );
  const revision = ref(0);
  const autoplay = ref(Plugin.storage.get<boolean>("autoplay") === true);
  function toggleAutoplay() {
    autoplay.value = !autoplay.value;
    Plugin.storage.set("autoplay", autoplay.value);
  }
  const sessions = new Map<boolean, Promise<Innertube>>();
  let activeSession: Session | null = null;
  let activeRegion = "";
  let signInAttempt = 0;
  let signingIn = false;

  function getYouTube(player = false) {
    if (activeSession !== session.value || activeRegion !== region.value) {
      sessions.clear();
      activeSession = session.value;
      activeRegion = region.value;
    }
    const existing = sessions.get(player);
    if (existing) return existing;
    const pending = makeSession(activeSession?.cookie, player).catch((error: unknown) => {
      if (sessions.get(player) === pending) sessions.delete(player);
      throw error;
    });
    sessions.set(player, pending);
    return pending;
  }

  async function connect(value: string, attempt: number) {
    if (attempt !== signInAttempt) return;
    const cookie = value.trim().replace(/^cookie:\s*/i, "");
    if (!HAS_SESSION_COOKIE.test(cookie) || /[\r\n]/.test(cookie))
      throw new Error("Use the Cookie header from a signed-in www.youtube.com request.");

    let menu: AccountMenu;
    try {
      const yt = await makeSession(cookie, false);
      const response = await yt.actions.execute("/account/account_menu");
      menu = response.data as AccountMenu;
    } catch {
      throw new Error(
        "Couldn’t verify your YouTube account. Check your connection and try signing in again.",
      );
    }
    if (attempt !== signInAttempt) return;
    const header = menu.actions
      ?.map(
        action =>
          action.openPopupAction?.popup?.multiPageMenuRenderer?.header?.activeAccountHeaderRenderer,
      )
      .find(Boolean);
    const loggedOut = menu.responseContext?.mainAppWebResponseContext?.loggedOut;
    if (loggedOut === true || (!header && loggedOut !== false))
      throw new Error("YouTube did not accept this session. Sign in again for a fresh session.");
    const name =
      header?.accountName?.simpleText ?? header?.accountName?.runs?.map(run => run.text).join("");
    const info = name
      ? {
          name,
          handle: header?.channelHandle?.runs?.map(run => run.text).join(""),
          photo: header?.accountPhoto?.thumbnails?.at(-1)?.url,
        }
      : null;
    session.value = { cookie, info };
    revision.value++;
    Plugin.storage.set("session", session.value);
    snackbar.notify(name ? `Signed in as ${name}` : "Signed in to YouTube");
  }

  async function signIn() {
    if (signingIn) return;
    signingIn = true;
    const attempt = ++signInAttempt;
    try {
      const { cookies } = await auth.openCookieLogin({
        url: SIGN_IN_URL,
        cookieUrl: ORIGIN,
        cookie: "SAPISID",
        title: "Sign in to YouTube",
      });
      await connect(cookies, attempt);
    } catch (error) {
      if (attempt === signInAttempt && !/cancel|closed/i.test(String(error))) throw error;
    } finally {
      signingIn = false;
    }
  }

  function signInWithCookie() {
    const attempt = ++signInAttempt;
    ui.showTextDialog({
      title: "Sign in with a cookie",
      description:
        "Paste the Cookie header from a signed-in www.youtube.com request. Treat it like a password.",
      password: true,
      confirmLabel: "Sign in",
      async onConfirm(value) {
        try {
          await connect(value, attempt);
        } catch (error) {
          if (attempt === signInAttempt && error instanceof Error) snackbar.notify(error.message);
        }
      },
    });
  }

  function cancelSignIn() {
    signInAttempt++;
    sessions.clear();
  }

  const account = {
    get signedIn() {
      return signedIn.value;
    },
    get info() {
      return session.value?.info ?? null;
    },
    get sessionKey() {
      return `${revision.value}:${region.value}`;
    },
    signInMethods: [
      {
        id: "google",
        label: "Sign in with Google",
        get hidden() {
          return !auth.canCaptureWeb;
        },
        run: signIn,
      },
      {
        id: "cookie",
        icon: "cookie",
        label: "Sign in with a cookie",
        description: "Use an existing YouTube browser session",
        run: signInWithCookie,
      },
    ],
    signOut() {
      cancelSignIn();
      session.value = null;
      revision.value++;
      Plugin.storage.remove("session");
    },
  };

  return { account, session, region, signedIn, getYouTube, cancelSignIn, autoplay, toggleAutoplay };
}

export type YouTubeClient = ReturnType<typeof createClient>;
