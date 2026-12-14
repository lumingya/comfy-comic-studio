# Mio · 绘页 4.1.0 整话创作与出版验收

2026-12-14，程序提交 `80c2564360ff1b36042be5b6138717199bba4ca3`。Windows 10.0.26300，Python 3.13.6，Node.js 22.18.0，npm 10.9.3。按[安装与第一话](INSTALL.md)在新目录启动。验收记录与路线图单独提交。

## 从创作中定位的问题

| 操作与原有风险 | 处理方式和复核点 | 主要模块 |
| --- | --- | --- |
| 生成中改稿、换参考图或另选候选，迟到的结果可能覆盖新选择 | 提交时冻结输入，返回时只比较本幕与直接引用，过期结果保留为旧稿候选。手写提示词也比较所选自动参考、工作流 LoRA 和实际参与绘字的说话人 | `pipeline/draft_guard.py`、`render_results.py`、`panel_refs.py` |
| 一幕失败拖住无关幕，直接重发可能重复计费 | 首张有效候选可填空位。失败隔离到依赖链，连续 3 项失败或结果未确认时暂停。重试前复查锁定、已有结果和待核对状态 | `jobs`、`queue`、`api/production.py` |
| 连载后难找上次停笔处，公共预设变化或回退会影响现稿 | 同一浏览器按作品续编，任务按话汇总。预设可比较并选择同步，保留手填值。单幕和整话回退前自动存档 | `ContinueEditing.tsx`、`longform`、`pages/script` |
| 图里已有台词，修改分镜后可能出现两套字 | 按话和幕决定绘字方式，采用图保存原文。改字后在编辑该幕时对照，阅读与出版继续用采用图 | `pipeline/compiler.py`、`album`、`pages/script` |
| 一图多格与多图一页需要不同版式，导出时还要保持试读顺序 | 模板决定图框、横竖、裁切、换位、放大和连续看图。每话分模板保存顺序，重开使用最新版，分镜与原图保留 | `album/edition.py`、`edition_orders.py`、`pages/works` |

## 《末班渡船的放映员》实画

通过 Mio 的 `chat_image` 渠道请求本机代理 `http://127.0.0.1:5104/v1/chat/completions`，模型 `gpt-image-2.6-flare`。使用手写提示词、预设、模型绘字和跨幕参考，每幕一张。Mio 对该组合限制 10 张参考图，代理能力接口返回的上限为空。本话首轮每幕实际使用 0 至 2 张。

| 阶段 | 通过条件与结果 |
| --- | --- |
| 前 2 幕 | 验证解析、落图、自动采用及后幕引用首幕。2 幕完成，用时 44.29 秒 |
| 后 46 幕 | 同一话继续生成，46 幕完成，用时 692.17 秒。首轮合计 48 幕全部采用，47 幕带参考，共 81 次引用 |
| 保留首稿后审读 | 分三段逐幕核对原图、剧本和对白。按脚本计 34 幕单格、14 幕多格，共 69 格、71 句台词，10 幕无字。首稿保留独立 PDF、可编辑源包和 48 张原图 |
| 定向补画 | 第 7 幕空泡，10、37、46 幕说话人指向，24 幕时间与排水口线索，32 幕错字。6 张补画用时 88.52 秒。第 32 幕第一次补画重复「剪」，再补 1 张用时 24.08 秒 |
| 最终采用 | 人工换图 6 幕，补画共 7 张。终稿沿用 42 张首图，首图留用率 **87.5%**。可编辑源包保留 55 张不同候选，其中 48 张采用 |

人物辨识主要依靠阿澄的黄外套与红发夹、陈禾的红帽和蓝机。码头、船舱、银幕和面馆之间的切换可循，舷窗与排水孔特写把找胶片的线索接起来。第 17 幕末泡指向仍有偏差，第 35 至 37 幕胶片从单帧变成长条。两处不影响理解主线，保留当前版本。上述时间来自四次任务记录，未计独立审读和选图时间。

## 版式和安装包

- **整话导出**　海盐札记 48 页，蓝时 16 页，赤字刊 12 页。独立读取三套高清图包，核对 76 页、144 个画框的来源、顺序与位置。赤字刊另核 PDF 和离线 HTML。PDF 页面与高清 PNG 像素一致，HTML 的 12 页和 48 张单图按相同 JPEG 参数可复现。
- **干净安装**　用干净 Git 副本和对应前端构建运行 `python tools/build_release.py`，解压到空目录，执行 `.\start.bat --check` 后在独立端口启动。两幕验收用本机模拟渠道回放三张实画，覆盖示例、教程、分镜与预设、连接被拒、原任务重试、跨幕引用、采用与换图、本地排字和阅读。三套模板分别导出 HTML、PDF 和高清图包，这组小样的页面像素逐页一致。源包回导后重启同一目录，重下文件哈希一致，候选、版式与续改保存均通过。共 13 项。
- **包内容**　`mio-studio-4.1.0.zip` 为 5,319,564 字节。562 个条目的 CRC 和内容与干净源码、构建产物及清单匹配，含 64 个随包数据文件、82 个前端文件。未发现个人作品、运行库、凭据和诊断文件。清单和 SHA-256 与 ZIP 匹配。未签名、未打标签、未发布。
- **独立复核**　分段审读首稿，另行比对画框与采用图、检查草稿保护和发行证据。修复了手写提示词漏判，以及重排时同一引用从幕序改为 ID 后误判的问题。上版浏览器下载空响应的恢复流程已用模拟 HTTP 204 和实际任务文件重下验证。本版没有实测浏览器原生下载及手机触控。

## 定向复现

在 `server/` 下运行以下命令可离线复核关键行为。压力样本使用真实 SQLite 数据库和模拟任务记录，100 部草稿、5,382 幕、602 个任务、5,884 个任务项。一次总览请求执行 3 次读取，本机测得 130.3 毫秒，较早的未决与失败项保留。

```powershell
python -m unittest tests.test_draft_guard tests.test_model_lettering tests.test_render_qa tests.test_panel_references tests.test_panel_reference_structure -q
python -m unittest tests.test_episode_checkpoints tests.test_panel_history tests.test_preset_sync tests.test_production_guard tests.test_workshop_queue -q
python -m unittest tests.test_album_builtin_editions tests.test_edition_export tests.test_edition_orders -q
python -m tests.test_production_stress -q
```

仓库根目录的 `python clients/python/generate.py --check` 核对接口快照与客户端。前端已通过类型检查、定向 jsdom 测试和构建。可用以下命令检查续编、任务、分页与空响应恢复。

```powershell
npm --prefix web run typecheck
npm --prefix web test -- src/app/App.smoke.test.tsx src/pages/works/ContinueEditing.test.tsx src/pages/works/ReaderPage.test.tsx src/pages/works/ExportDrawer.test.tsx src/pages/workshop/AssemblyTaskCard.test.tsx src/test/album-edition.test.ts
```

本机整话成品、审读与补画对照存放在 `output/edition48/`，安装回放结果在该目录的 `package-80c2564/journey.json`。作品与运行数据均留在本机。
