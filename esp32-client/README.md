# AI Desktop Pet — ESP32-S3 实体桌面机器人固件 (`esp32-client`)

本目录为 **P2 实体桌面机器人（`profile: "esp32_desk"`）** 的 PlatformIO + Arduino-ESP32 固件工程，与 [`pet-core`](../pet-core) 共用同一套 WebSocket 协议（JSON 文本帧 + 16kHz/16-bit/Mono PCM 二进制音频帧），并 1:1 移植了桌面端 [`animations.ts`](../pc-client/src/renderer/animations.ts) 的 8 情绪 / 6 动作矢量眼引擎。

---

## 1. 硬件采购清单（BOM，总计约 ¥65~120）

| 模块 | 推荐型号 | 数量 | 参考价 | 选型要点 |
| :--- | :--- | :---: | :---: | :--- |
| **主控板** | **ESP32-S3-DevKitC-1 N16R8** | 1 | ¥25~35 | 必须选 **16MB Flash + 8MB PSRAM**（避免 WS + 音频缓冲 + 屏幕 OOM） |
| **屏幕（二选一）** | **1.54" / 1.28" ST7789 SPI 彩屏 (240×240)**<br>或 **0.96" / 1.3" SSD1306 I2C OLED (128×64)** | 1 | ¥12~25 | 彩屏可完整还原彩色光晕与腮红；OLED 仅需 4 根线，纯黑底矢量眼观感极佳 |
| **数字麦克风** | **INMP441**（I2S 全向麦） | 1 | ¥6~10 | 原生 16kHz/16-bit 单声道，与 `pet-core` 零重采样 |
| **功放 + 喇叭** | **MAX98357A**（I2S 3W 功放）+ 4Ω 3W 腔体喇叭 | 1 套 | ¥10~15 | 免外置 DAC，打断时直接清空 I2S 环形缓冲 |
| **摸头传感器** | **TTP223** 电容触摸模块 | 1 | ¥2 | 贴在头顶外壳内侧即可隔壳摸头（单击开心 / 双击害羞） |
| **2-DOF 舵机（可选）** | **MG90S** 金属齿 180° 舵机（Pitch 点头 + Yaw 摇头） | 2 | ¥16~24 | 建议 5V 2A 独立电源供电并与 ESP32 **共地（GND 相连）**，防止动作时拉低电压重启 |
| **杜邦线 / 面包板** | 400 孔面包板 + 母对母/公对母杜邦线 | 1 套 | ¥8 | 免焊接即可完成原型验证 |

> **零硬件也能先跑**：如果不装舵机，将 `include/pet_config.h` 中的 `PET_SERVO_DOF` 改为 `0`；如果不接屏幕，将 `PET_HAS_SCREEN` 改为 `false`，固件与 `pet-core` 均会自动按能力适配。

---

## 2. ESP32-S3-N16R8 推荐接线表

所有引脚均已避开 ESP32-S3 启动 Strapping 引脚与 PSRAM 占用引脚（GPIO 35~37）：

| 外设模块 | 外设引脚 | ESP32-S3 GPIO | 供电说明 |
| :--- | :--- | :--- | :--- |
| **TTP223 触摸** | `I/O (SIG)` | `GPIO 4` | `VCC -> 3.3V`, `GND -> GND` |
| **PTT 语音按键** | 板载 `BOOT` 键 | `GPIO 0` | 内置上拉，按住说话、松开发送 |
| **INMP441 麦克风** | `SCK` / `WS` / `SD` | `GPIO 5` / `GPIO 6` / `GPIO 7` | `VDD -> 3.3V`, `L/R -> GND`（左声道）, `GND -> GND` |
| **MAX98357A 功放** | `BCLK` / `LRC` / `DIN` | `GPIO 15` / `GPIO 16` / `GPIO 8` | `VIN -> 5V`, `GND -> GND` |
| **Pitch 舵机（点头）** | `PWM (橙线)` | `GPIO 17` | `5V` 独立供电（与 ESP32 `GND` 共地） |
| **Yaw 舵机（摇头）** | `PWM (橙线)` | `GPIO 18` | `5V` 独立供电（与 ESP32 `GND` 共地） |
| **ST7789 SPI 彩屏** *(二选一)* | `MOSI` / `SCLK` / `CS` / `DC` / `RST` / `BLK` | `11` / `12` / `10` / `13` / `14` / `21` | `VCC -> 3.3V`, `GND -> GND` |
| **SSD1306 I2C OLED** *(二选一)* | `SDA` / `SCL` | `GPIO 41` / `GPIO 42` | `VCC -> 3.3V`, `GND -> GND` |

---

## 3. 架构与核心模块

```text
esp32-client/
├── include/pet_config.h           # Wi-Fi、pet-core 地址、GPIO 引脚与音频常量
├── lib/pet_core_logic/            # 纯 C++17 无硬件依赖核心库（支持本机 g++/PlatformIO 单元测试）
│   ├── pet_protocol.h/.cpp        # WebSocket JSON 协议构造与解析（hello / event / intent / abort / ping）
│   ├── pet_animation.h/.cpp       # 1:1 移植桌面端 8 情绪 + 6 动作参数化矢量眼引擎
│   ├── servo_easing.h/.cpp        # 2-DOF 舵机 Cubic Easing 缓动插值与限位保护
│   └── audio_ring_buffer.h/.cpp   # 32KB 16kHz PCM 环形缓冲（支持 <10ms flush() 瞬时静音打断）
├── src/
│   ├── main.cpp                   # 主循环：Wi-Fi + WS + 屏幕 60fps 渲染 + 触摸 + 舵机 + I2S 语音
│   ├── display_driver.h           # 屏幕抽象层（支持 ST7789 彩屏 / SSD1306 OLED 编译期切换）
│   ├── display_tft.cpp / oled.cpp # 具体屏幕驱动实现
│   ├── touch_sensor.h/.cpp        # 摸头防抖 + 单击(0.7 happy)/双击(0.9 shy) + PTT 按键
│   ├── servo_driver.h/.cpp        # 2-DOF 金属齿舵机 PWM 驱动
│   ├── audio_i2s.h/.cpp           # INMP441 采集(640B/20ms) + MAX98357A 播放 + 本地打断清空
│   └── ws_client.h/.cpp           # 单 WebSocket 文本+二进制全双工客户端 + 15s 心跳 + 退避重连
└── test/test_native/              # 免硬件本机 C++17 单元测试
```

---

## 4. 编译、烧录与手机热点配网

### 第一步：启动局域网 `pet-core` 后端
确保电脑与 ESP32-S3 在同一局域网，并用 `0.0.0.0` 监听（允许局域网设备接入）：
```bash
cd pet-core
uv run uvicorn app.main:app --host 0.0.0.0 --port 8765
```
查看电脑局域网 IP（Windows `ipconfig` / macOS `ifconfig` / Linux `ip addr`）。

### 第二步：刷入通用固件（二选一，免改源码）
- **方式 A（推荐，直接下载 CI 编译好的 `.bin`）**：进入 GitHub Actions → `Build ESP32-S3 Firmware (PlatformIO)`，下载 `esp32-pet-esp32s3_st7789`（彩屏）或 `esp32-pet-esp32s3_oled`（OLED），用 `esptool` 或浏览器 ESP Web Tools 刷入。
- **方式 B（本地 PlatformIO 编译烧录）**：
```bash
cd esp32-client
pio run -e esp32s3_st7789 -t upload && pio device monitor
# 或 OLED 屏幕：
pio run -e esp32s3_oled -t upload && pio device monitor
```

### 第三步：手机热点网页配网（无需重编译）
1. 首次开机（或 Wi-Fi 15 秒连不上）时，ESP32-S3 会自动开启开放热点 **`AI-Pet-Setup-XXXX`**。
2. 用手机连接该热点，系统会自动弹出配网页面（如未弹出请浏览器访问 `http://192.168.4.1/`）。
3. 填入 **2.4GHz Wi-Fi 名称/密码** 和 **电脑局域网 IP（端口 `8765`）**，点「保存并重启连接」即可写入 NVS 闪存持久化，以后开机自动直连 `pet-core`！
4. **重新配网**：开机时按住板载 `BOOT` 键（`GPIO 0`）3 秒即可强制重新进入热点配网模式。

### 第四步：免硬件运行本机 C++ 单元测试
```bash
# 使用 PlatformIO native 环境
pio test -e native

# 或直接使用 g++（零 PlatformIO 依赖）
g++ -std=c++17 -Wall -Wextra -Ilib/pet_core_logic \
  lib/pet_core_logic/*.cpp test/test_native/test_pet_logic.cpp \
  -o /tmp/test_esp32_logic && /tmp/test_esp32_logic
```
