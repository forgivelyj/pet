# AI 桌面宠物数据库设计与分阶段实施路线图 (`roadmap.md`)

> **文档定位**：本文档定义 `pet-core` 的权威 SQLite 数据模型、短期滑窗与异步长期记忆召回策略，以及面向多 Agent 并行开发的 **P0 / P1 / P2-P3 就绪阶段** 详细实施计划（含零文件重叠的并行分工矩阵、确定性离线 Mock 契约与可执行 DoD 验收标准）。  
> **配套文档**：[`docs/design/architecture.md`](./architecture.md) · [`docs/design/protocol.md`](./protocol.md) · [`req/doc/req.md`](../../req/doc/req.md)

---

## 1. SQLite 数据库设计与分层记忆架构

### 1.1 连接配置与初始化 (`pet-core/app/memory/db.py`)
- **默认数据库路径**：`./data/pet_core.db`（相对于 `pet-core/`，可通过环境变量 `PET_DB_PATH` 覆盖；测试环境使用 `:memory:` 或 `tmp_path / "test.db"`）。初始化时自动创建父目录。
- **连接初始化 PRAGMA**（每次打开连接必须执行）：
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  PRAGMA synchronous = NORMAL;
  ```
- **Schema DDL（与 `req/doc/req.md §4` 100% 逐字段一致）**：
  ```sql
  -- 1. 宠物全局状态表（跨端同步，单例 id = 1）
  CREATE TABLE IF NOT EXISTS pet_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      current_emotion TEXT NOT NULL DEFAULT 'idle',
      energy REAL NOT NULL DEFAULT 100.0,         -- 精力值 0~100
      affinity REAL NOT NULL DEFAULT 50.0,        -- 好感度 0~100
      dnd_mode INTEGER NOT NULL DEFAULT 0,        -- 0:正常, 1:免打扰
      last_active_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- 2. 短期对话历史表（滑动窗口）
  CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      turn_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      role TEXT NOT NULL,                         -- 'user' | 'assistant' | 'system'
      content TEXT NOT NULL,
      emotion TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- 3. 长期记忆事实表（异步提取）
  CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,                     -- 'preference' | 'fact' | 'schedule'
      content TEXT NOT NULL,
      importance INTEGER DEFAULT 1,               -- 1~5
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_accessed_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- 单例状态行幂等初始化
  INSERT OR IGNORE INTO pet_state (id) VALUES (1);

  -- 查询性能索引
  CREATE INDEX IF NOT EXISTS idx_conversations_recent
      ON conversations (created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_conversations_turn_id
      ON conversations (turn_id);
  CREATE INDEX IF NOT EXISTS idx_memories_category_rank
      ON memories (category, importance DESC, last_accessed_at DESC);
  ```
- **SQLite 与协议类型映射**：`pet_state.dnd_mode` 在 SQLite 存储 `0`/`1`，在 Python/JSON 协议层统一映射为 `bool`（`0 <-> False`，`1 <-> True`）。

### 1.2 短期对话滑动窗口策略 (`pet-core/app/memory/manager.py`)
- **跨端连续性**：查询短期对话历史时**不按 `device_id` 隔离**，统一按全局时间倒序拉取，确保在 PC 端聊完后切到桌面机器人或车机时记忆无缝延续（`device_id` 字段保留用于溯源与上下文标注）。
- **双阈值截断**：
  1. **条数上限**：默认 `MEMORY_WINDOW_MESSAGES = 20`（最近 10 轮 `user + assistant`）；
  2. **字符预算上限**：默认 `MEMORY_WINDOW_MAX_CHARS = 4000`（约 1500~2000 tokens）。从最新消息往前累加，超出预算则停止截断，最终反转为正序（最旧 -> 最新）注入 LLM `messages`。
- **数据落库**：每轮 L2 正常完成后写入 `user` 与 `assistant` 两条记录（`assistant.content` 存剥离 `[emotion|action]` 前缀后的纯正文，`assistant.emotion` 存解析出的情绪枚举）。若轮次在产出部分正文后被打断，正文追加 `" [interrupted]"` 写入，空正文不写入。

### 1.3 异步长期记忆提取与 Top-5 召回策略（P1 实现，P0 预留接口）

#### A. 异步提取（Zero-Latency Background Extraction）
- 每轮**完整未打断**的 L2 交互结束后，由 `orchestrator` 通过 `asyncio.create_task(memory_manager.extract_and_store_async(user_text, assistant_text))` 在后台异步执行，绝不阻塞当前轮次的 `is_final: true` 或音频收尾。
- **双模式提取器**：
  1. **LLM 提取模式**（当配置真实 LLM API Key 且 `MEMORY_EXTRACTOR_MODE != "heuristic"`）：调用轻量非流式 JSON Prompt，提取 0~3 条持久记忆 `{"category": "preference"|"fact"|"schedule", "content": "...", "importance": 1..5}`；异常时自动降级到规则模式。
  2. **确定性规则兜底模式**（`MockLLM` 或离线测试自动生效）：基于中英文正则模式提取结构化事实：
     - `preference`（`importance=4`）：正则 `我(?:最|很|非常|超|比较)?(?:喜欢|爱吃|爱喝|偏爱)`、`我(?:不|最不|讨厌)(?:喜欢|爱吃|爱喝)`、`I (?:really |mostly )?(?:like|love|prefer|dislike|hate) `（可确定性命中如 `"我最喜欢喝燕麦拿铁"`）
     - `fact`（`importance=4`）：正则 `我叫`、`我是`、`我住在`、`我的工作是`、`我在.+工作`、`My name is `、`I work (?:as|at) `
     - `schedule`（`importance=5`）：正则 `明天`、`后天`、`下周`、`每周`、`提醒我`、`点开会`、`评审会`、`Remind me `
- **幂等去重**：入库前与同 `category` 已有记忆做词元 Jaccard 相似度比对（阈值 `>= 0.75` 或完全子串包含）；若命中重复，仅更新 `importance = MAX(old, new)` 与 `last_accessed_at = CURRENT_TIMESTAMP`，避免记忆表膨胀。

#### B. Top-5 相关性召回（Pre-Turn Prompt Injection）
- 每轮 L2 开始前，从 `memories` 读取候选集（上限最近/高重要度 200 条），对用户输入 `query` 做零依赖双语分词（中文字符 2-gram + 英文/数字小写词元），计算综合得分：
  $$\text{score}(m, q) = 0.55 \cdot \text{overlap}(m, q) + 0.30 \cdot \frac{m.\text{importance}}{5.0} + 0.15 \cdot \frac{1}{1 + \Delta\text{days}(m.\text{last\_accessed\_at}) / 14.0}$$
  其中 $\text{overlap}(m, q) = \frac{|T(m) \cap T(q)|}{\max(1, \min(|T(m)|, |T(q)|))}$。
- **准入与排序**：保留满足 `overlap > 0` 或 `importance >= 4` 的记忆，按 `score` 降序取前 **Top 5**（`MEMORY_TOP_K = 5`）。
- **访问热度刷新与注入**：批量更新命中记忆的 `last_accessed_at = CURRENT_TIMESTAMP`，并以如下简洁段落注入 System Prompt：
  ```text
  [长期记忆（仅在自然相关时参考，不要生硬复述）]
  - [preference] 用户喜欢喝冰美式
  - [schedule] 明天下午3点有项目评审会
  ```

---

## 2. 阶段 P0：统一内核骨架 + PC 数字孪生原型（当前首要目标）

### 2.1 P0 目标范围与确定性离线测试保障
- **`pet-core`**：FastAPI WebSocket 网关、设备注册与 15s 心跳、L1 本地快反射（`<100ms`、0 Token、可注入时钟冷却）、L2 流式认知（立即 `thinking` 延迟掩盖 -> `[emotion:xxx|action:xxx]` 前缀实时剥离 -> 增量文本推送）、SQLite 初始化与短期滑窗记忆、独立 Python 模拟测试脚本 `scripts/sim_client.py`。
- **内置 `MockLLMAdapter` 兜底策略**：
  - 当环境变量 `LLM_PROVIDER=mock` 或 `LLM_API_KEY` 为空时，自动激活 `MockLLMAdapter`，无需外网或 Key 即可跑通 100% 端到端流式链路。
  - 行为规范：根据输入关键词确定性输出带合法前缀的流式 token（如含 `"累"` -> `[emotion:shy|action:wiggle]辛苦啦，先伸个懒腰喝口温水吧！`；含 `"开心"` -> `[emotion:happy|action:bounce]太好啦，听你这么说我也超开心！`；默认 -> `[emotion:happy|action:nod]我收到啦，随时都在桌面陪着你哦！`），每 token 间隔由 `MOCK_LLM_TOKEN_DELAY_MS`（默认 `20ms`）控制，且原生响应 `asyncio.CancelledError` 供打断测试。
  - 配置了 `LLM_API_KEY` 与 `LLM_BASE_URL` 时，切换 `OpenAICompatibleLLMAdapter`（基于 `httpx` SSE 流式请求 `/chat/completions`，`stream: true`）。
- **`pc-client`**：Tauri v2 无边框/透明/置顶悬浮窗（支持拖拽、非角色区穿透及纯浏览器降级预览）、HTML5 Canvas 极简矢量表情与动作渲染器（支持全部 8 种 `emotion` + 6 种 `action`，超额满足 P0 ≥ 5 种状态要求）、流式对话气泡、右键呼出可折叠 **Debug 硬件模拟器面板**（模拟摸头 / 模拟急刹车 `shake` / 模拟熄火 / 模拟打断 `abort` / 文字输入框 / 实时 WebSocket 报文日志窗）。

### 2.2 P0 环境变量模板 (`pet-core/.env.example`)
```dotenv
PET_CORE_HOST=0.0.0.0
PET_CORE_PORT=8765
PET_DB_PATH=./data/pet_core.db

# LLM 配置（LLM_API_KEY 留空时自动降级为内置 MockLLMAdapter）
LLM_PROVIDER=auto            # auto | openai | mock
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=
LLM_MODEL=gpt-4o-mini
LLM_TIMEOUT_SEC=10.0
MOCK_LLM_TOKEN_DELAY_MS=20

# P1 语音与记忆配置（P0 可保持默认）
ASR_PROVIDER=mock            # mock | openai
TTS_PROVIDER=mock            # mock | openai | edge
MOCK_ASR_DEFAULT_TEXT=你好，今天天气真不错
MEMORY_WINDOW_MESSAGES=20
MEMORY_WINDOW_MAX_CHARS=4000
MEMORY_EXTRACTOR_MODE=auto   # auto | llm | heuristic
MEMORY_TOP_K=5
```

### 2.3 P0 并行 Worker 分工与零文件重叠矩阵

为避免多 Agent 同时编辑同一文件导致冲突，P0 严格按 **3 个波次（Wave）** 执行，**同一波次内及跨所有 Worker 的文件归属完全互斥（Zero File Overlap）**：

#### Wave 1（基础底座 — 3 个 Worker 完全并行）

| Worker 名称 | 独占负责文件列表（Owned Files） | 核心交付与导出契约 |
| :--- | :--- | :--- |
| **`p0-core-foundation`** | `pet-core/pyproject.toml`<br>`pet-core/.env.example`<br>`pet-core/app/__init__.py`<br>`pet-core/app/config.py`<br>`pet-core/app/protocol/__init__.py`<br>`pet-core/app/protocol/schemas.py`<br>`pet-core/app/memory/__init__.py`<br>`pet-core/app/memory/db.py`<br>`pet-core/app/memory/manager.py`<br>`pet-core/tests/conftest.py`<br>`pet-core/tests/test_protocol.py`<br>`pet-core/tests/test_memory.py` | 1. 配置 `uv` 依赖（`fastapi`, `uvicorn[standard]`, `pydantic>=2.7`, `pydantic-settings`, `aiosqlite`, `httpx`, `websockets`, dev: `pytest`, `pytest-asyncio`）。<br>2. 严格按 `protocol.md` 实现全部枚举与帧模型及 `parse_client_frame()`。<br>3. 实现 `Database`（WAL + 3 表 + 索引 + 单例行）与 `MemoryManager`（读写 `pet_state`、写入 `conversations`、读取滑窗、预留 `recall_memories()` / `extract_and_store_async()` 接口）。 |
| **`p0-pc-tauri`** | `pc-client/src-tauri/Cargo.toml`<br>`pc-client/src-tauri/build.rs`<br>`pc-client/src-tauri/tauri.conf.json`<br>`pc-client/src-tauri/capabilities/default.json`<br>`pc-client/src-tauri/src/main.rs`<br>`pc-client/src-tauri/src/lib.rs` | 1. Tauri v2 工程初始化：无边框（`decorations: false`）、透明（`transparent: true`）、置顶（`alwaysOnTop: true`）、默认尺寸 `420x520`。<br>2. 实现 Rust 命令 `set_click_through(ignore: bool)`、`start_window_drag()` 与系统托盘（显示/隐藏、切换穿透锁定、退出）。 |
| **`p0-pc-base`** | `pc-client/package.json`<br>`pc-client/index.html`<br>`pc-client/tsconfig.json`<br>`pc-client/vite.config.ts`<br>`pc-client/src/styles.css`<br>`pc-client/src/types/protocol.ts`<br>`pc-client/src/platform/tauriBridge.ts`<br>`pc-client/src/ws/client.ts` | 1. React 18 + Vite + TypeScript + Vitest 工程脚手架。<br>2. `protocol.ts` 1:1 映射 `protocol.md` 所有类型与枚举。<br>3. `tauriBridge.ts` 封装原生拖拽/穿透/事件监听，并在纯浏览器环境安全降级。<br>4. `ws/client.ts` 实现 `PetWsClient`（`hello` 握手、15s `ping` 心跳、指数退避重连、`event`/`abort` 发送、增量 `intent` 回调、报文日志订阅）。 |

#### Wave 2（核心引擎与视觉/调试组件 — 4 个 Worker 完全并行）

| Worker 名称 | 独占负责文件列表（Owned Files） | 核心交付与导出契约 |
| :--- | :--- | :--- |
| **`p0-core-engine`** | `pet-core/app/engine/__init__.py`<br>`pet-core/app/engine/state_machine.py`<br>`pet-core/app/engine/reflex.py`<br>`pet-core/app/engine/stream_parser.py`<br>`pet-core/app/pipeline/__init__.py`<br>`pet-core/app/pipeline/llm_adapter.py`<br>`pet-core/tests/test_reflex_state.py`<br>`pet-core/tests/test_stream_parser.py` | 1. `StateMachine`：内存+SQLite 持久化状态管理、边界裁剪、被动精力恢复循环；接受注入式异步回调 `on_state_change: Callable[[PetStateSnapshot], Awaitable[None]] \| None = None`（**严禁直接导入 `ws_manager.py`**，保证与 `p0-core-gateway` 零耦合）。<br>2. `ReflexEngine`：按 `protocol.md §6.2` 实现 5 类 L1 规则及可注入时钟的冷却器（0 LLM 调用）。<br>3. `StreamParser`：三态流式 `[emotion\|action]` 前缀剥离、畸形/超长/超时回退、标点增量断句器。<br>4. `LLMAdapter`：`OpenAICompatibleLLMAdapter` + `MockLLMAdapter` + 工厂函数 `create_llm_adapter(settings)`。 |
| **`p0-core-gateway`** | `pet-core/app/gateway/__init__.py`<br>`pet-core/app/gateway/ws_manager.py`<br>`pet-core/tests/test_ws_manager.py` | 实现 `DeviceSession` 与 `ConnectionManager`：10s 握手校验、音频编码降级协商、同名 `device_id` 顶替（`4002`）、`send_lock` 写串行化、15s/45s 心跳巡检（`4000`）、活跃端选举、`send_json`/`send_bytes`/`broadcast_state`。 |
| **`p0-pc-renderer`** | `pc-client/src/renderer/animations.ts`<br>`pc-client/src/renderer/PetCanvas.tsx`<br>`pc-client/src/renderer/SpeechBubble.tsx` | 1. `animations.ts`：参数化极简矢量眼睛与身体缓动状态机（8 种 `Emotion` + 6 种 `Action` + 自动眨眼与呼吸）。<br>2. `PetCanvas.tsx`：HTML5 Canvas 60fps 渲染、点击头部触发 `pet_head`（默认 `intensity: 0.7`）、拖拽移动、右键回调、非角色透明区域穿透信号回调。<br>3. `SpeechBubble.tsx`：支持流式增量文本打字展示、`thinking` 动画指示、L1/L2 标记与空闲淡出。 |
| **`p0-pc-debug`** | `pc-client/src/debug/DebugPanel.tsx` | 右键菜单呼出、可折叠的硬件模拟器面板：提供「模拟摸头 (`pet_head`, 默认 `intensity: 0.7`)」「模拟急刹车 (`shake`, `reason: "hard_brake"`)」「模拟熄火 (`vehicle_ignition_off`)」「模拟打断 (`abort`)」「DND 切换」「系统空闲模拟」「文字输入框」以及带方向/时间/过滤器的实时 WebSocket 报文日志窗。 |

#### Wave 3（端到端装配与验收 — 2 个 Worker 完全并行）

| Worker 名称 | 独占负责文件列表（Owned Files） | 核心交付与导出契约 |
| :--- | :--- | :--- |
| **`p0-core-integration`** | `pet-core/app/engine/orchestrator.py`<br>`pet-core/app/main.py`<br>`pet-core/scripts/sim_client.py`<br>`pet-core/tests/test_ws_e2e.py` | 1. `Orchestrator`：装配 `StateMachine`（注入 `ws_manager.broadcast_state` 作为 `on_state_change` 回调）、`ReflexEngine`、`StreamParser`、`LLMAdapter`、`MemoryManager`、`ConnectionManager`，实现 `turn_id` 分配、立即 `thinking` 掩盖、流式增量推送、`abort` 协程取消与 `state_sync` 广播。<br>2. `main.py`：FastAPI `lifespan`、`/ws/pet`、`/health`。<br>3. `sim_client.py`：支持 `--spawn-server --check-p0` 一键执行握手/L1 摸头测速/L2 流式对话/打断自测。 |
| **`p0-pc-integration`** | `pc-client/src/main.tsx`<br>`pc-client/src/App.tsx`<br>`pc-client/src/__tests__/ws_client.test.ts` | 1. `App.tsx`：组合 `PetWsClient`、`PetCanvas`、`SpeechBubble`、右键上下文菜单与 `DebugPanel`，完整实现 `protocol.md §3.5`（含 L1/L2 共存与 `aborted` 防重开逻辑）增量文本拼接与状态同步。<br>2. Vitest 自动化测试：验证增量 `intent` 拼接、L1-during-L2 不中断、打断残留包过滤、重连与心跳逻辑。 |

### 2.4 P0 可执行验收标准（Executable DoD）

以下每条命令必须在干净环境中（无需配置任何外部 LLM API Key，使用内置 `MockLLMAdapter`）全部通过：

1. **后端单元与端到端测试全绿**：
   ```bash
   cd /home/antigravity/forgivelyj/pet/pet-core && uv run pytest -v
   ```
   - 必须覆盖并断言：
     - 协议校验：`req/doc/req.md` 中的原始 `hello`/`event`/`intent`/`abort`/`ping` JSON 示例 100% 校验通过。
     - L1 快反射：发送 `pet_head` / `shake` 后在 `< 100ms` 内返回 `intent(source_layer="L1", is_final=True)`，且 `llm_adapter.call_count == 0`；冷却期内重复发送被静默抑制。
     - L2 延迟掩盖与流式解析：发送 `text_input` 后，首帧 `intent` 必为 `seq=0, emotion="thinking", is_final=False`（耗时 `< 50ms`）；后续流式帧解析出 `[emotion|action]` 并在 `seq >= 2` 保持 `action="none"`，增量拼接结果等于预期全文且不残留 `[emotion:...]` 原始标签；畸形/缺失前缀安全回退到 `idle/none`。
     - SQLite 持久化：启动后 `pet_state` 存在 `id=1` 行；交互后 `energy`/`affinity` 与 `conversations` 落库可查。
2. **独立模拟客户端 P0 全链路自测通过**（`sim_client.py` 支持 `--spawn-server` 自起临时 uvicorn，或 `--url ws://127.0.0.1:8765/ws/pet` 连接已运行服务）：
   ```bash
   cd /home/antigravity/forgivelyj/pet/pet-core && uv run python scripts/sim_client.py --spawn-server --check-p0
   ```
   - 自动验证：① WS 握手收到 `hello_ack`；② `pet_head` 端到端往返 `< 200ms` 且 `source_layer == "L1"`；③ `text_input` 立刻收到 `thinking`，随后收到切换情绪的增量 `intent` 与 `is_final: true`；④ `ping` -> `pong` 正常；⑤ `abort` 收到 `abort_ack`。
3. **PC 客户端类型检查、单测与前端构建通过**：
   ```bash
   cd /home/antigravity/forgivelyj/pet/pc-client && pnpm exec tsc --noEmit && pnpm test --run && pnpm build
   ```
4. **Rust / Tauri 宿主编译检查**（在安装 WebKitGTK/GTK 系统依赖的环境中）：
   ```bash
   cargo check --manifest-path /home/antigravity/forgivelyj/pet/pc-client/src-tauri/Cargo.toml
   ```
   *(注：若无桌面 GTK 系统库的纯容器 CI 环境下，需记录依赖缺失提示并通过 Vite Web 预览完成浏览器端与 `pet-core` 的实时联调验证。)*

---

## 3. 阶段 P1：流式语音闭环、Barge-in、长期记忆与 PC 环境感知

### 3.1 P1 目标范围与确定性离线测试保障
- **流式 ASR & TTS 适配器**（均遵循 16kHz / 16-bit signed LE / Mono PCM 基准）：
  - `asr_adapter.py`：`ASRAdapter` ABC + 可插拔 OpenAI/流式实现 + **`MockASRAdapter`**（确定性契约：接收 16kHz s16le Mono PCM 二进制流并计算总时长与 RMS 能量；若时长 `< 60ms`（`< 1920B`）或 `RMS < 50`（如全零静音帧），返回空串 `""` 用于验证静音不触发 LLM；否则返回环境变量 `MOCK_ASR_DEFAULT_TEXT`（默认 `"你好，今天天气真不错"`），并支持单测构造函数 `fixed_text` 覆写）。
  - `tts_adapter.py`：`TTSAdapter` ABC + 可插拔 Edge-TTS / OpenAI PCM 实现 + **`MockSynthTTSAdapter`**（将每段断句文本流式合成为合法的 16kHz/16-bit/Mono PCM 20ms=640B 柔和正弦包络音频块，支持即时 `CancelledError` 取消，保证离线环境也能测通真实 Web Audio 播放与 Barge-in 静音！）。
- **端到端耗时埋点**（Core 控制台结构化日志输出）：
  - 每轮交互打印单行结构化指标：`[turn_metrics] turn_id=... asr_ms=... llm_first_token_ms=... tts_first_chunk_ms=... e2e_first_audio_ms=... e2e_total_ms=... aborted=...`，目标 `e2e_first_audio_ms < 1500ms`。
- **全链路 Barge-in**：语音播放期间点击打断或再次发起语音输入（上行 `audio_start` 亦触发隐式打断），PC Web Audio 队列 `< 10ms` 瞬时清空静音并发送 `abort`，Core 取消 LLM/TTS 协程并按 `protocol.md §3.6` 下发 `audio_end(aborted)` + 轮次终结 `intent(is_final=true, aborted=true)` + `abort_ack`。
- **后台异步长期记忆提取与 Top-5 召回**：按本文件 §1.3 实现，确保第 N 轮提到的偏好/事实/日程在第 N+1 轮被自动召回注入 System Prompt。
- **PC 低成本环境感知**：Rust `env_monitor.rs` 每 5 秒低开销轮询，全屏应用触发 `dnd_changed(enabled=true, reason="fullscreen_app")`，系统空闲 `>= 900s`（15 分钟）触发 `system_idle(enabled=true, idle_seconds=...)` 进入 `sleepy` 状态，恢复操作后自动唤醒。

### 3.2 P1 并行 Worker 分工与零文件重叠矩阵

#### Rust ↔ TypeScript 环境感知事件契约（`p1-pc-env-monitor` 与 `p1-pc-voice-ui` 共同遵循）
`env_monitor.rs` 仅在状态翻转时（边沿触发，避免每 5 秒刷屏）向前端发送以下两个 Tauri 事件，前端 `tauriBridge.ts` 监听并原样映射为 WS `event(source="os_monitor")`：
- **`pet://dnd_changed`**：
  ```json
  { "enabled": true, "reason": "fullscreen_app", "timestamp": 1765768800 }
  ```
- **`pet://system_idle`**：
  ```json
  { "enabled": true, "idle_seconds": 900, "timestamp": 1765768800 }
  ```

#### Wave 1（核心能力扩展 — 4 个 Worker 完全并行，0 重叠）

| Worker 名称 | 独占负责文件列表（Owned Files） | 核心交付 |
| :--- | :--- | :--- |
| **`p1-core-audio`** | `pet-core/app/pipeline/audio_codec.py`<br>`pet-core/app/pipeline/asr_adapter.py`<br>`pet-core/app/pipeline/tts_adapter.py`<br>`pet-core/tests/test_audio_pipeline.py` | 1. `AudioCodec` ABC + `Pcm16kCodec`（校验 16kHz/s16le/Mono 偶数字节对齐与 20ms/60ms 分包）。<br>2. `ASRAdapter` + `MockASRAdapter`（静音 `<60ms` / `RMS<50` 返回 `""`，有声返回 `MOCK_ASR_DEFAULT_TEXT`）+ OpenAI 兼容适配。<br>3. `TTSAdapter` + `MockSynthTTSAdapter`（输出 640B/20ms 合法 PCM）+ 可插拔真实流式 TTS 适配。 |
| **`p1-core-memory`** | `pet-core/app/memory/manager.py`<br>`pet-core/tests/test_long_term_memory.py` | 实装异步记忆提取（LLM + 确定性规则兜底 + Jaccard 去重）与 Top-5 复合打分召回 + `last_accessed_at` 更新 + 单元测试。 |
| **`p1-pc-audio`** | `pc-client/src/ws/audio.ts`<br>`pc-client/src/__tests__/audio_queue.test.ts` | 1. `PcmAudioPlayer`：Web Audio API 16kHz PCM 流式入队无缝调度播放、`flushAndStop()` 瞬时静音清空。<br>2. `PcmMicRecorder`：`getUserMedia` 采集并重采样为 16kHz s16le Mono PCM（20ms=640B 切片）回调发送。 |
| **`p1-pc-env-monitor`** | `pc-client/src-tauri/src/env_monitor.rs`<br>`pc-client/src-tauri/src/lib.rs`<br>`pc-client/src-tauri/Cargo.toml` | 定义跨平台 `EnvironmentProbe` trait（Windows/macOS/Linux 实现与安全降级），每 5 秒检测全屏应用与 `>= 900s` 系统空闲，按上述 JSON 契约边沿触发发送 `pet://dnd_changed` 与 `pet://system_idle` Tauri 事件。 |

#### Wave 2（流式语音与环境感知装配 — 2 个 Worker 完全并行，0 重叠）

| Worker 名称 | 独占负责文件列表（Owned Files） | 核心交付 |
| :--- | :--- | :--- |
| **`p1-core-voice-orchestrator`** | `pet-core/app/engine/orchestrator.py`<br>`pet-core/app/main.py`<br>`pet-core/app/config.py`<br>`pet-core/scripts/sim_client.py`<br>`pet-core/tests/test_audio_barge_in.py` | 1. `/ws/pet` 处理 `audio_start`（含隐式打断与 `UNSUPPORTED_CODEC` 校验）/ Binary PCM / `audio_end` 上行流 -> ASR（含空转写静音复位）-> L2 -> 标点断句并发 TTS -> 下行 `audio_start` + 640B PCM Binary + `audio_end` -> 轮次终结 `intent(is_final=true)`。<br>2. 打印每轮耗时埋点（`asr_ms` / `llm_first_token_ms` / `tts_first_chunk_ms` / `e2e_first_audio_ms` / `e2e_total_ms`）。<br>3. 接入异步长期记忆提取与 Top-5 召回。<br>4. 端到端语音 + Barge-in 自动化测试与 `sim_client.py --spawn-server --check-p1`。 |
| **`p1-pc-voice-ui`** | `pc-client/src/ws/client.ts`<br>`pc-client/src/platform/tauriBridge.ts`<br>`pc-client/src/debug/DebugPanel.tsx`<br>`pc-client/src/App.tsx` | 1. `PetWsClient` 接入 Binary 帧收发与 `audio_start`/`audio_end` `turn_id` 关联。<br>2. 绑定 `PcmAudioPlayer` 与 `PcmMicRecorder`（按住说话 PTT 按钮 + 模拟语音测试按钮），点击「打断」或重新说话时 `<10ms` 瞬时清空音频队列。<br>3. 监听 `pet://dnd_changed` 与 `pet://system_idle` 事件并映射上报 WS `event(source="os_monitor")`。 |

### 3.3 P1 可执行验收标准（Executable DoD）
1. **流式语音闭环与首音延迟断言**：
   ```bash
   cd /home/antigravity/forgivelyj/pet/pet-core && uv run pytest tests/test_audio_pipeline.py tests/test_audio_barge_in.py tests/test_long_term_memory.py -v
   cd /home/antigravity/forgivelyj/pet/pet-core && uv run python scripts/sim_client.py --spawn-server --check-p1
   ```
   - 断言：上行 16kHz PCM Binary 触发 ASR -> L2 -> 下行 `audio_start` + 多个 640B（20ms 16kHz s16le Mono）PCM Binary 帧 + `audio_end` -> `intent(is_final=True)`；Mock 模式下 `e2e_first_audio_ms < 500ms`（真实模型目标 `< 1500ms`）；全零静音上行不触发 LLM；控制台完整输出 4 项耗时埋点。
2. **Barge-in 端到端取消断言**：在收到首个 TTS Binary 帧后立即发送 `abort(turn_id, reason="user_barge_in")`，断言服务端 `< 100ms` 内停止后续 PCM 下发并返回 `audio_end(reason="aborted")`、`intent(is_final=True, aborted=True)` 与 `abort_ack(cancelled=True)`，且无任何泄露的 `asyncio.Task`。
3. **长期记忆跨轮召回断言**：第 1 轮输入 `"我最喜欢喝燕麦拿铁"`，等待异步后台任务完成后 `memories` 表新增 `category="preference"` 记录；第 2 轮输入 `"推荐我喝点什么"` 时，Top-5 召回命中该条记忆并注入 LLM System Prompt，同时刷新 `last_accessed_at`。
4. **PC 环境感知与语音 UI 测试**：
   ```bash
   cd /home/antigravity/forgivelyj/pet/pc-client && pnpm exec tsc --noEmit && pnpm test --run && pnpm build
   ```
   - 断言：收到 `dnd_changed(enabled=true)` 后核心进入 `dnd_mode=true` 且文本回复不推 TTS 音频；收到 `system_idle(idle_seconds=900)` 后宠物进入 `sleepy` + `sleep_curl`。

---

## 4. 阶段 P2 / P3 就绪度（Readiness）与嵌入式接入契约

在 P2 实体硬件板卡与 P3 车载外壳进入固件烧录前，先在 `pet-core` 侧完成全部内核就绪能力与硬件接入契约，保证硬件联调时内核零改动。

### 4.1 P2/P3 内核就绪并行分工（2 波次，0 文件重叠）

#### Wave 1（编解码与 MCP 注册表 — 2 个 Worker 完全并行，0 重叠）

| Worker 名称 | 独占负责文件列表（Owned Files） | 核心交付 |
| :--- | :--- | :--- |
| **`p23-audio-opus`** | `pet-core/app/pipeline/audio_codec.py`<br>`pet-core/tests/test_opus_codec.py` | 补齐 `OpusCodec`（16kHz Mono，20ms/60ms 裸 Opus 包编解码接口；若宿主未安装 `libopus` 则握手协商降级回退 `pcm_16k`，强发 `audio_start(codec="opus")` 时返回 `UNSUPPORTED_CODEC`），实现按 `hello.capabilities.audio_in/out` 动态切换编解码器。 |
| **`p23-mcp-registry`** | `pet-core/app/tools/__init__.py`<br>`pet-core/app/tools/mcp_registry.py`<br>`pet-core/tests/test_mcp_registry.py` | 实现 `MCPToolRegistry`：支持注册工具声明（`required_screen`、`min_servo_dof`、`required_tool_tags`、`allowed_profiles`、`allowed_in_driving_mode`），并按活跃设备 `capabilities` + `driving_mode` 动态过滤输出给 LLM 的工具 Schema。 |

#### Wave 2（驾驶模式策略与工具装配 — 1 个 Worker 串行收口）

| Worker 名称 | 独占负责文件列表（Owned Files） | 核心交付 |
| :--- | :--- | :--- |
| **`p23-driving-mode`** | `pet-core/app/gateway/ws_manager.py`<br>`pet-core/app/engine/state_machine.py`<br>`pet-core/app/engine/orchestrator.py`<br>`pet-core/tests/test_driving_mode.py` | 1. 严格在既有 6 种 `EventName` 内完成驾驶模式切换：`ws_manager` 在 `hello(profile="vehicle_esp32", driving_mode_capable=true)` 上线或已连接车机发起语音/`shake(source="imu_6axis")` 时激活 `driving_mode=true` 并提升为语音活跃端；收到 `vehicle_ignition_off` 或车机断开连接时关闭 `driving_mode=false` 并将 `active_device_id` 交还最近活跃的 `pc_desktop`/`esp32_desk`。<br>2. 驾驶模式启用精简纯语音 System Prompt 策略（回复严格 `<= 30` 字、禁用 Markdown/列表、安全优先）并联动 `MCPToolRegistry` 过滤非驾驶安全工具。 |

### 4.2 嵌入式客户端接入契约（P2 ESP32-S3 & P3 车载固件规范）

| 维度 | P2 实体桌面机器人 (`esp32_desk`) | P3 车载独立形态 (`vehicle_esp32`) |
| :--- | :--- | :--- |
| **硬件基线** | ESP32-S3（推荐 8MB PSRAM）、I2S 麦克风 + 功放喇叭、OLED/LCD 小屏、2 自由度（Pitch/Yaw）金属齿舵机、电容触摸传感器 | ESP32-S3、**无电池 + 超级电容**（ACC 断电后维持 3~5s 上报 `vehicle_ignition_off` 并优雅下电）、**ASA/ABS 耐高温外壳**、6 轴 IMU、车载蓝牙检测 |
| **`hello` 握手声明** | `profile: "esp32_desk"`, `audio_in: "opus"`, `audio_out: "opus"`, `screen: true`, `servo_dof: 2` | `profile: "vehicle_esp32"`, `audio_in: "opus"`, `audio_out: "opus"`, `screen: false`（或极简状态灯）, `servo_dof: 0~2`, `driving_mode_capable: true` |
| **内存与网络预算** | 单 WebSocket 连接；JSON 接收缓冲区 `>= 2 KB`；每帧 20ms Opus 约 `40~120 B`，音频环形队列建议 `16~32 KB`（约 1~2s 抗抖动缓冲） | 同左，适配 4G 热点/弱网（Opus 16~24 kbps）；支持 15s 心跳 + 指数退避断线重连 |
| **本地反射与执行** | 1. 触摸传感器本地防抖 -> 上报 `event(name="pet_head", source="touch_sensor")`；<br>2. 收到 `intent` 后本地执行矢量眼渲染（复用 `pc-client/src/renderer/animations.ts` 参数模型）与 **2-DOF 舵机 Cubic Easing 缓动插值**；<br>3. 本地 VAD 触发打断时立即清空 I2S DMA 缓冲并发送 `abort`。 | 1. 6 轴 IMU 本地低通滤波与急刹/急弯阈值判定 -> 仅上报 `event(name="shake", source="imu_6axis", payload={"intensity": ..., "reason": "hard_brake"\|"sharp_turn"})`；<br>2. ACC 断电（超容供电窗口）立即上报 `event(name="vehicle_ignition_off", source="can_bus")`；<br>3. 全程纯语音驾驶模式交互。 |

### 4.3 P2/P3 就绪度可执行验收标准
```bash
cd /home/antigravity/forgivelyj/pet/pet-core && uv run pytest tests/test_opus_codec.py tests/test_mcp_registry.py tests/test_driving_mode.py -v
```
- 断言：① `audio_codec` 正确识别 `pcm_16k` 与 `opus` 编解码路由；② `MCPToolRegistry` 对 `pc_desktop` 暴露桌面工具，对 `esp32_desk` 隐藏桌面工具，对 `vehicle_esp32`（驾驶模式）仅保留驾驶安全工具；③ `vehicle_esp32` 连接后自动激活 `driving_mode=true`、System Prompt 包含精简语音约束，收到 `vehicle_ignition_off` 后下发 `sleepy`/`sleep_curl` 并关闭 `driving_mode`。
