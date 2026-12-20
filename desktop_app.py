import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

APP_DATA_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "Bituplayer_YTMusic"
APP_DATA_DIR.mkdir(parents=True, exist_ok=True)

if sys.stdout is None or sys.stderr is None:
    log_file = open(APP_DATA_DIR / "bituplayer.log", "a", encoding="utf-8")
    if sys.stdout is None:
        sys.stdout = log_file
    if sys.stderr is None:
        sys.stderr = log_file

if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
    BASE_DIR = Path(sys._MEIPASS)
else:
    BASE_DIR = Path(__file__).resolve().parent

sys.path.insert(0, str(BASE_DIR))
sys.path.insert(0, str(BASE_DIR / "backend"))

try:
    import certifi
    os.environ.setdefault("SSL_CERT_FILE", certifi.where())
    os.environ.setdefault("REQUESTS_CA_BUNDLE", certifi.where())
except Exception:
    pass

import uvicorn
import backend.server as srv_mod
from backend.server import app as fastapi_app


def find_free_port(preferred: int = 8000) -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        if s.connect_ex(("127.0.0.1", preferred)) != 0:
            return preferred
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_server(port: int, timeout: float = 12.0) -> bool:
    url = f"http://127.0.0.1:{port}/api/health"
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def start_backend_thread(port: int) -> None:
    config = uvicorn.Config(
        fastapi_app,
        host="127.0.0.1",
        port=port,
        reload=False,
        log_level="warning",
        use_colors=False,
    )
    server = uvicorn.Server(config)
    threading.Thread(target=server.run, daemon=True).start()


def launch_browser_app_window(url: str) -> bool:
    candidates = [
        shutil.which("msedge"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("chrome"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    profile_dir = str(APP_DATA_DIR / "app_profile")
    for exe in candidates:
        if exe and Path(exe).is_file():
            proc = subprocess.Popen([
                exe,
                f"--app={url}",
                "--window-size=1280,820",
                f"--user-data-dir={profile_dir}",
            ])
            proc.wait()
            return True
    return False


def main() -> None:
    port = find_free_port(8000)
    start_backend_thread(port)
    wait_for_server(port)
    url = f"http://127.0.0.1:{port}/"
    widget_url = f"http://127.0.0.1:{port}/widget"

    try:
        import webview

        widget_win = {"ref": None}

        main_win = webview.create_window(
            title="Bituplayer · YouTube Music",
            url=url,
            width=1280,
            height=820,
            min_size=(460, 620),
            background_color="#0d0b0a",
        )

        def open_floating_widget():
            if widget_win["ref"] is not None:
                try:
                    widget_win["ref"].show()
                    return
                except Exception:
                    widget_win["ref"] = None
            w = webview.create_window(
                title="Bituplayer Widget",
                url=widget_url,
                width=540,
                height=340,
                resizable=True,
                on_top=True,
                background_color="#0e0c0b",
            )
            widget_win["ref"] = w

        def pick_folder_dialog(initial_dir: str):
            dialog_type = getattr(getattr(webview, "FileDialog", None), "FOLDER", getattr(webview, "FOLDER_DIALOG", 20))
            init = initial_dir if initial_dir and Path(initial_dir).exists() else str(Path.home())
            result = main_win.create_file_dialog(dialog_type, directory=init)
            if isinstance(result, (list, tuple)) and result:
                return result[0]
            if isinstance(result, str) and result:
                return result
            return None

        srv_mod._widget_launcher_cb = open_floating_widget
        srv_mod._folder_picker_cb = pick_folder_dialog

        webview.start(
            gui="edgechromium" if sys.platform == "win32" else None,
            private_mode=False,
            storage_path=str(APP_DATA_DIR / "webview_storage"),
        )
        os._exit(0)
    except Exception:
        if not launch_browser_app_window(url):
            import webbrowser
            webbrowser.open(url)
            try:
                while True:
                    time.sleep(1)
            except KeyboardInterrupt:
                pass


if __name__ == "__main__":
    main()
