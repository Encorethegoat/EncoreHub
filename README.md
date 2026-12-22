# Bituplayer Desktop v7.6 (Fixed Streaming + Super-Fast Disk Cache + Artist Shuffle)

Pure YouTube Music desktop player with **Ad Blocker**, **SponsorBlock**, **Artist-Aware Balanced Shuffle**, **Local Downloads + Custom Folder Picker**, **Spotify/YouTube Playlist Import**, **Editorial Poster / Stage / Vinyl / Deck UIs**, **Floating Widget**, and **Internet Jamming** (`https://bituplayer-ytmusic.onrender.com`).

### What Was Fixed in v7.6
1. **Fixed Broken Playback & `0:00 / 3:36` Freeze:**
   - Removed fragile `302` CDN redirects and switched media proxying from HTTP/2 to a dedicated **HTTP/1.1 client** forwarding `yt-dlp`'s exact `http_headers` (`Accept-Encoding: identity`).
   - Added **automatic fallback + circuit breaker** straight into the **exact same `yt-dlp` download engine** that works for Downloads (`stream_cache/`, 250 MB LRU cap on disk) whenever proxy streaming gets a 403/timeout/stall.
   - Fixed the dual `<audio>` swap bug (`readyState >= 2` + `!preloadAudio.error` required), added a **6-second stall watchdog**, decoupled `wantPlaying` from transient `pause` events during fallback, and added request-ID cancellation for rapid track clicking.
   - Switched streaming format priority to **M4A/AAC first** (`bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best`) for universal WebView2 compatibility.
2. **Super-Fast Streaming & Instant Next/Skip:**
   - Next track is silently pre-cached on SSD (`stream_cache/`, ~0 MB extra RAM) so pressing **Next (`→`)** or letting a song finish serves straight off disk in milliseconds with instant random seeking.
   - Hovering over tracks warms their URL early (`150 ms` debounce).
3. **Instant Local Downloads:**
   - If a song is already in `stream_cache`, clicking **Download** copies it into your chosen folder in milliseconds (or converts it locally to 320k MP3 via `ffmpeg`).
4. **Artist-Aware Balanced Shuffle:**
   - Full `v7.4` artist-spaced queue shuffle preserved on desktop dock (`S` key), Deck view, Up Next drawer toolbar (**Artist Shuffle ON/OFF** + **Mix**), and mobile `/mobile`.

### Quick Start
1. Stop any running Bituplayer instance (`Stop_Bituplayer.vbs`).
2. Extract `Bituplayer_Desktop_v7_6_Fixed.zip` and double-click **`Run_Bituplayer_GUI.bat`**.
