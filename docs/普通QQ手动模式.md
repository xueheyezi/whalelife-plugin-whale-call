# 用 WhaleLife 打开普通 QQ 通话小窗

适用于 Windows 电脑已经能用[本机测试工具](../鲸语通话测试.cmd)手动接听、收听和回播的情况。使用与 WhaleLife 同一台电脑、同一个已登录的 Windows 桌面。设置页可以请求打开或关闭小窗，不会操作 QQ 登录或代为接听、拨号、挂断。

## 首次准备

1. 保留已核验的本地工具目录。目录内需有 `.artifacts/field/venv` 和 `.artifacts/field/KoishiRTC-source`。前者提供 Python、Tk 和音频支持，后者提供固定版本的媒体服务。运行还需要 Node.js、Git、PowerShell 7、AudioDeviceCmdlets 和 A/B 两组 48 kHz 线路。插件包不含这些运行环境。
2. 将构建产物 `dist/whale-call` 作为 WhaleLife 插件安装，保留已有的私有 `data`。升级时不要用其他机器的配置覆盖它。
3. 在已安装插件的 `data/manual.json` 填入本机参数。已有独立控制桥配置时，先将 `data/call.json` 的 `enabled` 设为 `false`。两种模式都开启会锁定入口。

```json
{
  "enabled": false,
  "toolsRoot": "E:/example/whalelife-plugin-whale-call",
  "personaId": "your-persona-id",
  "preset": {
    "name": "示例人格",
    "style": "语气轻松，每次先回答一两句，给对方留出说话时间。",
    "delivery": {
      "tone": "vivi",
      "speed": -4,
      "loudness": 0,
      "normalize": true,
      "interruption": "balanced"
    }
  }
}
```

`toolsRoot` 要指向自己控制的可信项目目录。启动器会从中运行 Python 和媒体服务。使用本机盘符绝对路径，JSON 中可以用正斜杠。网页不能指定程序路径。不要在配置中加入 API Key、账号、聊天文本或共同背景。

请按宿主列出的人格填写 `personaId` 和对应的显示名 `preset.name`。显示名需要完全相同。手动通话用单独准备的 `style` 保持语气。核对好配置再改为 `"enabled": true`，重新加载插件。

## 每次通话

1. 电脑打开普通 QQ，记下原音频设备，先将实体麦克风硬件静音。在 WhaleLife 打开鲸语设置页。建议先用本机演练确认线路，演练只依据音量切换固定台词。
2. 约好的好友呼入后，在电脑手动接听。核实双方身份和测试意愿，QQ 扬声器选 **CABLE-A Input**，麦克风选 **CABLE-B Output** 并开启。只测试这通电话，期间不要切换账号或好友。
3. 开展云端测试时，只在电脑小窗输入豆包语音 API Key，并按提示确认本次音频上传及可能的费用。先看[豆包使用与计费提示](豆包实时语音开通.md)。打开网页或小窗本身不会连接模型。
4. 看到「正在听」再说话。看到「现在插话」并且手机听见回复后可主动换话题。平衡模式先压低旧回复音量，识别出明确插话后再停播。留意旧句何时变轻、有没有重新变响和新回答是否切题。可用[分段计时](豆包实时语音开通.md#看懂通话结果)对照听感。回执只说明电脑上的播放情况。
5. 先停止测试，再挂断 QQ 并恢复原来的设备。对方提前挂断时立即停止。**关闭浏览器标签页不会关闭电脑小窗**。需要停止时，请使用小窗或插件中的停止操作。

## 能核实的范围

Windows 线路检查可以识别音频端点、会话变化和异常占用，不能核实 QQ 对端身份。手动模式不读取历史聊天、通话记忆或完整人格卡，不写入对话记录。实时通话只向语音服务发送通用指令、精简人格、声音参数和本次 A 线声音。

如需暂停手动模式，先结束测试，将 `manual.json` 的 `enabled` 改回 `false` 并重新加载插件。无须退出日常 QQ。
