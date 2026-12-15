# AI 桌面宠物（一脑多端）产品需求与技术架构文档

> **文档用途**：本需求文档用于指导 AI 编码助手（如 Antigravity）及开发者进行项目初始化、架构搭建与分阶段迭代。  
> **核心演进路线**：`P0 统一内核 + PC 数字孪生桌宠` $\rightarrow$ `P1 语音闭环与长期记忆` $\rightarrow$ `P2 ESP32 实体桌面机器人` $\rightarrow$ `P3 车载独立形态`。

---

## 1. 项目愿景与核心架构原则

本项目旨在打造一个具有低打扰陪伴感、即时行为反馈与跨端记忆延续能力的 AI 桌面宠物。为避免后续从 PC 端迁移至 ESP32 实体机和车载场景时推翻重写，系统采用 **“一脑多端（Pet Core + 异构躯壳）”** 架构。

### 1.1 架构拓扑
```text
                ┌──────────────────────────────────────────────┐
                │        Pet Core (Python / FastAPI 统一内核)    │
                │  Gateway │ 状态与反射引擎 │ 流式语音管线 │ 记忆库  │
                └───────────────────────┬──────────────────────┘
                                        │ 单一全双工 WebSocket
                                        │ Text Frame (JSON) + Binary Frame (Audio)
          ┌─────────────────────────────┼─────────────────────────────┐
          ▼                             ▼                             ▼
┌───────────────────┐         ┌───────────────────┐         ┌───────────────────┐
│  PC 软件端 (P0/P1) │         │ 实体桌面机器人 (P2)│         │   车载实体端 (P3)  │
│ Tauri v2 + Canvas │         │ ESP32-S3 + 屏/舵机 │         │ ESP32 + IMU/蓝牙   │
│ 兼任硬件状态模拟器  │         │ 物理触摸 + 语音    │         │ 无电池/耐高温方案   │
└───────────────────┘         └───────────────────┘         └───────────────────┘
```

### 1.2 防返工硬性约束（Non-Negotiable Constraints）
1. **大脑与躯壳彻底解耦**：`Pet Core` 严禁包含任何 UI 渲染代码、像素坐标或具体舵机角度。内核仅下发**抽象情绪与行为意图**，由各终端本地反射层自行翻译执行。
2. **向下兼容嵌入式通信**：PC 端必须严格遵守 ESP32 的通信标准——采用**单一 WebSocket 连接**（JSON 文本帧传控制信令，Binary 帧传音频流）。
3. **统一音频基准格式**：全链路统一使用 **16kHz、16-bit、单声道（Mono）**。P0/P1 局域网阶段直接传输原始 `PCM`，预留 `Opus`（20ms/60ms 帧）编解码开关以适配后续 ESP32 与车载 4G 网络。
4. **流式首音优化与打断机制（Barge-in）**：
   - 严禁等待大模型输出完整 JSON 后再播放语音。大模型流式输出必须在最开头吐出极短的元数据前缀（如 `[emotion:happy|action:nod]`），随后直接流式输出口语文本，按标点切片送入流式 TTS。
   - 每轮交互分配唯一 `turn_id`。端侧触发打断时，立即清空本地音频缓冲并发送 `abort` 信令，内核随即取消正在进行的 LLM 与 TTS 协程。

---

## 2. 技术栈与仓库结构

### 2.1 技术栈选型
| 模块 | 技术选型 | 说明 |
| :--- | :--- | :--- |
| **后端内核 (`pet-core`)** | Python 3.11+, FastAPI, Uvicorn, Pydantic v2, aiosqlite | 异步高并发，原生契合 AI/语音/MCP 生态 |
| **持久化存储** | SQLite（单文件） | 零外部中间件依赖，易于单机部署与备份 |
| **PC 客户端 (`pc-client`)** | Tauri v2 (Rust + TypeScript + React/Vite) | 跨 Win/macOS，常驻内存低，原生支持透明置顶与鼠标穿透 |
| **PC 视觉渲染** | HTML5 Canvas / PixiJS（P0 采用极简矢量表情或序列帧） | 极简矢量眼睛逻辑后续可直接复用到 ESP32 小屏 |
| **工具扩展** | MCP (Model Context Protocol) Client | 按终端 `capabilities` 动态过滤可用工具 |

### 2.2 Monorepo 目录结构规范
```text
ai-desktop-pet/
├── docs/
│   └── 需求文档.md                 # 本文档
├── pet-core/                      # Python 统一后端内核
│   ├── app/
│   │   ├── main.py                # FastAPI 入口与生命周期管理
│   │   ├── config.py              # 环境变量与模型配置 (.env)
│   │   ├── protocol/
│   │   │   └── schemas.py         # Pydantic 通信协议模型
│   │   ├── gateway/
│   │   │   └── ws_manager.py      # 多端连接管理、心跳、活跃端路由
│   │   ├── engine/
│   │   │   ├── state_machine.py   # 宠物状态机（情绪/精力/防打扰冷却）
│   │   │   ├── reflex.py          # L1 本地快反射规则（0 Token 消耗）
│   │   │   └── stream_parser.py   # 流式 [emotion|action] 前缀解析与断句器
│   │   ├── pipeline/
│   │   │   ├── llm_adapter.py     # 可替换 LLM 适配器（支持 OpenAI 兼容接口）
│   │   │   ├── asr_adapter.py     # 可替换流式 ASR 适配器
│   │   │   └── tts_adapter.py     # 可替换流式 TTS 适配器
│   │   └── memory/
│   │       ├── db.py              # SQLite 连接与初始化
│   │       └── manager.py         # 短期滑窗 + 异步长期记忆提取
│   ├── tests/                     # 协议与管线单元测试
│   ├── pyproject.toml
│   └── .env.example
└── pc-client/                     # Tauri v2 PC 桌面端（含硬件模拟器）
    ├── src-tauri/                 # Rust 宿主（透明窗、置顶、托盘、系统空闲检测）
    └── src/
        ├── ws/                    # WebSocket 客户端与音频流播放/采集
        ├── renderer/              # 桌宠渲染层（状态动画、表情切换、气泡）
        └── debug/                 # 硬件模拟器面板（模拟摸头/急刹/熄火/打断）
```

---

## 3. 统一通信协议规范（WebSocket）

连接地址：`ws://<host>:<port>/ws/pet`

### 3.1 文本帧（JSON 信令）

#### 1. 设备注册 (`Client -> Core`)
连接建立后第一条消息必须为 `hello`，声明设备形态与物理能力。
```json
{
  "type": "hello",
  "device_id": "pc_main_01",
  "profile": "pc_desktop",
  "capabilities": {
    "audio_in": "pcm_16k",
    "audio_out": "pcm_16k",
    "screen": true,
    "servo_dof": 0
  }
}
```

#### 2. 感知事件上报 (`Client -> Core`)
统一封装 PC 鼠标交互、未来 ESP32 触摸、车载 IMU 传感器及文本输入事件。
```json
{
  "type": "event",
  "name": "pet_head",
  "source": "mouse_click",
  "payload": {
    "intensity": 0.7,
    "text": null
  },
  "timestamp": 1765768800
}
```
*标准事件名约定*：`text_input`（文字对话）、`pet_head`（摸头）、`shake`（剧烈晃动/急刹）、`vehicle_ignition_off`（车辆熄火）、`system_idle`（电脑长时间无操作）、`dnd_changed`（全屏/免打扰状态变更）。

#### 3. 意图与状态指令下发 (`Core -> Client`)
```json
{
  "type": "intent",
  "turn_id": "t_20261215_001",
  "emotion": "happy",
  "action": "nod",
  "speech_text": "刚忙完这一段吗？要不要喝口水歇两分钟？",
  "is_final": false
}
```
*标准枚举约定*：
- `emotion`: `idle`, `happy`, `listening`, `thinking`, `sleepy`, `dizzy`, `surprised`, `shy`
- `action`: `none`, `nod`, `shake_head`, `bounce`, `wiggle`, `sleep_curl`

#### 4. 交互打断 (`Client -> Core`)
```json
{
  "type": "abort",
  "turn_id": "t_20261215_001",
  "reason": "user_barge_in"
}
```

#### 5. 心跳保活 (`Bidirectional`)
每 15 秒发送 `{"type": "ping"}`，对端回复 `{"type": "pong"}`。

### 3.2 二进制帧（Audio Binary Frame）
- **上行 (`Client -> Core`)**：麦克风采集的 16kHz/16-bit/Mono PCM 音频块（建议每包 20ms~60ms）。
- **下行 (`Core -> Client`)**：TTS 流式合成的同规格音频块，端侧按序入队播放；收到 `abort` 或新 `turn_id` 时立即清空播放队列。

---

## 4. 数据库设计（SQLite）

```sql
-- 1. 宠物全局状态表（跨端同步）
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
```

---

## 5. 分阶段功能需求与验收标准

### 阶段 P0：统一内核骨架 + PC 数字孪生原型（当前首要目标）
**目标**：跑通全链路异步通信、L1/L2 双层解耦、流式标签解析与 PC 透明桌宠基础形态。

- [ ] **Pet Core 基础服务**
  - 实现 FastAPI WebSocket 网关，支持设备注册、心跳与多端在线状态维护。
  - 实现 **L1 反射引擎**：收到 `pet_head`、`shake` 等高频事件时，在 100ms 内直接下发 `intent`（不调用 LLM），并附带冷却时间控制。
  - 实现 **L2 认知引擎**：接入 OpenAI 兼容流式接口，通过 System Prompt 约束模型在回复最开头输出 `[emotion:xxx|action:xxx]`，由 `stream_parser.py` 实时剥离并第一时间推送给客户端，随后流式推送文本。
  - 实现 **延迟掩盖**：触发 L2 推理瞬间，立即向端侧下发 `emotion: thinking` 状态。
- [ ] **PC 桌面端（Tauri v2）**
  - 无边框、背景透明、置顶悬浮窗，支持鼠标拖拽移动与非角色区域鼠标穿透。
  - 极简矢量眼睛/角色渲染器，至少支持 5 种基础状态切换（`idle`, `happy`, `thinking`, `sleepy`, `dizzy`）及文字气泡展示。
  - **内置硬件模拟器面板**（右键菜单呼出，可折叠）：提供「模拟摸头」「模拟急刹车(shake)」「模拟熄火」「模拟打断(abort)」「文字输入框」以及实时 WebSocket 报文日志窗。
- **P0 验收标准（DoD）**：
  1. 启动 `pet-core` 与 `pc-client` 后自动握手成功。
  2. 点击模拟器「摸头」在 200ms 内触发开心动画且控制台确认未调用 LLM。
  3. 发送文本对话，角色立刻进入 `thinking` 状态，随后首字响应时同步切换情绪并流式展示气泡。

### 阶段 P1：流式语音闭环、分层记忆与防打扰
- [ ] 接入流式 ASR 与 TTS 适配器（支持按标点切片流式合成，下发 16kHz PCM 二进制流）。
- [ ] 在 Core 控制台输出每轮交互的耗时埋点（`ASR` / `LLM 首字` / `TTS 首包` / `端到端总耗时`），目标首音延迟 $< 1.5\text{s}$。
- [ ] 实现打断机制（Barge-in）：播放语音时点击打断或再次说话，端侧立即静音且服务端取消协程。
- [ ] 实现后台异步长期记忆提取（每轮对话结束后异步写入 `memories` 表，下轮按关键词/相关性召回 Top 5 注入 Prompt）。
- [ ] 实现 PC 端低成本环境感知：检测全屏应用自动开启 `dnd_mode`，检测系统空闲超过 15 分钟自动进入 `sleepy` 状态。

### 阶段 P2：ESP32-S3 实体桌面机器人接入（预留规划）
- [ ] 基于 ESP32-S3（带麦、功放、小屏、2 自由度金属齿舵机）实现同款 WebSocket 客户端。
- [ ] 音频传输切换为 Opus 编码，端侧实现本地舵机缓动插值（Easing）与屏幕表情渲染。

### 阶段 P3：车载独立形态扩展（预留规划）
- [ ] 硬件切为无电池 + 超级电容方案、ASA/ABS 耐高温外壳，接入 6 轴 IMU 本地判定急刹/过弯事件并上报 `shake`。
- [ ] 检测到车载蓝牙或持续行车状态时，自动切换为「驾驶模式」（纯语音交互、精简回复长度）。

---

## 6. 给 AI 编码助手（Antigravity）的执行指令建议

在开始编写代码前，请按以下顺序分步推进，每完成一步进行本地自测验证：
1. **初始化 `pet-core`**：创建目录结构、`pyproject.toml`、`.env.example` 与 SQLite 初始化脚本。
2. **实现协议与测试脚本**：完成 `schemas.py`、`ws_manager.py`、`reflex.py` 与 `stream_parser.py`，并编写一个 Python 模拟客户端脚本验证所有 JSON 报文流转。
3. **初始化 `pc-client`**：创建 Tauri v2 工程，配置透明置顶窗口，先完成 Canvas 极简表情渲染与 WebSocket 对接。
4. **补充 Debug 模拟器面板**：集成硬件事件模拟按钮与报文日志，完成 P0 全链路联调。