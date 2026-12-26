# 鲸语 · WhaleCall

WhaleLife 独立社区插件。目标是让已授权的好友通过真实 QQ 私聊语音电话与指定人格对话。

**v0.0.1 仅支持环境诊断。** 可核对 Windows QQ 组件、识别虚拟音频线路，开发工具可以单独查询本机控制桥。当前没有通话、录音、模型或记忆读写功能。

## 从源码验证

使用 Windows x64 和 Node.js 24 或更新版本。在本项目根目录执行以下命令。

```powershell
npm ci --ignore-scripts
npm run check
npm test
npm run build
npm run doctor
```

- 构建产物在 `dist/whale-call`。构建只复制明列文件，不打包第三方客户端、测试或本机配置。无需安装至正式环境即可验证。
- 诊断检查已打开 QQ 所在目录下的版本及 AVSDK 文件 SHA-256，枚举可用的 VB-CABLE、CABLE-A 至 D、Hi-Fi Cable 默认名称端点。只匹配同一线路的 Input 和 Output 两端。重命名、未识别设备或多个安装版本需人工核对。不会打开音频流。
- 诊断退出码 0 表示静态条件匹配，2 表示存在待核对项，1 表示执行失败。通过检查仍需验证接通、双向音频和挂断。
- 临时宿主中也可通过插件设置页手动触发相同检查。启动插件不会自动检测设备或访问控制桥。

## 隔离宿主验证

将 `WHALELIFE_ROOT` 设为已装好依赖的 WhaleLife 源码根目录，再执行 `npm run test:host`。测试从宿主导出入口核对插件类型，在本项目 `.artifacts/tests` 的临时目录中加载构建产物。使用真实插件子进程和本机临时 HTTP 服务验证页面、诊断及停用。测试不读取正式账号配置，不启动正式宿主。

## 可选的桥接核对

仅在已部署可信的本机 KoishiRTC QQ 控制桥且确认其占用 127.0.0.1 的 6110 端口时运行。设置进程环境变量 `WHALECALL_BRIDGE_TOKEN_FILE` 指向受保护的本机令牌文件，`WHALECALL_SELF_ID` 填预期登录的机器人账号。不要把令牌原文写入命令行或仓库。

```powershell
npm run check:bridge
```

检查仅发出 GET /v1/status 和 GET /v1/capabilities。两次响应必须对应同一账号和同一次启动。只显示桥报告的私聊接听、拒接、挂断、拨号能力，不输出账号及原始响应。退出码 2 表示至少一项未声明支持。此工具独立于插件包，现阶段仅通过模拟控制桥验证。

## 开发记录

见 [阶段进度](PROGRESS.md)、[许可](LICENSE)、[附加条款](LICENSE-ADDITIONAL)、[署名](NOTICE.md) 和 [第三方来源](THIRD_PARTY_NOTICES.md)。
