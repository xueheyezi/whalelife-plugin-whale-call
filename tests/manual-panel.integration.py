"""Exercise the hidden panel with simulated child processes and a dummy key."""
import io
import json
import os
import runpy
import subprocess
import sys
import tkinter as tk
import unittest
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
KEY = "dummy-voice-credential-for-ui-test"
PRESET = dict(name="虚拟测试鱼",style="只在本机核对这段语气",delivery=dict(
    tone="configured",speed=0,loudness=0,normalize=False,interruption="instant"))


class CallPanel(unittest.TestCase):
    def exercise(self, mode, hosted=False, revoke=None):
        window = tk.Tk()
        window.withdraw()
        destroyed = []
        window.bind("<Destroy>",lambda ev: destroyed.append(True) if ev.widget is window else None)
        def teardown():
            if destroyed:return
            for token in window.tk.call("after", "info"):
                window.after_cancel(token)
            window.destroy()

        self.addCleanup(teardown)
        children = []
        output = io.StringIO()
        healthy = dict(speaker="ready", mic="ready", stable=True,
                       otherCapture=False, otherPlayback=False)
        diag = dict(frames=9,noRef=0,inhibited=True,echo=-1,quiet=3,rough="7",harmonic=2**53,
                    weak=0.5,strong=4,attack={},activations=1,duckedFrames=2,floor=32769,
                    maxRms=32768,nullReason="ok",private="raw-child-output")
        near_diag = dict(reason="gap",frames=9,near=4,tail=True,quiet=2,unknown=2**53,
                         minDtMs=0,maxDtMs=120001,maxRms=32768,afterNearMs=None,
                         private="raw-child-output")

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
                elif mode in ("--sample","--sample-commit"):
                    self.stdout.write(json.dumps(dict(phase="finished",reason="decoded",decoded=5,uploaded=158,
                        closed=True,speechFrames=50,responseCount=2,commitSent=mode=="--sample-commit",
                        committed=mode=="--sample-commit",speechEndToAsrMs=160,speechEndToPacketMs=280,
                        commitToCommittedMs=25 if mode=="--sample-commit" else None,
                        commitToAsrMs=-80 if mode=="--sample-commit" else None,
                        commitToPacketMs=40 if mode=="--sample-commit" else None,
                        shapes=["input_audio_buffer.committed","input_audio_buffer.committed err",
                                "response.output_audio.delta q=str r=str i=- data=pcm","raw-child-output"],
                        last="input_audio_buffer.committed",private="raw-child-output")).encode()+b'\n')
                elif hosted:
                    self.stdout.write(json.dumps(dict(phase="finished",reason="route",played=21,
                        interruptions=1,firstPacketMs=180,playbackP95Ms=79,private="raw-child-output",
                        localDuckMs=64,localAsrMs=None,asrPacketMs=180,packetPlayedMs=24,packetVoicedMs=26,nearVoicedMs=None,
                        nearAsrMs=600,localDiag=diag,nearDiag=near_diag,
                        lastCut=dict(source="speech",clearMs=0,resumeMs=42,text="raw-child-output"))).encode()+b'\n')
                else:
                    self.stdout.write(json.dumps(dict(phase="finished",reason="route",played=21,interruptions=1,
                        connectMs=100,firstPacketMs=180,playbackP95Ms=79,clearAckMs=4,localDuckMs=64,
                        asrPacketMs=180,packetPlayedMs=24,nearAsrMs=600,localDiag=diag,nearDiag=near_diag)).encode()+b'\n')
                self.stdout.seek(0)

            def poll(self):
                if revoke=="live" and "scripts/manual-voice.mjs" in self.cmd and not getattr(self,"stopped",False):
                    return None
                return 0
            def wait(self,timeout=None):
                self.stopped=True
                return 0
            def terminate(self):
                self.stopped=True

        path = str(ROOT / "scripts" / "call-panel.py")
        with ExitStack() as pipes, redirect_stdout(output), patch("tkinter.Tk", return_value=window), \
             patch("subprocess.Popen", Child), patch.object(window, "mainloop"), \
             patch.dict(sys.modules, {"sounddevice": None}), \
             patch.object(sys, "argv", [path, mode]+(["--hosted"] if hosted else [])), \
             patch.dict(os.environ, {"WHALECALL_MEDIA_MODULE": str(Path(__file__).resolve())}):
            if hosted:
                read_fd,write_fd=os.pipe()
                reader=pipes.enter_context(os.fdopen(read_fd,"rb",buffering=0))
                writer=pipes.enter_context(os.fdopen(write_fd,"wb",buffering=0))
                pipes.enter_context(patch.object(sys,"stdin",reader))
                writer.write((json.dumps({"preset":PRESET if mode=="--seeduplex" else None},
                                         ensure_ascii=False)+"\n").encode("utf-8"))
            if mode in ("--probe","--sample","--sample-commit"):
                del os.environ["WHALECALL_MEDIA_MODULE"]
            panel = runpy.run_path(path)
            primary = panel["primary"]
            cloud = mode == "--seeduplex"
            self.assertEqual(primary["state"], "disabled")
            if hosted:
                self.assertNotIn("dialogue-started",output.getvalue())
                if cloud:
                    content=panel["preview"].get("1.0","end-1c")
                    self.assertIn(PRESET["name"],content)
                    self.assertIn(PRESET["style"],content)
                if revoke in ("extra","eof"):
                    if revoke=="extra":writer.write(b'!')  # No second newline required.
                    else:writer.close()
                    window.after(1200,window.quit)
                    window.tk.mainloop()
                    self.assertTrue(destroyed)
                    self.assertNotIn("dialogue-started",output.getvalue())
                    self.assertFalse(any("scripts/manual-voice.mjs" in c.cmd for c in children))
                    self.assertNotIn(PRESET["style"],output.getvalue())
                    return
            if mode in ("--probe","--sample","--sample-commit"):
                if mode=="--sample-commit":
                    self.assertEqual(window.title(),"鲸语 · 豆包主动判停测试")
                    self.assertIn("240 ms",panel["message"]["text"])
                    self.assertIn("主动提交",panel["check"]["text"])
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
                scope="sampleCommit" if mode=="--sample-commit" else mode[2:]
                self.assertEqual(json.loads(children[0].stdin.getvalue()),{scope:True,"paid":True,"key":KEY})
                self.assertEqual(panel["secret"].get(),"")
                self.assertIn("确认关闭",panel["indicator"]["text"])
                self.assertIn("148" if mode=="--probe" else "158",panel["message"]["text"])
                self.assertNotIn(KEY,output.getvalue())
                if mode!="--probe":
                    summary=next(json.loads(s) for s in output.getvalue().splitlines() if '"finished"' in s)
                    self.assertEqual(summary,dict(phase="finished",reason="decoded",decoded=5,uploaded=158,
                        closed=True,speechFrames=50,responseCount=2,commitSent=mode=="--sample-commit",
                        committed=mode=="--sample-commit",speechEndToAsrMs=160,speechEndToPacketMs=280,
                        commitToCommittedMs=25 if mode=="--sample-commit" else None,
                        commitToAsrMs=-80 if mode=="--sample-commit" else None,
                        commitToPacketMs=40 if mode=="--sample-commit" else None,
                        shapes=["input_audio_buffer.committed","input_audio_buffer.committed err",
                                "response.output_audio.delta q=str r=str i=- data=pcm"],
                        last="input_audio_buffer.committed"))
                    self.assertNotIn("raw-child-output",output.getvalue())
                    self.assertIn("回复开始 2 次",panel["message"]["text"])
                    self.assertIn("主动提交→识别完成："+("-80 ms" if mode=="--sample-commit" else "未获得"),
                                  panel["message"]["text"])
                    safe=panel["safe_sample"](dict(reason="decoded",speechFrames=True,responseCount=-1,
                        speechEndToAsrMs=120001,commitToAsrMs=-120001,commitSent="true",committed=1,
                        commitToPacketMs={},last="raw-child-output",shapes=["raw-child-output"]))
                    self.assertEqual(safe,dict(phase="finished",reason="decoded",shapes=[]))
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
            if hosted:
                healthy['unexpected']='raw-private-route'
                panel["check_routes"]()
                panel["check_routes"]()
                self.assertEqual(primary["state"], "disabled")
                del healthy['unexpected']
                panel["check_routes"]()
                panel["check_routes"]()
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
            self.assertNotEqual(hint(dict(stage,packetVoicedMs=None),cloud)[0],"现在插话")
            self.assertEqual(hint(dict(stage,packetVoicedMs=20),cloud)[0],"现在插话")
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
            argv=[mode,"--confirmed-test-peer"]+(["--hosted"] if hosted else [])
            self.assertEqual(child.cmd[-len(argv):],argv)
            if cloud:
                self.assertEqual(panel["secret"].get(), "")
                expected=dict(key=KEY, upload=True, paid=True, peer=True)
                if hosted:expected.update(scope="hosted-call",preset=PRESET)
                self.assertEqual(json.loads(child.stdin.getvalue()),expected)
            else:
                self.assertNotIn("secret", panel)
                self.assertEqual(child.stdin.getvalue(), b"")
            if hosted:
                self.assertEqual(output.getvalue().count("dialogue-started"),1)
                self.assertNotIn(PRESET["name"],str(child.cmd))
                self.assertNotIn(PRESET["style"],str(child.cmd))
                if revoke=="live":
                    writer.close()
                    window.after(1200,window.quit)
                    window.tk.mainloop()
                    self.assertTrue(destroyed)
                    self.assertTrue(child.stdin.getvalue().endswith(b'stop\n'))
                    self.assertNotIn(KEY,output.getvalue())
                    return
            window.after(400, window.quit)
            window.tk.mainloop()
            self.assertIn("21",panel["message"]["text"])
            self.assertIn("79 ms",panel["message"]["text"])
            if cloud:
                self.assertIn("首包 180 ms",panel["message"]["text"])
            else:
                self.assertNotIn("首包",panel["message"]["text"])
            if cloud:
                self.assertIn("估计开口→本机压低送出 64 ms",panel["message"]["text"])
                self.assertIn("首包→本机已播 24 ms",panel["message"]["text"])
                self.assertIn("估计近端末个语音帧→识别完成 600 ms",panel["message"]["text"])
            self.assertIn("已停止",panel["indicator"]["text"])
            self.assertEqual(sum("scripts/manual-voice.mjs" in proc.cmd for proc in children),1)
        self.assertNotIn(KEY, output.getvalue())
        self.assertNotIn(KEY, str([proc.cmd for proc in children]))
        self.assertNotIn("raw-child-output",output.getvalue())
        summary=next(json.loads(s) for s in output.getvalue().splitlines() if '"finished"' in s)
        if hosted:
            for marker in (PRESET["name"],PRESET["style"],"raw-child-output","raw-private-route"):
                self.assertNotIn(marker,output.getvalue())
            self.assertEqual(summary,dict(phase="finished",reason="route",played=21,interruptions=1,
                                         firstPacketMs=180,localDuckMs=64,localAsrMs=None,asrPacketMs=180,packetPlayedMs=24,packetVoicedMs=26,nearVoicedMs=None,
                                         nearAsrMs=600,lastCut=dict(clearMs=0,resumeMs=42)))
        else:
            self.assertEqual(summary["localDiag"],dict(frames=9,noRef=0,quiet=3,strong=4,activations=1,
                                                      duckedFrames=2,maxRms=32768,nullReason="ok"))
            self.assertEqual(summary["nearDiag"],dict(reason="gap",frames=9,near=4,quiet=2,
                                                     minDtMs=0,maxRms=32768,afterNearMs=None))
            self.assertEqual(summary["nearAsrMs"],600)

    def test_probe_does_not_launch_qq_monitor_or_media(self):
        self.exercise("--probe")

    def test_sample_uses_its_own_authorization(self):
        self.exercise("--sample")

    def test_sample_commit_uses_its_own_authorization(self):
        self.exercise("--sample-commit")

    def test_hosted_sample_commit_is_rejected_before_ui_or_child(self):
        path=str(ROOT / "scripts" / "call-panel.py")
        with patch.object(sys,"argv",[path,"--sample-commit","--hosted"]), \
             patch("tkinter.Tk",side_effect=AssertionError("unexpected UI")), \
             patch("subprocess.Popen",side_effect=AssertionError("unexpected child")):
            with self.assertRaises(SystemExit):
                runpy.run_path(path)

    def test_cloud_requires_fresh_consent(self):
        self.exercise("--seeduplex")

    def test_offline_remains_keyless(self):
        self.exercise("--rehearse")

    def test_hosted_voice_only_grants_from_masked_local_controls(self):
        self.exercise("--seeduplex",hosted=True)

    def test_hosted_drill_never_sends_a_preset_or_key(self):
        self.exercise("--rehearse",hosted=True)

    def test_host_eof_closes_unstarted_window(self):
        self.exercise("--seeduplex",hosted=True,revoke="eof")

    def test_host_extra_byte_closes_unstarted_window(self):
        self.exercise("--rehearse",hosted=True,revoke="extra")

    def test_host_disable_stops_running_child(self):
        self.exercise("--seeduplex",hosted=True,revoke="live")


if __name__ == "__main__":
    unittest.main()
