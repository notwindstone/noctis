# Discord Rich Presence

Shows the current track, artists and playback progress as a Listening activity. The song
title appears in the short status and the activity card requests public cover art. If
the music service provides a public track link, other viewers also see a **Listen** button.
Pausing, stopping playback or disabling the plugin clears the activity. The plugin
reconnects while music is playing if Discord closes and reopens.

1. Build or run Noctis Desktop from a revision that includes the Discord RPC bridge
   with artwork and track link support.
2. Run `bun run pack-plugin examples/plugins/client/discord-rpc` from the repository root.
   Install `dist-plugins/discord-rpc.noctis` in Noctis and enable it.
3. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
   Name it **Noctis** to identify the integration. Copy its **Application ID** from
   **General Information**.
4. In Noctis, open **Settings → Plugins → Plugin settings → Discord Rich Presence** and
   enter the application ID. Run the signed-in Discord desktop app, enable **Share your
   activity with others** in Discord's **Activity Privacy** settings and play a track.

The application ID is public. The plugin talks to the desktop Discord client on the same
machine over [Discord's local IPC protocol](https://docs.discord.com/developers/topics/rpc).
Discord loads public HTTPS cover art through its image proxy. Local and authenticated
covers stay private. Check the **Listen** button from another Discord account because
Discord shows activity buttons to other viewers.

If Noctis reports that it cannot find `set_discord_presence`, quit it completely using the
tray's **Quit** action if it is still running, then launch the updated executable. The
desktop executable supplies the native bridge.
