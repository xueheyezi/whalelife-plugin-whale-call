# 来源与依赖

- [WhaleLife](https://github.com/iinukami/whalelife) 的插件公开契约及随附 LICENSE、LICENSE-ADDITIONAL，见 NOTICE.md。
- [KoishiRTC](https://github.com/Touch-Night/KoishiRTC)（GPL-3.0-only）的 Windows 版本、组件校验值和通话控制 HTTP 接口和媒体 WebSocket 协议用于兼容性对照。离线兼容性测试可单独加载其 HTTP 或媒体模块，仓库及运行包未包含其程序代码、QQ、NapCat、AVSDK 或虚拟声卡驱动。
- 开发和测试使用 TypeScript（Apache-2.0）、@types/node、@types/ws 和 undici-types（MIT）。插件运行包不含这些开发依赖。
- 运行包包含 [ws 8.23.4](https://github.com/websockets/ws)（MIT），附带原许可文件 node_modules/ws/LICENSE。
- 云端对话按[火山引擎豆包全双工实时语音协议](https://docs.volcengine.com/docs/doubao-voice/end-to-end-real-time-voice-full-duplex-version?lang=zh)实现。运行包不包含官方示例、模型权重或密钥。
- 运行包包含 [@ennuicastr/webrtcaec3.js 0.3.0](https://github.com/ennuicastr/webrtcaec3.js)（BSD-3-Clause），WebRTC、Abseil 等组件的声明随包保留在 node_modules/@ennuicastr/webrtcaec3.js/license.js，另附 APACHE-2.0.txt。
