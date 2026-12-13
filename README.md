# Mio · 绘页

**把故事画出来，把作品留在自己手里。**

Mio 是一间本地优先的漫画工作室。从分镜、出图、挑图，到留白排版与分享，在同一部作品里完成。可以连接本机 ComfyUI，也可以选用云端生图服务；作品和素材保存在自己的电脑上。

先打开随包短篇《雨停以后，信会抵达》，读一读，再从自己的第一幕开始。

[开始使用](#开始使用) · [离线教程](#随时翻阅的教程) · [扩展与开放接口](#按需扩展) · [路线图](https://github.com/lumingya/comfy-comic-studio/blob/main/docs/ROADMAP.md)

独立官网与免安装流程演示位于 [`site/`](https://github.com/lumingya/comfy-comic-studio/tree/main/site)：可切换精选画册风格、展开预设变量及查看节点映射。演示使用随包示例，不连接生图服务。官网的设计依据见[视觉方向](https://github.com/lumingya/comfy-comic-studio/blob/main/docs/DESIGN_DIRECTION.md)，部署步骤见[官网说明](https://github.com/lumingya/comfy-comic-studio/blob/main/site/README.md)。

## 创作的四件好事

### 01 · 好的分镜，可以反复开篇

在分镜工坊写故事，用 `{变量}` 留出角色、服装和画风的位置。下次换一组预设，就能沿用熟悉的分镜节奏。生成前先看展开后的提示词，按幕修改；已有画册保留自己的快照，之后修改模板也不会追改它。

提示词和台词输入 `{` 都可补全变量；话内分镜还可从纯文本或 Markdown 本地拆幕，先看预览再导入。候选图支持分屏对比、同步缩放和平移，明确采用后才会替换已选画面。

### 02 · 出图方式，由你决定

连接 ComfyUI 工作流，或选择云端图像渠道。工作流里的每颗 LoRA 都可独立开关，保留各自的权重；新任务与逐幕设置分别生效。复杂节点和新渠道通过独立适配器扩展接入，已有工作流也能继续手工映射。

### 03 · 一部作品，五套阅读气质

将作品导出为可独立打开的离线 HTML 画册，送给读者，也留给未来的自己。

| 画册                            | 阅读气质                                           |
| ------------------------------- | -------------------------------------------------- |
| **典藏画集 · Monograph** · 默认 | 暖白棉纸、卡纸画框与双栏铭牌，像翻阅一本美术馆藏本 |
| **暗房放映 · Nocturne**         | 黑曜石舞台、暖象牙字幕，让画面在暗处安静展开       |
| **精装对页 · Folio**            | 棉纸双页与书脊光影，桌面舒展，手机自然转为单页     |
| **独立志 · Zine**               | 日式独立出版小志，可在连续条漫与左右翻页之间切换   |
| **分镜联系表 · Contact Sheet**  | 整本胶片网格总览，点开灯箱逐格审阅，适合打印批注   |

这五套旗舰模板之外，保留原图适配与无缝长卷两套基础版式。导出前可全屏试阅并微调扉页；离线阅读器提供目录、灯箱放大、无字阅读和触屏控制。同一入口也能导出 PDF、长图、平台切片、图片包与可编辑源文件。

在画册集可「导入 HTML 画册」恢复导出的阅读页与图片。HTML 默认不附可回导资料；明确勾选后会包含完整台词（含隐藏台词）及展开后的正向提示词，持有文件的人都能提取。完整项目请保留可编辑源文件 `.mio.zip`，HTML 回导不能替代它。

### 04 · 日常轻一点，能力深一点

主界面围绕每天会做的创作步骤展开。AI 辅助等能力按需启用；专业处理留给独立扩展与开放接口。通用 API v2 和 Python 客户端让脚本、自动化工具与其他应用使用同一套作品流程。

## 从第一幕，到一本作品

```mermaid
flowchart LR
    A[写分镜] --> B[选预设 · 看变量]
    B --> C[连接生图 · 明确开始]
    C --> D[挑选采用]
    D --> E[排版 · 留白]
    E --> F[阅读 · 导出]
```

手工编辑始终可用。重画得到的是新候选，只有明确采用，才会替换阅读中的画面。首次启动带有示例画册、分镜与预设；真正生成新图还需要可用的 ComfyUI 或云端服务，云端调用可能计费。

## 开始使用

### 下载发布包

1. 从 [Releases](https://github.com/lumingya/comfy-comic-studio/releases) 下载 `mio-studio-<版本>.zip`，解压到自己的目录。
2. 安装 Python 3.11 或更新版本。发布包已包含界面，无需安装 Node.js。
3. Windows 双击 `start.bat`。macOS / Linux 在解压目录运行 `sh start.sh`，随后在浏览器打开 [本机工作室](http://127.0.0.1:8788)。

首次启动会联网安装依赖，请保留启动终端。只关闭浏览器不会停止服务，结束使用时可在终端按 Ctrl+C。启动遇到问题时，在解压目录运行 `.\start.bat --check`（macOS / Linux 用 `sh start.sh --check`）检查依赖与应用配置。8788 已占用时可加 `--port 8790`，打开终端显示的新地址。

解压后保持目录完整，不要只移动启动脚本。更新前先导出工作区备份；换到新目录时可通过「设置 → 数据与备份」恢复，或启动时用 `--data` 指向原工作区。关闭终端后，重新运行同一目录的启动脚本即可继续编辑。

### 熟悉 ComfyUI，第一次使用 Mio

1. 在首页点「翻开一本已有画册」，优先打开示例《雨停以后，信会抵达》。可先体验阅读与导出，无需连接生图服务。随包画册不计入「开始第一部作品」进度。
2. 本地出图：在「工作流与 API 配置」保存 ComfyUI 地址，导入 **API 格式**工作流，依次检查连接、检查工作流，再试生成。云端出图：在同页「云端 API」保存渠道，创建任务时直接选择它，无需配置本地工作流或高级方案。
3. 在分镜工坊写幕与台词，在预设工坊填写 `{变量}`；创建生成任务时选择分镜、预设和出图来源，检查展开后的提示词，再明确开始。
4. 生成队列会为尚无画面的幕自动采用首个候选。重画会保留原图，在出图板放大比较，点击「采用」才会替换。进画册排版，调整气泡后保存。若一幕已有锁定气泡，重新排版会保留这一幕现有的整组文字。
5. 分享用离线 HTML，保留可编辑作品用 `.mio.zip`。下载中断时，从「任务」打开已完成的导出记录，点「下载」。重启后到生成任务或画册集继续编辑。

聊天接口反代选择 `chat_image`，服务地址填写提供方的 Base URL（通常带 `/v1`），Mio 会请求 `/chat/completions`。模型名按服务提供值填写。例如用 `gpt-image-2.6-flare` 画两幕纸船，先写「{画风}，窗台上的纸船」，下一幕写「refer_image(1) {画风}，同一只纸船漂进浅水盆」。在预设里填好「画风」，检查展开结果。若只生成第二幕，请先为第一幕采用图片。两幕一起生成时，第二幕会等待第一幕的图片。

在话内分镜预览参考图来源，可看数量、来源幕和等待状态。自动参考默认最多四张。对上述模型，Mio 会把自动或 API 手动提供的参考图、跨幕引用和编辑原图合计，最多 10 张。超限时按提示中的幕序减少图片再提交。服务返回的能力上限为空表示未知。生成后检查候选能否显示，并在重新打开作品后找到它。

生成失败先查看任务详情；连接失败可修正地址后明确重试。已发送但结果不明或图片无法解码的任务会等待核对，先检查服务端结果再决定下一步，避免重复生成。

### 从源码运行

需要 Python 3.11+ 与 Node.js 20+。在仓库根目录执行：

```powershell
npm ci --prefix web
npm --prefix web run build
.\start.bat
```

macOS / Linux 将最后一行换成 `./start.sh`。开发界面时另开终端运行 `npm --prefix web run dev`；Vite 会将 API 与 WebSocket 请求代理到本机的 8788 端口。

运行数据默认保存在 `server/data/runtime/v3`，可用 `--data` 参数或 `MIO_V3_DATA` 环境变量指定其他目录。开发前请读 [AGENTS.md](https://github.com/lumingya/comfy-comic-studio/blob/main/AGENTS.md)，并运行 `python tools/protect_local_data.py`，避免把本机改写的示例数据提交到仓库。

### 从源码准备发行包

在干净、已有提交的 Git 源码目录中构建，保持前后端版本一致，并使用提交中的随包数据：

```powershell
python -m pip install -r server/requirements.txt
npm ci --prefix web
npm --prefix web run build
python tools/build_release.py --out releases
```

`releases/` 会得到 `mio-studio-<版本>.zip`、对应 `.sha256` 校验文件和 `mio-release.json` 更新清单。打包器只收录已跟踪源码、构建后的界面和校验通过的随包数据，发行范围内有未提交修改时会停止。没有签名密钥时，ZIP 可手动解压安装，未签名更新清单不会用于应用内升级。构建不会上传文件或创建发布版本。

先在新目录解压，按「下载发布包」步骤启动，核对示例、自己的短篇、选图、导出和重启后继续编辑，再交付安装包。

### 在自己的局域网里访问

以 `start.bat --host 0.0.0.0` 启动后，可在同一可信局域网的设备上按电脑 IP 访问。若使用主机名，将它加入环境变量 `MIO_ALLOWED_HOSTS`，多个名称用逗号分隔。

本机界面的 `/api` 无需登录，请只在可信设备之间使用，**不要把 8788 端口直接暴露到公网**。给其他程序使用的 `/api/v2` 则要求带作用域的访问令牌。

## 随时翻阅的教程

启动后从「帮助 → 使用教程」进入，或打开 [本机教程中心](http://127.0.0.1:8788/manual/)。[中文教程](server/mio_server/manual/index.html)与[英文教程](server/mio_server/manual/en.html)连同插画、搜索和独立章节一起随包提供，断网也能阅读。

阅读与分享的步骤见[独立章节](server/mio_server/manual/chapters/zh/read-and-share.html)。详细操作留在教程里，创作界面留给作品。

首次工作区提供四步引导，可从帮助里重新打开。画册集支持合集归档、多选拖动和撤销；动态壁纸默认在无操作 30 秒后暂停，可在外观设置改为关闭、1 分钟或 3 分钟。

## 把作品妥善留下

**分享作品**用画册导出；**保留可编辑内容**用源文件或创作套装；**保护整个工作区**用「设置 → 数据与备份」。工作区备份可先预检，再明确安排下次启动恢复，恢复前会保护当前内容。默认备份去除已配置的服务凭据，模型和外部服务需要另外保管。步骤与范围见[备份与恢复](https://github.com/lumingya/comfy-comic-studio/blob/main/docs/WORKSPACE_BACKUPS.md)。

「设置 → 关于与更新」可浏览发布版本、阅读更新日志，并选择升级或回退。更新包通过 **Ed25519 签名与 SHA-256 校验**后暂存，下次用启动脚本安装；安装失败会回滚，个人数据保留。没有可信签名时不会安装，Git 开发目录也不会被发布包覆盖。

根目录启动器与 `mio_update_bootstrap.py` 是稳定恢复宿主，原地升级或回退时保留。它们先恢复未完成的安装事务，再加载应用；`--data` 会一致传给更新器和工作室。需要更换恢复宿主时，使用完整发布包。

## 按需扩展

扩展在「扩展市场 / 已安装」中管理，支持文件夹与 ZIP 导入。启用前审阅来源和内容摘要，停用后即可回到简洁基座。独立主题在「设置 → 外观与阅读」管理；扩展代码、主题资源与私人数据分别保存。卸载扩展默认保留数据，可明确选择同时删除。

| 想做什么                         | 从这里开始                                                                                                                                                                               |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 安装与管理扩展                   | [扩展市场说明](https://github.com/lumingya/comfy-comic-studio/blob/main/docs/EXTENSION_MARKET.md)                                                                                        |
| 使用可选 AI 聊天与项目操作       | [AI 辅助扩展](extensions/ai-assist/README.md)                                                                                                                                            |
| 换一套纸面、色彩与媒体主题       | [主题包说明](https://github.com/lumingya/comfy-comic-studio/blob/main/docs/THEME_PACKAGES.md)                                                                                            |
| 编写面板、模板、出图渠道或导出器 | [扩展 SDK](server/mio_server/extensions/README.md) · [独立示例](https://github.com/lumingya/comfy-comic-studio/tree/main/examples/extensions)                                            |
| 从其他应用或脚本编排创作         | [开放 API v2、Python 客户端与 Webhook](clients/README.md)                                                                                                                                |
| 检查扩展包与协议                 | [CTK 与诊断](https://github.com/lumingya/comfy-comic-studio/blob/main/docs/EXTENSION_PLATFORM_CTK.md)                                                                                    |
| 理解实现与已验证的范围           | [架构详解](https://github.com/lumingya/comfy-comic-studio/blob/main/架构详解.md) · [验收索引](https://github.com/lumingya/comfy-comic-studio/blob/main/docs/EXTENSIBILITY_ACCEPTANCE.md) |

新节点、新渠道与专业工具通过扩展契约接入。接口面向通用外部调用，不要求绑定某个机器人或自动化平台。

官方可选专业工作台已随包提供，安装后仍需审阅摘要并明确启用：

| 扩展                                               | 能力                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------- |
| [单格精修](extensions/panel-retouch/README.md)     | 支持键盘的蒙版修图、外扩与指令编辑                                         |
| [质检与挑图](extensions/qa-review/README.md)       | VLM 评审、台词契合度、逐格复核与显式采纳；无台词或参考图仍评构图与画面质量 |
| [成品精修](extensions/finalize-studio/README.md)   | 已采用草稿的批量精修与回退                                                 |
| [变体工坊](extensions/variant-workshop/README.md)  | 角色、服装、场景、画风四轴组合与比较                                       |
| [剧本助手](extensions/script-assistant/README.md)  | 剧本和节奏建议的逐项审阅                                                   |
| [动态漫工作台](extensions/motion-studio/README.md) | 镜头、转场、配音试听与离线导出                                             |

六个工作台都是独立、默认停用的可选扩展。普通面板页面运行在受限 iframe 中；含 Python 或受信工作区代码的扩展拥有应用权限，启用前应审阅来源与内容摘要。到「扩展 → 已安装」审阅摘要并启用，再从具体话的「扩展」菜单打开；打开面板不会提交生成任务。停用会撤除入口和后续请求，已提交任务需另行停止。包内容改变后须重新审阅；异常时用 `MIO_SAFE_MODE=1` 启动可跳过全部扩展。[离线教程](server/mio_server/manual/chapters/zh/start.html#optional-workspaces)列有逐项操作步骤。

变体工坊可选「分镜预设变量」或「结构化设定集」，未选轴沿用原值。先预览最多 24 个组合并保存勾选子集，再选择版本、分幕和每幕候选数，核对任务与图片总量后生成；保存组合不会出图。

单格精修的蒙版画布聚焦后，方向键移动 1 像素，Shift+方向键移动 10 像素；Space 或 Enter 开始/结束笔画，Esc 取消当前笔画，Tab 离开画布时将当前笔画结束为一次撤销。

面板请求 29 秒超时后会中断本次连接并释放请求名额，但后端写入可能已经完成。先核对作品或任务结果，再手动重试；不会自动重复提交。

## 仓库一览

| 目录                                                                                                                                                | 内容                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| [`server/`](server/)                                                                                                                                | Python 后端、任务引擎、创作管线与离线手册 |
| [`web/`](web/)                                                                                                                                      | React 创作界面                            |
| [`clients/`](clients/)                                                                                                                              | 开放接口快照、生成的客户端与集成示例      |
| [`extensions/`](extensions/) · [`themes/`](themes/)                                                                                                 | 独立分发的扩展与主题                      |
| [`examples/extensions/`](https://github.com/lumingya/comfy-comic-studio/tree/main/examples/extensions)                                              | 可安装的开发示例                          |
| [`data/`](data/)                                                                                                                                    | 随包画册、分镜与预设                      |
| [`tools/`](https://github.com/lumingya/comfy-comic-studio/tree/main/tools)                                                                          | 校验、打包与发布工具                      |
| [`next/`](https://github.com/lumingya/comfy-comic-studio/tree/main/next) · [`docs/`](https://github.com/lumingya/comfy-comic-studio/tree/main/docs) | 技术验证、路线图与设计说明                |

项目仍处于早期阶段，计划与待办见[路线图](https://github.com/lumingya/comfy-comic-studio/blob/main/docs/ROADMAP.md)。`main` 维护当前版本，旧版 Mio 3.2 源码保留在 Git 标签 `legacy-v3.2`。

[MIT License](LICENSE)
