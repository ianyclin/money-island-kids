# 端對端與 selftest 用的靜態伺服器：只綁 127.0.0.1，根目錄＝docs/，一律 no-store。
# 用法：python3 server.py <埠> <docs 資料夾>
# socketserver 預設的 listen 佇列只有 5：Chrome 一次開很多模組請求時會被拒，所以調成 128。
import http.server
import socketserver
import sys
import os

PORT = int(sys.argv[1])
ROOT = os.path.abspath(sys.argv[2])


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


Handler.extensions_map.update({".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
                               ".webmanifest": "application/manifest+json"})


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 128


with Server(("127.0.0.1", PORT), Handler) as httpd:
    httpd.serve_forever()
