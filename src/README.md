# 鲸遇 · 52Hz

让小鲸替你先唱一声。戴上眼镜，向海而歌，寻找同频。

**v0.3.0** 包含佩戴者镜片、Mac 对方镜片、相遇服务和两套独立的穿戴设备读数。两副镜片共用小鲸、手势和动画。对方窗口由另一位操作者控制。演示规则和口头说明由演示者掌握，镜片中不展示数据来源。

## 在 Mac 上打开

需要 Node.js 22.12 或更新版本和 npm。解压后双击 [打开鲸遇.command](打开鲸遇.command)。首次启动按锁文件安装依赖。也可以从这个目录运行以下命令。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm start -- --open
```

- 只打开「我的眼镜」，轻点寻找会走眼前取景。要看双人相遇，点击「打开对方眼镜」，让对方自行完成偏好选择。两个窗口并排放，均保持可见。若浏览器拦截新窗口，按终端里的对方地址另开一个窗口。
- `npm start` 只打印本次地址。`npm start -- --fresh --open` 临时从头开始，结束后清掉这一轮临时资料，不改常用档案。常用偏好保存在本版的 `.private/v03/local`。
- 方向键模拟镜腿滑动，Return 轻点，退格键双击返回。选「仅看镜片」后可单独录制任一端，Esc 还原。结束时在终端按 Control + C。

[使用说明](鲸遇使用说明.md) 包含逐页演示、手势、拍摄建议、异常恢复和设备运行方式。所有可编辑台词、调频和窗口开关都在镜片外。

## 运行边界

| 环境 | 可操作范围 |
| --- | --- |
| Mac 双窗口 | 真实本地接口和独立授权，使用合成取景几何与可编辑字幕。问答不请求云端。可选问题或写文字，确认后可收信、回复、婉拒或分别申请加入。不会开真实麦克风，不会把加入许可当作语聊接通。 |
| 眼镜和 Mac | 同一套镜片代码，来自眼镜的取景进入本地 Vision 处理。双人通信与真实语音需要显式配置服务。设备端使用单独档案、端口和密钥。 |

频率是产品定义的互动数值。设备读数和配对用于演示，不能据此判断健康状况或推断另一方意愿。原项目保留的 [PMData 日汇总](samples/pmdata-public.json) 含原作者、授权与加工说明。v0.3 的实时流和 30 日范围由 [穿戴模块](server/whale-stage-wearable.mjs) 生成。

## 构建与复验

```sh
npm run test:v03
npm run pack
npm run archive
```

- 验证会用新建目录、临时令牌和环回端口。浏览器验证依赖 Chrome 或 Chromium，可指定 `PUPPETEER_EXECUTABLE_PATH`。设置 `INK_WEB_DIST` 指向公开的 Ink Web 运行时目录后，`npm run test:ink` 能核对 AIX 两种屏高。没有相应运行时的用例会显示为跳过。Ink Web 不能替代实体眼镜。
- `pack` 只生成供本机使用的 AIX 并检查文件、权限、应用标识、授权范围和 SHA-256。它不会安装、发布或连接眼镜。**AIX 含本机专属授权，不能作为公开附件。**
- `archive` 需要 Python 3，按入口依赖收集源码、说明和专项测试，写入 `鲸遇-v0.3.0-源码.zip`。解压后在包内运行 `shasum -a 256 -c SHA256SUMS` 可逐文件核对。包内没有私有档案、媒体素材、已注入授权、依赖目录或开发窗口链接。

## 主要入口

| 模块 | 文件 |
| --- | --- |
| 启动与停止 | [stage-v03.mjs](scripts/stage-v03.mjs) |
| 眼镜与 Mac 共享手势 | [lens.js](agent/pages/meet/lens.js) |
| 两种屏高的绘制 | [hud.js](agent/pages/meet/hud.js) 与 [paint.js](agent/pages/meet/paint.js) |
| 受信服务 | [jingyu-main.mjs](server/jingyu-main.mjs) |
| 对方窗口 | [stage-peer.mjs](mac/stage-peer.mjs) 与 [stage-session.mjs](mac/web/stage-session.mjs) |
| 跨端操作检查 | [双窗口](tests/v03-windows.test.mjs)、[接口](tests/v03-bridge.test.mjs)、[Ink](tests/v03-ink.test.mjs) |
