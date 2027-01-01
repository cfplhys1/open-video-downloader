# Changelog

## v1.3.0 — 2027-01-02

### 修复 / 正确性

- HLS 解析拆分为 `m3u8.js`，补全：
  - `#EXT-X-MAP` 初始化段（fMP4 / CMAF 拼接，输出 `.mp4`）
  - 分片级 `#EXT-X-KEY` 快照（中途换 KEY / `METHOD=NONE` 不再解错）
  - `SAMPLE-AES` / 非 `identity` KEYFORMAT 明确报错，不再静默产出坏文件
  - `#EXT-X-BYTERANGE` 字节范围拉取（缺省 offset 自动续接）
  - 主清单 `AUDIO` 组：独立音轨与视频分别装配并保存
  - 无 `#EXT-X-ENDLIST` 判定直播，按当前分片抓快照并提示
- `CryptoKey` 缓存，避免每个分片重复 `importKey`
- 对齐 README 能力声明与实现（此前声称支持 fMP4 拼接但缺少 EXT-X-MAP 处理）

### 新增

- DASH 下载（`dash.js`，无外部依赖）：`SegmentTemplate`（`$Number$` / `$Time$` / `$RepresentationID$`）、`SegmentTimeline`、`SegmentList`、单文件 BaseURL；`type="dynamic"` 直播 MPD 明确拒绝
- 清晰度选择：多码率主清单在 popup 展示「分辨率 · 带宽」按钮，`getVariants` 返回默认音轨
- OPFS 流式落盘：分片按序写入临时文件，下载落地后自动删除；内存只保留乱序完成的少量分片
- 完成 / 失败系统通知（`notifications` 权限）
- 诊断面板「导出诊断」：复制流列表 + 最近媒体请求 JSON
- 主世界 hook `toString` 遮蔽（`WeakMap` + 覆写 `Function.prototype.toString`）
- 扩展图标（16/32/48/128）、`LICENSE`（MIT）、`CHANGELOG.md`

### 工程

- 新增 `m3u8.js`、`dash.js` 与 `tests/fixtures/` 样本（主清单、fMP4、换 KEY、BYTERANGE、直播、SAMPLE-AES、MPD×3）
- 测试从 15 项扩充到 26 项，覆盖解析、装配、解密、BYTERANGE、音轨、DASH、OPFS、通知、反检测
- `background.js` 通过 `importScripts('m3u8.js')` 复用解析，`getVariants` 复用主清单解析
- CI 工作流（语法检查 + 测试 + 打包 zip）

### 已知限制

- 音视频轨分别保存，不封装合轨；TS → MP4 重封装未集成
- DASH 动态直播、MSE 分片、DRM 不支持
- `<all_urls>` + `webRequest` 权限范围未收窄（评估 `optional_host_permissions` 中）

## v1.2.0

- 五路嗅探（后缀 / MIME / 字节探测 / 主世界 hook / 直链）
- HLS 拉片（最高码率、AES-128、TS/fMP4 顺序拼接）与直链防盗链多段回退
- 页面身份下载兜底（Cloudflare / 防盗链）
- DNR 请求头重放、ruleSeq 持久化、402 额度识别、HLS 并发取消、Blob 落地释放
- 主世界 nonce 握手 + 上报限流、探测 60 秒滑动时间窗、`setDebug` 调试开关
- 消息分发表、`deliverBlob` 公共收尾、诊断面板转义

## v0.x – v1.1

见 `README.md` 各版本小节（三段式回退、Cloudflare、复测、请求头录制、分段抓取、402、进度恢复等）。
