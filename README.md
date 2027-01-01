# 开源视频嗅探下载器 v1.3

对标 CocoCut 的核心链路，全部用开源件自建：**多层嗅探 → 解析清单 → 拉分片（含 AES-128 解密）→ 拼接 → 交给浏览器下载**。

## 安装

1. `chrome://extensions`（或 `edge://extensions`）开启「开发者模式」
2. 「加载解压缩的扩展」，选这个文件夹
3. 打开带视频的页面播放一下，点扩展图标
4. 列表为空时先**刷新一次** —— 页面层脚本要在 `document_start` 接管才有效

## 嗅探逻辑：五条通路

只要有一条命中就登记，互不依赖：

| # | 层 | 触发 | 能抓到什么 | 位置 |
|---|---|---|---|---|
| 1 | 后缀 | `onBeforeRequest` 匹配 `.m3u8` / `.mpd` | 常规形态 | `background.js` |
| 2 | MIME | `onHeadersReceived` 读 `Content-Type: application/vnd.apple.mpegurl` | 无后缀但 MIME 老实的地址 | `background.js` |
| 3 | 字节 | **后台自己拉前 2 KB 看内容**（`Range: bytes=0-1023`），不信 MIME，只认 `#EXTM3U` / `<MPD` | **MIME 伪装的清单**，如 `text/plain`、`application/octet-stream` | `background.js` `probePlaylist()` |
| 4 | 页面 | `world:"MAIN"` 的 `inject.js` 包住 `fetch` / `XMLHttpRequest` / **`HTMLMediaElement.src` setter** / `setAttribute` | 播放器 JS 里拼出来的签名地址、`<video src>` 直设的地址、响应体确认是清单的 | `inject.js` |
| 5 | 直链 | `type: "media"` 的请求 + 媒体扩展名或 `video/*` / `audio/*` | **单文件 MP4/WebM/MP3 直链**（常以 `application/octet-stream` 返回），不经清单，直接流式下载 | `background.js` `classifyFile()` |

第 3 条是这次的关键：**很多站点的 m3u8 用 `text/plain` 返回且地址无后缀**，前两条都会漏。后台具备 `<all_urls>` 主机权限，读前 2 KB 不涉及 CORS，成本极低。仅对「媒体类请求 + MIME 可疑」且每标签最多 12 次探测，不会打爆流量。

第 4 条补的是另一类漏检：播放器不用 `fetch`，而是直接 `video.src = '...'`，或先请求一个 JSON 接口拿线路地址。`src` setter 被劫持后，任何赋值都会上报。


## 直链下载的三段式回退（v0.5）

直链媒体不走 offscreen，直接交给浏览器下载。但很多站点有防盗链，`chrome.downloads` 的请求特征和 `<video>` 不一样，容易被拦（表现为下载得到一个 HTML 页、文件名变成 `.htm`、提示无权限）。所以下载前先探测：

1. **裸请求**（`Range: bytes=0-1023`，只看响应头）→ 通过就直接下
2. 被拦 → 装 DNR 规则只补 `referer`，再探测
3. 还拦 → 换成 `referer` + 媒体栈真实的 `Accept`，再探测
4. 仍拦 → 放弃并回报 `HTTP 状态 / Content-Type / Content-Disposition`，不去硬撞

注意：**不设置 `Origin`**。媒体请求本来就不带它，凭空加一个反而可能触发 WAF 判定为异常。

探测只读 1 KB 就中断，不会把整个视频拖下来。

## Cloudflare 拦截与「页面身份下载」（v0.6）

实测 ddys.app 这类站点时，三段式回退全部 403，且响应体恒为 5656 字节。读正文才发现不是防盗链：

```
HTTP/2 403   server: cloudflare
"Attention Required! | Cloudflare ... Sorry, you have been blocked"
```

**这是 Cloudflare 的机器人防护在拦扩展发起的请求**，跟 referer / Accept / Range 一点关系都没有，所以补头永远无效。它看的是 TLS 指纹、`cf_clearance`、`Sec-Fetch-*` 和请求发起方是不是页面上下文。

v0.6 的处理方式：

1. 探测失败时读前 1 KB 正文，命中 `cloudflare` / `Attention Required` / `Just a moment` 就标记为 `cloudflare`，提示改成"被机器人防护拦截"而不是笼统的"服务器拒绝"
2. popup 直接弹出两个兜底按钮，**请求改由页面自己发出**（内容脚本 `bridge.js` 在页面里点一个 `<a download>` 或 `window.open`）—— 页面上下文天然带 `cf_clearance`，Cloudflare 认它
3. 「用页面身份下载」拿到的是普通下载或播放页；拿到播放页时，用播放器右下角 ⋮ → 下载即可

代价也写清楚：页面身份下载走浏览器默认下载目录，没有断点续传控制，也拿不到进度回调。这是绕过应用层防护的必要妥协，不是偷懒。

## v1.2：402 与"切走就没了"

**1. HTTP 402 不是网络问题。** 402 是「Payment Required」，这类聚合站（`svip.tyghyj.com` 那类）给免费线路设了额度：前几分钟免费用，超过就返回 402。特征是——进度能走到 10% 左右才断，而且同一个 URL 重试还是 402。

处理方式：

- 分片抓取遇到 402 立即停止重试（重试没意义，只会白等），错误信息带上「第 N/M 片」和原因
- 面板会提示：换一条线路、重新播放再抓一次新地址，或改用 yt-dlp 桥（自己发请求 + 带 cookie，不消耗浏览器侧额度）

**2. 切走面板进度就没了。** 因为 popup 一关，界面状态就销毁了；但下载其实没停（跑在 offscreen 文档里）。v1.2 把进度写进 `chrome.storage.session`：

- 每次进度/完成/失败都按 `job:<tabId>` 落一份
- 面板重新打开时读回来，显示「上次的下载进行到这里：第 12/140 片（8%）—— 切走面板不会中断」
- 状态超过 15 分钟自动清掉，避免显示假进度

所以现在切走再回来，进度条和文字都还在；只有浏览器完全重启，offscreen 被销毁，才会真的中断。

## v1.1：先探 1 字节，再决定走哪条路

v1.0 是"失败 5 次才切页面代下"，空转几秒、还会留下几个被取消的 `.htm`。v1.1 把判断提前：

1. 点下载 → 内容脚本发一个 `Range: bytes=0-0` 的请求，**只取 1 字节**
2. 返回 `video/*` 且带 CORS 放行 → 说明"页面身份能拿"，**直接页面代下**，不碰 `chrome.downloads`
3. 拿不到（CORS 不放行 / 403）→ 才走原来的五种特征重试
4. 探测顺带带回 `Content-Range` 总长，超过 600 MB 就不走内存拼装（Blob 在页面内存里，太大不合适）

一次探测的成本是 1 字节，换来的是不写入任何脏文件、也不让用户等。

## v1.0：真相是 Referer，出路是"页面代下"

拿微博那条完整地址（带 `ssig` / `Expires`）在 curl 上做矩阵测试，结论很干净：

| 请求头组合 | 结果 |
| --- | --- |
| 裸请求 | 403 text/html |
| 只有 `Range` | 403 |
| 只有 `Sec-Fetch-Dest/Mode/Site` | 403 |
| **只有 `Referer: https://weibo.com/`** | **200 video/mp4（6.9 MB）** |
| `Referer` + `Range` | 206 |
| `Referer` + `Origin` | 206，且 `Access-Control-Allow-Origin: https://weibo.com` |

也就是说：**它只认 Referer，跟 Sec-Fetch 无关**；而且 CORS 明确放行本站。

那为什么扩展里带 referer 还是 403？因为 **`chrome.downloads` 发起的请求不归 DNR 管**——我们写的 `modifyHeaders` 规则对它不生效，Referer 从来没真正加上去。这是 MV3 的边界，不是配置问题。

v1.0 的解法：**让页面自己去 fetch**。

- 内容脚本 `fetch(url, {credentials:'include'})` → 浏览器自动带 Referer（`strict-origin-when-cross-origin`），CORS 按站点放行
- 拿到 `Blob` 后在页面内建 `blob:` 地址、点 `<a download>` 落地，文件名用页面标题
- 直链五种特征全失败时**自动**切到这条路，不用手动点

这条路成立的前提是 CDN 对本站放行 CORS（微博符合）。不放行的站点，扩展会退回"复测 → 告诉你是地址失效还是站点不允许下载"。

## v0.9：先分清"地址失效"还是"请求特征不符"

微博那个链接试完 5 种请求特征（含重放播放器原始头）全是 `SERVER_FORBIDDEN`，连页面里 `<a download>` 都被拒。这时候继续加请求头就是瞎猜了，两种情况必须分开：

1. **地址本身失效了**（有时效 token / 绑定登录态）→ 怎么改头都没用
2. **地址有效，但 CDN 只认 `<video>` 发出的请求**（`Sec-Fetch-Dest: video`）→ 这个头浏览器不允许 DNR 修改，任何"下载"都不会成功

v0.9 在每个结果后面加了「复测」按钮：让页面自己创建 `<video>` 元素去拉这个地址，8 秒内拿到 `loadedmetadata` 就说明地址有效。

- 复测**通过** → 地址没问题，是请求特征问题，继续想办法（当前最优是页面内播放 + 播放器自带下载）
- 复测**失败** → 地址已过期或需要登录态，重新播放一次拿新地址再下

这一步能把"扩展写错了"和"这地址下不了"彻底分开，避免继续在错误方向上改代码。

## v0.8：重放真实请求头 + 分段抓取

微博这类 CDN 的 403 说明"猜头"这条路走不通——试了 4 种组合全是 `SERVER_FORBIDDEN`。v0.8 换两个思路：

**一、不再猜，直接录。** 用 `webRequest.onBeforeSendHeaders` 监听 `type === 'media'` 的请求，把播放器真正发出去的头（`Referer`、`Accept`、`Accept-Language`、`Sec-Fetch-*`）按 `origin + pathname` 存进 `storage.session`。下载时用 DNR 原样重放——这就是"服务器认可的那份请求"。`Sec-Fetch-*` 属于受限头，规则被拒时自动降级为只重放 `referer/accept/accept-language`。

**二、整文件下载被拒，就切块下。** 关键线索：探测请求带 `Range` 能过，下载请求不带 `Range` 就 403（有些 CDN 专门拦整文件下载）。所以全部直链尝试失败后，自动切到**分段抓取**：

- 4 MB 一块，`Range: bytes=X-Y` 顺序拉，`Content-Range` 拿总长度
- 首包不是 `video/*`/`audio/*` 直接报错，绝不把 HTML 当视频存
- 拼成 Blob 交给 background 落地，上限 2 GB，进度按 MB 显示
- 4000 块硬上限，防止死循环

代价：分段抓取走 OPFS 流式写盘（v1.3 起），2 GB 以内可用，内存占用与分片大小相关而非文件总大小。

## 防盗链：下载后校验 + 换策略重试（v0.7）

微博这类 CDN 的表现很典型：`<video>` 请求 200，探测请求也 200，但真正下载时变成 403，文件名被改成 `.htm`，浏览器报"没有权限"。原因是**下载请求不是媒体请求**——没有 Referer、没有 `Sec-Fetch-Dest: video`，Tengine 一类的防盗链直接拒。

v0.7 不再"探测一次就信"：

1. 下载落地后 1.6 秒内用 `downloads.search` 回看结果：文件名变成 `.htm/.html`、`state = interrupted`、或完整下载但小于 4 KB → 判定为**拿到了错误页**
2. 判失败就 `cancel + removeFile + erase` 清掉脏文件，换下一套请求特征重试
3. 重试阶梯：`Referer（origin 形式）` → `Referer + 媒体 Accept` → `完整页面 Referer + Accept` → `裸请求`
4. 每次都重装 DNR 规则，失败即撤，不留残留

顺带一个细节：跨站请求浏览器实际只发 **origin 形式**的 Referer（`https://weibo.com/` 而不是整条 URL），所以默认照抄浏览器行为，而不是硬塞完整地址——后者反而容易被判异常。

因为要在请求发出后做校验，v0.7 的直链下载**不再弹保存对话框**，文件直接进浏览器默认下载目录（可在设置里改）。

## 文件名：用页面标题，不猜 URL（v0.6.2）

之前直链取 URL 尾段、HLS 拼 `-merged`，遇到 CDN 用 UUID 命名的站点就会得到一串乱码，甚至丢后缀。v0.6.2 统一走 `buildFilename()`：

1. **主语用 `tab.title`**，并剥掉尾部站点名（`…… – 臻享视听` → `……`）
2. 标题里有 `\ / : * ? " < > |` 和控制字符 → 换成空格（Windows 硬限制），首尾的点与空格去掉，截断 80 字符
3. **后缀按可信度取**：URL 里的媒体后缀 > `Content-Type` 映射 > 类型兜底（`.mp4` / `.ts`）
4. `.m3u8` / `.mpd` 这类清单后缀**不会**被当成文件名后缀
5. 重名自动 `uniquify`，不会覆盖已有文件

三条下载路径（直链 / HLS 拼接 / 页面身份）共用同一套命名，所以不会出现某条路径还留着 UUID 文件名的情况。

## v0.6.1 修的一个坑：offscreen 里没有 `chrome.downloads`

拼完 Blob 在 offscreen 文档里调 `chrome.downloads.download` 会直接报 `Cannot read properties of undefined (reading 'download')` —— offscreen 文档只开放了极少数 API，`downloads` 不在其中。

正确分工：**Blob/File 在 offscreen 里生成**（只有它支持 `URL.createObjectURL` 与 OPFS），**下载交给 background**（它有 `downloads` 权限）。offscreen 把 `blob:` 地址 `sendMessage` 给 background，background 调 `chrome.downloads.download` 落地；`downloads.onChanged` 确认落地后立刻通知 offscreen revoke 并删除 OPFS 临时文件，另有 60 秒兜底。

顺带把 `saveAs: true` 加了降级：Service Worker 里带保存对话框偶尔会被拒，失败就退回默认下载目录。

## 诊断面板

popup 右上角「诊断」，列出当前标签最近的媒体类请求：

```
xhr            text/plain        cdn.example.com/play?id=88&sign=…
media          application/octet-stream   cdn.example.com/v/9f3a
```

- `Content-Type` 标橙 = 可疑，正是第 3 条要处理的情形
- 如果这里**一条 m3u8 都没有，只有 `.m4s` / `.mp4` 分片**，说明该站走 MSE（`blob:`），popup 会直接给提示 —— 那不是嗅探失败，是它压根没有清单可下载

## 去重与签名

同一路流每次请求带不同 `token`，按 `type + origin + pathname` 归并，只更新 `url` 与时间戳 —— 不刷屏，同时始终保留最新可用地址。单标签上限 40 条，30 分钟自动过期。

## 三个设计决定（踩坑换来的）

1. **为什么用 offscreen**：MV3 的 Service Worker 里没有 `URL.createObjectURL`，Blob 拼完没地方落地，必须进 `OFFSCREEN_DOCUMENT`（`reasons: ['BLOBS']`）。
2. **为什么用 DNR 改 referer**：`Referer` 是浏览器禁止脚本设置的请求头，写进 `fetch` headers 会被剥掉。只能靠 `declarativeNetRequest.updateSessionRules` 按目标域名临时加，完成即删。
3. **为什么自己拼 IV**：`EXT-X-KEY` 未给 `IV` 时，规范要求用分片序号的 16 字节大端表示，写错就花屏或 `OperationError`。

## v1.3：HLS 正确性、DASH、流式落盘与体验补齐

**1. HLS 解析补全（修复静默产出坏文件的问题）** —— 解析逻辑抽到 `m3u8.js`：

- `#EXT-X-MAP` 初始化段：fMP4/CMAF 分片前先写入 `init.mp4`，输出 `.mp4`
- 分片级 `#EXT-X-KEY` 快照：中途换 KEY 或 `METHOD=NONE` 不会解错；`SAMPLE-AES` / 非 `identity` KEYFORMAT 直接报「不支持」，不再静默产出乱码
- `#EXT-X-BYTERANGE`：单文件分片按 `Range` 拉取，缺省 offset 自动续接
- 主清单 `AUDIO` 组：视频与默认音轨分别装配、分别保存（暂不封装合轨）
- 无 `#EXT-X-ENDLIST` 判定为直播：按当前分片抓快照并在完成提示中注明
- `CryptoKey` 缓存，避免每片重复 `importKey`

**2. 清晰度选择**：popup 点 HLS 下载时先调 `getVariants`，多码率主清单弹出「分辨率 · 带宽」按钮让用户选；选定后把该 variant 与默认音轨的地址交给 offscreen（`variantUrl` / `audioUrl`）。

**3. DASH 下载** —— `dash.js` 为无依赖的轻量 MPD 解析（`SegmentTemplate` `$Number$`/`$Time$`/`$RepresentationID$`、`SegmentTimeline`、`SegmentList`、单文件 BaseURL），选最高带宽视频轨与音频轨，复用同一套装配管线，分别输出 `.mp4` 与 `.m4a`。`type="dynamic"` 直播 MPD 明确拒绝。

**4. OPFS 流式落盘** —— offscreen 用 `navigator.storage.getDirectory()` 把分片按序写入临时文件，完成后以 `File` 作 Blob 片段交给 `downloads`；下载落地（`downloads.onChanged`）后通知 offscreen revoke 并删除 OPFS 临时文件。内存中最多驻留乱序完成的少量分片，不再整文件堆在内存。

**5. 体验与工程** ——
- 完成/失败发系统通知（`notifications` 权限 + `icons/icon128.png`）
- 诊断面板新增「导出诊断」：一键把流列表与最近媒体请求复制为 JSON
- 主世界 hook 用 `WeakMap` + 覆写 `Function.prototype.toString` 遮蔽包装函数特征（只能抬高检测成本）
- 补齐 `icons/`（16/32/48/128）、`LICENSE`、`CHANGELOG.md` 与 CI

## 能力边界

**能做**：五路嗅探；HLS 主清单多码率可选（含最高码率默认）、`EXT-X-MAP` fMP4、`EXT-X-BYTERANGE`、分片级 AES-128、独立音轨分别保存、直播快照；DASH（静态 VOD，SegmentTemplate/SegmentTimeline/SegmentList）；并发 4 路拉片、失败重试 3 次；OPFS 流式写盘；直链防盗链多段回退与页面身份下载。

**不能做**：

1. **音视频不封装合轨** —— 视频轨与音频轨分别保存为两个文件；需要单文件时请用 `mediabunny`（WebCodecs）或 ffmpeg 再封装
2. **TS → MP4 重封装未集成** —— TS 结果仍以 `.ts` 保存，部分播放器/平台不认
3. **DASH 动态直播（`type="dynamic"`）与 MSE 分片流** —— 前者直接拒绝，后者没有清单需抓分片重建
4. **DRM（Widevine / PlayReady / SAMPLE-AES）** —— 不是参数问题，不碰
5. **页面内 `<video>` 只认播放器请求特征（Sec-Fetch-Dest）** —— 浏览器不允许改，仍绕不过

## 合规

只用于你有权下载的内容：自己的素材、公开授权资源、CC 协议作品。绕开付费墙、DRM、会员或密码访问限制不在设计目标内。

## 路线图

`mediabunny 合轨 / TS→MP4 重封装` → `MSE 分片重建` → `optional_host_permissions 按站点授权`