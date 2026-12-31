# WuSing 酷狗音乐歌源

吾唱（WuSing）的酷狗音乐在线歌源，支持电视直装和「吾唱曲库」服务器聚合两种接入方式。

## 功能

- 搜索歌曲和 MV，浏览歌手目录、歌手作品和榜单。
- 支持游客模式和酷狗音乐 App 扫码登录。完整音频按当前会话的播放权限取址，MV 使用平台允许公开播放的档位。
- 在同一录音的音频和关联 MV 之间切换。点击切换后，当前媒体继续播放，目标准备成功后才切换。失败时保留当前播放，并提示原因。也可以用播放页的「歌源」手动选择其他版本。
- 歌词优先读取 KRC 逐字时间戳，电视按播放进度高亮。KRC 不可用时回退到 LRC。

## 接入方式

### 电视直装

1. 在支持歌源 SDK 13 的吾唱宿主上安装 [1.0.0 签名测试包](./dist/direct/1.0.0/wusing-kugou.ktvsp)，并在设置中启用「酷狗音乐」。插件 ID 为 `org.wusing.kugou`。
2. 如需用账号播放，打开「设置 → 歌源 → 酷狗音乐 → 酷狗音乐账号」，用酷狗音乐 App 扫码并在手机上确认。电视会自动检查结果，按返回可取消本次扫码。

直装插件由电视直接访问酷狗服务，账号会话由宿主加密保存。这种方式可以独立运行。旧版 SDK 12 宿主可使用 [SDK 12 兼容测试包](./dist/direct/sdk12/wusing-kugou.ktvsp)。

### 服务器聚合

建议使用 Node.js 24，与发布工作流一致。

```powershell
git clone https://github.com/SofaPlay/wusing-kugou.git
cd wusing-kugou
npm ci
npm start
```

适配器默认监听 `127.0.0.1:8782`，可通过 `GET /healthz` 检查。跨机器部署时，用 `HOST` 和 `PORT` 配置监听地址，并通过 HTTPS 提供会话接口。聚合端通过 `WUSING_KUGOU_URL` 或歌源管理页配置适配器地址。电视通过「吾唱曲库」访问该服务器。

## 开发与构建

| 路径 | 用途 |
| --- | --- |
| [`plugin/`](plugin/) | 电视直装插件的脚本和清单 |
| [`server/`](server/) | Node.js 适配器和酷狗上游接口 |
| [`test/`](test/) | 插件、适配协议和媒体候选测试 |
| [`tools/`](tools/) | 签包和联调脚本 |
| [`market.json`](market.json)、[`market/`](market/) | 市场元数据、图标和简介 |

```powershell
npm ci
npm test
npm run market:validate
npm run build:qa -- 'C:/path/to/publisher.pem'
```

本地构建沿用 `package.json` 里的版本，签包和 SHA-256 校验文件默认写入 `dist/direct/<版本>/`。同一插件 ID 的覆盖安装需要沿用原发布者签名。

### 适配协议

适配器通过 `POST /v1/call` 接收 `{method,input}`。首次调用 `session` 时传入 `{deviceId,accessPath}` 获取句柄。后续请求使用 `Authorization: Bearer <handle>`。扫码成功和退出登录后会签发新句柄，平台凭据留在适配器进程中。

| 用途 | 方法 |
| --- | --- |
| 会话和扫码 | `session`、`sessionStatus`、`loginChannels`、`loginStart`、`loginPoll`、`loginCancel`、`logout` |
| 曲库和榜单 | `search`、`versions`、`singers`、`singerSongs`、`charts`、`chartSongs` |
| 详情、歌词和播放 | `trackDetails`、`lyrics`、`prepare` |

适配器分别维护歌曲和 MV 的搜索分页，榜单分页固定榜期。播放准备会核对录音身份、音质档位和已知时长。游客注册未返回设备标识时，可回退到酷狗公开接口，经核验后交付同一录音的完整音频。

## 验收

启动适配器后，在另一个终端运行下列命令。可以用 `ADAPTER_BASE_URL` 指向其他适配器地址。

```powershell
npm run test:live:singers
$env:FFMPEG_BIN = 'C:/path/to/ffmpeg.exe'
npm run test:live -- --qr --public-audio
npm run test:live -- --account-audio
```

在最近一次电视模拟器验收中，《谁明浪子心》原版的游客切换失败后，当前 MV 继续播放。Live 版能在同一场现场录音和关联 MV 之间双向切换，并显示逐字歌词。适配器的游客回退路径已将 Live 音频完整解码至 294.093 秒。

王杰原版的 301 秒完整音频仍待账号实播验收。用能在酷狗 App 播放原版的账号扫码后，在电视打开原版 MV 并按「切到音频」。也可通过 `--account-audio` 验证适配器取址。设置 `FFMPEG_BIN` 后，脚本会解码并核对曲库时长。

历史榜单联调记录见 [TOP500 对照](./dist/chart-media-qa/chart-comparison.json)。

## 插件市场发布

市场资料放在 `market.json` 和 `market/`。GitHub Actions 使用变量 `WUSING_SERVER_URL` 和密钥 `WUSING_SERVER_TOKEN` 连接市场，使用 `PLUGIN_SIGNING_KEY` 自动签包。正式标签 `vX.Y.Z` 和公开测试标签 `vX.Y.Z-beta.N` 发布后，工作流会向市场上传已校验的 Release 签名附件。

要补发已有 Release，在 Actions 中选择 `publish` 并填写标签。仅更新市场资料时选择 `metadata`。若从本地目录发布，运行 `npm run market:publish -- --version X.Y.Z --dir <安装包目录>`。
