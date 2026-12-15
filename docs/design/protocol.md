# AI 桌面宠物统一通信协议与状态机规范 (`protocol.md`)

> **协议版本**：`v1.0`  
> **权威地位**：本文档是 `pet-core`（Python / Pydantic v2，`pet-core/app/protocol/schemas.py`）与 `pc-client`（TypeScript，`pc-client/src/types/protocol.ts`）以及未来 P2/P3 ESP32 固件的**唯一协议事实源（Single Source of Truth）**。两端实现必须逐字对齐本文档中的字段名、枚举值、类型、默认值与状态语义。  
> **需求依据**：[`req/doc/req.md`](../../req/doc/req.md) §3。

---

## 1. 传输层与连接生命周期

- **WebSocket 端点**：`ws://<host>:<port>/ws/pet`（默认开发地址 `ws://127.0.0.1:8765/ws/pet`，由环境变量 `PET_CORE_HOST` / `PET_CORE_PORT` 控制）。
- **健康检查端点（HTTP）**：`GET http://<host>:<port>/health`  
  返回 `200 OK`：
  ```json
  {
    "status": "ok",
    "protocol_version": "1.0",
    "active_device_id": "pc_main_01",
    "online_devices": ["pc_main_01"]
  }
  ```
- **帧复用原则（向下兼容 ESP32）**：
  - **Text Frame**：UTF-8 编码 JSON 对象，必须包含字符串字段 `"type"`。
  - **Binary Frame**：纯原始音频字节流（无自定义二进制包头），遵循单连接 TCP FIFO 顺序。
- **握手与关闭码（WebSocket Close Codes）**：
  - 连接建立后 **10 秒内** 客户端必须发送首条 `hello` 帧。在握手完成前发送任何其它帧将收到 `error(code="HANDSHAKE_REQUIRED")` 并断开。
  - 服务端自定义 WebSocket 关闭码：

| Close Code | 标识名 | 含义 |
| :---: | :--- | :--- |
| `4000` | `HEARTBEAT_TIMEOUT` | 超过 45 秒未收到该连接任何帧（Text/Binary） |
| `4001` | `HANDSHAKE_FAILED` | 10 秒内未完成 `hello` 握手或首帧非法 |
| `4002` | `REPLACED_BY_NEW_SESSION` | 同一 `device_id` 建立了新连接，旧连接被平滑顶替 |
| `4003` | `SERVER_SHUTDOWN` | `pet-core` 正在优雅停机 |

---

## 2. 标准枚举定义（Authoritative Enums）

两端必须使用完全一致的小写蛇形字符串枚举值：

### 2.1 `Emotion`（8 种情绪）
| 值 | 语义 | 典型触发场景 |
| :--- | :--- | :--- |
| `"idle"` | 默认待机 / 平静 | 初始态、空闲恢复、对话结束后的基础态 |
| `"happy"` | 开心 / 愉悦 | 轻度摸头、正向对话回复 |
| `"listening"` | 倾听中 | 检测到上游语音输入或用户语音打断（Barge-in） |
| `"thinking"` | 思考中 | L2 认知推理触发瞬间的延迟掩盖态 |
| `"sleepy"` | 困倦 / 打盹 | 系统空闲 ≥ 15 分钟、车辆熄火、精力值 `< 20.0` |
| `"dizzy"` | 眩晕 / 晃动受惊 | 剧烈晃动（`shake`）、车载急刹、LLM 异常兜底 |
| `"surprised"` | 惊讶 / 好奇 | LLM 对话情绪表达 |
| `"shy"` | 害羞 / 脸红 | 高强度摸头或高好感度互动、LLM 情绪表达 |

### 2.2 `Action`（6 种抽象动作）
| 值 | 语义 | PC 端参考表现 | ESP32 端参考表现（P2） |
| :--- | :--- | :--- | :--- |
| `"none"` | 无额外动作 | 仅保持情绪静态/呼吸动画 | 舵机保持中位 |
| `"nod"` | 点头 | 整体轻微上下位移缓动 | Pitch 舵机上下缓动 1 次 |
| `"shake_head"` | 摇头 | 水平左右快速衰减晃动 | Yaw 舵机左右摆动 |
| `"bounce"` | 欢快弹跳 | 弹性缩放 + 向上跳跃弧线 | Pitch 轻抬 + 小屏跳动特效 |
| `"wiggle"` | 摇摆 / 蹭蹭 | 小幅左右倾角摇摆 | Yaw 小幅柔和晃动 |
| `"sleep_curl"` | 蜷缩入睡 | 身体下沉压扁 + 闭眼呼吸节奏 | Pitch 下垂低头 + 闭眼低亮度 |

### 2.3 `DeviceProfile`（3 种终端形态）
- `"pc_desktop"`：PC 桌面数字孪生端（Tauri v2 + Canvas + Debug 模拟器）
- `"esp32_desk"`：P2 ESP32-S3 实体桌面机器人
- `"vehicle_esp32"`：P3 车载独立硬件形态

### 2.4 `AudioCodec`（音频编码能力）
- `"pcm_16k"`：16kHz / 16-bit signed LE / Mono 原始 PCM（P0/P1 默认基准）
- `"opus"`：16kHz / Mono Opus 帧（20ms 或 60ms，P2/P3 预留）
- `"none"`：仅用于 `capabilities.audio_in` / `capabilities.audio_out`，表示设备无采集或无播报能力（`audio_start.codec` 仅允许 `"pcm_16k"` 或 `"opus"`）

### 2.5 `EventName`（6 种标准感知事件）
- `"text_input"`：文字对话输入
- `"pet_head"`：摸头 / 抚摸交互
- `"shake"`：剧烈晃动 / 急刹 / 急弯
- `"vehicle_ignition_off"`：车辆熄火
- `"system_idle"`：电脑长时间无操作（或恢复活跃）
- `"dnd_changed"`：全屏 / 免打扰状态变更

### 2.6 `turn_id` 规范
- 由 `pet-core` 统一生成并下发，格式为 `t_<YYYYMMDD>_<HHMMSS>_<4hex>`（如 `t_20261215_034018_a1b2`）。
- 协议校验规则：任意长度 `1..64`、匹配 `^[A-Za-z0-9_-]{1,64}$` 的非空字符串（完全兼容 `req/doc/req.md` 中的示例 `t_20261215_001`）。

---

## 3. Text Frame（JSON 信令）完整 Schema

> **兼容规则**：服务端与客户端反序列化均采用 `extra="ignore"`（忽略未知扩展字段），确保 P0/P1 客户端与未来 P2/P3 固件向前/向后平滑演进；所有必填字段缺失或枚举非法则拒绝并返回 `error` 帧。

### 3.1 `hello`（Client -> Core，设备注册）

| 字段路径 | 类型 | 必填 | 默认值 | 校验规则与说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["hello"]` | 是 | — | 固定 `"hello"` |
| `device_id` | `string` | 是 | — | `^[A-Za-z0-9_-]{1,64}$`，设备全局唯一标识 |
| `profile` | `DeviceProfile` | 是 | — | `"pc_desktop" \| "esp32_desk" \| "vehicle_esp32"` |
| `capabilities` | `DeviceCapabilities` | 是 | — | 设备物理与工具能力对象 |
| `capabilities.audio_in` | `AudioCodec` | 否 | `"pcm_16k"` | 上行音频编码能力（`"pcm_16k" \| "opus" \| "none"`） |
| `capabilities.audio_out` | `AudioCodec` | 否 | `"pcm_16k"` | 下行音频编码能力（`"pcm_16k" \| "opus" \| "none"`） |
| `capabilities.screen` | `boolean` | 否 | `false` | 是否具备视觉屏幕 |
| `capabilities.servo_dof` | `integer` | 否 | `0` | 舵机自由度（`0..12`） |
| `capabilities.tools` | `string[]` | 否 | `[]` | 可选本地能力/MCP 工具标签列表（如 `["desktop_notify"]`） |
| `capabilities.driving_mode_capable` | `boolean` | 否 | `false` | 是否支持车载驾驶模式（若 `profile == "vehicle_esp32"` 且未显式传 `false`，服务端校验器自动设为 `true`） |
| `protocol_version` | `string` | 否 | `"1.0"` | 客户端协议版本号 |

**示例（与 `req/doc/req.md` 完全兼容）**：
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

### 3.2 `hello_ack`（Core -> Client，握手确认与初始状态快照）

| 字段路径 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["hello_ack"]` | 是 | — | 固定 `"hello_ack"` |
| `protocol_version` | `string` | 是 | `"1.0"` | 服务端协议版本 |
| `device_id` | `string` | 是 | — | 回显已注册的 `device_id` |
| `session_id` | `string` | 是 | — | 本次连接唯一会话 ID（如 `sess_20261215_a1b2c3`） |
| `heartbeat_interval_sec` | `integer` | 是 | `15` | 约定心跳发送间隔（秒） |
| `negotiated_audio` | `NegotiatedAudio` | 是 | — | 协商确认的音频参数对象 |
| `negotiated_audio.audio_in` | `AudioCodec` | 是 | `"pcm_16k"` | 实际生效的上行编码 |
| `negotiated_audio.audio_out` | `AudioCodec` | 是 | `"pcm_16k"` | 实际生效的下行编码 |
| `negotiated_audio.sample_rate` | `integer` | 是 | `16000` | 固定 `16000` Hz |
| `negotiated_audio.channels` | `integer` | 是 | `1` | 固定 `1`（Mono） |
| `negotiated_audio.sample_width_bytes` | `integer` | 是 | `2` | 固定 `2`（16-bit signed LE） |
| `negotiated_audio.frame_ms` | `20 \| 60` | 是 | `20` | 推荐单包音频时长（ms） |
| `state` | `PetStateSnapshot` | 是 | — | 当前全局宠物状态快照（包含 §3.3 `state_sync` 除 `type` 外的全部 8 个字段） |

**音频编码协商降级规则**：若客户端在 `hello.capabilities` 中声明 `audio_in` 或 `audio_out` 为 `"opus"`，但当前服务端未启用 `OpusCodec`（如 P0/P1 阶段或宿主缺少 `libopus`），服务端**不拒绝握手**，而是在 `hello_ack.negotiated_audio` 中将其透明协商降级为 `"pcm_16k"` 并记录 warning 日志；若客户端随后无视协商结果仍发送 `audio_start(codec="opus")`，服务端拒绝该音频流并返回 `error(code="UNSUPPORTED_CODEC", recoverable=true)`。

**示例**：
```json
{
  "type": "hello_ack",
  "protocol_version": "1.0",
  "device_id": "pc_main_01",
  "session_id": "sess_20261215_a1b2c3",
  "heartbeat_interval_sec": 15,
  "negotiated_audio": {
    "audio_in": "pcm_16k",
    "audio_out": "pcm_16k",
    "sample_rate": 16000,
    "channels": 1,
    "sample_width_bytes": 2,
    "frame_ms": 20
  },
  "state": {
    "current_emotion": "idle",
    "energy": 100.0,
    "affinity": 50.0,
    "dnd_mode": false,
    "driving_mode": false,
    "active_device_id": "pc_main_01",
    "online_devices": ["pc_main_01"],
    "updated_at": 1765768800
  }
}
```

### 3.3 `state_sync`（Core -> Client，跨端状态同步广播）

每当 `pet_state`、在线设备列表、`active_device_id` 或 `driving_mode` 发生变化时，Core 向**所有在线设备**广播此帧。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["state_sync"]` | 是 | — | 固定 `"state_sync"` |
| `current_emotion` | `Emotion` | 是 | `"idle"` | 宠物全局当前情绪 |
| `energy` | `number` (`float`) | 是 | `100.0` | 精力值，范围 `0.0 ~ 100.0` |
| `affinity` | `number` (`float`) | 是 | `50.0` | 好感度，范围 `0.0 ~ 100.0` |
| `dnd_mode` | `boolean` | 是 | `false` | 免打扰开关（与 SQLite `pet_state.dnd_mode` 映射：`0 <-> false`，`1 <-> true`） |
| `driving_mode` | `boolean` | 是 | `false` | 是否处于车载驾驶模式（运行时状态） |
| `active_device_id` | `string \| null` | 是 | `null` | 当前主活跃交互设备 ID |
| `online_devices` | `string[]` | 是 | `[]` | 当前所有在线 `device_id` 列表 |
| `updated_at` | `integer` | 是 | — | Unix Epoch 秒级时间戳 |

**示例**：
```json
{
  "type": "state_sync",
  "current_emotion": "happy",
  "energy": 99.0,
  "affinity": 51.5,
  "dnd_mode": false,
  "driving_mode": false,
  "active_device_id": "pc_main_01",
  "online_devices": ["pc_main_01", "esp32_desk_01"],
  "updated_at": 1765768805
}
```

### 3.4 `event`（Client -> Core，感知事件上报）

| 字段路径 | 类型 | 必填 | 默认值 | 校验规则与说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["event"]` | 是 | — | 固定 `"event"` |
| `name` | `EventName` | 是 | — | 6 种标准事件枚举之一 |
| `source` | `string` | 是 | — | 触发源标识，如 `"mouse_click"`、`"debug_panel"`、`"keyboard"`、`"touch_sensor"`、`"imu_6axis"`、`"os_monitor"`、`"can_bus"` |
| `payload` | `EventPayload` | 否 | `{}` | 事件载荷对象 |
| `payload.intensity` | `number \| null` | 否 | `null` | 动作强度 `0.0 ~ 1.0` |
| `payload.text` | `string \| null` | 否 | `null` | 对话文本（`text_input` 时必填非空，最长 `2000` 字符） |
| `payload.enabled` | `boolean \| null` | 否 | `null` | 开关态（`dnd_changed` / `system_idle` 使用：`true`=进入，`false`=退出） |
| `payload.idle_seconds` | `integer \| null` | 否 | `null` | 系统空闲秒数（`>= 0`，`system_idle` 使用，如 `900`） |
| `payload.reason` | `string \| null` | 否 | `null` | 原因标签，如 `"fullscreen_app"`、`"manual_toggle"`、`"hard_brake"`、`"sharp_turn"` |
| `payload.meta` | `object \| null` | 否 | `null` | 预留扩展字典（无业务强约束） |
| `timestamp` | `integer` | 否 | 服务端当前时间戳 | 客户端上报的 Unix Epoch 秒级时间戳 |

#### 6 种标准事件的 `payload` 字段约定矩阵

| `name` | 触发层级 | 关键 `payload` 字段 | 缺失字段时的默认处理 |
| :--- | :---: | :--- | :--- |
| `text_input` | **L2** | `text`（必填，去首尾空白后非空） | 若 `text` 为空/纯空白，返回 `error(code="INVALID_FRAME", recoverable=true)` |
| `pet_head` | **L1** | `intensity`（默认 `0.7`，范围 `0.0~1.0`；PC 鼠标点击与 DebugPanel「模拟摸头」统一默认发送 `0.7`） | 按 `0.7` 处理 |
| `shake` | **L1** | `intensity`（默认 `0.8`），可选 `reason`（如 `"hard_brake"`、`"sharp_turn"`） | 按 `0.8` 处理 |
| `vehicle_ignition_off` | **L1** | 可选 `reason`（如 `"engine_stop"`） | 先取消活跃 L2（若有），再执行熄火入睡逻辑并关闭 `driving_mode` |
| `system_idle` | **L1** | `enabled`（`true`/`false`）或 `idle_seconds`（默认触发阈值 `>= 900`） | 若仅传 `idle_seconds >= 900` 且未传 `enabled`，视作 `enabled = true`；若两者均缺省，视作 `enabled = true` |
| `dnd_changed` | **L1** | `enabled`（必填布尔值），可选 `reason`（如 `"fullscreen_app"`） | 若 `enabled` 为 `null`，返回 `error(code="INVALID_FRAME", recoverable=true)` |

**示例（与 `req/doc/req.md` 完全兼容）**：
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

### 3.5 `intent`（Core -> Client，意图与流式状态指令）

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["intent"]` | 是 | — | 固定 `"intent"` |
| `turn_id` | `string` | 是 | — | 本轮交互唯一 ID |
| `emotion` | `Emotion` | 是 | — | 目标抽象情绪 |
| `action` | `Action` | 是 | — | 目标抽象动作 |
| `speech_text` | `string` | 是 | `""` | **本帧增量文本片段（Delta Chunk）**，允许为空字符串 `""` |
| `is_final` | `boolean` | 是 | — | **轮次级终结标志**：`true` 表示本 `turn_id` 的完整交互（文本流与关联 TTS 音频流）已结束或已被打断终止 |
| `seq` | `integer` | 否 | `0` | 同一 `turn_id` 内从 `0` 开始严格递增的帧序号 |
| `source_layer` | `"L1" \| "L2" \| "system"` | 否 | `"L2"` | 产生该意图的内核层级（供调试面板与自动化测试断言 L1 未调 LLM） |
| `aborted` | `boolean` | 否 | `false` | `true` 表示本轮因打断/取消或流中错误而提前终止 |

#### ⚠️ 强制规范：流式 `speech_text` 增量语义、轮次级终结与 L1/L2 共存规则

为兼顾 PC 气泡实时打字效果与 ESP32 极低内存开销，协议**明确且唯一采用增量片段（Delta）语义，禁止发送累计全文**：

1. **L1 单帧模式与 L2 共存规则**：
   - L1 反射仅下发 **1 帧** `intent`：`seq = 0`，`source_layer = "L1"`，`speech_text` 为空字符串或极短静态反馈词，`is_final = true`。
   - **共存原则**：常规 L1 事件（`pet_head`、`shake`、`system_idle`、`dnd_changed`）在 L2 正在流式输出/播报语音时**共存不打断**，仅叠加瞬时表情/动作（不取消 L2 协程、不清空客户端 `activeL2TurnId` 与正在播放的 TTS 音频队列）。特例：`vehicle_ignition_off` 会先由服务端按标准取消路径终止活跃 L2，再下发 L1 `sleepy`/`sleep_curl`。
2. **L2 流式多帧模式与轮次级 `is_final` 时机**：同一 `turn_id` 按严格顺序下发：
   - **`seq = 0`（延迟掩盖帧）**：`emotion = "thinking"`，`action = "none"`，`speech_text = ""`，`is_final = false`。
   - **`seq = 1`（前缀解析首帧）**：携带 LLM 前缀解析出的 `emotion` 与一次性动作 `action`（如 `"happy"` / `"nod"`），以及首批口语增量文本（允许为 `""` 若前缀与正文分属不同 token），`is_final = false`。
   - **`seq >= 2`（持续增量文本帧）**：保持该轮 `emotion`，**`action` 必须置为 `"none"`**（防止客户端每收到一个文字切片就重复触发一次点头/弹跳动画！），`speech_text` 为新到达的**增量文本片段**，`is_final = false`（随 LLM token 实时推送，无需等待 TTS）。
   - **`seq = N`（轮次级终结帧）**：`is_final = true`，`action = "none"`，`speech_text` 携带最后一段未刷新的尾文本或 `""`。**发射时机**：当本轮未启用 TTS（如 P0 或 DND 文本模式）时在 LLM 结束即发；当本轮启用了流式 TTS 时，在 LLM 完成且 `audio_end(completed)` 发送之后发射（或在打断时于 `audio_end(aborted)` 之后以 `aborted = true` 发射）。
3. **客户端标准拼接与防竞态算法（TypeScript / C++ 必须严格实现）**：
   ```ts
   // 客户端分别维护 L2 活跃轮次 ID 与近期已打断轮次集合（容量 32）
   let activeL2TurnId: string | null = null;
   const abortedTurnIds = new Set<string>();

   function sendLocalAbort(reason = "user_barge_in") {
     const targetTurnId = activeL2TurnId;
     if (targetTurnId) {
       abortedTurnIds.add(targetTurnId);
       activeL2TurnId = null;
     }
     audioPlayer.flushAndStop(); // <10ms 本地瞬时静音
     wsSend({ type: "abort", turn_id: targetTurnId, reason });
   }

   function handleIntent(frame: IntentFrame) {
     // 1. L1 快反射与正在进行的 L2 共存：绝不改写 activeL2TurnId，绝不清空 L2 音频或流式气泡
     if (frame.source_layer === "L1") {
       setEmotion(frame.emotion);
       if (frame.action !== "none") triggerOneShotAction(frame.action);
       if (activeL2TurnId === null && frame.speech_text.length > 0) {
         bubbleText = frame.speech_text; // 仅空闲时展示 L1 静态短语（或交由独立 toast）
       }
       return;
     }

     // 2. 处理 aborted=true 终结帧：绝不走“新轮次重置”，避免重开已打断轮次或误清 T2 气泡
     if (frame.aborted) {
       const matchesCurrent = frame.turn_id === activeL2TurnId;
       const matchesJustAborted = activeL2TurnId === null && abortedTurnIds.has(frame.turn_id);
       if (matchesCurrent || matchesJustAborted) {
         setEmotion(frame.emotion);
         markTurnCompleted(frame.turn_id, true);
         if (matchesCurrent) activeL2TurnId = null;
       }
       return;
     }

     // 3. 静默丢弃已被本地打断的旧 turn 在途增量包
     if (abortedTurnIds.has(frame.turn_id)) return;

     // 4. 新 L2/system 轮次到来：重置气泡缓冲并清空旧轮次音频队列
     if (frame.turn_id !== activeL2TurnId) {
       activeL2TurnId = frame.turn_id;
       bubbleText = "";
       audioPlayer.flushAndStop();
     }

     // 5. 更新情绪与一次性动作（仅 action !== "none" 时触发动作动画）
     setEmotion(frame.emotion);
     if (frame.action !== "none") {
       triggerOneShotAction(frame.action);
     }

     // 6. 增量追加气泡文本
     if (frame.speech_text.length > 0) {
       bubbleText += frame.speech_text;
     }

     // 7. 轮次级终帧收尾
     if (frame.is_final) {
       markTurnCompleted(frame.turn_id, false);
       activeL2TurnId = null;
     }
   }
   ```

**示例（增量流序列）**：
```json
{"type":"intent","turn_id":"t_20261215_001","seq":0,"source_layer":"L2","emotion":"thinking","action":"none","speech_text":"","is_final":false}
{"type":"intent","turn_id":"t_20261215_001","seq":1,"source_layer":"L2","emotion":"happy","action":"nod","speech_text":"刚忙完这一段吗？","is_final":false}
{"type":"intent","turn_id":"t_20261215_001","seq":2,"source_layer":"L2","emotion":"happy","action":"none","speech_text":"要不要喝口水歇两分钟？","is_final":false}
{"type":"intent","turn_id":"t_20261215_001","seq":3,"source_layer":"L2","emotion":"happy","action":"none","speech_text":"","is_final":true}
```

### 3.6 `abort`（Client -> Core）与 `abort_ack`（Core -> Client）

#### `abort`（Client -> Core）
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["abort"]` | 是 | — | 固定 `"abort"` |
| `turn_id` | `string \| null` | 否 | `null` | 要打断的 `turn_id`；为 `null` 或 `"*"` 时打断当前连接正在进行的活跃轮次 |
| `reason` | `string` | 否 | `"user_barge_in"` | 推荐值：`"user_barge_in" \| "user_cancel" \| "device_dnd" \| "client_reset"` |

```json
{
  "type": "abort",
  "turn_id": "t_20261215_001",
  "reason": "user_barge_in"
}
```

#### `abort_ack`（Core -> Client）
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["abort_ack"]` | 是 | — | 固定 `"abort_ack"` |
| `turn_id` | `string \| null` | 是 | — | 实际被处理的 `turn_id`（若无活跃轮次可回显请求值或 `null`） |
| `cancelled` | `boolean` | 是 | — | `true` 表示成功取消了一个运行中的任务；`false` 表示该轮次已结束或不存在（幂等） |
| `reason` | `string` | 是 | `"user_barge_in"` | 回显打断原因 |

**服务端收到 `abort` 后的确定性下行顺序**（当 `cancelled == true` 时；因 `intent(is_final=true)` 为轮次级终结，在 LLM 或 TTS 任一阶段打断均保证按此完整顺序输出）：
1. 立即取消该 `turn_id` 的 LLM 与 TTS 协程并锁住 `send_lock` 不再发任何增量帧或音频帧；
2. 若已发过该轮 `audio_start` 且未发 `audio_end` -> 发送 `audio_end(turn_id, reason="aborted")`；
3. 发送终结 `intent(turn_id, seq=next_seq, source_layer="L2", emotion="listening" [当 reason=="user_barge_in" 否则保持当前非 thinking 态或 "idle"], action="none", speech_text="", is_final=true, aborted=true)`（保持 `seq` 严格递增）；
4. 发送 `abort_ack(turn_id, cancelled=true, reason=...)`。

```json
{
  "type": "abort_ack",
  "turn_id": "t_20261215_001",
  "cancelled": true,
  "reason": "user_barge_in"
}
```

### 3.7 `ping` / `pong`（双向心跳保活）

| 帧 | 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :---: | :--- |
| `ping` | `type` | `Literal["ping"]` | 是 | 固定 `"ping"` |
| `ping` | `ts` | `integer \| null` | 否 | 可选毫秒/秒级时间戳（省略时即 `{"type":"ping"}`） |
| `pong` | `type` | `Literal["pong"]` | 是 | 固定 `"pong"` |
| `pong` | `ts` | `integer \| null` | 否 | 若请求含 `ts` 则原样回显 |

- **发送频率**：客户端每 **15 秒** 发送一次 `{"type": "ping"}`，对端立即回复 `{"type": "pong"}`。
- **服务端超时**：服务端在收到任意合法 Text/Binary 帧时刷新 `last_seen_at`；后台巡检每 5 秒检查，超过 **45 秒（3 个心跳周期）** 无任何流量则关闭连接（Close Code `4000`）。
- **客户端重连**：发送 `ping` 后 **10 秒** 内未收到任何响应（或连接意外断开）则主动关闭并进入指数退避重连：`1s -> 2s -> 4s -> 8s -> 15s（上限）`，附带 ±20% 随机抖动；重连成功后重新发起 `hello` 握手。

### 3.8 `audio_start` / `audio_end`（双向轻量音频流边界信令）

为确保 Binary 帧**不加任何自定义二进制包头**（适配 ESP32 I2S DMA 零拷贝），利用单 WebSocket 严格 FIFO 特性，通过轻量 JSON 标记音频流起止及 `turn_id` 归属：

#### `audio_start`（Bidirectional）
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["audio_start"]` | 是 | — | 固定 `"audio_start"` |
| `turn_id` | `string \| null` | 否 | `null` | 下行（Core -> Client）**必填**；上行（Client -> Core）可为 `null`（由 Core 分配权威 `turn_id`） |
| `codec` | `"pcm_16k" \| "opus"` | 否 | `"pcm_16k"` | 本段音频流的编码格式（若服务端不支持该编码，返回 `error(code="UNSUPPORTED_CODEC")` 并拒收该段音频） |
| `sample_rate` | `integer` | 否 | `16000` | 固定 `16000` Hz |
| `channels` | `integer` | 否 | `1` | 固定 `1`（Mono） |
| `frame_ms` | `20 \| 60` | 否 | `20` | 单包音频时长（20ms 或 60ms） |

#### `audio_end`（Bidirectional）
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["audio_end"]` | 是 | — | 固定 `"audio_end"` |
| `turn_id` | `string \| null` | 否 | `null` | 关联的 `turn_id`（上行可为 `null`） |
| `reason` | `"completed" \| "aborted" \| "speech_end" \| "timeout" \| "error"` | 否 | `"completed"` | 结束原因（上行松开按键/VAD 结束用 `"speech_end"`；下行正常播完用 `"completed"`，打断用 `"aborted"`） |

- **上行语音隐式打断与空识别（静音）处理**：
  1. 当服务端收到上行 `audio_start`（或无 `audio_start` 容错模式下的首包 Binary 帧）时，若同设备存在运行中的 L2 轮次，服务端**立即按 `reason="user_barge_in"` 隐式取消旧轮次**，并下发 `intent(source_layer="system", emotion="listening", action="none", speech_text="", is_final=true)` 切换至倾听态。
  2. 当 `audio_end`（或 800ms 静音超时）触发 ASR 识别结束，若转写文本为空或纯空白（纯静音/无效噪声），服务端**不调用 LLM**，记录 `asr_empty_transcript` 日志，并下发轻量状态复位帧 `intent(source_layer="system", emotion="idle" [若精力<20则为"sleepy"], action="none", speech_text="", is_final=true)`。
- **ESP32 极简上行容错规则**：客户端推荐发送 `audio_start -> Binary* -> audio_end`；若极简 MCU 固件直接连续发送原始 Binary 音频帧而省略 `audio_start`，`pet-core` 自动回退采用 `hello_ack.negotiated_audio.audio_in` 协商参数开启 ASR 会话，并在静音持续 `800ms`（服务端 VAD/空闲超时）后自动触发识别收尾。
- **下行 Binary 关联规则**：客户端维护 `activeAudioTurnId`。收到 `audio_start(turn_id=T)` 时将 `activeAudioTurnId = T`（若 `T` 在 `abortedTurnIds` 中则忽略）；之后所有 Binary 帧均归属 `activeAudioTurnId` 并推入音频播放队列，直至收到 `audio_end`、新 `audio_start` 或触发 `abort`。

### 3.9 `error`（Core -> Client，结构化错误帧）

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `type` | `Literal["error"]` | 是 | — | 固定 `"error"` |
| `code` | `string` | 是 | — | 标准大写蛇形错误码（见下表） |
| `message` | `string` | 是 | — | 人类可读的错误说明 |
| `turn_id` | `string \| null` | 否 | `null` | 关联轮次 ID（若适用） |
| `recoverable` | `boolean` | 否 | `true` | `false` 表示服务端即将关闭连接 |

| `code` | `recoverable` | 触发场景与处理行为 |
| :--- | :---: | :--- |
| `HANDSHAKE_REQUIRED` | `false` | 首帧非 `hello`，发送后关闭 WS (`4001`) |
| `HANDSHAKE_TIMEOUT` | `false` | 10 秒内未收到 `hello`，发送后关闭 WS (`4001`) |
| `INVALID_JSON` | `true` | Text Frame 无法解析为合法 JSON |
| `INVALID_FRAME` | `true` | JSON 缺少必填字段或枚举值非法 |
| `UNSUPPORTED_CODEC` | `true` | 请求了当前服务未启用的音频编解码器 |
| `RATE_LIMITED` | `true` | 超出频率保护阈值 |
| `LLM_ERROR` | `true` | 上游 LLM 调用异常/超时（Core 同时发送友好兜底 `intent`） |
| `ASR_ERROR` | `true` | ASR 识别异常 |
| `TTS_ERROR` | `true` | TTS 合成异常（不影响文本 `intent` 完整送达） |
| `INTERNAL_ERROR` | `true` | 未预期的内部异常 |

---

## 4. Binary Frame（音频二进制帧）规范

### 4.1 基准音频参数（P0/P1 默认：`pcm_16k`）
- **采样率**：`16,000 Hz`
- **位深与编码**：`16-bit signed integer`，小端序（Little-Endian，`PCM s16le`）
- **声道数**：`1`（单声道 Mono）
- **码率**：`32,000 B/s`（`256 kbps`）
- **标准分包尺寸**：
  - **20 ms 帧（推荐默认，最低交互延迟）**：`320 samples × 2 B = 640 bytes`
  - **60 ms 帧（更低包头开销）**：`960 samples × 2 B = 1,920 bytes`
- **安全保护上限**：单个 Binary 帧最大允许 `16,384 bytes`（512 ms PCM），超限包直接丢弃并返回 `error(code="INVALID_FRAME")`。
- **帧对齐**：`pcm_16k` 模式下每个 Binary 帧字节长度必须为偶数（2 字节样本对齐）；末尾不足 20ms 的最后一片 TTS 音频允许短包直接发送或补零对齐至偶数。

### 4.2 Opus 预留规格（P2/P3：`opus`）
- **采样率 / 声道**：`16,000 Hz` / `Mono`，`OPUS_APPLICATION_VOIP`
- **帧长**：`20 ms` 或 `60 ms`（通过 `negotiated_audio.frame_ms` 与 `audio_start.frame_ms` 声明）
- **目标码率**：`16 ~ 24 kbps`（每 20ms 帧约 `40 ~ 60 bytes`，每 60ms 帧约 `120 ~ 180 bytes`）
- **封装形式**：每个 WebSocket Binary Frame 承载**恰好一个裸 Opus Packet**（严禁加 Ogg/WebM 容器封装），ESP32 解码器可直接送入 `opus_decode()`。

---

## 5. LLM 输出前缀语法、流式解析与容错回退

### 5.1 前缀文法（Prefix Grammar）
System Prompt 强制要求 LLM 每次回复**必须以如下元数据标签开头**，紧接自然口语正文：
```text
[emotion:<emotion>|action:<action>]<spoken_text>
```
- **示例**：`[emotion:happy|action:nod]刚忙完这一段吗？要不要喝口水歇两分钟？`
- **正则匹配（宽容模式）**：
  ```regex
  ^\s*\[\s*emotion\s*:\s*([a-zA-Z_]+)\s*\|\s*action\s*:\s*([a-zA-Z_]+)\s*\]\s*
  ```
- **大小写与未知枚举归一化**：匹配到的 `<emotion>` 与 `<action>` 转小写；若不在标准 8/6 枚举集合内，分别静默降级为 `"idle"` / `"none"` 并记录 warning 日志。

### 5.2 `stream_parser.py` 三态流式解析机与异常回退
`StreamParser` 维护三个状态：`PARSING_PREFIX` -> `STREAMING_BODY` -> `DONE`。

| 异常 / 边界情形 | 解析器确定性行为 |
| :--- | :--- |
| **正常前缀**（如 `[emotion:shy\|action:wiggle]嘿嘿...`） | 在收到 `]` 的毫秒级瞬间立即产出 `PrefixResult(emotion="shy", action="wiggle")`，剥离标签，并将 `]` 之后的文本直接送入 `STREAMING_BODY` |
| **未以 `[` 开头**（LLM 忘记输出前缀） | 去除前导空白后看到首个非空字符不是 `[`，**立即退出** `PARSING_PREFIX`，回退 `("idle", "none")` 并将已缓冲文本无损送入 `STREAMING_BODY`（零等待延迟） |
| **畸形标签**（如 `[emotion:happy]` 缺少 `action`，或 `[emotion:xxx\|bad]`） | 收到 `]` 但正则未命中时，若以 `[emotion` / `[action` 开头则丢弃该畸形 `[...]` 避免 TTS 朗读括号代码，回退 `("idle", "none")`；否则将原文作为正文透传 |
| **前缀过长无闭合 `]`** | `prefix_buf` 超过 **64 字符** 仍未见到 `]`，立即终止前缀等待，回退 `("idle", "none")` 并刷新缓冲为正文 |
| **前缀流式超时** | 收到首 token 后 **1.5 秒** 内未闭合前缀，回退 `("idle", "none")` 并刷新缓冲 |
| **LLM 首字前超时 / 报错**（尚未发送任何正文增量） | 等待 LLM 首 token 超过配置阈值（默认 **10 秒**）或在首条正文增量发出前抛出异常：发送 `error(code="LLM_ERROR", recoverable=true)`，并下发兜底终结意图 `intent(turn_id, seq=next_seq, source_layer="L2", emotion="dizzy", action="shake_head", speech_text="唔，我刚才走神了一下，能再说一遍吗？", is_final=true)`，防止客户端永久卡在 `thinking` |
| **LLM 流中报错 / 断流**（已发出至少 1 条非空正文增量） | 发送 `error(code="LLM_ERROR", recoverable=true)`；若已发送 `audio_start` 且未发 `audio_end`，补发 `audio_end(turn_id, reason="error")`；随后下发干净终结意图 `intent(turn_id, seq=next_seq, source_layer="L2", emotion="dizzy", action="none", speech_text="", is_final=true, aborted=true)`，**严禁将错误提示语拼接到半句正文末尾** |

### 5.3 标点增量断句器（TTS Sentence Chunker）规则
正文进入 `STREAMING_BODY` 后，同时供给 UI 增量文本流与 TTS 断句缓冲 `tts_buf`：
1. **强断句标点（立即可切）**：`。`、`！`、`？`、`；`、`\n`、`!`、`?`、`;`，以及后接空白/结尾/非数字的英文句号 `.`。只要 `tts_buf.strip()` 非空即切出送入 TTS 队列。
2. **弱断句标点（低首音延迟优化）**：`，`、`,`、`、`、`：`、`:`：
   - **本轮第 1 句（首音优化）**：累计长度 `>= 8` 个字符时命中弱标点即切出，最快触发首包 TTS 音频；
   - **后续句子（韵律优化）**：累计长度 `>= 16` 个字符时命中弱标点才切出。
3. **无标点兜底上限**：累计长度达到 **48 字符** 仍无标点时，按最后一个空格（英文）或第 48 字符强制切分，避免长文本阻塞 TTS。
4. **流结束刷新**：LLM 流结束时，若 `tts_buf.strip()` 仍有剩余字符，作为最后一句送入 TTS。

---

## 6. 状态机转移与 L1 反射规则表

### 6.1 状态域定义
- **持久化状态**（SQLite `pet_state`，`id = 1`）：
  - `current_emotion: Emotion`（默认 `"idle"`）
  - `energy: float`（范围 `[0.0, 100.0]`，默认 `100.0`）
  - `affinity: float`（范围 `[0.0, 100.0]`，默认 `50.0`）
  - `dnd_mode: bool`（SQLite `0/1`，默认 `false` / `0`）
  - `last_active_at: datetime`（UTC）
- **运行时状态**（内存维护）：
  - `driving_mode: bool`（默认 `false`；严格复用既有 6 种 `EventName` 而不新增协议事件——**进入条件**：设备以 `hello(profile="vehicle_esp32", capabilities.driving_mode_capable=true)` 握手上线，或已在线的 `vehicle_esp32` 在熄火后再次发起语音/`shake(source="imu_6axis")` 行车交互；**退出条件**：收到 `event(name="vehicle_ignition_off")` 或该 `vehicle_esp32` 连接断开）
  - `cooldowns: dict[str, float]`（按事件名记录上次触发单调时钟时间戳）

### 6.2 事件驱动状态转移表

| 触发事件 / 条件 | 冷却时间 | DND 期间行为 | `energy` / `affinity` / `dnd` / `driving` 变更 | 下发 `emotion` | 下发 `action` | L1 `speech_text`（0 Token） | 调用 LLM? |
| :--- | :---: | :--- | :--- | :--- | :--- | :--- | :---: |
| `pet_head` (`intensity < 0.8`；PC 点击与 DebugPanel 默认 `0.7`) | `1.0s` | 静默允许（仅动画，不发文本气泡/TTS） | `energy +1.0`；`affinity +1.5`；刷新 `last_active_at` | 若更新前 `affinity >= 80` 且 `intensity >= 0.6` 则为 `shy`，否则为 `happy` | `wiggle` | 非 DND：`"呼噜噜~"`；DND：`""` | 否 (L1) |
| `pet_head` (`intensity >= 0.8`) | `1.0s` | 静默允许 | `energy +1.0`；`affinity +2.0`；刷新 `last_active_at` | `shy` | `bounce` | 非 DND：`"嘿嘿，轻点摸啦~"`；DND：`""` | 否 (L1) |
| `shake`（普通晃动：`source != "imu_6axis"` 且 `reason not in ("hard_brake", "sharp_turn")`） | `2.0s` | 静默允许 | `energy -3.0`；`affinity -0.5`；刷新 `last_active_at` | `dizzy` | `shake_head` | 非 DND：`"呜哇，晃得有点晕！"`；DND：`""` | 否 (L1) |
| `shake`（车载急刹/急弯：`source == "imu_6axis"` 或 `reason in ("hard_brake", "sharp_turn")`） | `2.0s` | 允许（车载安全提醒，不受 DND 静默限制） | `energy -2.0`；`affinity` 不变；刷新 `last_active_at` | `dizzy` | `shake_head` | 始终下发（含 DND）：`reason == "sharp_turn"` 为 `"弯道有点急，慢一点哦！"`，其余为 `"急刹啦，注意安全！"` | 否 (L1) |
| `vehicle_ignition_off` | `5.0s` | 始终执行（先取消活跃 L2） | `energy -2.0`；`driving_mode = false` | `sleepy` | `sleep_curl` | 非 DND：`"熄火啦，辛苦了，我也休息会儿~"`；DND：`""` | 否 (L1) |
| `system_idle` (`enabled=true` 或 `idle_seconds >= 900`) | `30.0s` | 静默允许 | `energy +5.0`（进入休眠恢复） | `sleepy` | `sleep_curl` | `""` | 否 (L1) |
| `system_idle` (`enabled=false`) | `5.0s` | 静默允许 | 若当前 `current_emotion == "sleepy"` 则唤醒至 `idle` 并刷新 `last_active_at`；**否则为 no-op（仅刷新 `last_active_at`，不改情绪、不发 `intent`）** | 仅 `sleepy` 唤醒时发 `idle`（否则不发） | 仅 `sleepy` 唤醒时发 `nod`（否则不发） | `""` | 否 (L1) |
| `dnd_changed` (`enabled=true`) | `0.5s` | 更新 `dnd_mode = true` | `dnd_mode = true` | 保持 `sleepy`，否则 `idle` | `none` | `""` | 否 (L1) |
| `dnd_changed` (`enabled=false`) | `0.5s` | 更新 `dnd_mode = false` | `dnd_mode = false` | `idle` | `none` | `""` | 否 (L1) |
| `text_input` / 语音 ASR 完成 | 无（自动取消旧轮次） | 显式文本允许回复但静音 TTS；主动语音允许 TTS | `energy -1.5`；`affinity +0.5`；刷新 `last_active_at` | 立即 `thinking` -> LLM 前缀 `<e>` | 立即 `none` -> LLM 前缀 `<a>` | L2 流式文本 | **是 (L2)** |

### 6.3 冷却、边界裁剪与精力衰减/恢复规则
1. **数值裁剪**：所有更新后强制执行 `energy = clamp(energy, 0.0, 100.0)` 与 `affinity = clamp(affinity, 0.0, 100.0)`。
2. **冷却抑制行为**：若某 L1 事件在冷却窗口内重复到达，Core **静默抑制**（不扣/加状态值、不发送 `intent`、不发送 `error`，仅打印 debug 日志 `reflex_cooldown_suppressed`）。
3. **后台精力恢复（Passive Recovery）**：每 60 秒后台任务检查一次；当 `now - last_active_at >= 300s`（空闲超过 5 分钟）且 `energy < 100.0` 时，恢复 `energy = min(100.0, energy + 2.0)` 并持久化广播 `state_sync`。
4. **低精力困倦阈值**：若一轮 L2 对话完成时 `energy < 20.0`，后台状态持久化记录 `current_emotion = "sleepy"` 并在后续空闲广播中体现困倦状态。

---

## 7. Pydantic v2 与 TypeScript 类型对照速查

实现 `pet-core/app/protocol/schemas.py` 与 `pc-client/src/types/protocol.ts` 时，遵循以下 1:1 类型映射：

| 概念 | Python (`schemas.py`, Pydantic v2) | TypeScript (`protocol.ts`) |
| :--- | :--- | :--- |
| 联合帧分辨 | `Annotated[Union[...], Field(discriminator="type")]` | Discriminated union on `type` (`ClientFrame` / `ServerFrame`) |
| 枚举 | `StrEnum`（`Emotion`, `Action`, `DeviceProfile`, `AudioCodec`, `EventName`） | `type Emotion = "idle" \| ...` + `export const EMOTIONS = [...] as const` |
| 忽略未知扩展字段 | `model_config = ConfigDict(extra="ignore")` | 接口可选属性 + 运行时类型守卫 |
| `dnd_mode` 映射 | Schema 中 `bool`；SQLite 存储 `int(0/1)` | `boolean` |
| 序列化省略 `None`？ | 显式保留核心协议字段（`intent.speech_text` 永远是 `str`，不序列化为 `null`） | `speech_text: string`（非可选） |
