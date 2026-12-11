//! What the system's appearance settings say, for what a webview can't see: WebKit answers
//! `-apple-system-control-accent` with plain blue whatever the Mac is set to, and nothing
//! exposes the Liquid Glass slider. `NSGlassTintAmount` isn't a documented key, so a macOS
//! that renames it just leaves `glass_tint` empty.

use serde::Serialize;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SystemAppearance {
    /// The accent as #rrggbb.
    accent: Option<String>,
    /// The Liquid Glass slider: 0 is clear, 1 is tinted.
    glass_tint: Option<f64>,
}

#[cfg(target_os = "macos")]
fn read_global(key: &str) -> Option<String> {
    let output = std::process::Command::new("/usr/bin/defaults").args(["read", "-g", key]).output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// `AppleAccentColor` to the colours System Settings shows. Multicolour has no key at all, and is blue.
#[cfg(target_os = "macos")]
fn accent_colour(value: Option<&str>) -> &'static str {
    match value {
        Some("-1") => "#8c8c8c",
        Some("0") => "#ff5257",
        Some("1") => "#f7821b",
        Some("2") => "#ffc600",
        Some("3") => "#62ba46",
        Some("5") => "#a550a7",
        Some("6") => "#f74f9e",
        _ => "#007aff",
    }
}

// async: commands that aren't run on the main thread, and this one starts processes.
#[tauri::command]
pub async fn system_appearance() -> SystemAppearance {
    #[cfg(target_os = "macos")]
    {
        SystemAppearance {
            accent: Some(accent_colour(read_global("AppleAccentColor").as_deref()).to_string()),
            glass_tint: read_global("NSGlassTintAmount").and_then(|value| value.parse().ok()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        SystemAppearance::default()
    }
}
