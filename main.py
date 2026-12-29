import os
import shutil
import subprocess
import sys
import time
import webbrowser

import server as backend

WIDGET_SIZES = {
    "popout": (330, 290),
    "vinyl": (330, 178),
    "cassette": (350, 210),
    "tp7": (340, 200),
    "crt": (360, 210),
    "polaroid": (270, 340),
    "dotmatrix": (380, 96),
}


def open_in_app_browser(url: str, width=1400, height=860):
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe",
        r"C:\Program Files (x86)\BraveSoftware\Brave-Browser\Application\brave.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        shutil.which("msedge"),
        shutil.which("brave"),
        shutil.which("chrome"),
    ]
    if "--brave" in sys.argv:
        candidates.sort(key=lambda p: 0 if p and "brave" in p.lower() else 1)

    for exe in candidates:
        if exe and os.path.exists(exe):
            try:
                subprocess.Popen(
                    [exe, f"--app={url}", f"--window-size={width},{height}"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return True
            except Exception:
                pass
    webbrowser.open(url)
    return False


def main():
    force_browser = ("--brave" in sys.argv) or ("--browser" in sys.argv)
    http_server, port, local_url, lan_url = backend.start_background_server()

    if not getattr(sys, "frozen", False):
        print("=" * 62)
        print("  EncoreHUB Native PC (Edge WebView2 + APK Innertube Engine)")
        print(f"  Local : {local_url}")
        print("  Press Ctrl+C to stop.")
        print("=" * 62)

    if not force_browser:
        try:
            import webview  # type: ignore

            open_widgets = {}

            def spawn_native_widget(style: str):
                w, h = WIDGET_SIZES.get(style, (340, 220))
                wurl = f"{local_url}/widget.html?style={style}"
                try:
                    existing = open_widgets.get(style)
                    if existing is not None:
                        try:
                            existing.destroy()
                        except Exception:
                            pass
                    win = webview.create_window(
                        f"EncoreHUB · {style}",
                        wurl,
                        width=w,
                        height=h,
                        frameless=True,
                        easy_drag=True,
                        on_top=True,
                        transparent=True,
                        background_color="#000000",
                    )
                    open_widgets[style] = win
                    return True
                except Exception:
                    return False

            backend.WIDGET_OPENER = spawn_native_widget

            webview.create_window(
                "EncoreHUB — Encoremusic & Movies",
                local_url,
                width=1400,
                height=860,
                min_size=(960, 620),
                background_color="#0A0A0D",
            )
            gui = "edgechromium" if os.name == "nt" else None
            webview.start(gui=gui, private_mode=False)
            http_server.shutdown()
            return
        except Exception:
            pass

    def spawn_browser_widget(style: str):
        w, h = WIDGET_SIZES.get(style, (340, 220))
        return open_in_app_browser(f"{local_url}/widget.html?style={style}", width=w + 20, height=h + 44)

    backend.WIDGET_OPENER = spawn_browser_widget
    time.sleep(0.3)
    open_in_app_browser(local_url)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        http_server.shutdown()


if __name__ == "__main__":
    main()
