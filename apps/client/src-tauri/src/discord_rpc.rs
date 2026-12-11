//! Local Discord IPC for the Discord Rich Presence plugin.

use std::{collections::VecDeque, future::Future, io, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State, Url, WebviewWindow};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::watch,
    time::{sleep, sleep_until, timeout, Instant},
};

#[cfg(windows)]
use tokio::net::windows::named_pipe::NamedPipeClient as Connection;
#[cfg(unix)]
use tokio::net::UnixStream as Connection;

const HANDSHAKE: u32 = 0;
const FRAME: u32 = 1;
const CLOSE: u32 = 2;
const PING: u32 = 3;
const PONG: u32 = 4;
const MAX_FRAME_SIZE: usize = 64 * 1024;
const RPC_TIMEOUT: Duration = Duration::from_secs(3);
const RETRY_DELAY: Duration = Duration::from_secs(5);
const MAX_UPDATES: usize = 5;
const UPDATE_WINDOW: Duration = Duration::from_secs(20);

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Presence {
    application_id: String,
    track: Option<Track>,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all(deserialize = "camelCase"))]
struct Track {
    details: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timestamps: Option<Timestamps>,
    #[serde(skip_serializing)]
    artwork_url: Option<String>,
    #[serde(skip_serializing)]
    artwork_text: Option<String>,
    #[serde(skip_serializing)]
    track_url: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
struct Timestamps {
    start: u64,
    end: u64,
}

impl Track {
    fn activity(&self) -> Value {
        let mut activity = json!(self);
        activity["type"] = json!(2); // Listening
        activity["name"] = json!(self.details);
        activity["status_display_type"] = json!(2); // Show the track title (details) in the member list.
        if let Some(artwork) = public_url(self.artwork_url.as_deref(), 256) {
            let label = self
                .artwork_text
                .as_deref()
                .filter(|text| !text.is_empty() && text.encode_utf16().count() <= 128)
                .unwrap_or(&self.details);
            activity["assets"] = json!({ "large_image": artwork.as_str(), "large_text": label });
        }
        if let Some(link) = public_url(self.track_url.as_deref(), 512) {
            activity["buttons"] = json!([{ "label": "Listen", "url": link.as_str() }]);
            if link.as_str().len() <= 256 {
                activity["details_url"] = json!(link.as_str());
            }
        }
        activity
    }
}

fn public_url(value: Option<&str>, max_length: usize) -> Option<Url> {
    let url = Url::parse(value?).ok()?;
    let domain = url.domain()?.trim_end_matches('.');
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > max_length
        || !domain.contains('.')
        || [".local", ".localhost", ".internal", ".lan"]
            .iter()
            .any(|suffix| domain.ends_with(suffix))
    {
        return None;
    }
    // Noctis's OpenSubsonic cover URLs can carry an API key or legacy login parameters.
    let subsonic_cover = url.path().contains("/rest/getCoverArt");
    let has_credentials = url.query_pairs().any(|(key, _)| {
        let key = key.to_ascii_lowercase();
        matches!(
            key.as_str(),
            "apikey"
                | "api_key"
                | "auth"
                | "authorization"
                | "access_token"
                | "token"
                | "secret_token"
                | "sig"
                | "signature"
                | "x-amz-signature"
                | "x-goog-signature"
        ) || (subsonic_cover && matches!(key.as_str(), "u" | "p" | "t" | "s"))
    });
    (!has_credentials).then_some(url)
}

pub struct DiscordPresence(watch::Sender<Option<Presence>>);

impl DiscordPresence {
    pub fn clear(&self) {
        self.0.send_replace(None);
    }
}

pub fn start(app: AppHandle) -> DiscordPresence {
    let (sender, receiver) = watch::channel(None);
    tauri::async_runtime::spawn(run(app, receiver));
    DiscordPresence(sender)
}

#[tauri::command]
pub fn set_discord_presence(
    window: WebviewWindow,
    state: State<'_, DiscordPresence>,
    presence: Option<Presence>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Discord Rich Presence is only available to the main Noctis window.".into());
    }
    if let Some(presence) = &presence {
        let id = &presence.application_id;
        if !(17..=20).contains(&id.len()) || !id.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err("Enter a Discord application ID.".into());
        }
        if let Some(track) = &presence.track {
            let valid_text = |text: &str| (2..=128).contains(&text.encode_utf16().count());
            if !valid_text(&track.details)
                || track.state.as_deref().is_some_and(|text| !valid_text(text))
            {
                return Err("Discord activity text must have 2 to 128 characters.".into());
            }
        }
    }
    state.0.send_if_modified(|current| {
        if *current == presence {
            return false;
        }
        *current = presence;
        true
    });
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
enum Status {
    Sharing,
    Unavailable,
    Rejected,
    RateLimited,
}

fn report(app: &AppHandle, application_id: &str, status: Status) {
    let _ = app.emit_to(
        "main",
        "discord-rpc-status",
        json!({ "applicationId": application_id, "status": status }),
    );
}

async fn run(app: AppHandle, mut desired: watch::Receiver<Option<Presence>>) {
    let mut updates = VecDeque::new();
    while desired.has_changed().is_ok() {
        let current = desired.borrow_and_update().clone();
        let Some(presence) = current.filter(|presence| presence.track.is_some()) else {
            if desired.changed().await.is_err() {
                return;
            }
            continue;
        };
        let id = &presence.application_id;
        if let Err(status) = session(&app, id, &mut desired, &mut updates).await {
            report(&app, id, status);
            sleep(RETRY_DELAY).await;
        }
    }
}

fn next_update(updates: &mut VecDeque<Instant>, now: Instant) -> Instant {
    while updates
        .front()
        .is_some_and(|sent| now.duration_since(*sent) >= UPDATE_WINDOW)
    {
        updates.pop_front();
    }
    if updates.len() < MAX_UPDATES {
        now
    } else {
        updates[updates.len() - MAX_UPDATES] + UPDATE_WINDOW
    }
}

async fn session(
    app: &AppHandle,
    id: &str,
    desired: &mut watch::Receiver<Option<Presence>>,
    updates: &mut VecDeque<Instant>,
) -> Result<(), Status> {
    let mut rpc = bounded(Rpc::connect(id)).await?;
    let mut published = None;
    let mut retry_at = Instant::now();
    // Re-read after the handshake so a pause, track change or disable during connection wins.
    loop {
        let current = desired.borrow_and_update().clone();
        let Some(presence) = current.filter(|presence| presence.application_id == id) else {
            break;
        };
        let now = Instant::now();
        let next_slot = next_update(updates, now).max(retry_at);
        let pending = published != presence.track;
        // A pause or stop clears immediately. Track changes use the next available slot.
        if pending && (presence.track.is_none() || next_slot <= now) {
            updates.push_back(now);
            match bounded(rpc.set_activity(presence.track.as_ref())).await {
                Ok(()) => {
                    published = presence.track;
                    if published.is_some() {
                        report(app, id, Status::Sharing);
                    }
                }
                Err(Status::RateLimited) if presence.track.is_some() => {
                    retry_at = Instant::now() + RETRY_DELAY;
                    report(app, id, Status::RateLimited);
                }
                Err(status) => return Err(status),
            }
            continue;
        }
        tokio::select! {
            changed = desired.changed() => {
                if changed.is_err() {
                    break;
                }
            }
            packet = rpc.read_packet() => {
                rpc.handle_packet(packet?).await?;
            }
            _ = sleep_until(next_slot), if pending => {}
        }
    }
    if published.is_some() {
        updates.push_back(Instant::now());
        let _ = bounded(rpc.set_activity(None)).await;
    }
    Ok(())
}

async fn bounded<T>(operation: impl Future<Output = Result<T, Status>>) -> Result<T, Status> {
    timeout(RPC_TIMEOUT, operation)
        .await
        .map_err(|_| Status::Unavailable)?
}

struct Rpc {
    connection: Connection,
    received: Vec<u8>,
    nonce: u64,
}

impl Rpc {
    async fn connect(id: &str) -> Result<Self, Status> {
        let connection = open_connection().await.map_err(|_| Status::Unavailable)?;
        let mut rpc = Self {
            connection,
            received: Vec::new(),
            nonce: 0,
        };
        rpc.send(
            HANDSHAKE,
            &serde_json::to_vec(&json!({ "v": 1, "client_id": id })).unwrap(),
        )
        .await?;
        rpc.wait_for(|reply| reply["evt"] == "READY").await?;
        Ok(rpc)
    }

    async fn set_activity(&mut self, track: Option<&Track>) -> Result<(), Status> {
        self.nonce += 1;
        let nonce = self.nonce.to_string();
        let activity = track.map(Track::activity);
        let request = json!({
            "cmd": "SET_ACTIVITY",
            "nonce": nonce,
            "args": { "pid": std::process::id(), "activity": activity },
        });
        self.send(FRAME, &serde_json::to_vec(&request).unwrap())
            .await?;
        self.wait_for(|reply| reply["cmd"] == "SET_ACTIVITY" && reply["nonce"] == nonce)
            .await
    }

    async fn send(&mut self, opcode: u32, payload: &[u8]) -> Result<(), Status> {
        let mut packet = Vec::with_capacity(8 + payload.len());
        packet.extend_from_slice(&opcode.to_le_bytes());
        packet.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        packet.extend_from_slice(payload);
        self.connection
            .write_all(&packet)
            .await
            .map_err(|_| Status::Unavailable)
    }

    // Keep partial frames across select! calls. read_buf is cancellation-safe when a
    // playback update arrives while Discord is writing a frame.
    async fn read_packet(&mut self) -> Result<(u32, Vec<u8>), Status> {
        loop {
            if self.received.len() >= 8 {
                let opcode = u32::from_le_bytes(self.received[..4].try_into().unwrap());
                let length = u32::from_le_bytes(self.received[4..8].try_into().unwrap()) as usize;
                if length > MAX_FRAME_SIZE {
                    return Err(Status::Unavailable);
                }
                if self.received.len() >= 8 + length {
                    let payload = self.received[8..8 + length].to_vec();
                    self.received.drain(..8 + length);
                    return Ok((opcode, payload));
                }
            }
            let count = self
                .connection
                .read_buf(&mut self.received)
                .await
                .map_err(|_| Status::Unavailable)?;
            if count == 0 {
                return Err(Status::Unavailable);
            }
        }
    }

    async fn handle_packet(
        &mut self,
        (opcode, payload): (u32, Vec<u8>),
    ) -> Result<Option<Value>, Status> {
        match opcode {
            FRAME => serde_json::from_slice(&payload)
                .map(Some)
                .map_err(|_| Status::Unavailable),
            PING => {
                bounded(self.send(PONG, &payload)).await?;
                Ok(None)
            }
            CLOSE => {
                let close = serde_json::from_slice::<Value>(&payload).unwrap_or(Value::Null);
                Err(if close["code"] == 4000 {
                    Status::Rejected
                } else {
                    Status::Unavailable
                })
            }
            _ => Ok(None),
        }
    }

    async fn wait_for(&mut self, matches: impl Fn(&Value) -> bool) -> Result<(), Status> {
        loop {
            let packet = self.read_packet().await?;
            if let Some(reply) = self.handle_packet(packet).await? {
                if reply["evt"] == "ERROR" {
                    if reply["data"]["code"] == 5011 {
                        return Err(Status::RateLimited);
                    }
                    return Err(Status::Rejected);
                }
                if matches(&reply) {
                    return Ok(());
                }
            }
        }
    }
}

#[cfg(unix)]
async fn open_connection() -> io::Result<Connection> {
    use std::{env, path::PathBuf};

    let runtime = env::var_os("XDG_RUNTIME_DIR").filter(|value| !value.is_empty());
    let mut directories = runtime
        .iter()
        .cloned()
        .chain(
            ["TMPDIR", "TMP", "TEMP"]
                .into_iter()
                .filter_map(env::var_os),
        )
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .collect::<Vec<_>>();
    if let Some(runtime) = runtime {
        let flatpak = PathBuf::from(runtime).join("app");
        directories.extend(
            [
                "com.discordapp.Discord",
                "com.discordapp.DiscordCanary",
                "com.discordapp.DiscordPTB",
            ]
            .map(|id| flatpak.join(id)),
        );
    }
    directories.push(PathBuf::from("/tmp"));

    for directory in directories {
        for index in 0..10 {
            if let Ok(connection) =
                Connection::connect(directory.join(format!("discord-ipc-{index}"))).await
            {
                return Ok(connection);
            }
        }
    }
    Err(io::ErrorKind::NotFound.into())
}

#[cfg(windows)]
async fn open_connection() -> io::Result<Connection> {
    use tokio::net::windows::named_pipe::ClientOptions;

    for index in 0..10 {
        if let Ok(connection) = ClientOptions::new().open(format!(r"\\?\pipe\discord-ipc-{index}"))
        {
            return Ok(connection);
        }
    }
    Err(io::ErrorKind::NotFound.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_update_window_waits_for_the_next_slot() {
        let start = Instant::now();
        let mut updates = (0..5)
            .map(|seconds| start + Duration::from_secs(seconds))
            .collect();
        assert_eq!(
            next_update(&mut updates, start + Duration::from_secs(4)),
            start + UPDATE_WINDOW
        );
        assert_eq!(
            next_update(&mut updates, start + UPDATE_WINDOW),
            start + UPDATE_WINDOW
        );
        assert_eq!(updates.len(), 4);
    }

    #[test]
    fn sends_public_links_without_exposing_private_covers() {
        let mut track: Track = serde_json::from_value(json!({
            "details": "Test track",
            "artworkUrl": "https://art.example.com/cover.jpg",
            "artworkText": "Test album",
            "trackUrl": "https://music.example.com/watch?v=123",
        }))
        .unwrap();
        let activity = track.activity();
        assert_eq!(activity["name"], "Test track");
        assert_eq!(activity["status_display_type"], 2);
        assert_eq!(
            activity["assets"]["large_image"],
            "https://art.example.com/cover.jpg"
        );
        assert_eq!(activity["assets"]["large_text"], "Test album");
        assert_eq!(
            activity["buttons"][0]["url"],
            "https://music.example.com/watch?v=123"
        );

        for cover in [
            "https://music.example.com/rest/getCoverArt?id=1&apiKey=test",
            "https://music.example.com/rest/getCoverArt?id=1&u=user&t=test&s=salt",
            "https://user:pass@music.example.com/cover.jpg",
            "https://127.0.0.1/cover.jpg",
            "blob:https://music.example.com/cover",
        ] {
            track.artwork_url = Some(cover.into());
            assert!(track.activity().get("assets").is_none(), "{cover}");
        }
    }
}
