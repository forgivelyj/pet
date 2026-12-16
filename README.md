# AI Desktop Pet（一脑多端 AI 桌面宠物）

一个采用 **「一脑多端（`pet-core` 统一内核 + 异构躯壳）」** 架构的 AI 桌面伴侣项目：大脑与躯壳完全解耦，通过单一全双工 WebSocket（JSON 控制帧 + 16kHz PCM/Opus 二进制音频帧）实现跨端状态与记忆延续。

## 产品形态与演进路线

1. **纯桌面应用版（当前可用）**：`pet-core` + `pc-client`（Tauri v2 透明置顶悬浮窗 / 浏览器预览模式），专注低打扰桌面陪伴、触摸/对话即时反馈、流式语音与 Barge-in 打断、异步长期记忆、全屏免打扰与空闲休眠。
2. **ESP32-S3 实体桌面机器人版（[`esp32-client/`](esp32-client/README.md) 固件工程已就绪）**：基于 PlatformIO + Arduino-ESP32，内置抽象屏幕层（ST7789 彩屏 / SSD1306 OLED）、1:1 移植的矢量眼引擎、2-DOF 舵机 Cubic Easing、TTP223 触摸摸头与 INMP441/MAX98357A 16kHz PCM 双向语音，附带完整 BOM 与接线指南。
3. **远期独立车载形态（可选预留，不依赖车机接口）**：后端已预留 `vehicle_esp32` 驾驶模式精简语音策略，默认在桌面端控制面板中折叠隐藏，未来仅需独立 IMU / USB 供电即可扩展。

---

## 仓库结构

```text
pet/
├── pet-core/               # Python FastAPI 统一后端内核（网关 / 状态机 / L1 反射 / L2 流式推理 / 语音 / SQLite 记忆 / MCP）
├── pc-client/              # Tauri v2 + React + Vite + Canvas 纯桌面客户端
│   ├── src/                # 前端渲染、WebSocket/PCM 音频、桌宠控制面板与本地独立模式
│   └── src-tauri/          # Rust 宿主（透明置顶、原生 LLM HTTP、托盘、全屏/空闲环境感知）
├── esp32-client/           # ESP32-S3 实体桌面机器人固件（PlatformIO + C++17 核心库 + BOM/接线指南）
├── docs/design/            # 架构设计（architecture.md / protocol.md / roadmap.md）
└── req/doc/req.md          # 产品需求文档
```

---

## 快速开始（纯桌面应用版）

> **零配置即可体验**：`LLM_API_KEY` 留空时，内核自动启用内置 `MockLLMAdapter` / `MockASRAdapter` / `MockSynthTTSAdapter`，无需任何外部 API Key 即可完整体验 L1 反射、L2 流式对话、16kHz PCM 语音闭环与长期记忆。

### 环境要求

- **后端**：Python 3.11+，[`uv`](https://docs.astral.sh/uv/)
- **前端**：Node.js 20+，[`pnpm`](https://pnpm.io/)
- **桌面原生壳（可选，仅 Tauri 桌面打包/运行需要）**：Rust 1.77+ 与系统 WebView 依赖（Linux 需 `libwebkit2gtk-4.1-dev` / `libgtk-3-dev` / `libayatana-appindicator3-dev`）

### 1. 安装依赖

```bash
# 安装后端依赖
cd pet-core
uv sync

# 安装前端依赖
cd ../pc-client
pnpm install
```

### 2. 启动后端内核 (`pet-core`)

```bash
cd pet-core
cp .env.example .env    # 可选：保持默认即可使用内置离线 Mock
uv run uvicorn app.main:app --host 127.0.0.1 --port 8765 --reload
```

#### 接入真实大模型（OpenAI 兼容接口）

编辑 `pet-core/.env`，填入任意 OpenAI 兼容服务（OpenAI / DeepSeek / 通义千问 / Ollama 等）：

```dotenv
LLM_PROVIDER=openai
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=sk-your-key
LLM_MODEL=gpt-4o-mini
```

### 3. 启动桌面客户端 (`pc-client`)

#### 方式 A：纯浏览器快速运行（最快，零原生编译依赖）

```bash
cd pc-client
pnpm dev
```

在浏览器打开 `http://localhost:5173/`，页面会自动连接 `ws://127.0.0.1:8765/ws/pet`。

#### 方式 B：Tauri v2 透明置顶悬浮桌面应用

首次运行需安装 Tauri v2 CLI：

```bash
cargo install tauri-cli --version "^2"
```

启动桌面开发模式（无边框透明置顶、非角色区鼠标穿透、系统托盘与全屏/空闲监测）：

```bash
cd pc-client
cargo tauri dev
```

### 4. 打包独立桌面安装包

#### 方式 A：通过 GitHub Actions 自动多平台打包（推荐，免本地配环境）

仓库已内置 [`.github/workflows/build-desktop.yml`](.github/workflows/build-desktop.yml)，自动并行编译 4 个桌面目标：
- **Windows (x64)**：`.msi` / `-setup.exe`
- **macOS (Apple Silicon & Intel)**：`.dmg`
- **Linux (x64)**：`.deb` / `.rpm` / `.AppImage`

获取安装包方式：
1. **Actions 产物下载**：推送 `pc-client/` 变更或在 GitHub 仓库 `Actions -> Build Desktop App (Tauri v2)` 点击 `Run workflow`，构建完成后直接在页面底部 `Artifacts` 下载对应平台安装包。
2. **正式 Release 发布**：推送 `v*` 标签（如 `git tag v0.1.0 && git push origin v0.1.0`），CI 会自动创建 GitHub Release 并附带全平台安装包。

#### 方式 B：本地打包

在目标平台（Windows / macOS / Linux）执行：

```bash
cd pc-client
cargo tauri build
```

打包产物位于 `pc-client/src-tauri/target/release/bundle/`（Windows `.msi`/`.exe`、macOS `.app`/`.dmg`、Linux `.deb`/`.AppImage`）。

---

## 桌面端交互说明

- **直接互动**：点击宠物头部触发 L1 `pet_head` 快反射（`<100ms`、0 Token）；按住拖动移动桌宠位置。
- **呼出控制面板**：点击左上角状态徽章、右键点击角色选择「打开桌宠控制面板」，或按快捷键 `Ctrl+Shift+D` / `Alt+D`。
- **桌面控制与语音**：面板提供文字对话、摸头强度、模拟晃动、打断（Barge-in）、免打扰切换、空闲模拟、按住说话（PTT）与一键「模拟语音输入」，以及实时 WebSocket 报文日志。
- **车载实验模拟**：默认折叠在「▸ 车载实验模拟（远期预留）」中，保持纯桌面模式界面简洁。

---

## 自动化验证

```bash
# 1. 后端全量测试（206 项单测 + E2E）与代码规范
cd pet-core
uv run pytest -v
uv run ruff check app tests scripts

# 2. 独立模拟客户端全链路验收（P0 骨架 + P1 语音/打断/长期记忆）
uv run python scripts/sim_client.py --spawn-server --check-p0
uv run python scripts/sim_client.py --spawn-server --check-p1

# 3. 前端类型检查、单测与生产构建
cd ../pc-client
pnpm typecheck && pnpm test --run && pnpm build

# 4. Rust / Tauri 宿主编译与测试
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --lib --manifest-path src-tauri/Cargo.toml
```

---

## 设计文档

- [系统架构设计 (`docs/design/architecture.md`)](docs/design/architecture.md)
- [WebSocket 通信协议与状态机 (`docs/design/protocol.md`)](docs/design/protocol.md)
- [数据库设计与分阶段路线图 (`docs/design/roadmap.md`)](docs/design/roadmap.md)
