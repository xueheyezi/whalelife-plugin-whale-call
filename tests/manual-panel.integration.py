"""Exercise the hidden panel with simulated child processes and a dummy key."""
import io
import json
import os
import runpy
import subprocess
import sys
import tkinter as tk
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
KEY = "dummy-voice-credential-for-ui-test"


class CallPanel(unittest.TestCase):
    def exercise(self, mode):
        window = tk.Tk()
        window.withdraw()
        def teardown():
            for token in window.tk.call("after", "info"):
                window.after_cancel(token)
            window.destroy()

        self.addCleanup(teardown)
        children = []
        output = io.StringIO()
        healthy = dict(speaker="ready", mic="ready", stable=True,
                       otherCapture=False, otherPlayback=False)

        class Child:
            def __init__(self, cmd, **kwargs):
                self.cmd = cmd
                self.stdin = io.BytesIO()
                children.append(self)
                self.stdout = io.BytesIO()
                if cmd[0] == "pwsh.exe":
                    self.stdout.write(json.dumps(healthy).encode())
                elif mode=="--probe":
                    self.stdout.write(b'{"phase":"finished","reason":"verified","connectMs":148}\n')
                elif mode=="--sample":
                    self.stdout.write(b'{"phase":"finished","reason":"decoded","decoded":5,"uploaded":158}\n')
                else:
                    self.stdout.write(b'{"phase":"finished","reason":"route","played":21,"interruptions":1,"connectMs":100,"firstPacketMs":180,"playbackP95Ms":79,"clearAckMs":4}\n')
                self.stdout.seek(0)

            def poll(self):
                return 0

        path = str(ROOT / "scripts" / "call-panel.py")
        with redirect_stdout(output), patch("tkinter.Tk", return_value=window), \
             patch("subprocess.Popen", Child), patch.object(window, "mainloop"), \
             patch.object(sys, "argv", [path, mode]), \
             patch.dict(os.environ, {"WHALECALL_MEDIA_MODULE": str(Path(__file__).resolve())}):
            if mode in ("--probe","--sample"):
                del os.environ["WHALECALL_MEDIA_MODULE"]
            panel = runpy.run_path(path)
            primary = panel["primary"]
            cloud = mode == "--seeduplex"
            self.assertEqual(primary["state"], "disabled")
            if mode in ("--probe","--sample"):
                self.assertTrue(panel["entry"]["show"])
                panel["secret"].set(KEY)
                panel["check"].invoke()
                self.assertEqual(primary["state"], "disabled")
                panel["accept"].invoke()
                self.assertEqual(primary["state"], "normal")
                primary.invoke()
                window.after(400,window.quit)
                window.tk.mainloop()
                self.assertEqual(len(children),1)
                self.assertEqual(children[0].cmd[-2:], ["scripts/manual-seed.mjs",mode])
                self.assertNotIn(KEY,str(children[0].cmd))
                self.assertEqual(json.loads(children[0].stdin.getvalue()),{mode[2:]:True,"paid":True,"key":KEY})
                self.assertEqual(panel["secret"].get(),"")
                self.assertIn("确认关闭",panel["indicator"]["text"])
                self.assertIn("148" if mode=="--probe" else "158",panel["message"]["text"])
                self.assertNotIn(KEY,output.getvalue())
                return
            if cloud:
                self.assertTrue(panel["entry"]["show"])
                panel["secret"].set(KEY)
                panel["check"].invoke()
                panel["accept"].invoke()
                self.assertEqual(primary["state"], "disabled")
                panel["check"].deselect()
                panel["accept"].deselect()
            panel["check_routes"]()
            panel["check_routes"]()
            self.assertEqual(children[0].cmd[-1], "-Preview")
            panel["check"].invoke()
            if cloud:
                self.assertEqual(primary["state"], "disabled")
                panel["accept"].invoke()
                self.assertEqual(primary["state"], "normal")
                healthy["mic"] = "muted"
                panel["check_routes"]()
                panel["check_routes"]()
                self.assertFalse(panel["checked"].get())
                self.assertFalse(panel["billing"].get())
                healthy["mic"] = "ready"
                panel["check_routes"]()
                panel["check_routes"]()
                self.assertEqual(primary["state"], "disabled")
                panel["check"].invoke()
                panel["accept"].invoke()
                panel["secret"].set("bad")
                self.assertEqual(primary["state"], "disabled")
                panel["secret"].set(KEY)
            self.assertEqual(primary["state"], "normal")
            hint = panel["dialogue_hint"]
            stage = dict(phase="listening",remaining=24,replyPlayedMs=0,bufferedMs=6900)
            self.assertNotEqual(hint(stage,cloud)[0],"现在插话")
            stage["replyPlayedMs"]=600
            self.assertEqual(hint(stage,cloud)[0],"现在插话")
            self.assertEqual(hint(dict(stage,evaluating=True),cloud)[0],"听到你开口了")
            self.assertNotEqual(hint(dict(stage,remaining=2),cloud)[0],"现在插话")
            stage["lastCut"]={"source":"speech","decisionMs":70,"clearMs":None,"resumeMs":None}
            self.assertEqual(hint(stage,cloud)[0],"正在停播")
            stage["lastCut"]["clearMs"]=0
            self.assertEqual(hint(stage,cloud)[0],"旧回复已清空")
            self.assertIn("接续未确认",panel["cut_result"](stage["lastCut"]))
            stage["lastCut"]["resumeMs"]=850
            self.assertEqual(hint(stage,cloud)[0],"新回复已播放")
            self.assertIn("接续 850 ms",panel["cut_result"](stage["lastCut"]))
            primary.invoke()
            child = children[-1]
            self.assertEqual(child.cmd[-2:], [mode, "--confirmed-test-peer"])
            if cloud:
                self.assertEqual(panel["secret"].get(), "")
                self.assertEqual(json.loads(child.stdin.getvalue()),
                                 dict(key=KEY, upload=True, paid=True, peer=True))
            else:
                self.assertNotIn("secret", panel)
                self.assertEqual(child.stdin.getvalue(), b"")
            window.after(400, window.quit)
            window.tk.mainloop()
            self.assertIn("21",panel["message"]["text"])
            self.assertIn("79 ms",panel["message"]["text"])
            if cloud:
                self.assertIn("首包 180 ms",panel["message"]["text"])
            else:
                self.assertNotIn("首包",panel["message"]["text"])
            self.assertIn("已停止",panel["indicator"]["text"])
            self.assertEqual(sum("scripts/manual-voice.mjs" in proc.cmd for proc in children),1)
        self.assertNotIn(KEY, output.getvalue())
        self.assertNotIn(KEY, str([proc.cmd for proc in children]))

    def test_probe_does_not_launch_qq_monitor_or_media(self):
        self.exercise("--probe")

    def test_sample_uses_its_own_authorization(self):
        self.exercise("--sample")

    def test_cloud_requires_fresh_consent(self):
        self.exercise("--seeduplex")

    def test_offline_remains_keyless(self):
        self.exercise("--rehearse")


if __name__ == "__main__":
    unittest.main()
