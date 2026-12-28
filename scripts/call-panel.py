# Copyright (c) 2026 xueheyezi and WhaleCall contributors.
# SPDX-License-Identifier: AGPL-3.0-only
# Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.

"""An opt-in, single-call Windows panel. Only local measurements reach stdout."""
import ctypes
import json
import math
import sys
import queue
import re
import threading
import time
import os
import shutil
import subprocess
import tkinter as tk
from pathlib import Path

project = Path(__file__).resolve().parent.parent
node = shutil.which("node.exe")
args = sys.argv[1:]
hosted = args in (['--rehearse', '--hosted'], ['--seeduplex', '--hosted'])
if hosted:
    args = args[:1]
if args not in ([], ['--speech'], ['--check-qq'], ['--rehearse'], ['--seeduplex'], ['--probe'], ['--sample'], ['--sample-commit']):
    raise SystemExit("未知测试模式")
sample_commit = args == ['--sample-commit']
sample = sample_commit or args == ['--sample']
probe = sample or args == ['--probe']
drill = args == ['--rehearse']
cloud = probe or args == ['--seeduplex']
dialogue = drill or cloud
watch = not probe and (dialogue or args == ['--check-qq'])
speech = watch or args == ['--speech']

# A private, one-frame pipe, never a way to authorize a call. Read bytes
# directly so a buffered reader cannot swallow later stop/revocation data.
revoked = threading.Event()
def host_header(fd):
    buf = bytearray()
    while len(buf) <= 8192:
        part = os.read(fd, min(2048, 8193-len(buf)))
        if not part:
            break
        buf.extend(part)
        if b'\n' not in part:
            continue
        if len(buf)>8192 or buf.index(10)!=len(buf)-1:
            break
        frame = json.loads(buf.decode('utf-8'))
        if not isinstance(frame, dict) or set(frame)!={'preset'}:
            break
        preset = frame['preset']
        if drill and preset is None:
            return None
        if not cloud or not isinstance(preset, dict) or set(preset)!={'name','style','delivery'}:
            break
        if any(not isinstance(preset[k],str) or not preset[k].strip() or len(preset[k])>limit
               for k,limit in [('name',80),('style',960)]):
            break
        if any(ord(c)<32 for c in preset['name']) or preset['name']!=preset['name'].strip():
            break
        dv = preset['delivery']
        if (isinstance(dv,dict) and set(dv)=={'tone','speed','loudness','normalize','interruption'}
                and dv['tone'] in ('configured','vivi','xiaohe') and dv['interruption'] in ('instant','balanced')
                and type(dv['normalize']) is bool and all(type(dv[k]) is int and -25<=dv[k]<=25 for k in ('speed','loudness'))):
            return preset
        break
    raise ValueError()

def watch_host(fd):
    try:
        os.read(fd,1)  # Any additional byte (not just a second line) or EOF.
    except OSError:
        pass
    finally:
        revoked.set()

host_preset = None
if hosted:
    try:
        if sys.stdin.isatty():
            raise ValueError()
        fd=sys.stdin.fileno()
        host_preset=host_header(fd)
    except (ValueError,OSError,UnicodeError,RecursionError):
        raise SystemExit("本机小窗请求无效。") from None
    threading.Thread(target=watch_host,args=(fd,),daemon=True).start()
module = os.environ.get("WHALECALL_MEDIA_MODULE")
if os.name != "nt" or not node or (not probe and (
        not module or not Path(module).is_absolute() or not Path(module).is_file())):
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
monitor=None
last_state=None
verified=False
preview_at=0
closing=False

def may_start():
    if (closing or revoked.is_set() or proc is not None or not checked.get() or (watch and not verified)
            or (hosted and time.monotonic()-preview_at>7)):
        return False
    if not cloud:
        return True
    value = secret.get()
    return billing.get() and 16 <= len(value) <= 512 and all(33 <= ord(c) <= 126 for c in value)

def enable(*args):
    primary.config(state='normal' if may_start() else 'disabled')

def check_routes():
    global monitor,last_state,verified,preview_at
    if proc is not None or revoked.is_set():return
    if monitor is None:
        command = ['pwsh.exe','-NoProfile','-NonInteractive','-File',str(project/'scripts'/'qq-routes.ps1')]
        if dialogue:
            command.append('-Preview')
        monitor=subprocess.Popen(command,
            cwd=project,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,creationflags=subprocess.CREATE_NO_WINDOW)
        root.after(250,check_routes)
        return
    if monitor.poll() is None:
        if hosted and verified and time.monotonic()-preview_at>7:
            verified=False
            checked.set(False)
            if cloud:billing.set(False)
            indicator.config(text='线路检查超时，请重新核对。',fg='#905013')
            log('{}')
            last_state=None
            enable()
        root.after(250,check_routes)
        return
    try:
        state=json.loads(monitor.stdout.read().decode('utf-8'))
    except (ValueError,UnicodeError):
        state={}
    monitor=None
    if not isinstance(state,dict):
        state={}
    if hosted:
        names=('ready','idle','muted','other','multiple','unsafe')
        if (set(state)!={'speaker','mic','stable','otherPlayback','otherCapture'} or
                any(state[k] not in names for k in ('speaker','mic')) or
                any(type(state[k]) is not bool for k in ('stable','otherPlayback','otherCapture'))):
            state={}  # Never echo arbitrary subprocess output to WhaleLife.
    if state!=last_state:
        last_state=state
        log(json.dumps(state))
    names={'idle':'未检测到','muted':'已静音','other':'使用了其他设备','ready':'已接入','multiple':'多个会话','unsafe':'线路不安全'}
    a=names.get(state.get('speaker'),'无法检查')
    b=names.get(state.get('mic'),'无法检查')
    required={'speaker':'ready','mic':'ready','otherCapture':False}
    if dialogue:
        required.update(stable=True,otherPlayback=False)
    verified=state==required
    preview_at=time.monotonic()
    if dialogue and not verified:
        checked.set(False)
        if cloud:
            billing.set(False)
    info='QQ 扬声器    '+a+'      QQ 麦克风    '+b
    if state.get('otherCapture'):info+='\n还有其他程序正在读取 B 线'
    if state.get('otherPlayback'):info+='\n还有其他程序正在向 A 线播放声音'
    if dialogue and a==b=='已接入' and not state.get('stable'):info+='\n无法核实会话，请重新接入线路'
    indicator.config(text=info,fg='#126668' if verified else '#905013')
    enable()
    root.after(650,check_routes)
meter=None
levels=[]
def start_meter():
    # Monitor just the virtual capture endpoint used as QQ's microphone.
    import sounddevice as sd
    api=next(h for h in sd.query_hostapis() if h['name']=='Windows WASAPI')
    devices=[i for i in api['devices'] if sd.query_devices(i)['name']=='CABLE-B Output (VB-Audio Cable B)']
    if len(devices)!=1 or devices[0]==api['default_input_device']:
        raise ValueError("B route")
    dev=sd.query_devices(devices[0])
    if dev['default_samplerate']!=48000 or dev['max_input_channels']<1:
        raise ValueError("B format")
    def measure(data,frames,timing,status):
        if frames and len(levels)<2000:
            values=memoryview(data).cast('h')
            rms=sum(s*s for s in values)/frames
            levels.append(round(10*math.log10(max(1e-9,rms/(32768*32768)))))
    stream=sd.RawInputStream(device=devices[0],channels=1,dtype='int16',samplerate=48000,blocksize=960,callback=measure)
    stream.start()
    return stream

def end_meter():
    global meter
    if meter is not None:
        meter.close()
        meter=None
        log(json.dumps({'bPeakDb':max(levels,default=-90),'bSignalMs':20*sum(db>=-48 for db in levels)}))

checked=tk.BooleanVar()
body=tk.Frame(root,bg='#f4f8fc',padx=24,pady=20)
body.pack()
def label(text,size=11,fg='#17364c',bold=False,pady=4):
    l=tk.Label(body,text=text,justify='left',anchor='w',bg='#f4f8fc',fg=fg,
        font=('Microsoft YaHei UI',size,'bold' if bold else 'normal'))
    l.pack(fill='x',pady=pady)
    return l
if sample:
    title='豆包主动判停测试' if sample_commit else '豆包合成短句测试'
    root.title('鲸语 · '+title)
    label('鲸语   /   '+title,15,bold=True)
    label('单次 15 秒内  ·  不开麦克风或 QQ  ·  可能计费',10,'#905013')
elif probe:
    root.title('鲸语 · 豆包连接自检')
    label('鲸语   /   豆包连接自检',15,bold=True)
    label('一次性验证  ·  不打开 QQ 或音频设备  ·  可能计费',10,'#905013')
elif cloud:
    title='实时语音' if hosted else '小雪鱼实时语音'
    root.title('鲸语 · '+title)
    label('鲸语   /   '+title,15,bold=True)
    label('豆包 Seeduplex  ·  单次 30 秒  ·  可能产生费用',10,'#905013')
else:
    label('鲸语   /   ' + ('插话演练' if drill else 'QQ 线路测试'),15,bold=True)
    label('固定台词  ·  仅本机处理  ·  最长 60 秒' if drill else '只限约好的测试通话  ·  不录音  ·  不接入 AI',10,'#45617a')
if not probe:
    label('电脑 QQ 扬声器      CABLE-A Input\n电脑 QQ 麦克风      CABLE-B Output',12,'#126668',True,9)
message=label('接通前请先用硬件静音电脑实体麦克风。\n接通后，在 QQ 通话窗口把鼠标放在麦克风图标上，\n打开音频设置，选好上面两项。手机音量先调低。')
check=tk.Checkbutton(body,variable=checked,text='已核对通话对象和 A/B 线路，同意发送两声提示音',
    font=('Microsoft YaHei UI',10),bg='#f4f8fc',activebackground='#f4f8fc',fg='#17364c',
    command=enable)
if speech:
    check.config(text='已核对对象和线路，同意发送「鲸语测试，一，二」')
    message.config(text='先确认 QQ 的虚拟麦克风已打开，手机音量适中。\n点击后稍等两秒，对着手机说一句话，然后停下来听。\n本机只测 A/B 音量，不保存语音。')
if drill:
    root.title('鲸语 · 插话演练')
    check.config(text='已核对双方身份、设备和通话意愿，同意演练')
    message.config(text='接通前请先用硬件静音电脑实体麦克风。\n待两条线路都接入，点击开始。听到较长回复时，\n试着插一句话。结束时先点停止，再挂断电话。')
if cloud:
    message.config(text='请先用硬件静音实体麦克风，只接听约好的测试号。\n本次向豆包发送 A 线声音、小雪鱼名称和精简语气。\n不带聊天记录，不写记忆。请先停止 AI，再挂断。')
    check.config(text='已核实通话对象，双方同意将上述内容发送给豆包')
    if hosted:
        message.config(text='请先硬件静音实体麦克风，并手动核实对端。\n开始后向豆包发送 A 线声音、以下名称和语气、\n通用指令及声音参数。不读聊天记录，不写记忆。')
        label('本次人格预设 · 仅在此核对',10,'#45617a')
        preview=tk.Text(body,height=3,width=40,wrap='char',bg='#fff',fg='#17364c',
                        font=('Microsoft YaHei UI',10),exportselection=False)
        preview.insert('1.0',host_preset['name']+'\n'+host_preset['style'])
        preview.configure(state='disabled')
        preview.pack(fill='x')
    if probe:
        message.config(text='只发送通用会话指令、模型和音色参数。\n不发送语音、人格卡或聊天记录。\n服务确认会话后立即请求关闭，不会自动重试。')
        check.config(text='同意用本次密钥创建并关闭一个测试会话')
    if sample:
        message.config(text='只发送电脑合成的「鲸语测试。一，二。」和通用指令。\n不读取人格或聊天记录，不播放或保存声音。\n仅报告事件类别、字段类型及计数，不自动重试。')
        check.config(text='同意将上述合成短句发送给豆包，检查语音回复')
        if sample_commit:
            message.config(text='只发送电脑合成的「鲸语测试。一，二。」和通用指令。\n末个有声帧后发送 240 ms 静音，再主动提交（commit）。\n不读取人格或聊天记录，不播放或保存声音，可能计费。')
            check.config(text='同意将上述合成短句发送给豆包并主动提交判停')
    label('豆包语音 API Key   ·   仅本次使用',10,'#45617a')
    secret = tk.StringVar()
    entry = tk.Entry(body,show='●',textvariable=secret,exportselection=False,
                     font=('Microsoft YaHei UI',11),relief='solid',bd=1)
    entry.pack(fill='x',ipady=5,pady=4)
    billing = tk.BooleanVar()
    accept = tk.Checkbutton(body,variable=billing,text='我了解可能按量计费，同意本次连接',
        font=('Microsoft YaHei UI',10),bg='#f4f8fc',activebackground='#f4f8fc',fg='#17364c',
        command=enable)
if probe:
    indicator=label('等待确认',10,bold=True)
elif watch:
    indicator=label('正在检查 QQ 音频线路…',10,bold=True)
    root.after(80,check_routes)
check.pack(anchor='w',pady=5)
if cloud:
    accept.pack(anchor='w',pady=5)
buttons=tk.Frame(body,bg='#f4f8fc')
buttons.pack(fill='x',pady=7)
def button(text,cmd,bg,fg):
    b=tk.Button(buttons,text=text,command=cmd,relief='flat',bg=bg,fg=fg,
        pady=7,padx=12,cursor='hand2',font=('Microsoft YaHei UI',11,'bold'))
    b.pack(side='left',expand=True,fill='x',padx=3)
    return b
def log(code):
    try:
        print(code,flush=True)
    except OSError:
        if not hosted:
            raise
        # The host may have already gone away. Complete local cleanup anyway.
        revoked.set()
def finish(answer):
    global monitor,closing
    if closing:return
    closing=True
    root.withdraw()
    if cloud:
        secret.set('')
    if monitor is not None:
        if monitor.poll() is None:
            monitor.terminate()
        monitor=None
    if proc is not None and proc.poll() is None:
        try:
            proc.stdin.write(b'stop\n')
            proc.stdin.flush()
        except OSError:pass
        try:proc.wait(2.5)
        except subprocess.TimeoutExpired:proc.terminate()
    end_meter()
    log(answer)
    for timer in root.tk.call('after','info'):
        root.after_cancel(timer)
    root.destroy()

def poll_host():
    if revoked.is_set():
        finish('cancelled')
    else:
        root.after(40,poll_host)

# Keep the hosted stdout protocol independent of private local UI text.
latency_labels=(('localDuckMs','估计开口→本机压低送出'),('localAsrMs','估计开口→识别开始'),
                ('asrPacketMs','本轮识别完成→首包'),('packetPlayedMs','首包→本机已播'),
                ('packetVoicedMs','首包→本机有声帧回执'),('nearAsrMs','估计近端末个语音帧→识别完成'),
                ('nearVoicedMs','估计近端末个语音帧→本机有声回执（非手机延迟）'))
def valid_ms(value):
    return type(value) is int and 0<=value<=120000

sample_timings=(('speechEndToAsrMs','末个有声帧→识别完成'),('speechEndToPacketMs','末个有声帧→首包'),
                ('commitToCommittedMs','主动提交→提交确认'),('commitToAsrMs','主动提交→识别完成'),
                ('commitToPacketMs','主动提交→首包'))

def sample_shape(value):
    # Match only the closed event vocabulary and field-type tags.
    if not isinstance(value,str) or len(value)>256:
        return False
    if value in ('','binary','invalid-json','other'):
        return True
    name=value[:-4] if value.endswith(' err') else value
    if name in ('session.created','input_audio_buffer.committed','response.output_text.delta',
                'response.output_text.done','response.done','response.canceled','error'):
        return True
    kind=r'(?:-|empty|long|str|number|boolean|object)'
    if re.fullmatch(r'conversation\.item\.input_audio_transcription\.(?:started|delta|completed) i='+kind,name):
        return True
    audio=r'response\.output_audio\.'
    ids=r' q='+kind+r' r='+kind+r' i='+kind
    return bool(re.fullmatch(audio+r'(?:started|done)'+ids,name) or
                re.fullmatch(audio+r'delta'+ids+r' data=(?:pcm|odd|invalid-base64|'+kind+r')',name))

def safe_sample(data):
    reasons=('decoded','unconfirmed','user','consent','preset','request','auth','permission',
             'rate','speaker','server','network','service','protocol','timeout','backlog')
    result={'phase':'finished','reason':data['reason'] if data.get('reason') in reasons else 'failed'}
    for k in ('uploaded','dropped','decoded','speechFrames','responseCount'):
        if valid_ms(data.get(k)):
            result[k]=data[k]
    for k in ('connectMs','firstPacketMs'):
        if k in data and (data[k] is None or valid_ms(data[k])):
            result[k]=data[k]
    for k,_ in sample_timings:
        if k in data and (data[k] is None or (type(data[k]) is int and -120000<=data[k]<=120000)):
            result[k]=data[k]
    for k in ('commitSent','committed','closed'):
        if type(data.get(k)) is bool:
            result[k]=data[k]
    if isinstance(data.get('shapes'),list):
        result['shapes']=[s for s in data['shapes'][:24] if sample_shape(s)]
    if sample_shape(data.get('last')):
        result['last']=data['last']
    return result

def safe_local_diag(value):
    if not isinstance(value,dict):
        return {}
    counts=('frames','noRef','inhibited','echo','quiet','rough','harmonic','weak','strong',
            'attack','activations','duckedFrames')
    result={k:value[k] for k in counts if type(value.get(k)) is int and 0<=value[k]<=2**53-1}
    for k in ('maxRms','floor'):
        if type(value.get(k)) is int and 0<=value[k]<=32768:
            result[k]=value[k]
    if value.get('nullReason') in ('ok','never','unpaired','uncertain','stale','unidentified'):
        result['nullReason']=value['nullReason']
    return {'localDiag':result} if result else {}
def safe_near_diag(value):
    if not isinstance(value,dict):
        return {}
    counts=('frames','near','tail','quiet','unknown')
    result={k:value[k] for k in counts if type(value.get(k)) is int and 0<=value[k]<=2**53-1}
    for k in ('minDtMs','maxDtMs','afterNearMs'):
        if k in value and (value[k] is None or valid_ms(value[k])):
            result[k]=value[k]
    if type(value.get('maxRms')) is int and 0<=value['maxRms']<=32768:
        result['maxRms']=value['maxRms']
    if value.get('reason') in ('ok','none','no-near','tail-overflow','short-quiet','too-late',
                               'stale-capture','gap','unknown-reset','conflict'):
        result['reason']=value['reason']
    return {'nearDiag':result} if result else {}
def safe_local_cut(cut):
    if not isinstance(cut,dict):
        return None
    result={k:cut[k] for k in ('queuedMs','decisionMs','clearMs','resumeMs')
            if k in cut and (cut[k] is None or valid_ms(cut[k]))}
    if cut.get('source') in ('speech','manual','server'):
        result['source']=cut['source']
    return result

def safe_result(data):
    reasons=('limit','route','monitor','consent','media','user','preset','request','auth',
             'permission','rate','speaker','server','network','service','protocol','timeout','backlog')
    result={'phase':'finished','reason':data['reason'] if data.get('reason') in reasons else 'failed'}
    def metric(value):
        return type(value) is int and 0<=value<=120000
    for k in ('played','interruptions','firstPacketMs'):
        if metric(data.get(k)):
            result[k]=data[k]
    for k,_ in latency_labels:
        if k in data and (data[k] is None or valid_ms(data[k])):
            result[k]=data[k]
    cut=data.get('lastCut')
    if isinstance(cut,dict) and metric(cut.get('clearMs')):
        result['lastCut']={'clearMs':cut['clearMs']}
        if metric(cut.get('resumeMs')) and cut['resumeMs']>=cut['clearMs']:
            result['lastCut']['resumeMs']=cut['resumeMs']
    return result
def dialogue_hint(state, online):
    playing = bool(state.get('bufferedMs') or state.get('pendingMs'))
    cut = state.get('lastCut')
    if state.get('evaluating'):
        return '听到你开口了', '接着说完，留意旧回复有没有停下。'
    if cut:
        if cut.get('clearMs') is None:
            return '正在停播', '已请求清空旧回复，等待本机确认。'
        if cut.get('resumeMs') is None:
            return '旧回复已清空', '说完新问题后停一下，等下一句回答。'
        title = '新回复已播放' if playing else '正在听'
        return title, '上一句已切换。听听新旧两句有没有重叠，还可以继续对话。'
    heard = 'packetVoicedMs' not in state or valid_ms(state.get('packetVoicedMs'))
    if playing and heard and state.get('replyPlayedMs',0)>=600 and state.get('remaining',0)>3:
        prompt = '「等一下，换个话题，你喜欢什么颜色？」' if online else '「等一下」'
        return '现在插话', '听到声音就说'+prompt+'\n说完停一下，听她能否接上下一句。'
    if playing or state.get('phase')=='responding':
        return '正在回答', '等小窗提示「现在插话」，听到声音再说。'
    return '正在听', (('可以先问「讲个十秒钟的小故事吧。」' if hosted else '可以先问「小雪鱼，讲个十秒钟的小故事。」') if online else
                     '对着手机说「你好」，然后等我接话。')

def cut_result(cut):
    if not cut:
        return '本轮未记录打断。'
    source={'speech':'语音插话','server':'服务端取消','manual':'手动停止'}.get(cut.get('source'),'打断')
    timing=[]
    for field,name in [('decisionMs','判定'),('clearMs','清空'),('resumeMs','接续')]:
        ms=cut.get(field)
        if type(ms) is int:
            timing.append(name+' '+str(ms)+' ms')
        elif field!='decisionMs':
            timing.append(name+'未确认')
    return '最近一次'+source+'  ·  '+'  ·  '.join(timing)

def start_dialogue():
    global proc
    messages = queue.SimpleQueue()
    mode = '--seeduplex' if cloud else '--rehearse'
    command = ([node, 'scripts/manual-seed.mjs', '--sample-commit' if sample_commit else '--sample' if sample else '--probe'] if probe else
               [node, 'scripts/manual-voice.mjs', mode, '--confirmed-test-peer'])
    if hosted:
        if revoked.is_set():return
        command.append('--hosted')
    proc = subprocess.Popen(
        command,
        cwd=project, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW)
    if cloud:
        try:
            grant = ({'sampleCommit' if sample_commit else 'sample' if sample else 'probe':checked.get()} if probe else
                     dict(peer=checked.get(), upload=checked.get()))
            grant.update(paid=billing.get(), key=secret.get())
            if hosted:
                if revoked.is_set():
                    root.after_idle(lambda: finish('cancelled'))
                    return
                grant.update(scope='hosted-call',preset=host_preset)
            proc.stdin.write((json.dumps(grant,ensure_ascii=False)+'\n').encode('utf-8'))
            grant.clear()
            proc.stdin.flush()
        except OSError:
            root.after_idle(lambda: finish('pipe-closed'))
            return
        finally:
            secret.set('')
        entry.config(state='disabled')
        accept.pack_forget()
    if hosted:
        log('dialogue-started')
    check.pack_forget()
    primary.pack_forget()
    def stop_dialogue():
        cancel.config(state='disabled',text='正在停止…')
        try:
            proc.stdin.write(b'stop\n')
            proc.stdin.flush()
        except OSError:
            pass
        root.after(3500, lambda: finish('user-stop') if proc.poll() is None else None)

    cancel.config(text='取消自检' if probe else '停止 AI' if cloud else '停止演练',command=stop_dialogue)
    indicator.config(text='正在复核 QQ 线路…' if cloud else '正在复核 QQ 线路并准备本机语音…')
    message.config(text='请等到显示「正在听」再说话。\n通话结束或设备变化时，请立即点停止。\n小窗无法核实账号或代替你挂断。')

    if probe:
        indicator.config(text='正在验证会话并等待关闭确认…')
        message.config(text='已提交本次连接请求。密钥输入框已清空。\n不发送音频，结束后不会自动发起通话。')
        if sample:
            indicator.config(text='正在检查主动判停…' if sample_commit else '正在用合成短句检查语音回复…')
            message.config(text='密钥输入框已清空。本次只发送固定合成短句和静音。\n无需说话，不会在本机播放回复。'+
                           ('\n末个有声帧后等待 240 ms 主动提交。' if sample_commit else ''))

    def read_events():
        for line in proc.stdout:
            try:
                data = json.loads(line)
                if isinstance(data, dict):
                    messages.put(data)
            except ValueError:
                break
        messages.put(None)

    def refresh():
        last = None
        while not messages.empty():
            event = messages.get()
            if event is None:
                break
            last = event
        if last and last.get('phase') == 'finished':
            if sample:
                last=safe_sample(last)
            reason = last.get('reason')
            status = {
                'limit':'已到 30 秒，AI 已停止' if cloud else '已到 60 秒，演练结束',
                'route':'QQ 线路有变化或被占用，已停止',
                'monitor':'无法持续核对 QQ 线路，已停止',
                'consent':'缺少本次授权或密钥格式有误',
                'media':'媒体连接中断，已停止',
                'verified':'会话创建成功，服务已确认关闭',
                'decoded':'已成功解码豆包语音，服务已确认关闭',
                'unconfirmed':'未收到完整的关闭确认，请核对控制台用量',
                'user':'已取消自检' if probe else 'AI 已停止' if cloud else '演练已结束',
                'preset':'无法读取本机声音预设',
                'request':'请求参数被拒绝，请核对模型与音频设置',
                'auth':'密钥验证失败，请核对豆包语音 API Key',
                'permission':'请求被拒绝，请核对项目和模型权限',
                'rate':'服务限流，请核对配额或稍后再试',
                'speaker':'所选音色不可用，请核对声音预设',
                'server':'模型服务暂时异常，请稍后再试',
                'network':'模型连接中断，请核对网络和服务地址',
                'service':'服务中断，请核对权限与额度',
                'protocol':'语音响应异常，已停止',
                'timeout':'语音服务超时，已停止',
                'backlog':'音频积压，已停止',
            }.get(reason, 'AI 已停止' if cloud else '演练已结束')
            if reason=='backlog':
                status={'upload':'模型上行拥塞，已停止','queue':'待播音频超过上限，已停止',
                        'playback':'本机播放持续受阻，已停止','history':'会话过长，已停止'}.get(last.get('pressure'),status)
            indicator.config(text=status)
            if sample:
                detail = '发送 {} 帧（短句 {} 帧），解码 {} 帧，回复开始 {} 次。'.format(
                    last.get('uploaded','未获得'),last.get('speechFrames','未获得'),
                    last.get('decoded','未获得'),last.get('responseCount','未获得'))
                state=lambda k: '是' if last.get(k) is True else '否' if last.get(k) is False else '未获得'
                detail+='\n已主动提交：{}  ·  收到确认：{}'.format(state('commitSent'),state('committed'))
                for k,name in sample_timings:
                    ms=last.get(k)
                    detail+='\n'+name+'：'+(str(ms)+' ms' if ms is not None else '未获得')
                detail+='\n负值表示事件发生在基准之前。\n测试已停止，不会重试。请关闭本窗口。'
            elif probe:
                detail = ('创建会话耗时 {} 毫秒。\n只验证连接，语音和手机听感仍需通话实测。'.format(last['connectMs'])
                          if reason=='verified' else '本次自检已结束，没有自动重试。\n请核对提示和控制台状态。')
            else:
                detail = '本机播放回执 {} 帧，检测到 {} 次打断。'.format(
                    last.get('played',0),last.get('interruptions',0))
                metrics = [('connectMs','建连'),('firstPacketMs','识别结束到首包'),
                           ('playbackP95Ms','本机回执 P95'),('clearAckMs','清空回执')]
                values = [label+' '+str(last[name])+' ms' for name,label in metrics
                          if type(last.get(name)) is int and (cloud or name in ('playbackP95Ms','clearAckMs'))]
                if cloud:
                    if 'asrPacketMs' in last:
                        values=[s for s in values if not s.startswith('识别结束到首包 ')]
                    values.extend(label+' '+str(last[k])+' ms' for k,label in latency_labels if valid_ms(last.get(k)))
                for index in range(0,len(values),2):
                    detail += '\n'+'   ·   '.join(values[index:index+2])
                detail += '\n'+cut_result(last.get('lastCut'))+'\n请挂断并恢复设备。手机听感需单独确认。'
            message.config(text=detail)
            fields=('phase','reason','sent','played','received','interruptions','clearAckMs',
                    'connectMs','firstPacketMs','dropped','uploaded','playbackP95Ms','gaps','peakBufferedMs','pressure',
                    'lastCut','acknowledgments')
            log(json.dumps(safe_sample(last) if sample else safe_result(last) if hosted else {
                **{name:last[name] for name in fields if name in last and name!='lastCut'},
                **({'lastCut':safe_local_cut(last['lastCut'])} if 'lastCut' in last else {}),
                **safe_local_diag(last.get('localDiag')),
                **safe_near_diag(last.get('nearDiag')),
                **{k:last[k] for k,_ in latency_labels if k in last and (last[k] is None or valid_ms(last[k]))}}))
            cancel.config(state='normal',text='关闭',command=lambda: finish('closed'))
            return
        if cloud and last and last.get('phase')=='connecting':
            indicator.config(text='正在连接豆包，请稍候…')
        if last and last.get('phase') in ('listening','responding','interrupting'):
            title,hint=dialogue_hint(last,cloud)
            indicator.config(text='{}    ·    余 {} 秒    ·    打断 {} 次'.format(
                title,last['remaining'],last['interruptions']),fg='#905013' if title=='现在插话' else '#126668')
            reminder='请先点「停止 AI」再挂断。若已挂断，请立即停止。' if cloud else '仅按音量检测。请先停止演练再挂断。'
            message.config(text=hint+'\n'+reminder)
        if proc.poll() is not None and messages.empty() and not reader.is_alive():
            indicator.config(text='连接自检中断' if probe else '通话测试中断，已停止',fg='#905013')
            message.config(text='请核对测试预设。没有自动重试。' if probe else '请先挂断，再核对线路和测试预设。\n没有自动重试。')
            cancel.config(state='normal',text='关闭',command=lambda: finish('closed'))
            return
        root.after(100, refresh)

    reader = threading.Thread(target=read_events,daemon=True)
    reader.start()
    root.after(100,refresh)

def done():
    if proc.poll() is None:
        root.after(120,done)
        return
    end_meter()
    out=proc.stdout.read().decode('utf8','replace')
    result=None
    for line in out.splitlines():
        if '{' not in line:continue
        try:
            obj=json.loads(line[line.index('{'):])
            if obj.get('played')==obj.get('sent') and (obj.get('played',0)>0 if speech else obj.get('played')==40):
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
    if speech:
        message.config(text='本机播放结束。请先挂断，再确认手机听感。\n请恢复 QQ 设备设置，完成后再恢复电脑麦克风。')
        primary.config(text='手机听清了整句话',command=lambda:finish('heard-phrase'))
        cancel.config(text='没听清或不完整',command=lambda:finish('unclear-phrase'))
def launch():
    global proc,meter
    if not may_start():return
    if dialogue:
        start_dialogue()
        return
    if speech:
        try:
            meter=start_meter()
        except Exception:
            message.config(text='无法确认 B 线，请先挂断，再核对设备。')
            log('no-b-route')
            return
    check.pack_forget()
    if watch:indicator.pack_forget()
    primary.config(state='disabled',text='正在测量')
    cancel.config(text='停止测试')
    message.config(text='请现在对手机连续说几句话，听听有没有两声提示音。\n等待声音最多 15 秒，不回放你的语音。\n若已挂断，请立即点「停止测试」。')
    if speech:
        message.config(text='请等两秒，对手机说「你好」，然后停下来听。\n若 A 线收到声音，会播报「鲸语测试，一，二」。\n若已挂断，请立即点「停止测试」。')
    proc=subprocess.Popen([node,'scripts/cable-check.mjs','--manual-call','--confirmed-test-peer','--panel']+(['--speech'] if speech else []),
        cwd=project,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NO_WINDOW)
    log('test-started')
    root.after(120,done)
action = '发送合成短句' if sample else '只测连接' if probe else '连接豆包 · 30 秒' if cloud else '开始演练' if drill else '开始测试'
primary=button(action,launch,'#087779','white')
if cloud:
    secret.trace_add('write',enable)
primary.config(state='disabled')
cancel=button('取消' if probe else '取消 / 找不到设备',lambda:finish('cancelled'),'#e0eaf3','#19405b')
root.protocol('WM_DELETE_WINDOW',lambda:finish('closed'))
# Expire an unused prompt without interrupting a test already in progress.
root.after(900000,lambda:finish('panel-timeout') if proc is None else None)
root.update_idletasks()
root.geometry('+{}+{}'.format(max(0,root.winfo_screenwidth()-root.winfo_reqwidth()-65),max(0,(root.winfo_screenheight()-root.winfo_reqheight())//2)))
log('panel-ready')
if hosted:
    root.after(0,poll_host)
root.mainloop()
