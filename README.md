# Bituplayer v7 · Pure YouTube Music + Ad Blocker + Cloud Auto-Fallback + YT Login + Jamming

### What's New in v7
- **Zero-Setup Cloud Fallback:** Multi-client `yt-dlp` (`ios`, `tv_embedded`, `android_music`, `mweb`) + automatic public **Piped / Invidious** audio mirror fallback when Render's datacenter IP hits YouTube's bot check.
- **In-App YT Login (`YT Login` button):**
  - **On Render / Cloud:** Upload or paste `cookies.txt` once directly in the app (or add a Render Secret File named `cookies.txt` at `/etc/secrets/cookies.txt` so it persists across restarts).
  - **On PC:** 1-click **Browser Cookie Sync** (Chrome, Edge, Brave, Firefox).
- **Cloud-Safe Downloads:** On Render and Android/Mobile, clicking Download saves the audio file straight to your device's Downloads folder (`/api/downloads/direct/{videoId}`). Locally on PC, it uses your custom folder picker and offline disk playback.
- **Zero Render Log Spam:** Desktop widget polling automatically disables in cloud mode.
