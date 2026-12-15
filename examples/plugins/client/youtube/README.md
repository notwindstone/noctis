# YouTube

Watch YouTube in Noctis on desktop, Android or iOS. The plugin has its own video player and works alongside YouTube Music.

1. Run `bun run pack-plugin examples/plugins/client/youtube` from the repository root.
2. Install `dist-plugins/youtube.noctis` under **Settings → Plugins**, then enable it.
3. Use **Settings → Accounts → YouTube** to sign in with Google. If the sign-in window fails, you can import a session using the Cookie header from a signed-in `www.youtube.com` request in your browser. The plugin saves the session on your device.
4. Open **Settings → YouTube** for Home, Subscriptions, Playlists, Watch later and History. Search for a video or paste a YouTube video link into the same field.

Search also finds channels and playlists, and **Subscriptions → Channels** opens the channels you follow. You can paste channel and playlist links into the search field. Feeds, playlists, comments and similar videos automatically load more as you scroll.

Use the controls below a video to pick an available quality, like or dislike a video, share its link or turn on autoplay. Autoplay is off by default and remembers your choice. When it is on, the player advances through the current playlist or plays a suggested video. The **Comments** tab shows top or newest comments and their replies. Sign in to rate videos and post comments.

Playback uses the formats YouTube makes available to your session and that your device can decode. Adaptive playback on iPhone requires iOS 17.1 or later. If a video fails in Noctis, the player offers **Open on YouTube**.
