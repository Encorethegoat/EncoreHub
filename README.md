# Bituplayer Desktop v7.7 (Jamming v2 + Fixed Fast Streaming + Artist Shuffle)

Pure YouTube Music desktop player with **Jamming v2**, **Ad Blocker**, **SponsorBlock**, **Artist-Aware Balanced Shuffle**, **250 MB Disk-Cached Fast Streaming**, **Local Downloads + Custom Folder Picker**, **Spotify/YouTube Playlist Import**, **Poster / Stage / Vinyl / Deck UIs**, and **Floating Widget**.

### What's New in v7.7 (Jamming v2)
- **Real Clock Sync + Delta Events:** NTP-style `ping`/`pong` RTT offset calculation, monotonic `seq` ordering, and tiny delta events (`play`, `pause`, `seek`, `track_change`, `queue_add`, `queue_remove`, `queue_move`, `queue_replace`).
- **Two-Tier Drift Correction:** Gentle pitch-safe `playbackRate` nudging (`0.97` / `1.03`) for 150ms–1.2s drift, hard-seeking only above 1.2s.
- **Buffering Barrier (`track_prepare` / `client_ready` / `track_start`):** Waits up to 3.0s for everyone in the room to buffer before firing synchronized playback.
- **3 Room Modes (Default: `DJ Queue`):** `Open`, `DJ Queue` (host controls playback, everyone adds tracks + vote-to-skip), and `Broadcast`.
- **Fair Mix + QR Invite + Ephemeral Chat:** Interleaves queued songs round-robin across listeners while still spacing artists, generates crisp inline QR codes (`/api/jam/qr`) pointing to `/mobile?jam=CODE`, and includes a 30-message ephemeral mini-chat + floating reactions.
- **Auto-Reconnect & Render Resilience:** Exponential backoff reconnect (`1s → 8s`), 5-minute empty-room grace period, host self-healing `restore`, and `Waking relay server…` status during Render free-tier cold starts.


## v8.2 Auth Fresh Build
- Includes `/api/auth/config`, `/api/auth/google`, `/api/me`, friends, blends, and overlap %.
- Set `GOOGLE_CLIENT_ID` and `AUTH_JWT_SECRET` in Render Environment.
