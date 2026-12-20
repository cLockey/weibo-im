<h1 align="center"><img src="src-tauri/icons/128x128.png" width="56" alt=""> Weibo IM</h1>

<p align="center">在 macOS 和 Windows 上收发微博私信、跟进群聊，也可以让自己的 Agent 帮你读聊天记录。</p>
<p align="center"><a href="https://github.com/someblue/weibo-im/releases">下载安装包</a> · <a href="#常见问题">常见问题</a> · <a href="CHANGELOG.md">更新日志</a></p>

![微博私信桌面窗口，左侧为会话列表，右侧为虚构的河湾读书会群聊](docs/images/weibo-im-macos.jpg)

## 下载安装

在[最新版下载页](https://github.com/someblue/weibo-im/releases/latest)的「下载安装包」表格中，点击与你的电脑芯片对应的链接。

[Windows 启动失败？](docs/windows-startup-feedback.md)

| 你的电脑 | 下载文件 | 如何安装 |
| --- | --- | --- |
| Mac · Apple 芯片（M 系列） | `Weibo-IM-macOS-arm64.dmg` | 打开 DMG，把 Weibo IM 拖入「应用程序」 |
| Mac · Intel | `Weibo-IM-macOS-x86_64.dmg` | 同上，两种 Mac 均需 macOS 14 或更高版本 |
| Windows · Intel 或 AMD 64 位处理器 | `Weibo-IM-Windows-x64.exe` | 双击安装，按向导完成 |
| Windows · ARM 处理器（如骁龙） | `Weibo-IM-Windows-arm64.exe` | 同上 |

第一次启动后，点击「登录微博」，在微博登录窗口扫码或登录。Weibo IM 是第三方客户端，微博登录状态过期时需要重新登录。

## 用它做什么

### 接着上次读到的地方聊

从未读分界继续看，拖入图片或文件即可发送。把指针移到消息上可以引用回复，点击引用会跳回并高亮原消息。即使两条消息文字相同也能准确定位。群聊还支持点赞、取消点赞和查看点赞数。

### 只收关心的群提醒

群里太热闹时，可以静音普通消息，只让指定成员、关键词或 @我的消息触发桌面提醒。关掉主窗口后，客户端仍可在后台接收消息。[群通知设置说明](docs/group-notifications.md)

### 查到原话，也看得到上下文

搜索本机已保存的聊天记录，点击结果回到原消息。点开聊天图片可连续翻看、复制或保存原图，视频可以直接在会话里播放。

### 让自己的 Agent 读群聊

在群里点「问 Agent」，试试问「今天讨论了哪几本书？分别是谁推荐的？」。点回答里的消息引用，就能核对原话。输入 `$` 可以把其他会话加入本次提问。

侧栏可通过 ACP 连接本机 Agent，已安装的 Claude Code 和 Codex 可使用随包适配器。也可以点「用自己的 Agent」复制指令，交给同一台电脑上的 Agent 执行。聊天历史按微博账号保存在本机。使用在线模型时，所选 Agent 可能会将相关消息发送给模型服务商。

### 通过本机命令行收发消息

桌面应用运行并登录后，随包 CLI 可读取会话、搜索本地已保存的消息，也可以通过 `weibo-im send` 向私聊或群聊发送文字、引用回复、图片和文件。运行 `weibo-im send --help` 查看用法。发送前请核对账号和目标会话。若发送回执不明确，先核对会话记录，避免重复发送。

## 常见问题

**如何确认电脑芯片？** Mac 点苹果菜单 →「关于本机」，查看「芯片」或「处理器」。Windows 打开「设置 → 系统 → 系统信息」，查看「系统类型」。

**macOS 提示无法验证开发者，如何打开？** v0.3.0 采用本机签名，未经 Apple 公证。确认文件来自本仓库并核对下方 SHA-256 后，从「应用程序」尝试打开一次，再到「系统设置 → 隐私与安全性」找到 Weibo IM，点「仍要打开」并确认。如果系统明确提示检测到恶意软件或校验值不符，请停止安装。[Apple 操作说明](https://support.apple.com/zh-cn/guide/mac-help/mh40616/mac)

**Windows 提示「Windows 已保护你的电脑」怎么办？** v0.3.0 的 EXE 没有发布者代码签名。先核对文件名和 SHA-256。若仅提示应用信誉未知，确认信任来源后，可在 SmartScreen 窗口点「更多信息 → 仍要运行」。受组织策略管理的电脑请联系管理员。

**如何校验下载文件？** 在同一版本的 Assets 下载 `SHA256SUMS`，在下载目录执行对应命令，把输出与清单中同名文件的值逐位比较。将示例文件名替换为你下载的版本。

```sh
# macOS
shasum -a 256 Weibo-IM-macOS-arm64.dmg
```

```powershell
# Windows PowerShell
Get-FileHash .\Weibo-IM-Windows-x64.exe -Algorithm SHA256
```

**下载显示 404，或应用内无法检查更新？** 从浏览器打开[最新版下载页](https://github.com/someblue/weibo-im/releases/latest)，使用该版本说明中的链接手动下载。安装包可直接下载，无需登录 GitHub。

## 许可证

Weibo IM 采用 [MIT 许可证](LICENSE)。
