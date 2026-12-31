import atexit
import os
import shutil
import subprocess
import sys
import time
import urllib.request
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


def _arg_val(flag, default=""):
    if flag in sys.argv:
        i = sys.argv.index(flag)
        if i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return default


class BackendSubprocessManager:
    """Runs server.py + auto-bootstrapped Torrentio engine in its OWN OS process so GUI never freezes."""

    def __init__(self, port: int):
        self.port = port
        self.proc = None

    def start(self) -> bool:
        if getattr(sys, "frozen", False):
            cmd = [sys.executable]
        else:
            cmd = [sys.executable, os.path.abspath(__file__)]
        cmd.extend(["--server-only", "--port", str(self.port)])
        cf = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            self.proc = subprocess.Popen(
                cmd,
                stdout=subprocess.DEVNULL if getattr(sys, "frozen", False) else None,
                stderr=subprocess.DEVNULL if getattr(sys, "frozen", False) else None,
                creationflags=cf,
            )
            check_url = f"http://127.0.0.1:{self.port}/api/music/offline"
            for _ in range(35):
                if self.proc.poll() is not None:
                    return False
                try:
                    with urllib.request.urlopen(check_url, timeout=0.4) as r:
                        if r.status == 200:
                            return True
                except Exception:
                    time.sleep(0.1)
            return self.proc.poll() is None
        except Exception:
            return False

    def stop(self):
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=3)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
        self.proc = None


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
    if "--prepare-build" in sys.argv:
        proj_dir = os.path.dirname(os.path.abspath(__file__))
        mgr = backend.TorrentioRuntimeManager()
        try:
            mgr.prepare_for_build(proj_dir)
            sys.exit(0)
        except Exception as e:
            print(f"[Torrentio Build ERROR] {e}", flush=True)
            sys.exit(1)

    if "--server-only" in sys.argv:
        port = int(_arg_val("--port", "18420"))
        auto_t = "--no-auto-torrentio" not in sys.argv
        backend.run_standalone_server(port=port, auto_torrentio=auto_t)
        return

    force_browser = ("--brave" in sys.argv) or ("--browser" in sys.argv)
    port = backend.find_open_port(18420)
    local_url = f"http://127.0.0.1:{port}"
    lan_url = f"http://{backend.get_lan_ip()}:{port}"

    srv_proc = BackendSubprocessManager(port)
    atexit.register(srv_proc.stop)
    in_proc_srv = None
    if not srv_proc.start():
        in_proc_srv, port, local_url, lan_url = backend.start_background_server(fixed_port=port)

    if not getattr(sys, "frozen", False):
        print("=" * 68)
        print("  EncoreHUB Native PC v13 (Zero-Touch Auto-Setup + Torrentio + WV2)")
        print(f"  Local     : {local_url}")
        print(f"  LAN (APK) : {lan_url}")
        print("  Torrentio : Auto-bootstrapping in background (no manual setup)")
        print("  Press Ctrl+C to stop.")
        print("=" * 68)

    if not force_browser:
        try:
            import webview  # type: ignore

            open_widgets = {}
            fs_state = {"active": False, "last_ts": 0.0}
            main_win_ref = {"win": None}

            class WindowJsApi:
                def set_fullscreen(self, enable):
                    win = main_win_ref["win"]
                    if win is None:
                        return False
                    want = bool(enable)
                    now = time.monotonic()
                    if want == fs_state["active"] or (now - fs_state["last_ts"]) < 0.25:
                        return fs_state["active"]
                    fs_state["last_ts"] = now
                    try:
                        win.toggle_fullscreen()
                        fs_state["active"] = want
                    except Exception:
                        pass
                    return fs_state["active"]

                def toggle_fullscreen(self):
                    return self.set_fullscreen(not fs_state["active"])

                def open_widget(self, style):
                    style = str(style or "popout").lower()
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

            main_win = webview.create_window(
                "EncoreHUB — Encoremusic & Movies",
                local_url,
                width=1400,
                height=860,
                min_size=(960, 620),
                background_color="#0A0A0D",
                js_api=WindowJsApi(),
            )
            main_win_ref["win"] = main_win

            gui = "edgechromium" if os.name == "nt" else None
            webview.start(gui=gui, private_mode=False)
            srv_proc.stop()
            if in_proc_srv:
                in_proc_srv.shutdown()
            return
        except Exception:
            pass

    time.sleep(0.25)
    open_in_app_browser(local_url)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        srv_proc.stop()
        if in_proc_srv:
            in_proc_srv.shutdown()


if __name__ == "__main__":
    main()
