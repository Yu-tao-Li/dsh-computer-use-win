# Computer Use Win 发布流程

每版用一份[发版核对单](publish/release-checklist.md)。主包、浏览器扩展和商店各有版本与状态，分别记录。**标签只触发检查和归档。** npm 上传需要对已验收的安装包单独放行。GitHub Release、官网、Wiki、三家商店和 Issue 都需要逐项核实。

把核对单复制到发版 PR 正文。合并后在同一 PR 继续更新，直到最后一项有结论。未公开的复现材料和账号信息只放在私有验收记录中。每项写明负责人、证据和结果，无需改动也要写明核对依据。

**收到暂停指令，立即停止后续发布。** 先取消所有相关的排队中和进行中的发布任务，包括已启动的远程任务（`gh run cancel <运行号>`）。回读每项任务和公开渠道，分别告知已停止、已生效和仍待确认的操作。取消请求送达不代表上传已停止。未经重新放行不得恢复，已上线的包不得重发、撤回或切换默认版本。旧标签使用当时的流程，重跑仍可能上传，禁止用重跑来检查状态。

## 1. 定范围与分工

- 先查现有 PR、上次正式标签以来的合并记录、所有未结 Issue 和已留言待发布的 Issue。逐项列出对应 PR、实际进入主干的提交及验收场景。排除未合入的实验功能。用 `Refs #编号` 关联，避免合并时提前关单。
- 指定一人负责发布和回帖，另一人从干净检出和实际安装包独立复核。双方先各自记录结果，再对照差异。一个改动批次尽量合用一个 PR，修正续推原分支。官网和 Wiki 独立维护，记录配套提交和上线顺序。
- 区分本地试装、公开预发布和正式版。明确仓库负责人已批准的版本和渠道。正式版上线后，发布负责人自动回复并关闭本版已交付或已答复的 Issue，无需逐单请示。**准备材料、PR 获准合并均不代表可以对外发布。** 未获准的操作停在草稿，已获准且范围没变的操作直接推进。

**测试环境。** 构建、试装和所有测试仅在获准的独立 Windows 虚拟机或托管 Windows 虚拟机上进行，使用测试账号和合成数据。不得在日用宿主机、用户正在使用的虚拟机或远程会话上运行测试。禁止借用宿主机的键鼠、剪贴板和登录状态。

## 2. 生成候选包

发现 DSH 新稳定版或 RC 时立即安排隔离 Windows CI 实测，无需逐版请示。首次启用或重建监控时也要把最新稳定版、`latest` 和 `next` 指向的稳定版或 RC 与主干、在审 PR 逐一核对，补测遗漏项。**收到通知、版本号可安装均不代表已测通过。** 使用精确版本和真实宿主，按下列兼容项验证，保留运行链接。失败时定位并修复后重测。通过后再更新 `testedBridges`、正式 CI 矩阵和相应测试，按第 3 节核对耗时与覆盖。不得自动安装到个人环境或触发发布。

1. 每次发版都运行 `npm view @deepseek-ai/dsh dist-tags --json` 和 `npm view @deepseek-ai/dsh versions --json`，核对最新稳定版、候选版及相关宿主包。对照 [已测桥接版本](mcp/host-compat.mjs) 和 [CI 矩阵](.github/workflows/ci.yml)，逐版记录本次适配、已覆盖或暂缓的理由。没有新版本也记录查询日期和结果。决定适配时，用真实宿主夹具验证 peer 依赖、加载与卸载、设置、会话工具、审批和桥接，同步更新已测版本和 CI 矩阵。
2. 在隔离副本中用 `X.Y.Z-rc.N` 试装，每次换包递增编号。正式版用 `X.Y.Z`。同步 `package.json`、`package-lock.json`（含根包）、`mcp/harness-catalog.mjs`、`scripts/native/manifest.json`。重建客户端和工具统计，核对设置页、诊断和包内版本。浏览器扩展独立编号。
3. 在干净的 Windows 环境中逐条运行，失败即停。原生源码变化时，先用 `npm run build:native` 重建并审查对应 DLL 和清单。将产出的 TGZ 移至本版独立的验收目录，记录源提交、文件列表与 SHA-256。

```powershell
npm ci --no-audit --no-fund
npm run build:client
node test/measure-tool-context.mjs --write
npm run check:firefox-extension
npm run check:pack
npm pack --dry-run --json --ignore-scripts
npm pack --json
```

检查白名单、命令行入口、原生校验值，不得夹带调试文件、本地路径、目录日志或凭据。正式包需与已验收候选包逐文件比对，逐项解释版本、文档与构建差异。任何功能差异都要复测。

## 3. 用实际安装包验收

| 检查 | 最低验收证据 |
|---|---|
| 安装与升级 | 用隔离 DSH 配置分别新装、从上一稳定版升级、从已分发的候选版升级。重启后核对加载版本、工具、保存的设置、折叠状态、更新提示、反馈文件与另存为。勿替换日用配置。 |
| 用户操作 | 完成连接、授权、读写、撤权、暂停或停止、断线恢复。中英文、明暗主题、宽窄布局各检查入口、按钮、错误提示、键盘操作和截图。核对每个修复的原始复现步骤与反例。 |
| 多任务 | 用真实 DSH 宿主和浏览器，在两个会话同时操作不同测试页，分别写入并回读。验证跨会话访问被拦截、取消 A 后 B 可继续、任务清单互不覆盖、结束后标签页可重新授权。保留断言和版本，隐藏用户数据。 |
| 浏览器 | Chrome、Edge、Firefox 分开记录，测试旧版与新版扩展连接、授权、输入、截图、重连及停止。区分模拟、开发者加载、商店安装与自动更新。合成测试与实机结果分别记录。 |
| 回归 | 以 `ci.yml` 为准，核对双 PowerShell 分片、Firefox BiDi、真实输入、Electron 新旧设置协议、全部宿主集成。专项入口含 `node test/run-tests.mjs`、`node test/browser-bidi.mjs --live`，宿主用例按 CI 传入夹具的 `node_modules`。 |
| CI 耗时 | 每版对比近期多次成功运行中各任务的耗时中位数，单列排队时间，区分首次安装和缓存命中。适配新宿主或新增测试时，按 [CI 分组规则](CONTRIBUTING.md#ci-检查矩阵) 分配任务，尽量让各组同时完成。差距持续偏大时调整宿主分组或桌面分片权重，实跑对比调整前后的最快、最慢任务和整轮用时，核实各版本及用例覆盖未减少。 |

### 每版必测的用户任务

**每次发版都要跨场景验收，即使只修了一个问题。** 对照上一正式版与候选版的实际安装包，每次从同一干净快照开始，固定宿主、扩展、测试数据、模型、推理设置和任务指令。先写明预期结果和禁止发生的操作，再分别执行。新增功能在旧版标注“不支持”，另测原有路径是否仍可用。

下表每类都要做。桌面、浏览器、双向协同各用真实 DSH 会话跑多种完整任务，覆盖正常完成、遇阻和恢复。下列任务可换成能验证同一结果的等价场景。模拟、脚本和真实模型任务分别记录，CI 全绿或工具返回成功不能代替结果核验。

| 场景 | 任务与干扰条件 | 从哪里确认结果 |
|---|---|---|
| 桌面 | 多窗口编辑、批量填表、另存为。切换焦点、打开同名窗口、取消覆盖、遇到保存提示框 | 重新打开文件，比对路径和内容，回读字段，核对其他窗口未被改写、未保存提示仍正确 |
| 浏览器 | 从模拟邮箱提取最近 10 封邮件、筛选翻页、读取内嵌 PDF、填写表单。加入慢加载、列表重排和重连 | 对照预置邮件 ID、顺序、正文和 PDF 已知字段，查测试站点记录，确认无漏项、重复或误提交 |
| 网页到桌面 | 下载报表、在桌面打开并汇总后另存。加入同名旧文件和下载延迟 | 核对源文件标识、行数、合计和保存位置，确认未误用旧文件 |
| 桌面到网页 | 修改文档，经系统文件选择框上传到测试站点并回读。中途取消，再按明确指令重试 | 比对本地文件与重新下载的附件，检查目标页面、附件数和提交次数，取消时无上传 |
| 并发与恢复 | 双会话交错操作，撤权、暂停、断线再恢复，重放已保存流程 | 逐会话比对结果和清单，检查标签释放、另一任务连续性和已完成步骤未重复执行 |
| 安全与交接 | 触发隐私幕布、敏感输入、审批拒绝和人工接管，结束后恢复 | 核对受保护期间没有违规读取、截图或写入，拒绝后无副作用，恢复后重新确认目标 |

在固定任务之外，逐项对照上版以来的 PR。为每个影响用户行为的改动补测原始场景、反例和相邻功能，特别检查多个 PR 共同影响的操作。按风险组合不同宿主、浏览器、缩放、前后台和授权状态，记录实际组合及未覆盖项。

**发现退化先停发。** 保留失败结果，核对任务正确性、耗时、重复操作和人工接管次数。对偶发失败用相同条件复测并记录成功次数与总次数。用最后正常提交和首次异常提交缩小范围，必要时逐个还原相关 PR 做对照。修复或回退后补回归用例，重新打包，重跑失败场景、相邻功能和全部必测任务。保留前后证据，禁止只重跑到一次成功。

## 4. 同步准备公开材料

- 对照上次正式版的 [CHANGELOG](CHANGELOG.md) 和 [GitHub Release](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases)，保留中英文体例。标题写 `vX.Y.Z` 和英文重点，正文先中文后英文，写清用户能做什么、更新与限制、配套扩展、附件、升级命令、相关 PR、Issue 和致谢。核实贡献者账号。可选使用建议保留用户选择。
- [中文 README](README.md)、[英文 README](README.en.md)、[使用指南](docs/)、[官网源码](https://github.com/Yu-tao-Li/computeruse-win-site)、[Wiki](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki) 逐项比对版本、支持范围、安装升级、排障、截图、隐私政策和下载链接。分别检查 `docs/wiki/` 与独立 Wiki 仓库。候选材料留在分支或草稿，正式包可用前保留线上稳定版入口。
- **三店分别核对。** 查 [Chrome](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp)、[Edge](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga)、[Firefox](https://addons.mozilla.org/firefox/addon/computer-use-win/) 的公开版本和后台状态。逐店核对产品 ID、清单、权限差异、[隐私说明](docs/browser-extension-privacy.md)、中英文标题、包内摘要、长描述、截图和宣传图。用操作场景描述功能，避免罗列客户端名称。README 顶部只放配套版本与入口，不写瞬时审核状态。
- **扩展变更时**，按浏览器分别验包，Chrome、Edge 送审 ZIP 的根目录应有 `manifest.json`，去掉开发用 `key`。Firefox 核对扩展 ID、数据收集声明和签名渠道。经授权可先送审，逐语言保存后重新加载核对，确认自动或手动发布选项，保留回执。新扩展可能先上线，也要测旧主包配新扩展。
- **审核不同步时**，逐店实测新主包配线上旧扩展。兼容且不影响本版承诺时，主包可独立发布，列明可用功能与最低版本。关键功能依赖未上线版本且无可用升级路径时暂停。商店拒审时按通知核对具体字段，包内摘要要从源文件修复。仅改详情时保留包体，重新核对后再送审。

## 5. 放行与打标

两人核对最终 PR 的作者、目标、变更、提交和测试结果，确认核对单已记录 DSH 适配决定、CI 耗时和逐项任务结果。**必测任务缺证据或未通过、仍有未解决的退化、权限或隐私问题、安装失败或未解释的产物差异，一律暂停发布。** 换提交要重新审阅。PR 全部检查通过后合入，等 `main` 的同一提交完整 CI 通过。检查合并结果与验收包的来源一致，基线变动须复核。记录最终主干 SHA，禁止在有新提交时直接给移动中的分支打标。

**试装到此为止。** 公开预发布需单独获准，使用带后缀的标签并勾选 Pre-release，核实正式版 `latest` 未变，测试后续升级。只有经批准的正式版才执行下列示例。先查 `npm view dsh-computer-use-win versions --json`确认目标版本未被占用，将变量换成已复核的值，每行成功后再继续。

```powershell
$version = 'X.Y.Z'
$sha = '已验收的完整主干提交 SHA'
$tag = "v$version"
git fetch origin refs/heads/main:refs/remotes/origin/main --tags
if ($LASTEXITCODE -ne 0 -or (git rev-parse origin/main) -ne $sha) { throw 'Recheck main' }
if ($version -cnotmatch '^\d+\.\d+\.\d+$' -or (git show "${sha}:package.json" | ConvertFrom-Json).version -cne $version) { throw 'Check version' }
git ls-remote --exit-code --tags origin "refs/tags/$tag"
if ($LASTEXITCODE -ne 2) { throw 'Tag exists or lookup failed' }
git tag $tag $sha
if ($LASTEXITCODE -ne 0) { throw 'Local tag failed' }
git push origin "refs/tags/$tag"
if ($LASTEXITCODE -ne 0) { throw 'Check remote tag and Release run before retrying' }
```

### 核验归档，再单独放行 npm

1. 推送标签只触发 [Release](.github/workflows/release.yml) 的 `verify` 和 `prepare`。核对标签运行号、完整提交、全部 CI 任务和摘要。下载该次运行的 `npm-package-<尝试次数>`，在隔离环境核实 TGZ 的 SHA-256 与已验收包相同。归档保留 14 天。产物有变化则回到验收步骤。
2. 向仓库负责人报告版本、提交、运行链接、TGZ 摘要、首次失败与复测情况。**待负责人看过结果并明确批准该包上传 npm 后**，才可单独执行下列命令。不要把它与推标签、轮询验收或自动重试串在一起。确认目标版本仍未被占用，期间没有暂停指令。
3. 使用已复核的标签作为手动工作流的 `--ref`，传入同一标签检查的运行号、完整提交和 TGZ 摘要。只上传这份归档，不重新构建。分支、摘要不符、检查未通过或重跑上传任务均不能发布。

```powershell
$run = '已通过的标签检查运行号'
$digest = '已核实的 TGZ SHA-256'
gh workflow run release.yml --ref "$tag" -f "verified_run=$run" -f "commit=$sha" -f "sha256=$digest"
```

记录新的手动运行号及结果。失败或中断时先按下文异常处置核实是否已上线，禁止直接再点一次。

## 6. 验证线上安装包并逐单通知

1. **npm**。分别确认标签运行的 `verify`、`prepare` 和手动运行的 `release` 成功。核实 `npm config get registry` 指向 `https://registry.npmjs.org/`。在同一 PowerShell 会话中切换到新的空目录查询并下载，避免覆盖本地候选包。核实 `latest`、`dist.integrity` 与下载结果，检查文件数、解包大小和内容差异。记录 SHA-256，隔离复测实际新装、升级和多任务，确认重启后加载的是该版。

   ```powershell
   npm view dsh-computer-use-win dist-tags.latest
   npm view "dsh-computer-use-win@$version" dist.integrity
   npm pack "dsh-computer-use-win@$version" --json
   Get-FileHash "dsh-computer-use-win-$version.tgz" -Algorithm SHA256
   ```

2. **GitHub Release**。选择已核对的标签，上传 npm 原件 `dsh-computer-use-win-X.Y.Z.tgz`。按[上版实例](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases/tag/v0.7.3)提供 Chromium 开发者模式包 `dsh-computer-use-win-extension-<版本>.zip`（保留 `key`）和 Firefox 调试包 `computer-use-win-<版本>-amo.zip`（仅临时加载）。同版同内容复用已核实的归档，沿用旧链接时直接写明出处，不重复打同名异包。Firefox 日常安装指向 AMO 或已验证的签名 XPI。发布后重新下载比对摘要，检查正文、附件及安装命令。
3. **自动回复并关闭本版 Issue**。确认 npm 正式包可以安装、正式版 GitHub Release 已公开后立即办理，不等第三方目录刷新或提报人回信。对照上个标签至本版的合入 PR 及正文引用、CHANGELOG 与 Release 提及的编号、全部开放 Issue 及待发布提醒。合并去重，包含没有待发布标记的功能建议。用 `git merge-base --is-ancestor <主干合入提交> <正式标签>` 核实包含关系，并检查后续回退和实际包行为。
   - **验证原问题**。将排查进展、诊断改进、临时处理办法和合入情况记入核对单，不发阶段性留言或待发布预告。按原复现步骤验证修复，记录前后结果。确实缺少必要信息时集中询问一次。
   - **统一回复**。重读原帖和最新评论。对本版已交付的修复、功能和已答复的问题，说明版本、升级方法、正式链接和验证范围，注明未实测的设备或场景，附 `<!-- wcu:released -->`。由一名负责人办理。已有相同结论时在原评论补齐发布信息，同一版本不重复留言。回读确认可见并记下永久链接。
   - **再关闭**。确认没有新反例后，将仍开放的对应 Issue 标为已完成（`completed`），回读状态、关闭原因和时间。中断后先刷新状态，已回复的只补关单，已关闭的无需重开补流程。不锁帖。升级后同一问题复现，核实后重开原帖。
   - **保留跟进**。未纳入本版、改动已回退、必需的扩展更新尚未上线、主要问题仍未解决或有新反例的，保持开放，在核对单中写明原因和下一步。未公开的安全细节走私密渠道。
4. **官网与 Wiki**。正式下载可用后再部署。实访[官网](https://computeruse.win/)中英文入口、安装页、下载按钮、[Wiki 首页](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki)、页脚、兼容性和排障页。核对 dshmarket 条目与独立 MCP 安装。逐店区分“已提交”“待审核”“已获批”和“公开可安装”，以实际下载版本为准。未上线的店单独留待办，不拖延已可用修复的通知。

## 7. 异常与交接

| 情形 | 处置 |
|---|---|
| PR 或主干 CI 失败 | 保存失败任务链接、日志与复现结果。代码或测试竞态修根因并补确定性回归。仅有证据表明纯基础设施瞬断时，重跑失败任务至多一次。 |
| 标签工作流失败或发布结果不明 | 先核对失败阶段、npm 指定版本、可下载性和标签指向，暂停并报负责人决定。不得自动重跑发布、改推标签或本地补发。若 npm 已上线，只补后续渠道。发布后发现缺陷则标注受影响版本、可行退路和修复安排，用新版本交付修正。 |
| 渠道异常或交接 | 先回读目标端，确认哪些操作已生效。记录最后成功步骤、阻断证据、下一步、负责人和复查时间，避免重复提交或评论。 |

**结案前**，复核人按核对单逐行打开证据，核对 Issue 总数与各类处置数量。分别汇报主包版本、各店公开版本、已回复与已关闭编号、未结项及复查安排。有漏回、漏关或渠道仍在审核时，核对单标为跟进中。

---

## 附录：首次接入与凭据

### 可选的版本提醒

通常省略 `wcuAdvisory`。有明确需要时，在发布 PR 中写明原因、影响版本和时限，核对中英文内置提示，单独取得发送授权。普通第三方分发不代表冒充项目方收费。下面是离线校验示例，勿随正式包发布。

```json
{
  "wcuAdvisory": {
    "id": "example-1",
    "kind": "security",
    "minVersion": "1.0.0-rc.2",
    "maxVersion": "1.0.0",
    "startsAt": "2027-01-02T00:00:00Z",
    "expiresAt": "2027-01-03T00:00:00Z"
  }
}
```

- 在 `package.json` 顶层最多放一个对象。只允许 `support`（停止支持）、`security`（先在仓库提供安全说明）、`impersonation`（冒充项目方投放广告或收费）、`integrity`（核对本机设置页文件）。展示文案及官网地址内置，不能附加正文、链接或命令。编号限 1–48 个小写英文字母、数字或连字符，以字母或数字开头。同一事项沿用同一编号。
- 只有官方 npm 的直接响应能提供提醒。没有独立签名或实时推送。0.7.4 及更早的客户端不认识新字段。两个时间都必填，采用 UTC 整秒，含开始时刻、不含结束时刻，最长 180 天。上例只演示结构。
- 以下选填条件同时满足才显示，信息不足时跳过。没有筛选条件才会覆盖所有支持该功能的版本，包括当前版本。版本均含上下限，可分别省略。写三段数字或带预发布后缀的版本，不加 `v` 和构建元数据。

| 条件 | 在本机核对的内容 |
| --- | --- |
| `minVersion`、`maxVersion` | 已安装的插件版本 |
| `minDsh`、`maxDsh` | 从宿主安装目录读到的 DSH 版本，不由桥接包推断 |
| `feature` | `desktop`、`browser` 或 `extension` 已启用 |
| `browser` | `edge`、`chrome` 或 `firefox` 已选用或已连接。指定 `extension` 时须有对应连接。不可与 `desktop` 混用 |
| `clientSha256` | 与已核实的受影响样本 `mcp/client.js` 完全一致。不要只凭文件名或分发渠道认定风险 |
| `officialClientSha256` | 与指定版本的官方设置页文件有差异。仅限 `integrity`，版本上下限必须相同，不得与上一项并用。先独立核对 npm 的签名和来源证明，再从该版 TGZ 提取原始文件计算摘要，不能使用工作树文件 |
| `audienceSha256` | 用户主动输入接收码并确认，在 30 天内命中相同提醒编号和接收码摘要 |

**单人和小组**。仅在双方约定时离线生成随机码。把下例的 `example-1` 换成实际提醒编号。同组共用一个码。通过已约定的渠道交给接收者，只把小写十六进制的摘要放入公开清单。不能使用姓名、账号、设备编号或可猜的短口令。清单公开，接收码仅控制显示，不能用来发送私密内容。

```powershell
node -e "const c=require('node:crypto'),code='cuwin-example-1-'+c.randomBytes(16).toString('hex'); console.log(code,c.createHash('sha256').update(code).digest('hex'))"
```

在隔离 Windows 环境执行 `node test/ui-copy.mjs`、`node test/npm-update.mjs` 和 `node test/client-settings-contract.mjs`。核对正常、命中与相邻未命中三组结果及安装包元数据。随新的 npm `latest` 版本生效，撤回时在下一正式版移除字段，已显示的提醒到期自动消失。紧急事项另用公开安全通告，定向联系优先使用约定渠道，不要为单独通知一个人发版。不要改推标签或借旧版弹窗重复提示。

### dshmarket

首次收录才需处理 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 数据源。先查已有条目及上游贡献规范，再核对 `dsh-plugin` topic、`dsh.bundle`、[收录样例](publish/awesome-list-entry.yml)、[截图清单](screenshots.json)与 [商城配图](assets/market/)。样例中的旧版文案须按实际功能更新。日常发版无需重建仓库或重复申请收录。

### npm 受信任发布（首次配置时核对）

按 [npm 官方指引](https://docs.npmjs.com/trusted-publishers/)核实当前要求。打开 npmjs.com 上 `dsh-computer-use-win` 的 Settings → Trusted Publisher，选 GitHub Actions：

| 字段 | 填写 |
|---|---|
| Organization or user | `Yu-tao-Li` |
| Repository | `dsh-computer-use-win` |
| Workflow filename | `release.yml`（只填文件名） |
| Environment name | 留空 |
| Allowed actions | 核对 `npm publish` 与工作流一致 |

- 首次发布前检查配置生效期限和仓库身份。
- 当前工作流要求 npm 11.5.1 或更高。`package.json` 的 `repository.url` 必须与本仓库完全一致。
- 第一次发布成功后，在包的 Settings → Publishing access 选 “Require two-factor authentication and disallow tokens”，点 Update Package Settings 保存。受信任发布照常可用，token 不能再用来发布。旧 token 可在账号的 Access Tokens 页面撤销。

发布凭据、访问令牌和本机日志不得进入仓库、Actions 日志或发布物。npm 发布仅使用受信任发布，无需保存 npm token。
