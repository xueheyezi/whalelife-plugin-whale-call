"""Hidden Tk, dummy authorization, mock child and browser; no real I/O."""
import io
import json
import queue
import runpy
import sys
import time
import tkinter as tk
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
KEY = "fixture-direct-private-key"
SEARCH_KEY = "fixture-search-private-key"
TOKEN = "x" * 43
READY = {"phase": "ready", "url": "http://127.0.0.1:6130/", "port": 6130, "token": TOKEN}
REMOTE = "https://voice.fixture.invalid:8443"

class MockOutput:
    def __init__(self):
        self.lines = queue.Queue()
    def readline(self, _limit):
        try:
            return self.lines.get(timeout=4)
        except queue.Empty:
            return b""
    def close(self):
        self.lines.put(b"")

class MockInput(io.BytesIO):
    def __init__(self, child):
        super().__init__()
        self.child = child
    def write(self, data):
        out = super().write(data)
        if data == b"stop\n":
            self.child.stopped = True
            self.child.emit({"phase": "finished", "reason": "user", "closed": self.child.confirmed})
            self.child.stdout.lines.put(b"")
            self.child.exited = True
        return out
    def close(self):
        # Preserve the dummy wire for assertions after the panel waits.
        pass

class Child:
    def __init__(self, command, **kwargs):
        self.command = command
        self.kwargs = kwargs
        self.stdout = MockOutput()
        self.stdin = MockInput(self)
        self.stopped = self.exited = self.waited = self.terminated = False
        self.confirmed = True
    def emit(self, data):
        self.stdout.lines.put((json.dumps(data, ensure_ascii=False) + "\n").encode("utf8"))
    def poll(self):
        return 0 if self.exited else None
    def wait(self, timeout=None):
        self.waited = True
        return 0
    def terminate(self):
        self.terminated = True
        self.exited = True
    def kill(self):
        self.exited = True

def until(root, predicate, seconds=3):
    end = time.monotonic() + seconds
    while not predicate():
        if time.monotonic() > end:
            raise AssertionError("fixture deadline")
        try:
            root.update()
        except tk.TclError:
            if predicate():
                return
            raise
        time.sleep(.01)

class DirectPanelTest(unittest.TestCase):
    def exercise(self, *, window_close=False, invalid=False, confirmed=True, remote=False, mismatch=False, features=False):
        root = tk.Tk()
        root.withdraw()
        destroyed = []
        root.bind("<Destroy>", lambda e: destroyed.append(True) if e.widget is root else None)
        children = []
        output = io.StringIO()
        def child(command, **kwargs):
            c = Child(command, **kwargs)
            c.confirmed = confirmed
            children.append(c)
            return c
        try:
            with redirect_stdout(output), patch("subprocess.Popen", side_effect=child) as popen, \
                    patch("webbrowser.open") as browser, patch.dict(sys.modules, {"sounddevice": None}), \
                    patch.object(root,"clipboard_clear") as clip_clear, patch.object(root,"clipboard_append") as clip_append:
                panel_class = runpy.run_path(str(ROOT / "scripts" / "direct-panel.py"))["DirectPanel"]
                panel = panel_class(root, "node.exe")
                self.assertEqual(str(panel.start["state"]), "disabled")
                self.assertEqual(panel.seconds.get(), "120")
                self.assertTrue(panel.entry["show"])
                panel.key.set(KEY)
                panel.allow.invoke()
                self.assertEqual(str(panel.start["state"]), "disabled")
                panel.start.invoke()
                self.assertEqual(popen.call_count, 0)
                panel.pay.invoke()
                self.assertEqual(str(panel.start["state"]), "normal")
                self.assertEqual(str(panel.search_entry["state"]), "disabled")
                self.assertTrue(panel.search_entry["show"])
                self.assertFalse(panel.music.get())
                self.assertFalse(panel.websearch.get())
                if features:
                    panel.music_toggle.invoke()
                    panel.websearch_toggle.invoke()
                    self.assertEqual(str(panel.search_entry["state"]), "normal")
                    self.assertEqual(str(panel.search_type_box["state"]), "readonly")
                    self.assertEqual(str(panel.start["state"]), "disabled")
                    panel.search_key.set(KEY)
                    self.assertEqual(str(panel.start["state"]), "disabled")
                    panel.launch()
                    self.assertEqual(popen.call_count, 0)
                    panel.search_key.set("short")
                    self.assertEqual(str(panel.start["state"]), "disabled")
                    panel.search_key.set(SEARCH_KEY)
                    panel.search_type.set("invalid")
                    self.assertEqual(str(panel.start["state"]), "disabled")
                    panel.search_type.set("web_global_api")
                    self.assertEqual(str(panel.start["state"]), "normal")
                self.assertEqual(str(panel.copy_link["state"]), "disabled")
                self.assertEqual(str(panel.copy_code["state"]), "disabled")
                if remote:
                    panel.mobile.invoke()
                    for bad in ("", "http://voice.fixture.invalid", REMOTE+"/", REMOTE+"/path", REMOTE+"?x=1"):
                        panel.origin.set(bad)
                        self.assertEqual(str(panel.start["state"]), "disabled")
                    panel.origin.set(REMOTE)
                    self.assertEqual(str(panel.start["state"]), "normal")
                panel.key.set("bad")
                self.assertEqual(str(panel.start["state"]), "disabled")
                panel.key.set(KEY)
                panel.start.invoke()
                self.assertEqual(len(children), 1)
                proc = children[0]
                self.assertEqual(proc.command, ["node.exe", "scripts/direct-voice.mjs", "--direct"])
                self.assertTrue(KEY not in str(proc.command))
                grant = {"direct": True, "paid": True, "maxSeconds": 120, "key": KEY}
                if remote:
                    grant["publicOrigin"] = REMOTE
                if features:
                    grant.update(enableMusic=True, webSearchEnabled=True,
                                 webSearchType="web_global_api", webSearchKey=SEARCH_KEY)
                self.assertTrue(json.loads(proc.stdin.getvalue()) == grant)
                self.assertTrue(panel.key.get() == "" and panel.search_key.get() == "")
                self.assertEqual(str(panel.search_entry["state"]), "disabled")
                self.assertFalse(panel.consent.get())
                self.assertFalse(panel.billing.get())
                browser.assert_not_called()
                panel.copy_link.invoke();panel.copy_code.invoke()
                clip_clear.assert_not_called();clip_append.assert_not_called()
                if invalid or mismatch:
                    if invalid:
                        proc.emit(dict(READY, url="https://fixture.invalid/"))
                    else:
                        proc.emit(dict(READY, publicUrl="https://unexpected.fixture.invalid/"))
                    until(root, lambda: panel.proc is None)
                    self.assertTrue(proc.stopped and proc.waited)
                    browser.assert_not_called()
                    clip_append.assert_not_called()
                else:
                    proc.emit(dict(READY,publicUrl=REMOTE+"/") if remote else READY)
                    until(root, lambda: panel.launch_url is not None)
                    self.assertEqual(str(panel.open["state"]), "normal")
                    panel.open.invoke()
                    # Assert as booleans so even a failure cannot print the pairing value.
                    self.assertTrue(browser.call_count == 1)
                    self.assertTrue(browser.call_args.args[0] == READY["url"] + "#token=" + TOKEN)
                    if remote:
                        self.assertEqual(str(panel.copy_link["state"]), "normal")
                        self.assertEqual(str(panel.copy_code["state"]), "normal")
                        panel.copy_link.invoke();panel.copy_code.invoke()
                        self.assertEqual(clip_clear.call_count,2)
                        self.assertEqual(clip_append.call_count,2)
                        self.assertTrue(clip_append.call_args_list[0].args[0] == REMOTE+"/#token="+TOKEN)
                        self.assertTrue(clip_append.call_args_list[1].args[0] == TOKEN)
                        self.assertIn("请手动清除",panel.detail.get())
                    else:
                        self.assertEqual(str(panel.copy_link["state"]), "disabled")
                        self.assertEqual(str(panel.copy_code["state"]), "disabled")
                        clip_append.assert_not_called()
                    proc.emit({"phase": "connected", "private": KEY})
                    proc.emit({"phase": "calling", "private": TOKEN})
                    until(root, lambda: panel.state.get() == "通话进行中")
                    proc.emit({"phase": "ended", "reason": "user", "closed": confirmed,
                               "metrics": {"uploadedFrames": 40, "commitSentCount": 1, "interruptions": 2, "raw": KEY}})
                    until(root, lambda: "上传 40" in panel.detail.get())
                    self.assertTrue(KEY not in panel.detail.get() and TOKEN not in panel.detail.get())
                    if window_close:
                        panel.window_close()
                        until(root, lambda: bool(destroyed))
                    else:
                        panel.stop.invoke()
                        until(root, lambda: panel.proc is None)
                        self.assertIsNone(panel.launch_url)
                        self.assertIsNone(panel.mobile_url)
                        self.assertIsNone(panel.pairing_code)
                        self.assertEqual(str(panel.copy_link["state"]), "disabled")
                        self.assertEqual(panel.closed, confirmed)
                    self.assertTrue(proc.stdin.getvalue().endswith(b"stop\n"))
                    self.assertTrue(proc.stopped and proc.waited)
                    self.assertFalse(proc.terminated)
                self.assertTrue(KEY not in output.getvalue() and SEARCH_KEY not in output.getvalue() and TOKEN not in output.getvalue())
        finally:
            if not destroyed:
                for callback in root.tk.call("after", "info"):
                    try:
                        root.after_cancel(callback)
                    except tk.TclError:
                        pass
                root.destroy()

    def test_double_consent_masked_key_pairing_and_confirmed_stop(self):
        self.exercise()

    def test_window_close_waits_for_exit_and_never_echoes_pairing(self):
        self.exercise(window_close=True, confirmed=False)

    def test_nonlocal_pairing_response_stops_without_opening_browser(self):
        self.exercise(invalid=True)

    def test_canonical_origin_validation(self):
        valid = runpy.run_path(str(ROOT/"scripts"/"direct-panel.py"))["valid_public_origin"]
        for value in (REMOTE,"https://voice.fixture.invalid","https://[2001:db8::1]:8443"):
            self.assertTrue(valid(value))
        for value in (None,"",REMOTE+"/","https://VOICE.fixture.invalid","http://voice.fixture.invalid",
                      "https://user:pass@voice.fixture.invalid","https://voice.fixture.invalid:443",
                      "https://[2001:0db8::1]","https://[broken]","https://*.fixture.invalid",
                      REMOTE+"?x=1",REMOTE+"#token=x","https://fixture.invalid;evil"):
            self.assertFalse(valid(value))

    def test_mobile_opt_in_authorizes_exact_origin_and_copies_only_on_explicit_click(self):
        self.exercise(remote=True)

    def test_unexpected_remote_pairing_is_rejected_even_if_local_pairing_is_valid(self):
        self.exercise(remote=True,mismatch=True)
        self.exercise(mismatch=True)

    def test_optional_features_require_distinct_masked_key_and_clear_after_launch(self):
        self.exercise(features=True)

    def test_failed_launch_clears_both_keys_without_echo(self):
        root = tk.Tk()
        root.withdraw()
        output = io.StringIO()
        try:
            with (redirect_stdout(output),
                  patch("subprocess.Popen", side_effect=OSError("fixture failure")) as start,
                  patch("webbrowser.open") as browser):
                panel_class = runpy.run_path(str(ROOT / "scripts" / "direct-panel.py"))["DirectPanel"]
                panel = panel_class(root, "node.exe")
                panel.key.set(KEY); panel.search_key.set(SEARCH_KEY)
                panel.music_toggle.invoke(); panel.websearch_toggle.invoke()
                panel.allow.invoke(); panel.pay.invoke(); panel.launch()
                self.assertEqual(start.call_count, 1)
                self.assertTrue(panel.key.get() == "" and panel.search_key.get() == "")
                self.assertTrue(KEY not in output.getvalue() and SEARCH_KEY not in output.getvalue())
                browser.assert_not_called()
        finally:
            for callback in root.tk.call("after", "info"):
                try:
                    root.after_cancel(callback)
                except tk.TclError:
                    pass
            root.destroy()

if __name__ == "__main__":
    unittest.main()
