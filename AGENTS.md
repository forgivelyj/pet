# AI Agent Engineering Rules (`AGENTS.md`)

本文件为仓库级强制工程与美术管线规范，适用于所有在此仓库工作的 AI 编码代理（Antigravity 及子代理）。

---

## 1. 严禁在 Agent 对话内批量绘图（No Bulk `generate_image`）

- **禁止后台刷图**：**严禁**在单轮对话中连续调用 `generate_image` 生成多张贴图，**严禁**派生子代理（`invoke_subagent`）在后台批量执行生图任务。
- **按需单张原则**：未经用户在当前回合明确要求“画一张草图”，禁止主动调用 `generate_image`；即使经用户明确授权，单回合最多仅允许生成 **1 张独立透明挂件/道具草图**，等用户确认后再继续。
- **生图与工程解耦**：大批量或高精度原画应在外部可控图像管线（如 ComfyUI `ControlNet + IP-Adapter`、独立图像工作台或可随时 `Ctrl+C` 中断的本地脚本）中产出，Agent 仅负责调用确定性脚本（`pc-client/scripts/normalize_sprite.py`）完成抠图、裁切、锚点对齐与代码接入。

---

## 2. 桌宠换装美术架构：底图 + 锚点挂件叠加（Paper-doll Rig）

- **唯一标准底图（Single Base Sprite Set）**：`pc-client/src/assets/pet/` 仅维护 **1 套**原版奶牛猫（`classic`）动作与表情底图（`idle`、`blink`、`perch`、`walk_body`、`drag_*`、`peek_*`、`sleep_*` 等）。
- **严禁整猫重绘换装**：新增任何服装、节日装扮或配饰时，**严禁**按每个动作/表情重绘整只猫（禁止引入 `outfit_<name>_idle.webp` 等 $O(N \times M)$ 全身重复贴图），避免头身比漂移、落脚点错位与安装包膨胀。
- **骨骼插槽锚点绑定（Socket-Anchored Overlays）**：
  - 所有服饰配件必须拆分为独立透明图层（`hat_*`、`eye_*`、`neck_*`、`paws_*`、`tail_*` 或独立场景道具），统一注册在 [`pc-client/src/renderer/paperDollRig.ts`](pc-client/src/renderer/paperDollRig.ts)。
  - 挂件按解剖学插槽（`head` 头面部跟随歪头/点头旋转、`neck` 颈肩部跟随胸腔呼吸、`paws` 前爪套跟随缩爪、`tail` 尾饰绑定摇尾轴）在各姿态（`sitting`、`crouch`、`perch`、`walking`、`drag_*`、`edge_peek`）下按归一化锚点叠加渲染；进入深睡（`deep_sleep`）时自动隐藏外穿礼服配饰。

---

## 3. 贴图规格与确定性后处理管线

- **统一贴图格式**：所有前端精灵图与挂件统一使用 **RGBA 透明通道 `.webp`**（角色底图标准画布 `288x288`，独立挂件裁切透明白边后最长边 `<= 224px`）。
- **标准化脚本**：新增外部 PNG/WebP 资产接入仓库前，优先使用 `python3 pc-client/scripts/normalize_sprite.py` 进行透明边距裁切、纯白背景剔除与尺寸压缩，不在渲染层硬编码魔数缩放去修补未对齐的贴图。
