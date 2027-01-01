# 浏览器怎么找、起不来怎么办

这份说明对应设置页 **网页与浏览器 → DSH 专用浏览器 → 浏览器**：插件用哪个浏览器、便携版怎么用，以及浏览器起不来时各是什么原因、怎么处理。如需连接已登录的个人 Firefox 142+，请从 `0.7.1` 起优先在设置页「本地浏览器」安装 **Computer Use Win 浏览器连接扩展 `0.2.1`**（已在 [Firefox 附加组件商店（Mozilla AMO）](https://addons.mozilla.org/firefox/addon/computer-use-win/) 上线，亦支持下载 Mozilla 签名 [`.xpi`](https://addons.mozilla.org/firefox/downloads/file/5472261/computer_use_win-0.2.1.xpi) 离线持久安装；未签名 ZIP 与 `about:debugging` 仅限临时调试，重启后失效；`0.7.3` 起即使官方 Firefox 安装在 `D:\Firefox` 等非默认盘符目录，设置页「本地浏览器」也能通过只读注册表自动识别，`#246`/`#247`）；下方「Firefox 系」专用浏览器（WebDriver BiDi 后台实验通道）的能力范围见 [Firefox 系浏览器](browser-bidi.md)。

「本地浏览器」下的「安装到」只切换扩展安装说明。「调试浏览器」用于远程调试连接。下表的「默认」只决定 DSH 启动哪个专用浏览器。

**同名文件会保存在哪里？** 自 `0.7.4` 起，DSH 专用 Edge 或 Chrome 下载同名文件时会保留原件，给新文件另取文件名。请用本次下载结果中的文件引用继续编辑或上传。若没有确认下载完成，先查看下载结果和目标目录，避免重复点击。通过扩展连接的个人浏览器仍使用自己的下载设置。

## 1. 插件用哪个浏览器

| 选项 | 插件怎么找 |
| --- | --- |
| 默认 | Windows 的默认浏览器是 Edge 或 Chrome 时用它，否则用装好的 Chrome 或 Edge。默认浏览器是 Firefox 系时也一样：Firefox 系是实验功能，要明确选择。 |
| Edge、Chrome | 用装好的那一个。 |
| Firefox | 先看 Windows 的默认浏览器是不是 Firefox 系（它的 ProgId 以 `FirefoxURL-` 开头），再看注册表 App Paths（先 HKCU，后 HKLM）里登记的程序，取第一个 Firefox 系的。程序名不必叫 firefox.exe，Vantage、冰鼬这类分支也算。 |
| 自定义 | 用你填的那个程序。没填路径时按“默认”找。 |

怎么算 Firefox 系：程序旁边（或它的 `browser` 子文件夹里）的 `application.ini` 里，`[App]` 一节的 `ID` 是 Firefox 的应用 ID `{ec8030f7-c20a-464f-9b0e-13a3a9e97384}`。“自定义”的程序不是 Firefox 系时，同一文件夹或版本号子文件夹里有 `chrome.dll`、`msedge.dll` 这类文件，就按 Chromium 系启动。

便携版（比如冰鼬的便携包）没在 Windows 注册表里登记，选“Firefox”找不到它，要选 **自定义** 填路径。填的是浏览器程序本身（.exe）的完整路径，例如 `D:\Iceweasel\App\Iceweasel.exe`。从资源管理器“复制文件地址”带出来的引号会自动去掉。

不用设置页时，也可以在 DSH 的环境里设 `WCU_BROWSER_EXE` 指向这个程序，效果相同。设置页选了“自定义”并填了路径时，用设置页的路径。

Firefox 可见启动时会抢走前台窗口，操作期间也一直占着，所以插件自动启动的 Firefox 系浏览器（包括在「自定义」中指定的冰鼬等 Gecko 分支）仍只在后台运行，设置页会自动禁用「显示专用浏览器窗口」。需要显示窗口或手动登录时，请选 Chrome 或 Edge。

「自定义」路径用于本地浏览器扩展自动注册时，仅支持 `chrome.exe`、`msedge.exe`、`brave.exe`、`vivaldi.exe`、`chromium.exe` 以及文件名为 `firefox.exe` 且 `application.ini` 应用 ID 匹配的 Firefox（建议从官方渠道安装）；非 `firefox.exe` 的自定义 Gecko 分支（如冰鼬 `Iceweasel.exe`）仅用于后台专用浏览器，暂不支持自动注册本地扩展宿主，也不会在连接诊断中误报为“尚未注册”。如需通过扩展操作已登录的个人浏览器，请使用 Chrome、Edge 或官方 Firefox。

开启「保留网站登录」时，每个自定义 Chromium 浏览器路径有独立的登录数据。同一路径下次打开仍可使用原有登录。用过共用 `kept-custom` 目录的旧版本时，首次改用新版可能需要为该浏览器重新登录。原来的登录数据仍在旧目录里。

## 2. 检查

选“自定义”、填好路径后，点路径旁边的 **检查**：

1. 先认出它是 Firefox 系还是 Chromium 系；都不是的程序不会被启动。
2. 再像插件平时那样在后台启动一次：Firefox 系等 WebDriver BiDi 开始监听，Chromium 系等 DevTools 开始监听，最多等 20 秒。用的是一个临时配置文件夹，查完就关掉、删掉，不碰你自己的浏览器配置。
3. 成功时显示几秒就绪；失败时第一行写原因，第二行写怎么办。原始报错在鼠标悬停提示里。

## 3. 起不来的几种情况

### 3.1 企业策略关掉了开发者工具

现象：插件等满 20 秒报超时，输出里只有 `*** You are running in headless mode.` 这一行；手动带 `--remote-debugging-port` 启动，端口也一直不开。官方 Firefox 和冰鼬都是这样。配置文件夹正被另一个浏览器进程使用时，看起来一模一样，先按 3.4 排除。

原因：企业策略 `DisableDeveloperTools` 关掉开发者工具后，WebDriver BiDi 也不会启动，插件就控制不了这个浏览器。

怎么查：在这个浏览器的地址栏打开 `about:policies`。策略来自这两个地方：

- 程序旁边的 `distribution\policies.json`；
- 注册表 `HKLM\SOFTWARE\Policies\Mozilla\Firefox` 和 `HKCU\SOFTWARE\Policies\Mozilla\Firefox`。冰鼬的 `application.ini` 里 `Name=Firefox`，所以给 Firefox 设的策略对它也生效。

插件启动 Firefox 系浏览器前会先查这两个地方，查到就直接说明，不再等 20 秒。

怎么办：去掉这条策略（单位的电脑请找管理员），或者换一个没有这条策略的浏览器。

### 3.2 缺 VC++ 运行库

现象：浏览器一启动就退出，插件报 `Firefox exited 3221225781`。3221225781 就是 0xC0000135：找不到程序需要的 DLL。

原因：冰鼬等一些分支要用 Microsoft Visual C++ 运行库（`vcruntime140.dll`、`vcruntime140_1.dll`、`msvcp140.dll`），自己却没带；官方 Firefox 自带这几个文件。

怎么办：安装 Microsoft Visual C++ 2015–2022 x64 运行库，微软的下载地址是 <https://aka.ms/vs/17/release/vc_redist.x64.exe>。

### 3.3 Windows 拒绝启动程序

现象：插件报 `spawn UNKNOWN`，检查结果是“Windows 拒绝启动这个程序”。

原因：多半是 Windows 11 的智能应用控制（或单位的应用控制策略）拦下了没有签名的程序。冰鼬没有签名，在开着智能应用控制的电脑上会被拦。

怎么办：换一个有签名的浏览器，比如官方 Firefox。智能应用控制是系统级的保护，不建议为了一个浏览器关掉它。

### 3.4 配置文件夹正被另一个浏览器进程使用

现象：和 3.1 一样，只打印 headless 那一行，调试端口一直不开，等到超时也不报错。常见于手动验证：已经开着一个冰鼬（或 Firefox），再带 `--remote-debugging-port 9333` 启动。

原因：新进程的配置文件夹（`-profile` 指的文件夹；不写就是浏览器默认的那个）正被另一个运行中的进程使用。这时浏览器不报错，只会一直等着。所以 `-profile` 必须指向一个空文件夹，或者只给这一个进程用的文件夹。便携版和从 U 盘启动的浏览器也一样。（感谢 #109 的报告人用对照实验查清了这一点。）

插件自己启动浏览器时每次都用新建的空文件夹。开着“保留网站登录”时用插件自己的配置文件夹，启动前先看它有没有被别的浏览器进程占着（比如之前没退出的那个），占着就直接报 `BROWSER_PROFILE_IN_USE` 并说明原因，不再等 20 秒。

怎么办：插件报 `BROWSER_PROFILE_IN_USE` 时，在任务管理器里结束这个浏览器的进程再试。手动验证时用一个新建的空文件夹做配置，并加上 `-no-remote -new-instance`：

```powershell
$profile = New-Item -ItemType Directory -Force "$env:TEMP\bidi-check"
& "D:\Iceweasel\App\Iceweasel.exe" -no-remote -new-instance -profile $profile.FullName -headless --remote-debugging-port 9333 about:blank
```

看到 `WebDriver BiDi listening on ws://127.0.0.1:9333` 就说明能用。

## 4. 测过的版本

| 浏览器 | 版本 | 结果 | 说明 |
| --- | --- | --- | --- |
| Firefox（官方） | 161.0 | 可用 | 2026-11-29 在 Windows 沙盒里实测，插件完整的实机测试通过。 |
| Firefox（官方） | 158 | 可用 | 插件自带的实机测试用这个版本。 |
| 冰鼬（Iceweasel） | 161.0 | 测过可用 | 2026-11-29 在 Windows 沙盒里实测，0.3–0.5 秒开始监听，35 项离线和 2 项实机测试通过；#109 的报告人 2026-11-30 在 Windows 10（19045）上用插件 0.6.5 也跑通，0.6 秒开始监听，导航、截图、点击正常。需要 VC++ 运行库（见 3.2）；没有签名，开着智能应用控制的电脑会拦（见 3.3）；按它的构建配置，构建时关掉了 Firefox 自带的沙箱（`--disable-sandbox`）。所以这里只写“测过可用”，不推荐。 |

别的分支、更早的 ESR 版本还没测过。

## 5. 还是不行

点设置页右上角的 **反馈问题**，诊断信息会存到下载文件夹，把它附在 [Issue](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new) 里，写上浏览器的名称、版本和“检查”给出的结果。
