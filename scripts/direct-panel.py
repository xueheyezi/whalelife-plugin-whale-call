# Copyright (c) 2026 xueheyezi and WhaleCall contributors.
# SPDX-License-Identifier: AGPL-3.0-only
"""Local opt-in browser voice panel; no QQ, audio-device or saved-key access."""
import json
import ipaddress
import queue
import re
import shutil
import subprocess
import threading
import time
import tkinter as tk
from tkinter import ttk
import webbrowser
from pathlib import Path
from urllib.parse import urlsplit

PROJECT = Path(__file__).resolve().parent.parent
REASONS = {
    "user": "已停止", "limit": "已到时限", "idle": "闲置结束", "closed": "小窗已停止服务",
    "disconnect": "页面已断开", "timeout": "等待超时", "consent": "授权无效",
    "failed": "未能启动", "network": "网络异常", "auth": "授权失败",
    "permission": "权限不足", "rate": "服务限流", "service": "服务异常", "server": "服务异常",
    "speaker": "音色不可用", "protocol": "协议异常", "backlog": "音频积压", "stopped": "已停止",
}

def valid_key(value):
    return isinstance(value, str) and 16 <= len(value) <= 512 and all(33 <= ord(c) <= 126 for c in value)

def valid_public_origin(value):
    """Require a canonical HTTPS origin, without DNS or network activity."""
    if not isinstance(value, str) or len(value) > 2048 or not value.startswith("https://"):
        return False
    try:
        parts = urlsplit(value)
        host, port = parts.hostname, parts.port
        if (parts.scheme != "https" or not host or parts.path or parts.query or parts.fragment
                or parts.username is not None or parts.password is not None):
            return False
        if ":" in host:
            if "%" in host:
                return False
            canonical = "[" + ipaddress.IPv6Address(host).compressed + "]"
        else:
            pattern = r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?"
            if len(host) > 254 or not re.fullmatch(pattern, host):
                return False
            last = host.rstrip(".").rsplit(".", 1)[-1]
            canonical = str(ipaddress.IPv4Address(host)) if re.fullmatch(r"(?:[0-9]+|0x[0-9a-f]+)", last) else host
        return value == "https://" + canonical + (f":{port}" if port not in (None, 443) else "")
    except (ValueError, TypeError):
        return False

def pairing_url(message):
    port, url, token = message.get("port"), message.get("url"), message.get("token")
    if (type(port) is int and 1 <= port <= 65535 and url == f"http://127.0.0.1:{port}/"
            and isinstance(token, str) and re.fullmatch(r"[A-Za-z0-9_-]{43}", token)):
        return url + "#token=" + token
    return None

class DirectPanel:
    def __init__(self, root, node):
        self.root, self.node = root, node
        self.proc = None
        self.messages = queue.SimpleQueue()
        self.launch_url = None
        self.mobile_url = None
        self.pairing_code = None
        self.expected_public = None
        self.stop_at = None
        self.closing = False
        self.terminated = False
        self.killed = False
        self.finish_seen = False
        self.reader_done = True
        self.exited_at = None
        self.closed = None
        self.poll_id = None
        root.title("鲸语 · 浏览器直连")
        root.resizable(False, False)
        root.protocol("WM_DELETE_WINDOW", self.window_close)
        self.key = tk.StringVar()
        self.consent = tk.BooleanVar()
        self.billing = tk.BooleanVar()
        self.seconds = tk.StringVar(value="120")
        self.remote = tk.BooleanVar()
        self.origin = tk.StringVar()
        self.music = tk.BooleanVar(value=False)
        self.websearch = tk.BooleanVar(value=False)
        self.search_type = tk.StringVar(value="web_custom_api")
        self.search_key = tk.StringVar()
        self.state = tk.StringVar(value="等待本次授权")
        self.detail = tk.StringVar(value="不会打开 QQ 或虚拟线路。")
        body = ttk.Frame(root, padding=22)
        body.pack(fill="both", expand=True)
        ttk.Label(body, text="鲸语  /  浏览器直连", font=("Microsoft YaHei UI", 16, "bold")).pack(anchor="w")
        ttk.Label(body, text="本机网页使用麦克风，向豆包发送语音。\n"
                  "不保存密钥、录音或聊天记录；可能产生费用。", justify="left").pack(anchor="w", pady=(10, 15))
        ttk.Label(body, text="本次 API Key（仅临时使用）").pack(anchor="w")
        self.entry = ttk.Entry(body, textvariable=self.key, show="●", exportselection=False, width=43)
        self.entry.pack(fill="x", pady=(4, 8))
        self.music_toggle = ttk.Checkbutton(body, text="启用唱歌能力（仅 S2S 官方音色生效）",
                                             variable=self.music, command=self.enable)
        self.music_toggle.pack(anchor="w", pady=(2, 4))
        self.websearch_toggle = ttk.Checkbutton(body, text="启用豆包内置联网搜索（需独立搜索 Key，可能单独计费）",
                                                variable=self.websearch, command=self.enable)
        self.websearch_toggle.pack(anchor="w", pady=(2, 4))
        search_row = ttk.Frame(body)
        search_row.pack(fill="x")
        ttk.Label(search_row, text="搜索类型").pack(side="left")
        self.search_type_box = ttk.Combobox(search_row, textvariable=self.search_type,
                                            values=("web_custom_api", "web_global_api"), state="disabled", width=19)
        self.search_type_box.pack(side="right")
        ttk.Label(body, text="独立搜索 API Key（仅临时使用）").pack(anchor="w", pady=(5, 0))
        self.search_entry = ttk.Entry(body, textvariable=self.search_key, show="●", exportselection=False, width=43,
                                      state="disabled")
        self.search_entry.pack(fill="x", pady=(4, 12))
        limit = ttk.Frame(body)
        limit.pack(fill="x")
        ttk.Label(limit, text="最长通话（秒）").pack(side="left")
        self.duration = ttk.Combobox(limit, textvariable=self.seconds, values=("60", "120", "300"),
                                     state="readonly", width=6)
        self.duration.pack(side="right")
        self.mobile = ttk.Checkbutton(body, text="兼容已配置的手机 HTTPS 反向代理", variable=self.remote, command=self.enable)
        self.mobile.pack(anchor="w", pady=(12, 4))
        self.origin_entry = ttk.Entry(body, textvariable=self.origin, width=43, exportselection=False)
        self.origin_entry.pack(fill="x")
        ttk.Label(body, text="仅填写 HTTPS Origin（不含路径）。仍只监听本机，\n"
                  "不会创建隧道或自动开放网络。", justify="left").pack(anchor="w", pady=(4, 6))
        self.allow = ttk.Checkbutton(body, text="同意本次网页麦克风音频发送给豆包", variable=self.consent, command=self.enable)
        self.allow.pack(anchor="w", pady=(12, 3))
        self.pay = ttk.Checkbutton(body, text="已知可能计费，同意本次连接", variable=self.billing, command=self.enable)
        self.pay.pack(anchor="w", pady=(0, 12))
        ttk.Separator(body).pack(fill="x", pady=8)
        ttk.Label(body, textvariable=self.state, font=("Microsoft YaHei UI", 12, "bold")).pack(anchor="w", pady=(6, 4))
        ttk.Label(body, textvariable=self.detail, wraplength=350, justify="left").pack(anchor="w", pady=(0, 12))
        buttons = ttk.Frame(body)
        buttons.pack(fill="x")
        self.start = ttk.Button(buttons, text="启动本机服务", command=self.launch)
        self.start.pack(side="left")
        self.open = ttk.Button(buttons, text="打开通话网页", command=self.open_page, state="disabled")
        self.open.pack(side="left", padx=7)
        self.stop = ttk.Button(buttons, text="停止", command=self.request_stop, state="disabled")
        self.stop.pack(side="right")
        copy_row = ttk.Frame(body)
        copy_row.pack(fill="x", pady=(8, 0))
        self.copy_link = ttk.Button(copy_row, text="复制手机链接", command=lambda:self.copy_value(self.mobile_url), state="disabled")
        self.copy_link.pack(side="left")
        self.copy_code = ttk.Button(copy_row, text="复制配对码", command=lambda:self.copy_value(self.pairing_code), state="disabled")
        self.copy_code.pack(side="left", padx=8)
        ttk.Label(body, text="剪贴板可能被其他应用读取，配对后请手动清除。", wraplength=350).pack(anchor="w", pady=(6, 0))
        self.key.trace_add("write", lambda *_: self.enable())
        self.origin.trace_add("write", lambda *_: self.enable())
        for var in (self.search_key, self.search_type, self.websearch, self.music):
            var.trace_add("write", lambda *_: self.enable())
        self.enable()
        self.poll_id = root.after(60, self.poll)

    def enable(self):
        idle = not self.closing and self.proc is None
        search_valid = (not self.websearch.get() or
                        (self.search_type.get() in ("web_custom_api", "web_global_api")
                         and valid_key(self.search_key.get()) and self.search_key.get() != self.key.get()))
        allowed = (not self.closing and self.proc is None and self.consent.get() and self.billing.get()
                   and self.seconds.get() in ("60", "120", "300") and valid_key(self.key.get())
                   and (not self.remote.get() or valid_public_origin(self.origin.get())) and search_valid)
        self.start.configure(state="normal" if allowed else "disabled")
        self.open.configure(state="normal" if self.launch_url and self.stop_at is None else "disabled")
        self.mobile.configure(state="normal" if self.proc is None and not self.closing else "disabled")
        self.origin_entry.configure(state="normal" if self.proc is None and self.remote.get() and not self.closing else "disabled")
        self.music_toggle.configure(state="normal" if idle else "disabled")
        self.websearch_toggle.configure(state="normal" if idle else "disabled")
        self.search_type_box.configure(state="readonly" if idle and self.websearch.get() else "disabled")
        self.search_entry.configure(state="normal" if idle and self.websearch.get() else "disabled")
        can_copy = self.mobile_url is not None and self.pairing_code is not None and self.stop_at is None and self.proc is not None
        self.copy_link.configure(state="normal" if can_copy else "disabled")
        self.copy_code.configure(state="normal" if can_copy else "disabled")

    def forget_pairing(self):
        self.launch_url = self.mobile_url = self.pairing_code = self.expected_public = None

    def copy_value(self, value):
        # User click only. Do not read the clipboard, and never clear it
        # automatically later (the user may already have copied other data).
        if (value is None or value not in (self.mobile_url,self.pairing_code) or self.mobile_url is None
                or self.stop_at is not None or self.proc is None):
            return
        try:
            self.root.clipboard_clear()
            self.root.clipboard_append(value)
            self.detail.set("已复制本次配对信息。剪贴板可能被其他应用读取，配对后请手动清除。")
        except tk.TclError:
            self.detail.set("无法复制，请核对系统剪贴板。")

    def launch(self):
        if str(self.start["state"]) != "normal":
            return
        # Recheck authorization independently of the widget state.
        if (self.proc is not None or self.closing or not self.consent.get() or not self.billing.get()
                or self.seconds.get() not in ("60", "120", "300") or not valid_key(self.key.get())
                or (self.remote.get() and not valid_public_origin(self.origin.get()))
                or (self.websearch.get() and (self.search_type.get() not in ("web_custom_api", "web_global_api")
                    or not valid_key(self.search_key.get()) or self.search_key.get() == self.key.get()))):
            return
        grant = {"direct": True, "paid": True, "maxSeconds": int(self.seconds.get()), "key": self.key.get()}
        if self.music.get():
            grant["enableMusic"] = True
        if self.websearch.get():
            grant["webSearchEnabled"] = True
            grant["webSearchType"] = self.search_type.get()
            grant["webSearchKey"] = self.search_key.get()
        self.forget_pairing()
        if self.remote.get():
            self.expected_public = self.origin.get()
            grant["publicOrigin"] = self.expected_public
        self.finish_seen = self.terminated = self.killed = False
        self.reader_done = True
        self.exited_at = None
        self.closed = self.stop_at = None
        self.messages = queue.SimpleQueue()
        try:
            self.proc = subprocess.Popen([self.node, "scripts/direct-voice.mjs", "--direct"], cwd=PROJECT,
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            self.proc.stdin.write((json.dumps(grant, ensure_ascii=False) + "\n").encode("utf-8"))
            self.proc.stdin.flush()
            self.reader_done = False
            threading.Thread(target=self.read_events, args=(self.proc, self.messages), daemon=True).start()
            self.state.set("正在启动本机服务")
            self.detail.set("等待本机配对。不会自动打开网页或开始云端通话。")
            self.stop.configure(state="normal")
        except (OSError, ValueError):
            self.state.set("启动失败")
            self.detail.set("请核对本机运行环境后重新授权。")
            if self.proc is not None:
                self.request_stop()
        finally:
            grant.clear()
            self.key.set("")
            self.search_key.set("")
            self.consent.set(False)
            self.billing.set(False)
            self.enable()

    @staticmethod
    def read_events(proc, messages):
        try:
            # Child output is untrusted; do not echo it or keep arbitrary text.
            while True:
                line = proc.stdout.readline(8193)
                if not line:
                    break
                if len(line) > 8192:
                    break
                try:
                    event = json.loads(line)
                    if isinstance(event, dict):
                        messages.put(event)
                except (ValueError, UnicodeError):
                    continue
        except (OSError, ValueError):
            pass
        finally:
            messages.put(None)

    def handle(self, event):
        phase = event.get("phase")
        if self.stop_at is not None and phase not in ("ended", "finished"):
            return
        if phase == "ready":
            url = pairing_url(event)
            public = event.get("publicUrl")
            expected = self.expected_public
            if (url is None or (expected and public != expected + "/")
                    or (not expected and "publicUrl" in event)):
                self.state.set("配对响应无效")
                self.request_stop()
                return
            if self.stop_at is None:
                self.launch_url = url
                if expected:
                    self.pairing_code = event["token"]
                    self.mobile_url = public + "#token=" + self.pairing_code
                self.state.set("本机服务已启动")
                self.detail.set("请点击「打开通话网页」，或复制手机链接与配对码。需已配置 HTTPS 代理。"
                                if expected else "请点击「打开通话网页」，并在网页上手动开始通话。")
        elif phase == "connected":
            self.state.set("网页已配对")
            self.detail.set("等待你在网页点击开始。")
        elif phase == "calling":
            self.state.set("通话进行中")
            self.detail.set("可在网页挂断；结束时无需操作 QQ。")
        elif phase == "ended":
            self.state.set(REASONS.get(event.get("reason"), "通话结束")
                           if isinstance(event.get("reason"), str) else "通话结束")
            self.closed = event.get("closed") if type(event.get("closed")) is bool else None
            metrics = event.get("metrics")
            summary = []
            if isinstance(metrics, dict):
                for key, label in (("uploadedFrames", "上传"), ("commitSentCount", "提交"), ("interruptions", "打断")):
                    n = metrics.get(key)
                    if type(n) is int and 0 <= n <= 1000000:
                        summary.append(f"{label} {n}")
            closure = "云端关闭已确认" if self.closed is True else "云端关闭未确认" if self.closed is False else "关闭结果未知"
            self.detail.set(closure + (" · " + " · ".join(summary) if summary else ""))
        elif phase == "idle":
            # Keep the just-finished timing/closure summary visible.
            if self.stop_at is None:
                self.state.set("服务就绪，可再次通话")
        elif phase == "finished":
            self.finish_seen = True
            self.forget_pairing()
            self.closed = event.get("closed") if type(event.get("closed")) is bool else None
            self.state.set("本机服务已停止")
            self.detail.set("云端关闭已确认（或未发起云端会话）。" if self.closed is True else "云端关闭未确认，请核对控制台。")
        self.enable()

    def open_page(self):
        if self.launch_url and self.stop_at is None and self.proc is not None:
            try:
                webbrowser.open(self.launch_url, new=2)
            except Exception:
                self.detail.set("无法打开本机网页，请核对默认浏览器。")

    def request_stop(self):
        self.forget_pairing()
        if self.proc is not None and self.stop_at is None:
            self.stop_at = time.monotonic()
            self.state.set("正在停止")
            self.detail.set("等待服务完成云端关闭确认。")
            self.stop.configure(state="disabled")
            try:
                self.proc.stdin.write(b"stop\n")
                self.proc.stdin.flush()
            except (OSError, ValueError):
                pass
        self.enable()

    def destroy_root(self):
        if self.poll_id is not None:
            try:
                self.root.after_cancel(self.poll_id)
            except tk.TclError:
                pass
            self.poll_id = None
        self.root.destroy()

    def window_close(self):
        self.closing = True
        if self.proc is None:
            self.forget_pairing()
            self.destroy_root()
        else:
            self.request_stop()

    def poll(self):
        self.poll_id = None
        while not self.messages.empty():
            event = self.messages.get()
            if event is None:
                self.reader_done = True
            else:
                self.handle(event)
        if self.proc is not None:
            if self.proc.poll() is not None:
                if self.exited_at is None:
                    self.exited_at = time.monotonic()
                if not self.reader_done and time.monotonic() - self.exited_at < 1:
                    self.poll_id = self.root.after(60, self.poll)
                    return
                # poll() confirms process exit; no provider/key data is printed.
                try:
                    self.proc.wait(timeout=0)
                except (OSError, subprocess.TimeoutExpired):
                    pass
                for stream in (self.proc.stdin, self.proc.stdout):
                    try:
                        stream.close()
                    except (AttributeError, OSError):
                        pass
                self.proc = None
                self.forget_pairing()
                self.stop_at = None
                self.stop.configure(state="disabled")
                if not self.finish_seen:
                    self.state.set("本机服务已退出")
                    self.detail.set("未收到关闭确认，请核对控制台。")
                if self.closing:
                    self.destroy_root()
                    return
                self.enable()
            elif self.stop_at is not None:
                elapsed = time.monotonic() - self.stop_at
                if elapsed >= 6 and not self.terminated:
                    self.terminated = True
                    try:
                        self.proc.terminate()
                    except OSError:
                        pass
                elif elapsed >= 8 and not self.killed:
                    self.killed = True
                    try:
                        self.proc.kill()
                    except OSError:
                        pass
        self.poll_id = self.root.after(60, self.poll)

def main():
    node = shutil.which("node.exe")
    if not node:
        raise SystemExit("未找到 Node，请核对本机环境。")
    root = tk.Tk()
    DirectPanel(root, node)
    root.mainloop()

if __name__ == "__main__":
    main()
