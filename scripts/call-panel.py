# Copyright (c) 2026 xueheyezi and WhaleCall contributors.
# SPDX-License-Identifier: AGPL-3.0-only
# Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.

"""An opt-in, single-call Windows panel. Only local measurements reach stdout."""
import ctypes
import json
import os
import shutil
import subprocess
import tkinter as tk
from pathlib import Path

project = Path(__file__).resolve().parent.parent
node = shutil.which("node.exe")
module = os.environ.get("WHALECALL_MEDIA_MODULE")
if os.name != "nt" or not node or not module or not Path(module).is_absolute() or not Path(module).is_file():
    raise SystemExit("请在 Windows 上核对 Node 和 WHALECALL_MEDIA_MODULE 的完整路径。")

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(1)
except (AttributeError, OSError):
    pass

root=tk.Tk()
root.title("鲸语线路测试")
root.configure(bg='#f4f8fc')
root.resizable(False,False)
root.attributes('-topmost',True)
root.after(5500,lambda:root.attributes('-topmost',False))
proc=None
checked=tk.BooleanVar()
body=tk.Frame(root,bg='#f4f8fc',padx=24,pady=20)
body.pack()
def label(text,size=11,fg='#17364c',bold=False,pady=4):
    l=tk.Label(body,text=text,justify='left',anchor='w',bg='#f4f8fc',fg=fg,
        font=('Microsoft YaHei UI',size,'bold' if bold else 'normal'))
    l.pack(fill='x',pady=pady)
    return l
label('鲸语   /   QQ 线路测试',15,bold=True)
label('只限约好的测试通话  ·  不录音  ·  不接入 AI',10,'#45617a')
label('电脑 QQ 扬声器      CABLE-A Input\n电脑 QQ 麦克风      CABLE-B Output',12,'#126668',True,9)
message=label('接通前请先用硬件静音电脑实体麦克风。\n接通后，在 QQ 通话窗口把鼠标放在麦克风图标上，\n打开音频设置，选好上面两项。手机音量先调低。')
check=tk.Checkbutton(body,variable=checked,text='已核对通话对象和 A/B 线路，同意发送两声提示音',
    font=('Microsoft YaHei UI',10),bg='#f4f8fc',activebackground='#f4f8fc',fg='#17364c',
    command=lambda:primary.config(state='normal' if checked.get() else 'disabled'))
check.pack(anchor='w',pady=10)
buttons=tk.Frame(body,bg='#f4f8fc')
buttons.pack(fill='x',pady=7)
def button(text,cmd,bg,fg):
    b=tk.Button(buttons,text=text,command=cmd,relief='flat',bg=bg,fg=fg,
        pady=7,padx=12,cursor='hand2',font=('Microsoft YaHei UI',11,'bold'))
    b.pack(side='left',expand=True,fill='x',padx=3)
    return b
def log(code):print(code,flush=True)
def finish(answer):
    if proc is not None and proc.poll() is None:
        try:
            proc.stdin.write(b'stop\n')
            proc.stdin.flush()
        except OSError:pass
        try:proc.wait(2.5)
        except subprocess.TimeoutExpired:proc.terminate()
    log(answer)
    root.destroy()
def done():
    if proc.poll() is None:
        root.after(120,done)
        return
    out=proc.stdout.read().decode('utf8','replace')
    result=None
    for line in out.splitlines():
        if '{' not in line:continue
        try:
            obj=json.loads(line[line.index('{'):])
            if obj.get('played')==40:
                result={k:v for k,v in obj.items() if k in ('receivedSignalMs','rawPeakDb','cleanPeakDb','received','sent','played','gaps','playbackP95Ms') and type(v) in (int,float)}
        except Exception:pass
    if proc.returncode!=0 or not result:
        reason='silent' if '未收到足够' in out else 'device-or-playback'
        log(reason)
        message.config(text=('A 线没有收到足够声音，未发提示音。' if reason=='silent' else '线路或播放检查未通过，已停止测试。')+'\n请先挂断通话，回到对话里告诉我情况。')
        primary.pack_forget()
        cancel.config(text='关闭',command=lambda:finish('closed-after-failure'))
        return
    log(json.dumps(result))
    message.config(text='A 线收到声音，B 线本机已播放两声。\n请先挂断电话，再确认手机端是否听见两声。\n测试结束后请恢复 QQ 的原设备设置。')
    primary.config(text='手机听到两声',state='normal',command=lambda:finish('heard-both'))
    cancel.config(text='没听到或不完整',command=lambda:finish('not-both'))
def launch():
    global proc
    if not checked.get() or proc is not None:return
    check.pack_forget()
    primary.config(state='disabled',text='正在测量')
    cancel.config(text='停止测试')
    message.config(text='请现在对手机连续说几句话，听听有没有两声提示音。\n等待声音最多 15 秒，不回放你的语音。\n若已挂断，请立即点「停止测试」。')
    proc=subprocess.Popen([node,'scripts/cable-check.mjs','--manual-call','--confirmed-test-peer','--panel'],
        cwd=project,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NO_WINDOW)
    log('test-started')
    root.after(120,done)
primary=button('开始测试',launch,'#087779','white')
primary.config(state='disabled')
cancel=button('取消 / 找不到设备',lambda:finish('cancelled'),'#e0eaf3','#19405b')
root.protocol('WM_DELETE_WINDOW',lambda:finish('closed'))
# Expire an unused prompt without interrupting a test already in progress.
root.after(900000,lambda:finish('panel-timeout') if proc is None else None)
root.update_idletasks()
root.geometry('+{}+{}'.format(max(0,root.winfo_screenwidth()-root.winfo_reqwidth()-65),max(0,(root.winfo_screenheight()-root.winfo_reqheight())//2)))
log('panel-ready')
root.mainloop()
