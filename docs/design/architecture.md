# AI 桌面宠物（一脑多端）系统架构设计文档 (`architecture.md`)

> **文档定位**：本文档依据权威需求文档 [`req/doc/req.md`](../../req/doc/req.md) 制定，定义 **AI 桌面宠物（“一脑多端 / Pet Core + 异构躯壳”）** 的总体系统架构、大脑/躯壳解耦边界、模块职责、L1/L2 双层处理流水线、Barge-in 打断取消时序、多端路由策略以及 P2/P3 硬件扩展点。  
> **配套文档**：
> - 权威通信协议与状态机契约：[`docs/design/protocol.md`](./protocol.md)
> - 数据库设计、分阶段演进与并行实施路线：[`docs/design/roadmap.md`](./roadmap.md)

---

## 1. 总体架构：“一脑多端（Pet Core + 异构躯壳）”

### 1.1 系统拓扑

```mermaid
flowchart TB
    subgraph Core["Pet Core (Python 3.11+ / FastAPI 统一大脑内核)"]
        direction TB
        GW["Gateway 层<br/>ws_manager.py<br/>连接注册 / 15s 心跳 / 活跃端路由 / 状态广播"]
        PROTO["Protocol 层<br/>schemas.py<br/>Pydantic v2 校验与序列化"]
        ORCH["Engine 编排层<br/>orchestrator.py<br/>turn_id 生命周期 / 协程取消 / 耗时埋点"]
        L1["L1 快反射引擎<br/>reflex.py<br/>&lt;100ms / 0 Token / 冷却控制"]
        SM["宠物状态机<br/>state_machine.py<br/>emotion / energy / affinity / dnd / driving"]
        PARSER["流式解析与断句器<br/>stream_parser.py<br/>[emotion|action] 前缀剥离 + 标点切片"]
        PIPE["Pipeline 语音与认知管线<br/>llm_adapter / asr_adapter / tts_adapter / audio_codec"]
        MEM["Memory 分层记忆层<br/>db.py (SQLite WAL) + manager.py (滑窗/Top-5 长期记忆)"]
        MCP["Tools / MCP 层<br/>mcp_registry.py<br/>按 capabilities 动态过滤工具"]

        GW <--> PROTO
        GW <--> ORCH
        ORCH --> L1
        ORCH --> SM
        ORCH --> PIPE
        PIPE --> PARSER
        ORCH <--> MEM
        ORCH <--> MCP
        L1 <--> SM
    end

    WS["单一全双工 WebSocket<br/>ws://&lt;host&gt;:&lt;port&gt;/ws/pet<br/>Text Frame (JSON 信令) + Binary Frame (16kHz PCM / Opus 音频)"]

    Core <==> WS

    subgraph Bodies["异构躯壳（本地反射层 + 感知/执行端）"]
        direction LR
        PC["PC 数字孪生端 (P0/P1)<br/>Tauri v2 + React/Vite + Canvas<br/>透明置顶 / 鼠标穿透 / 硬件模拟器 / 环境感知"]
        ESP["ESP32-S3 实体桌面机器人 (P2)<br/>小屏矢量眼 / 2-DOF 金属齿舵机<br/>物理触摸 / I2S 麦功放 / Opus"]
        CAR["车载独立实体端 (P3)<br/>ESP32 + 6轴 IMU / 车载蓝牙<br/>无电池+超容 / 耐高温外壳 / 驾驶模式"]
    end

    WS <--> PC
    WS <--> ESP
    WS <--> CAR
```

### 1.2 四条防返工硬性约束（Non-Negotiable Constraints）落位矩阵

| 约束编号 | 需求硬性约束（源自 `req/doc/req.md §1.2`） | 架构落位与强制验收手段 |
| :--- | :--- | :--- |
| **C1** | **大脑与躯壳彻底解耦**：`pet-core` 严禁包含 UI 渲染代码、像素坐标、CSS/Canvas 逻辑或具体舵机角度 | `pet-core` 仅处理抽象语义事件（`EventName`）并输出抽象意图枚举（`Emotion`、`Action`、`speech_text`）。代码审查与单元测试禁止 `pet-core` 出现 `px`、坐标、Canvas、DOM、PWM/舵机角度字段。 |
| **C2** | **向下兼容嵌入式通信**：PC 端与嵌入式端共用同一套单 WebSocket 协议（JSON Text + Raw Audio Binary） | 所有端统一连接 `ws://<host>:<port>/ws/pet`；`pc-client` 不得绕过 WS 走专属 HTTP/IPC 业务接口；Binary 帧保持零自定义二进制头，直传原始音频字节。 |
| **C3** | **统一音频基准格式**：全链路 **16kHz / 16-bit signed LE / Mono**；P0/P1 传 `pcm_16k`，预留 `opus`（20ms/60ms）开关 | 协议层在 `hello.capabilities`、`hello_ack.negotiated_audio` 与 `audio_start` 显式协商 `codec` 与 `frame_ms`；`pipeline/audio_codec.py` 抽象编解码层，P1 实装 `Pcm16kCodec`，P2 接入 `OpusCodec`。 |
| **C4** | **流式首音优化与 Barge-in 打断**：禁止等完整 JSON 后播放；流式吐出 `[emotion:xxx\|action:xxx]` 前缀 + 标点断句送 TTS；每轮唯一 `turn_id` + `abort` 立即静音并取消协程 | `stream_parser.py` 在首字到达即解析前缀并下发首帧 `intent`；标点切片器边生成边喂给 `tts_adapter`；`orchestrator.py` 按 `turn_id` 持有 `asyncio.Task` 句柄，收到 `abort` 后同步取消 LLM/TTS 协程。 |

### 1.3 严格的大脑 / 躯壳解耦边界（Brain vs. Body Contract）

| 职责维度 | Pet Core（大脑）**必须负责** | 异构躯壳（Body：PC / ESP32 / 车载）**必须负责** | 严禁越界示例 |
| :--- | :--- | :--- | :--- |
| **感知输入** | 消费标准化抽象事件（`pet_head`、`shake`、`vehicle_ignition_off`、`system_idle`、`dnd_changed`、`text_input`）及 16kHz 音频流 | 原始硬件/OS 信号采集与本地预处理（鼠标命中检测、触摸防抖、6 轴 IMU 急刹阈值判定、全屏窗口/15 分钟系统空闲检测、麦克风重采样） | 禁止把鼠标 `(x, y)`、IMU 原始三轴加速度流、窗口句柄直接发给 `pet-core` |
| **情绪与行为决策** | 维护全局 `pet_state`（情绪、精力、好感度、DND、驾驶模式）、L1 快反射与冷却、L2 LLM 推理、长期记忆召回 | 仅在本地执行“意图 -> 物理/视觉表现”的映射（如 `happy + bounce` -> PC Canvas 弯月眼+弹跳曲线 / ESP32 屏幕动画+舵机缓动插值） | 禁止在 `pet-core` 编写动画帧率、关键帧坐标、Canvas 绘图指令或舵机 PWM 角度 |
| **语音与文本流** | ASR 识别、LLM 流式生成、`[emotion\|action]` 前缀剥离、标点分句、流式 TTS 合成并推送 Binary 帧 | 音频采集编码、收到 Binary 帧后顺序入队播放、本地触发打断时 **立即清空播放缓冲静音** 并发送 `abort` | 禁止客户端自行拼接 Prompt 或直连 LLM API；禁止 `pet-core` 等待完整回复后再开始 TTS |
| **工具调用（MCP）** | 管理 MCP Client 并在每轮 L2 根据当前活跃设备的 `capabilities` 过滤可见工具集 | 在 `hello` 握手时诚实上报 `profile` 与 `capabilities`（屏幕、舵机自由度、本地工具标签等） | 禁止向无屏幕的 `vehicle_esp32` 下发桌面弹窗工具或长篇排版文本 |

---

## 2. Monorepo 仓库结构与模块架构

> **路径说明**：需求文档 `req/doc/req.md` 中示意了 `docs/需求文档.md`，在本仓库（`/home/antigravity/forgivelyj/pet`）中实际路径为 `req/doc/req.md`，本架构及配套设计文档存放于 `docs/design/`。

### 2.1 `pet-core` 模块架构（Python 3.11+ / FastAPI）

```text
pet-core/
├── app/
│   ├── __init__.py
│   ├── main.py                  # FastAPI 应用入口、lifespan（DB 初始化、后台任务）、/ws/pet 与 /health 路由
│   ├── config.py                # Pydantic Settings 配置中心（端口、LLM/ASR/TTS 提供商、冷却与超时参数）
│   ├── protocol/
│   │   ├── __init__.py
│   │   └── schemas.py           # Pydantic v2 全量通信帧模型、枚举、帧解析器（单一契约源）
│   ├── gateway/
│   │   ├── __init__.py
│   │   └── ws_manager.py        # 多端会话注册表、握手校验、15s 心跳/45s 超时巡检、活跃端选举、广播/单播
│   ├── engine/
│   │   ├── __init__.py
│   │   ├── state_machine.py     # 全局宠物状态机（energy/affinity/dnd/driving 变更、持久化与定时恢复）
│   │   ├── reflex.py            # L1 本地快反射规则引擎（<100ms, 0 LLM Token, 可注入时钟的冷却表）
│   │   ├── stream_parser.py     # 流式 [emotion:xxx|action:xxx] 前缀状态机 + 标点增量断句器
│   │   └── orchestrator.py      # 交互主控编排器：L1/L2 路由、turn_id 分配、asyncio 取消、耗时埋点
│   ├── pipeline/
│   │   ├── __init__.py
│   │   ├── llm_adapter.py       # LLMAdapter ABC + OpenAICompatibleLLMAdapter + 确定性 MockLLMAdapter
│   │   ├── asr_adapter.py       # ASRAdapter ABC + OpenAI/Streaming 实现 + 确定性 MockASRAdapter (P1)
│   │   ├── tts_adapter.py       # TTSAdapter ABC + Edge/OpenAI PCM 实现 + MockSynthTTSAdapter (P1)
│   │   └── audio_codec.py       # AudioCodec ABC + Pcm16kCodec (P1) + OpusCodec 预留接口 (P2)
│   ├── memory/
│   │   ├── __init__.py
│   │   ├── db.py                # aiosqlite 连接封装、WAL 模式、3 张核心表建表与索引初始化
│   │   └── manager.py           # 短期对话滑动窗口加载 + 异步长期记忆提取（LLM/规则双模式）与 Top-5 召回
│   └── tools/
│       ├── __init__.py
│       └── mcp_registry.py      # MCP Client 适配层与按设备 capabilities / driving_mode 动态过滤注册表
├── scripts/
│   └── sim_client.py            # P0 独立 Python WebSocket 模拟客户端（端到端协议与耗时自测脚本）
├── tests/                       # pytest + pytest-asyncio 单元与端到端测试套件
├── pyproject.toml
└── .env.example
```

#### 核心模块职责细化

1. **`protocol/schemas.py`**
   - 定义与 [`docs/design/protocol.md`](./protocol.md) 逐字段一致的 Pydantic v2 模型（`HelloFrame`、`HelloAckFrame`、`StateSyncFrame`、`EventFrame`、`IntentFrame`、`AbortFrame`、`AbortAckFrame`、`PingFrame`、`PongFrame`、`AudioStartFrame`、`AudioEndFrame`、`ErrorFrame`）。
   - 提供 `parse_client_frame(raw_json: str)` 统一入口，支持严格校验并输出结构化错误码（`INVALID_JSON` / `INVALID_FRAME`）。
2. **`gateway/ws_manager.py`**
   - 维护 `sessions: dict[str, DeviceSession]`，每个会话包含 `websocket`、`device_id`、`profile`、`capabilities`、`last_seen_at`、`send_lock: asyncio.Lock`（确保同一连接上文本帧与音频二进制帧串行有序发送，杜绝并发写冲突）。
   - 管理首帧 `hello` 握手（10s 超时）、同名 `device_id` 重连踢旧、15s 心跳响应与 45s 失活剔除巡检任务。
   - 维护 `active_device_id` 与在线设备列表，提供 `send_json(device_id, frame)`、`send_bytes(device_id, data)` 和 `broadcast_state(state_sync)`。
3. **`engine/state_machine.py`**
   - 加载并缓存 SQLite `pet_state`（单例 `id=1`），维护运行时标志 `driving_mode` 与后台被动精力恢复协程（每 60s 检测空闲恢复）。
   - 所有状态突变通过 `asyncio.Lock` 串行化，先写内存并落库 SQLite，再通过**注入的异步回调 `on_state_change(snapshot)`** 通知外部（由 Wave 3 `main.py` / `orchestrator.py` 绑定至 `ws_manager.broadcast_state()`），**不直接导入 `gateway/ws_manager.py`**，确保 `engine` 与 `gateway` 零耦合且可并行开发测试。
4. **`engine/reflex.py`**
   - 纯本地规则表，处理 `pet_head`、`shake`、`vehicle_ignition_off`、`system_idle`、`dnd_changed` 五类非认知事件。
   - 零外部 I/O、零 LLM 调用，单次判定耗时 `< 1ms`（全链路 WS 往返 `< 100ms`）。
   - 内置每类事件独立冷却器（可注入 `clock: Callable[[], float]` 便于单元测试无延迟验证）。
5. **`engine/stream_parser.py`**
   - 负责解析 LLM 首个 token 序列中的 `[emotion:<e>|action:<a>]` 前缀（含容错、长度上限、畸形前缀回退），并在剥离前缀后将纯口语正文并行输出给：
     - **文本流消费者**：推送增量 `intent(speech_text=delta, is_final=False)`；
     - **标点断句消费者**：按强/弱标点与字数阈值切出适合 TTS 合成的自然短句。
6. **`engine/orchestrator.py`**
   - 系统核心协调器：
     - 接收 `gateway` 转交的 `EventFrame`、上游 `AudioStart/Binary/AudioEnd` 与 `AbortFrame`。
     - 生成全局唯一 `turn_id`（格式 `t_{YYYYMMDD}_{HHMMSS}_{rand4hex}`）。
     - 对 L1 事件直走 `reflex.py`；对 L2 事件（`text_input` 或 ASR 识别结果）自动取消同设备未完成的旧轮次、立即推送 `thinking` 延迟掩盖帧、拉取短期滑窗与 Top-5 长期记忆、组装 Prompt（含驾驶模式精简约束与 MCP 过滤工具）、并发调度 LLM 流式任务与 TTS 流式任务。
     - 记录并打印每轮耗时埋点：`ASR` / `LLM 首字` / `TTS 首包` / `端到端首音` / `端到端总耗时`。
7. **`pipeline/`**
   - 所有 AI 能力均通过抽象基类（ABC）解耦，且内置**零外部依赖的确定性 Mock 实现**，保证离线环境、CI 与本地联调随时可跑通全链路：
     - `llm_adapter.py`：`OpenAICompatibleLLMAdapter`（基于 `httpx` 异步 SSE 流式请求，兼容 OpenAI / DeepSeek / Qwen / Ollama / vLLM）+ `MockLLMAdapter`（未配置 API Key 时自动启用）。
     - `asr_adapter.py`（P1）：流式音频块输入 -> 文本输出接口，内置 `MockASRAdapter` + 可插拔云端/本地适配。
     - `tts_adapter.py`（P1）：按句输入 -> 异步产率 16kHz/16-bit/Mono PCM（20ms=640B 切片），内置 `MockSynthTTSAdapter`（生成柔和可听 PCM 波形包络）+ 可插拔真实 TTS。
     - `audio_codec.py`：提供 `decode_to_pcm16k()` / `encode_from_pcm16k()` 抽象，`Pcm16kCodec` 直通，`OpusCodec` 预留 20ms/60ms 帧接口供 P2 启用。
8. **`memory/`**
   - `db.py`：管理 SQLite 连接与 `WAL` 模式，创建 `pet_state`、`conversations`、`memories` 三表及索引。
   - `manager.py`：按滑动窗口读取跨端最近对话；轮次完成后通过后台 `asyncio.create_task` 异步提取长期事实写入 `memories`；新轮次开始前按关键词+重要度+时效综合打分召回 Top-5 记忆。
9. **`tools/mcp_registry.py`**
   - 维护注册工具的元信息（名称、描述、参数 Schema、`required_capabilities`、`allowed_in_driving_mode`、`allowed_profiles`）。
   - 提供 `get_tools_for_device(profile, capabilities, driving_mode)`，确保例如桌面控制类工具仅在 `pc_desktop` 生效，视觉展示工具不分配给无屏设备，驾驶模式下仅开放安全语音工具。

---

### 2.2 `pc-client` 模块架构（Tauri v2 + React / Vite + Canvas）

```text
pc-client/
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
├── src-tauri/                     # Rust 宿主层（系统级能力）
│   ├── Cargo.toml
│   ├── build.rs
│   ├── tauri.conf.json            # 无边框、背景透明、置顶、窗口尺寸配置
│   ├── capabilities/
│   │   └── default.json           # Tauri v2 核心窗口与事件权限声明
│   └── src/
│       ├── main.rs
│       ├── lib.rs                 # 透明置顶窗初始化、系统托盘、穿透切换、拖拽命令
│       └── env_monitor.rs         # P1 低成本环境感知（全屏应用 DND 检测 + >15min 系统空闲检测）
└── src/                           # TypeScript + React 前端躯壳层
    ├── main.tsx
    ├── App.tsx                    # 顶层状态聚合（连接管理 + Canvas 渲染 + 气泡 + 右键菜单 + 调试面板）
    ├── styles.css
    ├── types/
    │   └── protocol.ts            # 与 pet-core/app/protocol/schemas.py 1:1 对应的 TS 联合类型与枚举
    ├── platform/
    │   └── tauriBridge.ts         # Tauri 原生 API 封装与浏览器降级适配（保证纯 Web 预览与单元测试零崩溃）
    ├── ws/
    │   ├── client.ts              # 单一 WS 客户端（hello 握手、15s 心跳、指数退避重连、报文日志钩子）
    │   └── audio.ts               # P1 Web Audio 16kHz PCM 队列播放、abort 瞬时静音清空、麦克风 16kHz PCM 采集
    ├── renderer/
    │   ├── animations.ts          # 纯矢量眼睛/躯体几何参数与缓动状态机（8 emotion × 6 action，算法可复用至 ESP32）
    │   ├── PetCanvas.tsx          # HTML5 Canvas 高帧率渲染器、鼠标命中热区（摸头/拖拽/非角色区穿透）
    │   └── SpeechBubble.tsx       # 流式增量对话气泡、thinking 脉冲动画与自动淡出
    └── debug/
        └── DebugPanel.tsx         # 右键呼出可折叠硬件模拟器面板（摸头/急刹/熄火/打断/文本输入/语音模拟/实时报文窗）
```

#### PC 端关键架构机制
1. **透明置顶与动态鼠标穿透（Click-Through）**
   - 窗口默认配置 `decorations: false`、`transparent: true`、`alwaysOnTop: true`。
   - 透明画布背景默认开启鼠标穿透；当指针进入宠物交互热区、打开右键菜单或展开 `DebugPanel` 时，通过 `tauriBridge.setIgnoreCursorEvents(false)` 恢复点击响应；移出且面板折叠时恢复穿透（并提供托盘菜单一键切换“穿透锁定”防止误操作）。
   - 在非 Tauri 的纯浏览器模式（`pnpm dev` / 自动化 E2E 环境）下，`tauriBridge` 自动降级为无副作用空实现，所有交互与调试面板 100% 可用。
2. **极简矢量渲染器的跨端复用性**
   - `renderer/animations.ts` 将所有表情（`idle`、`happy`、`listening`、`thinking`、`sleepy`、`dizzy`、`surprised`、`shy`）与动作（`none`、`nod`、`shake_head`、`bounce`、`wiggle`、`sleep_curl`）建模为极简参数化几何模型（双眼的宽度、高度、圆角、倾角、pupil 偏移、缩放、位移偏移量、缓动曲线）。
   - 该数学模型无重纹理依赖，后续 P2 阶段可直接按同等参数结构移植到 ESP32-S3 的 128×64 OLED 或 240×240 LCD 驱动（LVGL / LovyanGFX）。
3. **右键呼出可折叠硬件模拟器（数字孪生定位）**
   - PC 端兼任未来硬件的软件仿真器：`DebugPanel` 产生的所有模拟事件均走**完全一致的 WebSocket `event` / `abort` 帧**（例如「模拟急刹车」发送 `event(name="shake", source="debug_panel", payload={"intensity": 0.9, "reason": "hard_brake"})`），确保对 `pet-core` 的验证 100% 等价于真实传感器上报。

---

## 3. L1 快反射 vs. L2 认知流式管线

### 3.1 双层架构对比

| 维度 | L1 本地快反射通道 (`reflex.py`) | L2 认知流式通道 (`orchestrator.py` + `pipeline/`) |
| :--- | :--- | :--- |
| **触发事件** | `pet_head`、`shake`、`vehicle_ignition_off`、`system_idle`、`dnd_changed` | `text_input`、上游语音流经 ASR 转写后的用户话语 |
| **端到端时延目标** | **< 100ms**（PC 模拟器验收 < 200ms） | 延迟掩盖 `thinking` **< 50ms**；首音延迟（TTFA）**< 1.5s** |
| **LLM Token 消耗** | **0 Token**（绝不调用 LLM） | 流式调用 LLM（OpenAI 兼容接口或 MockLLM） |
| **防抖 / 冷却** | 每类事件独立冷却时间窗（冷却期内静默丢弃重复触发） | 新轮次自动取消旧轮次（无冷却阻塞，保证对话随时可打断） |
| **输出形式** | 单帧 `intent(source_layer="L1", is_final=true)` + `state_sync` | 多帧流式 `intent(source_layer="L2")` + 流式 TTS 16kHz PCM Binary 帧 + `state_sync` |
| **与进行中 L2 的关系** | **共存不打断**（`pet_head`、`shake`、`system_idle`、`dnd_changed` 仅叠加即时表情/动作，不取消 L2 文本与音频流）；**特例**：`vehicle_ignition_off` 先取消活跃 L2 再进入 `sleepy` | 新 `text_input` 或上行语音输入（`audio_start`）自动隐式打断同设备旧 L2 轮次 |

### 3.2 L2 认知流式管线详细数据流

```mermaid
sequenceDiagram
    autonumber
    participant C as Client (PC / ESP32)
    participant GW as ws_manager
    participant O as orchestrator
    participant M as memory_manager
    participant L as llm_adapter
    participant P as stream_parser
    participant T as tts_adapter

    alt 文本输入 (P0/P1)
        C->>GW: Text: event(name="text_input", text="今天好累啊")
    else 语音输入 (P1)
        C->>GW: Text: audio_start(pcm_16k) + Binary: 20ms PCM... + Text: audio_end
        Note over O: 若存在旧 L2 轮次，audio_start 立即隐式触发 abort 取消并切 listening
        GW->>O: ASR 流式识别 -> user_text ("今天好累啊") [记录 asr_ms]
        Note over O: 若 ASR 结果为空（纯静音），不触发 L2，直接回退至 idle/sleepy
    end

    O->>O: 取消同设备旧 turn_id（若存在），分配新 turn_id = T1
    O-->>C: Text: intent(T1, seq=0, emotion="thinking", action="none", speech_text="", is_final=false)
    Note over C: 延迟掩盖：立即切换 thinking 动画 (<50ms)

    O->>M: 读取短期滑窗(最近10轮) + 召回 Top-5 长期记忆
    O->>O: 组装 System Prompt（人设 + [emotion|action] 约束 + 状态 + 记忆 + 驾驶模式/MCP 工具）
    O->>L: 启动 stream_chat(messages, tools) 与 TTS 消费协程

    par LLM 流式生成与前缀/标点断句
        loop LLM 流式 Token
            L-->>P: token chunk
            opt 首次解析出 [emotion:happy|action:nod]
                P-->>O: PrefixParsed(emotion="happy", action="nod")
                O-->>C: Text: intent(T1, seq=1, emotion="happy", action="nod", speech_text=first_delta, is_final=false)
                Note over O: 记录 llm_first_token_ms
            end
            P-->>O: TextDelta(delta) -> 推送 intent(T1, seq=k, action="none", speech_text=delta, is_final=false)
            opt 命中标点断句阈值 (。！？；或首句 ，≥8字)
                P-->>T: sentence_queue.put(sentence)
            end
        end
        P-->>T: sentence_queue.put(None) [文本流结束哨兵]
    and 并发流式 TTS 合成（当音频输出启用且非静默 DND）
        loop 消费 sentence_queue 中每句短语
            T->>T: 边收句边合成 16kHz/16-bit/Mono PCM (20ms = 640B)
            opt 首个音频包到达前
                O-->>C: Text: audio_start(T1, codec="pcm_16k", 16000, 1, 20ms)
            end
            loop 每个 20ms PCM 音频包
                O-->>C: Binary: 640B raw PCM [首包记录 tts_first_chunk_ms & e2e_first_audio_ms]
            end
        end
        O-->>C: Text: audio_end(T1, reason="completed")
    end

    Note over O: 轮次级终结：LLM 与（若启用）TTS audio_end 全部完成后再发 is_final=true
    O-->>C: Text: intent(T1, seq=last, emotion="happy", action="none", speech_text="", is_final=true)
    O->>M: 写入 conversations (user + assistant) & 更新 pet_state
    O-->>C: Text: state_sync (广播给所有在线端)
    O-)M: asyncio.create_task(extract_long_term_memory(T1)) [异步后台，不阻塞响应]
```

#### 延迟掩盖（Latency Masking）与首音优化机制
1. **0ms 级视觉反馈**：收到 `text_input` 或 ASR 终态文本后的第一件事（在查询 DB / 调 LLM 之前）即下发 `intent(emotion="thinking", action="none", speech_text="", is_final=false)`，消除用户的“无响应等待感”。
2. **极短元数据前缀**：约束 LLM 在回复开头仅输出约 24 字节的 `[emotion:xxx|action:xxx]`，首个有效口语字到达的同时即可切换情绪与触发动作。
3. **非对称首句标点切片**：首句遇到弱标点（`，`、`,`、`：`、`、`）且累计字数 `>= 8` 字即切出送入 TTS，显著压缩首音延迟（目标 `< 1.5s`）；后续句子在强标点或弱标点 `>= 16` 字时切片，兼顾语音韵律自然度。
4. **轮次级终结语义（Turn-Level `is_final`）**：文本增量帧（`seq=1..k, is_final=false`）随 LLM token 实时推送到客户端气泡；但终结帧 `intent(is_final=true)` 作为**整轮交互完成标志**，仅在 LLM 生成与关联 TTS 音频流（`audio_end`）均结束时（或在 `abort` 取消时）下发，保证 TTS 播报期间打断总能确定性地发出 `audio_end(aborted)` + `intent(is_final=true, aborted=true)` + `abort_ack`。
5. **DND 下的静默降级**：当 `dnd_mode == true` 时，显式 `text_input` 仍执行 L2 文字回复但不下发 TTS 音频流（避免在全屏开会/看电影时突然外放语音）；但若用户主动通过麦克风语音触发，则默认允许语音回复。

---

## 4. Barge-in（实时打断）取消时序设计

为了保证“用户一说话或点击打断，声音立刻停、服务端算力立刻释放、残留网络包不污染新对话”，客户端与服务端遵循以下双端协同取消协议：

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant C as Client (Audio + WS)
    participant GW as ws_manager
    participant O as orchestrator
    participant LT as LLM / TTS asyncio.Tasks

    Note over C,LT: 正在进行 turn_id = T1（流式输出文本与 PCM 音频）
    U->>C: 点击「模拟打断」或开始说话 (VAD/PTT)
    
    rect rgb(255, 240, 240)
        Note over C: 客户端本地同步操作 (<10ms)
        C->>C: 1. abortedTurnIds.add(T1); activeL2TurnId = null
        C->>C: 2. audioPlayer.flushAndStop() 立即清空播放队列静音
        C->>C: 3. 丢弃后续所有属于 T1 的在途 Binary/非终结 Intent 帧
    end

    C->>GW: Text: abort(turn_id="T1", reason="user_barge_in")
    GW->>O: handle_abort(device_id, "T1", "user_barge_in")

    rect rgb(240, 248, 255)
        Note over O,LT: 服务端原子取消 (<50ms)
        O->>O: 获取 device_turn_lock，置位 T1.cancel_event
        O->>LT: llm_task.cancel() & tts_task.cancel()
        LT-->>O: CancelledError 清理（关闭上游 HTTP/TTS 流）
        opt 已发送过 audio_start(T1) 且未发送 audio_end
            O-->>C: Text: audio_end(turn_id="T1", reason="aborted")
        end
        O-->>C: Text: intent(turn_id="T1", seq=next, source_layer="L2", emotion="listening", action="none", speech_text="", is_final=true, aborted=true)
        O-->>C: Text: abort_ack(turn_id="T1", cancelled=true, reason="user_barge_in")
    end

    Note over C,O: 系统进入干净就绪态，等待 T2 输入
```

### 关键防竞态保证
1. **写通道互斥 (`DeviceSession.send_lock`)**：服务端向某客户端写入 `intent`、Binary PCM 帧和 `abort_ack` 均获取同一把 `send_lock`，并在持锁后二次检查 `turn.cancel_event.is_set()`。一旦取消置位，绝不再向该 socket 写入任何属于 `T1` 的残留帧。
2. **在途包过滤（Client 侧）**：TCP 缓冲中可能已存在取消前发出的少量 `T1` 帧。客户端维护最近 32 个已打断的 `turn_id` 集合，对属于该集合的非 `aborted: true` 帧与旧 `activeAudioTurnId` 二进制包直接静默丢弃；当 `T1` 的 `aborted: true` 终帧到达时，仅在 `activeL2TurnId` 尚未被 `T2` 接管时更新状态至 `listening`/`idle`，绝不重开 `T1` 或清空新轮次气泡。
3. **幂等与自动隐式打断**：
   - 若客户端对已完成或不存在的 `turn_id` 发送 `abort`，服务端不报错，仅返回 `abort_ack(cancelled=false)`。
   - 若服务端在 `T1` 仍在运行时收到同一设备的新 `text_input`、上行 `audio_start`（或直发首包语音 Binary 帧）或 `vehicle_ignition_off`，服务端自动触发对 `T1` 的同款取消流程，再执行新动作。
4. **打断后的记忆持久化策略**：若 `T1` 在尚未吐出任何有效正文前被打断，不写入空 assistant 消息且跳过长期记忆提取；若已输出部分有效文本，写入 `conversations`（附注 `[interrupted]` 标记）以维持短期对话上下文连贯，但跳过异步长期记忆提取避免提炼残缺信息。

---

## 5. 多端路由规则与跨端状态同步

### 5.1 活跃端选举（Active Device Selection）
1. **会话表**：`ws_manager` 以 `device_id` 为键维护所有在线设备；同一 `device_id` 重复握手时，新连接接管会话，旧连接收到 WebSocket 关闭码 `4002`（`REPLACED_BY_NEW_SESSION`）。
2. **默认选举**：首位接入设备自动成为 `active_device_id`。
3. **交互抢占**：任一在线设备上报主动交互事件（`text_input`、上游语音流、`pet_head`、`shake`）时，自动切换为最新 `active_device_id`。
4. **车载高优先级**：当 `profile == "vehicle_esp32"` 设备上线并处于行车态（未熄火）时，`driving_mode` 置为 `true` 且其成为默认语音交互活跃端；收到 `vehicle_ignition_off` 或车载端离线后，`driving_mode` 自动置为 `false`，活跃端回退至最近活跃的其余在线设备（如 `pc_desktop` 或 `esp32_desk`）。
5. **离线交接**：若当前 `active_device_id` 断连或心跳超时，从剩余在线设备中按 `last_seen_at` 最新者自动继任；全部离线时 `active_device_id = null`。

### 5.2 定向单播 vs. 全局广播矩阵

| 下行消息类型 | 路由范围 | 设计理由 |
| :--- | :--- | :--- |
| `hello_ack`、`pong`、`abort_ack`、`error` | **单播**（仅触发该请求的连接） | 连接级/请求级控制信令，与其它端无关 |
| `intent`（L1/L2） | **单播**（仅触发本轮交互的 `source_device_id`） | 避免在桌面机器人摸头或说话时，另一房间的 PC 同步弹出气泡或乱动 |
| `audio_start` / Binary Audio / `audio_end` | **单播**（仅触发本轮交互的 `source_device_id`） | 防止多端扬声器同时播报产生回声与打扰 |
| `state_sync` | **全局广播**（所有在线设备） | 同步共享的“一脑”状态（当前情绪、精力、好感度、DND、驾驶模式、在线端列表），实现真正的跨端状态延续 |

---

## 6. P2（ESP32-S3）与 P3（车载形态）架构扩展点

为保证后续演进**零内核重写**，本架构在 P0/P1 即固化以下 4 个扩展点：

1. **音频编解码无侵入切换点（P2）**
   - `pipeline/audio_codec.py` 定义统一编解码器接口。P2 接入 `esp32_desk` 时，设备在 `hello.capabilities` 中声明 `"audio_in": "opus", "audio_out": "opus"`，核心编排器与 ASR/TTS 适配器内部仍以 16kHz PCM 为统一中间表示，仅在 Gateway 边界通过 `OpusCodec` 完成 20ms/60ms Opus 帧的编解码转换。
2. **极简动作语义 -> 舵机缓动插值（P2）**
   - `pet-core` 仅下发 6 种标准 `action` 枚举（`none` / `nod` / `shake_head` / `bounce` / `wiggle` / `sleep_curl`）。ESP32-S3 本地维护 2-DOF（俯仰 Pitch + 偏航 Yaw）金属齿舵机的目标轨迹与 Easing（如 Cubic Ease-In-Out）插值器，避免云端网络抖动导致舵机卡顿或扫齿。
3. **车载 IMU 与驾驶模式策略（P3）**
   - 硬件侧采用无电池 + 超级电容方案（断电时依靠超容供电完成 `vehicle_ignition_off` 上报与安全关机）及 ASA/ABS 耐高温外壳。
   - 6 轴 IMU 在 ESP32 本地做滤波与急刹/急弯阈值判定，仅上报标准 `event(name="shake", source="imu_6axis", payload={"intensity": ..., "reason": "hard_brake"|"sharp_turn"})`，直接命中 `pet-core` L1 反射引擎（`<100ms` 响应且不扣好感度）。
   - 当端侧检测到车载蓝牙或持续行车状态并以 `hello(profile="vehicle_esp32", capabilities.driving_mode_capable=true)` 握手上线（或已在线车机熄火后再次发起语音/`shake(source="imu_6axis")` 行车交互）时，`state_machine` 开启 `driving_mode = true`（严格复用现有协议与 6 种 `EventName`，不新增事件枚举）；收到 `vehicle_ignition_off` 或车机断连时关闭 `driving_mode`：
     - **Prompt 注入驾驶安全约束**：纯语音交互，禁止 Markdown/列表，单次回复严格精简（≤ 30 字 / 1~2 句短口语），语气温和克制。
     - **MCP 工具安全裁剪**：仅保留导航/播报等 `allowed_in_driving_mode=true` 的安全工具。
4. **按能力动态过滤的 MCP 工具注册表（P2/P3）**
   - `tools/mcp_registry.py` 在每轮 L2 构建工具列表前，根据当前连接设备的 `capabilities`（`screen`、`servo_dof`、`tools`）、`profile` 与 `driving_mode` 进行交集过滤，确保 LLM 只能看到当前躯壳物理上可执行、场景上允许的工具。
