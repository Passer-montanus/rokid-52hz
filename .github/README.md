# 鲸遇 · 52Hz

鲸遇的眼镜端、Mac 对方窗口和本地服务共用这份开发源码。初始版本为 **v0.3.0（R3.24）**，对应真机调试版 1.0.9。后续开发从 `main` 开始，标签 `v0.3.0` 保留本次交付的起点。

## 在 Mac 上运行

安装 Node.js 22.12 或更新版本和 npm。在仓库根目录运行以下命令。

```sh
cd src
npm ci --ignore-scripts --no-audit --no-fund
npm start -- --fresh --open
```

也可以双击根目录的「打开鲸遇.command」。本机练习使用两个独立窗口，无需连接眼镜或配置云端密钥。使用方向键滑动、Return 轻点、退格键双击返回。按 Control + C 停止服务。

## 测试与构建

在 `src/` 中运行以下命令。浏览器测试依赖 Chrome 或 Chromium。将 `INK_WEB_DIST` 指向本机的 Ink Web 运行时目录，可运行镜片集成测试。缺少运行时会跳过相应用例。

```sh
npm run test:v03
npm run pack
npm run archive
```

回到仓库根目录，运行 `node tools/build-playback.mjs` 生成离线镜片回放。原版源码包和回放的校验值保存在 [交付清单](../交付/SHA256SUMS)，镜片文件的校验值见 [R3.24 构建记录](../handoff/R3.24/镜片构建.sha256)。

## 真机与本地数据

[运行说明](../src/README.md) 和 [鲸遇使用说明](../src/鲸遇使用说明.md) 记录了手势、双端流程、服务配置和打包方式。真机需要本机授权与网络配置。已有调试包的 Mac 可以使用根目录的「连接真机.command」和「停止真机服务.command」。换机后请重新配置服务和打包。

密钥、眼镜授权、个人档案、语音模型、原始媒体和 AIX 包保存在本机。请勿提交 `src/.private/`、注入授权的配置或真机包。配置字段见 [services.example](../src/services.example)。
