# AGENTS.md：给 AI 代理的协作说明

> 新代理先读三份文档：本文件、[README](README.md)（产品与使用）、[路线图](docs/ROADMAP.md)（方向、架构与待办）。

## 项目现状

- **产品**：Mio · 绘页，本地优先的条漫工作室，从一个故事到一部作品。
- **代码**：后端在 `server/`（FastAPI），前端在 `web/`（React）。
- **阶段**：早期项目，不承诺向后兼容，允许根本性重构。改动不需要写迁移代码或兼容提示，除非任务明确要求。
- **界面原则**：基座保持精简。界面只放日常创作入口；修图、质检、成品档、批量变体、剧本助手、动态漫等专业能力只在后端和开放 API 里（见路线图 §2.2），不要擅自接回界面。

## 目录速览

| 路径 | 内容 |
|---|---|
| `server/` | 后端：FastAPI + Pydantic + SQLite。领域模型、任务引擎、ComfyUI 模块、出图管线、HTTP API（`/api` 本机界面用，`/api/v2` 带令牌的开放接口）、扩展、主题、画册导出、签名更新；`python -m mio_server` 启动（根目录 `start.bat` / `start.sh` 会建 `.venv`、装依赖并先安装已暂存的更新），存在 `web/dist` 时一并托管界面 |
| `web/` | 前端：Vite + React + TypeScript（TanStack Query、Zustand、i18next、Radix、react-konva、dnd-kit）。API 类型由 `npm --prefix web run gen:api` 从 OpenAPI 生成到 `web/src/api/schema.d.ts`，改了接口要重新生成并提交 |
| `clients/` | 开放 API v2 的 OpenAPI 快照、生成的 Python 客户端（`python clients/python/generate.py`，改了接口要重新生成并提交）与 AstrBot 插件；说明见 [clients/README.md](clients/README.md) |
| `data/` | 随包示例数据（清单见 `data/distribution.json`）：首次启动时把示例画册、分镜与预设载入工作区。本机运行时状态大多被 `.gitignore` 忽略 |
| `docs/` | 路线图 `ROADMAP.md` |
| `next/` | 技术验证（Spike），只用标准库；说明见 [next/README.md](next/README.md) |
| `tools/` | 发布打包与签名密钥工具；`check_distribution.py` 校验随包示例数据，`build_distribution.py` 更新清单，`protect_local_data.py` 保护本机示例数据修改 |

## 验证命令（按改动范围只跑相关项，不要每次全量验证）

日常开发与提交前**只验证与本次改动直接相关的测试模块和 lint 检查**，不要每次都跑全量测试套件；仅在改动 API 契约、随包示例数据或跨模块公共底层时，按需补跑对应门禁：

```bash
# 定向后端单测（推荐：只跑受影响的模块）
python -m unittest tests.<模块名> -v                        # 在 server/ 下执行
# 定向 lint 与格式检查（行宽 100）
ruff check <改动文件...> && ruff format --check <改动文件...>

# 按需门禁（仅在相关文件改动时执行）：
python clients/python/generate.py --check                  # 改动后端 API 接口时
python -m unittest discover -s next/tests -t next -q       # 改动 next/ 时
python tools/check_distribution.py                         # 改动 data/ 随包数据时
```

前端仅在改动 `web/` 时按需检查（先 `npm ci --prefix web`）：

```bash
npm --prefix web run format:check   # Prettier，行宽 100
npm --prefix web run typecheck      # tsc strict
npm --prefix web test               # 相关改动时运行前端测试（jsdom，不需要浏览器）
npm --prefix web run build          # 验证构建或发布打包时
npm --prefix web run gen:api        # 后端接口变更后重新生成 API 类型（需要能 import fastapi 的 python）
```

- 完整门禁（全量单测、扩展构建与发行包冒烟）由 CI（`.github/workflows/ci.yml`）在推送后统一兜底，本地推送前无需重复跑全量。
- **沙盒里禁止安装浏览器或跑 E2E**。
- 开发时：`python -m mio_server`（默认 8788）+ `npm --prefix web run dev`（Vite 把 `/api` 与 WebSocket 代理到 8788）。

## 提交规范

- **每完成一个小项，立刻提交并推送**：
  1. `git add <具体文件>`
  2. `git commit -m "feat|fix|docs|ci|chore: 做了什么"`
  3. `git push origin <当前分支>`
- 不要堆积未提交的改动，**不要用 `git add -A`**。
- 完成路线图里的待办时，同步更新 `docs/ROADMAP.md`。

## 数据与隐私（重要）

- **随包文件会被运行时改写**：本机运行会把状态写回 `data/` 下的随包文件。本机开发前先运行一次 `python tools/protect_local_data.py`（标记为 skip-worktree），避免个人状态被提交。
- **有意修改随包默认值时**：
  1. `python tools/protect_local_data.py --undo`
  2. 修改文件
  3. 审查目标文件后运行 `python tools/build_distribution.py --approve-changes`
  4. 提交
  5. 重新保护
- **运行数据**默认在 `server/data/runtime/v3`，可用 `--data` 或环境变量 `MIO_V3_DATA` 放到仓库外。
- **测试夹具**只能复制随包数据（`server/tests/shipped_data_fixture.py` 的 `copy_shipped_data`），不要整目录复制 `data/`。
- **绝不提交**密钥、令牌、Cookie、会话抓包，也不要在对话或日志里回显它们。

## 运行环境备忘

- **沙盒（Linux）**：
  - 存储约 128 MB，容易 OOM；不要保存截图或大文件，临时文件用完即删。
  - 容器重启后先用 `git log -1` 对齐最新代码。
- **用户本机（Windows，经 Portal 连接）**：
  - PowerShell 5.1，嵌套引号容易出错；复杂命令先写成脚本文件再执行。
  - Portal 的环境设置了 `NoDefaultCurrentDirectoryInExePath=1`，调用当前目录的脚本要写成 `.\xxx.bat`。
  - 部分文件在工作区里是 CRLF（Git 提交时会归一为 LF）。修改已有文件优先用补丁方式，以保留换行风格。
- **本机 ComfyUI**：`127.0.0.1:8188`，RTX 4060 Laptop 8 GB。出图测试只用中性题材，不加载用户的 LoRA。
