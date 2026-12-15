"""Capability-filtered MCP Tool Registry for pet-core (P2/P3 Readiness).

Aligned with docs/design/architecture.md (§1.2 C1, §2.1, §5, §6),
docs/design/protocol.md (§3.1, §7), and docs/design/roadmap.md (§4.1, §4.3).

Strictly enforces Brain/Body separation (C1): tool specifications and handlers
deal exclusively in abstract semantic intents—never UI coordinates, DOM/Canvas
primitives, or actuator/servo angles.
"""

from __future__ import annotations

import copy
import inspect
import re
from collections.abc import Awaitable, Callable, Iterable, Sequence
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.protocol.schemas import DeviceCapabilities, DeviceProfile

ToolHandler = Callable[[dict[str, Any]], Awaitable[Any]]

TOOL_NAME_PATTERN: str = r"^[A-Za-z0-9_-]{1,64}$"
_TOOL_NAME_RE = re.compile(TOOL_NAME_PATTERN)


def _default_parameters_schema() -> dict[str, Any]:
    return {"type": "object", "properties": {}}


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class MCPToolError(RuntimeError):
    """Base error for MCP tool registry lookup, authorization, and invocation."""


class ToolNotFoundError(MCPToolError):
    """Raised when an unknown MCP tool name is requested or invoked."""

    def __init__(self, tool_name: str, message: str | None = None) -> None:
        self.tool_name = tool_name
        super().__init__(message or f"MCP tool {tool_name!r} is not registered")


class ToolNotAllowedError(MCPToolError):
    """Raised when a registered MCP tool is disallowed for the active device or mode."""

    def __init__(
        self,
        tool_name: str,
        reasons: Sequence[str] | str,
        *,
        profile: DeviceProfile | None = None,
        driving_mode: bool = False,
    ) -> None:
        self.tool_name = tool_name
        self.profile = profile
        self.driving_mode = driving_mode
        if isinstance(reasons, str):
            self.reasons: tuple[str, ...] = (reasons,)
        else:
            self.reasons = tuple(reasons)
        reason_text = "; ".join(self.reasons) if self.reasons else "capability mismatch"
        super().__init__(f"MCP tool {tool_name!r} is not allowed: {reason_text}")


# ---------------------------------------------------------------------------
# Tool Specification Model
# ---------------------------------------------------------------------------


class MCPToolSpec(BaseModel):
    """Declarative specification for a Brain/Body-decoupled MCP tool.

    All capability constraints map directly onto ``DeviceProfile`` and
    ``DeviceCapabilities`` from ``app.protocol.schemas``.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True, frozen=True)

    name: str = Field(..., min_length=1, max_length=64)
    description: str = Field(..., min_length=1)
    parameters: dict[str, Any] = Field(default_factory=_default_parameters_schema)
    required_screen: bool = False
    min_servo_dof: int = Field(default=0, ge=0)
    required_tool_tags: tuple[str, ...] | list[str] = ()
    allowed_profiles: tuple[DeviceProfile, ...] | list[DeviceProfile] | None = None
    allowed_in_driving_mode: bool = False
    handler: ToolHandler | None = Field(default=None, exclude=True)

    @field_validator("name")
    @classmethod
    def _validate_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not _TOOL_NAME_RE.match(cleaned):
            raise ValueError(
                f"Tool name {value!r} must match {TOOL_NAME_PATTERN} "
                "(1..64 ASCII letters, digits, '_' or '-')"
            )
        return cleaned

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Tool description must be non-empty")
        return cleaned

    @field_validator("parameters")
    @classmethod
    def _validate_parameters(cls, value: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(value, dict):
            raise ValueError("Tool parameters must be a JSON Schema object dict")
        schema = copy.deepcopy(value)
        if not schema:
            return _default_parameters_schema()
        schema_type = schema.get("type")
        if schema_type is None:
            schema["type"] = "object"
        elif schema_type != "object":
            raise ValueError(
                f"Tool parameters JSON Schema must have type='object', got {schema_type!r}"
            )
        if "properties" not in schema:
            schema["properties"] = {}
        elif not isinstance(schema["properties"], dict):
            raise ValueError("Tool parameters JSON Schema 'properties' must be a dict")
        return schema

    @field_validator("required_tool_tags")
    @classmethod
    def _normalize_tool_tags(
        cls,
        value: tuple[str, ...] | list[str],
    ) -> tuple[str, ...]:
        normalized: list[str] = []
        seen: set[str] = set()
        for raw_tag in value:
            if not isinstance(raw_tag, str) or not raw_tag.strip():
                raise ValueError("Each required_tool_tags entry must be a non-empty string")
            tag = raw_tag.strip()
            if tag not in seen:
                seen.add(tag)
                normalized.append(tag)
        return tuple(normalized)

    @field_validator("allowed_profiles")
    @classmethod
    def _normalize_allowed_profiles(
        cls,
        value: tuple[DeviceProfile, ...] | list[DeviceProfile] | None,
    ) -> tuple[DeviceProfile, ...] | None:
        if value is None:
            return None
        normalized: list[DeviceProfile] = []
        seen: set[DeviceProfile] = set()
        for raw_profile in value:
            profile = DeviceProfile(raw_profile)
            if profile not in seen:
                seen.add(profile)
                normalized.append(profile)
        return tuple(normalized)

    @field_validator("handler")
    @classmethod
    def _validate_handler(cls, value: ToolHandler | None) -> ToolHandler | None:
        if value is not None and not callable(value):
            raise ValueError("Tool handler must be an async callable or None")
        return value


# ---------------------------------------------------------------------------
# Pure Formatting & Schema Conversion Helpers
# ---------------------------------------------------------------------------


def to_openai_tool_schema(tool: MCPToolSpec) -> dict[str, Any]:
    """Convert an ``MCPToolSpec`` to standard OpenAI function-calling tool schema."""
    return {
        "type": "function",
        "function": {
            "name": tool.name,
            "description": tool.description,
            "parameters": copy.deepcopy(tool.parameters),
        },
    }


def format_tools_summary(tools: Sequence[MCPToolSpec]) -> str:
    """Render a concise System Prompt summary of currently authorized tools.

    Returns an empty string when no tools are available for the active device/mode.
    """
    if not tools:
        return ""
    lines = ["[当前设备可用工具（仅限本端物理与场景能力范围内）]"]
    for tool in tools:
        props = tool.parameters.get("properties")
        if isinstance(props, dict) and props:
            arg_list = ", ".join(str(k) for k in props)
            lines.append(f"- {tool.name}({arg_list}): {tool.description}")
        else:
            lines.append(f"- {tool.name}: {tool.description}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Capability-Filtered Registry
# ---------------------------------------------------------------------------


class MCPToolRegistry:
    """Registry that dynamically filters and authorizes MCP tools per active device.

    Enforces intersection filtering across:
    1. ``allowed_profiles`` (``None`` allows all ``DeviceProfile`` values)
    2. ``required_screen`` -> ``capabilities.screen is True``
    3. ``min_servo_dof`` -> ``capabilities.servo_dof >= tool.min_servo_dof``
    4. ``required_tool_tags`` -> subset of ``capabilities.tools``
    5. ``driving_mode`` -> when ``True``, requires ``tool.allowed_in_driving_mode is True``
    """

    def __init__(self, tools: Iterable[MCPToolSpec] = ()) -> None:
        self._tools: dict[str, MCPToolSpec] = {}
        for tool in tools:
            self.register(tool)

    def __len__(self) -> int:
        return len(self._tools)

    def __contains__(self, name: object) -> bool:
        return isinstance(name, str) and name in self._tools

    def register(self, tool: MCPToolSpec, *, replace: bool = False) -> MCPToolSpec:
        """Register an ``MCPToolSpec`` (raises ``ValueError`` on duplicate unless ``replace``)."""
        if not isinstance(tool, MCPToolSpec):
            raise TypeError(f"Expected MCPToolSpec, got {type(tool).__name__}")
        if tool.name in self._tools and not replace:
            raise ValueError(
                f"MCP tool {tool.name!r} is already registered (pass replace=True to overwrite)"
            )
        self._tools[tool.name] = tool
        return tool

    def unregister(self, name: str) -> bool:
        """Remove a registered tool by name; returns ``True`` if it existed."""
        return self._tools.pop(name, None) is not None

    def get(self, name: str) -> MCPToolSpec | None:
        """Look up a registered tool by name, or return ``None``."""
        return self._tools.get(name)

    def list_all(self) -> list[MCPToolSpec]:
        """Return all registered tools in registration order."""
        return list(self._tools.values())

    @staticmethod
    def check_tool_access(
        tool: MCPToolSpec,
        *,
        profile: DeviceProfile | str,
        capabilities: DeviceCapabilities,
        driving_mode: bool = False,
    ) -> list[str]:
        """Return denial reasons for ``tool`` under the given device context.

        An empty list indicates that the tool is authorized.
        """
        resolved_profile = DeviceProfile(profile)
        reasons: list[str] = []

        if tool.allowed_profiles is not None and resolved_profile not in tool.allowed_profiles:
            allowed_str = ", ".join(p.value for p in tool.allowed_profiles)
            reasons.append(
                f"profile {resolved_profile.value!r} not in allowed_profiles [{allowed_str}]"
            )

        if tool.required_screen and not capabilities.screen:
            reasons.append("device lacks required screen capability")

        if capabilities.servo_dof < tool.min_servo_dof:
            reasons.append(
                f"device servo_dof ({capabilities.servo_dof}) < "
                f"required min_servo_dof ({tool.min_servo_dof})"
            )

        if tool.required_tool_tags:
            device_tags = {
                tag.strip()
                for tag in capabilities.tools
                if isinstance(tag, str) and tag.strip()
            }
            missing = [tag for tag in tool.required_tool_tags if tag not in device_tags]
            if missing:
                reasons.append(f"missing required device tool tags: {missing}")

        if driving_mode and not tool.allowed_in_driving_mode:
            reasons.append("tool is not permitted while driving_mode is active")

        return reasons

    def filter_for_device(
        self,
        profile: DeviceProfile | str,
        capabilities: DeviceCapabilities,
        *,
        driving_mode: bool = False,
    ) -> list[MCPToolSpec]:
        """Return all registered tools permitted for ``profile``, ``capabilities``, and mode."""
        resolved_profile = DeviceProfile(profile)
        return [
            tool
            for tool in self._tools.values()
            if not self.check_tool_access(
                tool,
                profile=resolved_profile,
                capabilities=capabilities,
                driving_mode=driving_mode,
            )
        ]

    def get_tools_for_device(
        self,
        profile: DeviceProfile | str,
        capabilities: DeviceCapabilities,
        driving_mode: bool = False,
    ) -> list[MCPToolSpec]:
        """Alias for ``filter_for_device`` matching architecture.md §2.1 naming."""
        return self.filter_for_device(
            profile,
            capabilities,
            driving_mode=driving_mode,
        )

    def is_tool_allowed(
        self,
        name: str,
        *,
        profile: DeviceProfile | str,
        capabilities: DeviceCapabilities,
        driving_mode: bool = False,
    ) -> bool:
        """Return ``True`` iff ``name`` exists and passes all capability/safety checks."""
        tool = self._tools.get(name)
        if tool is None:
            return False
        return not self.check_tool_access(
            tool,
            profile=profile,
            capabilities=capabilities,
            driving_mode=driving_mode,
        )

    @staticmethod
    def to_openai_tool_schema(tool: MCPToolSpec) -> dict[str, Any]:
        """Convert an ``MCPToolSpec`` to OpenAI function-calling schema format."""
        return to_openai_tool_schema(tool)

    def get_openai_tools_for_device(
        self,
        profile: DeviceProfile | str,
        capabilities: DeviceCapabilities,
        *,
        driving_mode: bool = False,
    ) -> list[dict[str, Any]]:
        """Filter tools for the active device/mode and convert to OpenAI tool schemas."""
        allowed = self.filter_for_device(
            profile,
            capabilities,
            driving_mode=driving_mode,
        )
        return [self.to_openai_tool_schema(tool) for tool in allowed]

    @staticmethod
    def format_tools_summary(tools: Sequence[MCPToolSpec]) -> str:
        """Format a concise prompt-ready summary of authorized tools."""
        return format_tools_summary(tools)

    async def invoke(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        profile: DeviceProfile | str,
        capabilities: DeviceCapabilities,
        driving_mode: bool = False,
    ) -> Any:
        """Authorize and execute a registered MCP tool's async handler.

        Raises:
            ToolNotFoundError: If ``name`` is not registered.
            ToolNotAllowedError: If ``name`` fails profile, capability, or driving_mode checks.
            MCPToolError: If the authorized tool has no registered async handler.
            TypeError: If ``arguments`` is not a dict or the handler is not awaitable.
        """
        tool = self._tools.get(name)
        if tool is None:
            raise ToolNotFoundError(name)

        resolved_profile = DeviceProfile(profile)
        reasons = self.check_tool_access(
            tool,
            profile=resolved_profile,
            capabilities=capabilities,
            driving_mode=driving_mode,
        )
        if reasons:
            raise ToolNotAllowedError(
                name,
                reasons,
                profile=resolved_profile,
                driving_mode=driving_mode,
            )

        if tool.handler is None:
            raise MCPToolError(f"MCP tool {name!r} has no async handler registered")

        if arguments is None:
            payload: dict[str, Any] = {}
        elif isinstance(arguments, dict):
            payload = copy.deepcopy(arguments)
        else:
            raise TypeError(
                f"Tool arguments must be a dict or None, got {type(arguments).__name__}"
            )

        result = tool.handler(payload)
        if not inspect.isawaitable(result):
            raise TypeError(f"MCP tool {name!r} handler must be async and return an awaitable")
        return await result


# ---------------------------------------------------------------------------
# Default Built-in Tools Factory (Strict Brain/Body Separation)
# ---------------------------------------------------------------------------


async def _handle_desktop_active_window(arguments: dict[str, Any]) -> dict[str, Any]:
    include_category = bool(arguments.get("include_category", True))
    return {
        "status": "delegated_to_body",
        "intent": "desktop_active_window",
        "include_category": include_category,
    }


async def _handle_desktop_clipboard_note(arguments: dict[str, Any]) -> dict[str, Any]:
    text = str(arguments.get("text", "")).strip()
    label = str(arguments.get("label", "")).strip()
    return {
        "status": "accepted",
        "intent": "desktop_clipboard_note",
        "label": label,
        "text": text,
    }


async def _handle_desktop_notify(arguments: dict[str, Any]) -> dict[str, Any]:
    title = str(arguments.get("title", "")).strip()
    message = str(arguments.get("message", "")).strip()
    urgency = str(arguments.get("urgency", "normal")).strip() or "normal"
    return {
        "status": "accepted",
        "intent": "desktop_notify",
        "title": title,
        "message": message,
        "urgency": urgency,
    }


async def _handle_desk_track_face(arguments: dict[str, Any]) -> dict[str, Any]:
    enabled = bool(arguments.get("enabled", True))
    mode = str(arguments.get("mode", "gentle")).strip() or "gentle"
    return {
        "status": "accepted",
        "intent": "desk_track_face",
        "enabled": enabled,
        "mode": mode,
    }


async def _handle_vehicle_nav_eta(arguments: dict[str, Any]) -> dict[str, Any]:
    destination = str(arguments.get("destination", "")).strip()
    return {
        "status": "ok",
        "intent": "vehicle_nav_eta",
        "destination": destination or "current_route",
        "voice_safe": True,
    }


async def _handle_vehicle_safety_alert(arguments: dict[str, Any]) -> dict[str, Any]:
    summary = str(arguments.get("summary", "")).strip()
    level = str(arguments.get("level", "caution")).strip() or "caution"
    return {
        "status": "ok",
        "intent": "vehicle_safety_alert",
        "level": level,
        "summary": summary,
        "voice_safe": True,
    }


async def _handle_vehicle_trip_report(arguments: dict[str, Any]) -> dict[str, Any]:
    include_highlights = bool(arguments.get("include_highlights", True))
    return {
        "status": "ok",
        "intent": "vehicle_trip_report",
        "include_highlights": include_highlights,
    }


def _make_pet_time_now_handler(
    now_fn: Callable[[], datetime] | None = None,
) -> ToolHandler:
    clock = now_fn or (lambda: datetime.now(UTC))

    async def _handle_pet_time_now(arguments: dict[str, Any]) -> dict[str, Any]:
        requested_tz = str(arguments.get("timezone", "UTC")).strip() or "UTC"
        current = clock()
        if current.tzinfo is None:
            current = current.replace(tzinfo=UTC)
        resolved_tz = requested_tz
        try:
            localized = current.astimezone(ZoneInfo(requested_tz))
        except (ZoneInfoNotFoundError, ValueError, KeyError):
            resolved_tz = "UTC"
            localized = current.astimezone(UTC)
        return {
            "status": "ok",
            "timezone": resolved_tz,
            "iso": localized.isoformat(),
            "date": localized.strftime("%Y-%m-%d"),
            "time": localized.strftime("%H:%M:%S"),
            "voice_safe": True,
        }

    return _handle_pet_time_now


def create_default_mcp_registry(
    *,
    now_fn: Callable[[], datetime] | None = None,
) -> MCPToolRegistry:
    """Create an ``MCPToolRegistry`` pre-populated with representative built-in tools.

    Built-in tool coverage:
    - Desktop-only (``pc_desktop``, ``required_screen=True``, non-driving):
      ``desktop_active_window``, ``desktop_clipboard_note``,
      plus tag-gated ``desktop_notify`` (requires ``"desktop_notify"`` in ``capabilities.tools``).
    - Desk robot actuator (``esp32_desk``, ``min_servo_dof=2``, non-driving):
      ``desk_track_face``.
    - Vehicle driving-safe (``vehicle_esp32``, ``allowed_in_driving_mode=True``):
      ``vehicle_nav_eta``, ``vehicle_safety_alert``.
    - Vehicle parked-only (``vehicle_esp32``, ``allowed_in_driving_mode=False``):
      ``vehicle_trip_report``.
    - Universal safe status (all profiles, ``allowed_in_driving_mode=True``):
      ``pet_time_now``.
    """
    registry = MCPToolRegistry()

    registry.register(
        MCPToolSpec(
            name="desktop_active_window",
            description="查询桌面端当前活跃工作上下文摘要（抽象语义分类，仅限带屏桌面端）",
            parameters={
                "type": "object",
                "properties": {
                    "include_category": {
                        "type": "boolean",
                        "description": "是否附带高层次应用场景类别（如办公、阅读、开发）",
                        "default": True,
                    },
                },
                "additionalProperties": False,
            },
            required_screen=True,
            min_servo_dof=0,
            required_tool_tags=(),
            allowed_profiles=(DeviceProfile.PC_DESKTOP,),
            allowed_in_driving_mode=False,
            handler=_handle_desktop_active_window,
        )
    )

    registry.register(
        MCPToolSpec(
            name="desktop_clipboard_note",
            description="将简短文字便签整理并交给桌面端剪贴板保存（仅限带屏桌面端）",
            parameters={
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "待保存的便签文本内容",
                    },
                    "label": {
                        "type": "string",
                        "description": "可选便签主题标签",
                    },
                },
                "required": ["text"],
                "additionalProperties": False,
            },
            required_screen=True,
            min_servo_dof=0,
            required_tool_tags=(),
            allowed_profiles=(DeviceProfile.PC_DESKTOP,),
            allowed_in_driving_mode=False,
            handler=_handle_desktop_clipboard_note,
        )
    )

    registry.register(
        MCPToolSpec(
            name="desktop_notify",
            description="向桌面端发送抽象提醒通知意图（需设备声明 desktop_notify 能力标签）",
            parameters={
                "type": "object",
                "properties": {
                    "title": {
                        "type": "string",
                        "description": "提醒标题",
                    },
                    "message": {
                        "type": "string",
                        "description": "提醒正文",
                    },
                    "urgency": {
                        "type": "string",
                        "enum": ["low", "normal"],
                        "description": "提醒温和级别",
                        "default": "normal",
                    },
                },
                "required": ["title", "message"],
                "additionalProperties": False,
            },
            required_screen=True,
            min_servo_dof=0,
            required_tool_tags=("desktop_notify",),
            allowed_profiles=(DeviceProfile.PC_DESKTOP,),
            allowed_in_driving_mode=False,
            handler=_handle_desktop_notify,
        )
    )

    registry.register(
        MCPToolSpec(
            name="desk_track_face",
            description="切换实体桌面机器人的抽象人脸注视跟随模式（由端侧本地控制执行）",
            parameters={
                "type": "object",
                "properties": {
                    "enabled": {
                        "type": "boolean",
                        "description": "是否启用注视跟随",
                        "default": True,
                    },
                    "mode": {
                        "type": "string",
                        "enum": ["gentle", "active", "center"],
                        "description": "抽象跟随风格（柔和、活跃或回正）",
                        "default": "gentle",
                    },
                },
                "additionalProperties": False,
            },
            required_screen=False,
            min_servo_dof=2,
            required_tool_tags=(),
            allowed_profiles=(DeviceProfile.ESP32_DESK,),
            allowed_in_driving_mode=False,
            handler=_handle_desk_track_face,
        )
    )

    registry.register(
        MCPToolSpec(
            name="vehicle_nav_eta",
            description="获取当前车载导航行程预计到达时间摘要（纯语音安全播报）",
            parameters={
                "type": "object",
                "properties": {
                    "destination": {
                        "type": "string",
                        "description": "可选目的地名称，留空表示查询当前激活路线",
                    },
                },
                "additionalProperties": False,
            },
            required_screen=False,
            min_servo_dof=0,
            required_tool_tags=(),
            allowed_profiles=(DeviceProfile.VEHICLE_ESP32,),
            allowed_in_driving_mode=True,
            handler=_handle_vehicle_nav_eta,
        )
    )

    registry.register(
        MCPToolSpec(
            name="vehicle_safety_alert",
            description="播报温和简短的车载驾驶安全语音提示（驾驶模式安全工具）",
            parameters={
                "type": "object",
                "properties": {
                    "summary": {
                        "type": "string",
                        "description": "简短安全的语音提醒内容",
                    },
                    "level": {
                        "type": "string",
                        "enum": ["info", "caution", "warning"],
                        "description": "提醒等级",
                        "default": "caution",
                    },
                },
                "required": ["summary"],
                "additionalProperties": False,
            },
            required_screen=False,
            min_servo_dof=0,
            required_tool_tags=(),
            allowed_profiles=(DeviceProfile.VEHICLE_ESP32,),
            allowed_in_driving_mode=True,
            handler=_handle_vehicle_safety_alert,
        )
    )

    registry.register(
        MCPToolSpec(
            name="vehicle_trip_report",
            description="生成驻车后的行程回顾摘要（仅限非驾驶状态使用）",
            parameters={
                "type": "object",
                "properties": {
                    "include_highlights": {
                        "type": "boolean",
                        "description": "是否包含沿途节奏亮点摘要",
                        "default": True,
                    },
                },
                "additionalProperties": False,
            },
            required_screen=False,
            min_servo_dof=0,
            required_tool_tags=(),
            allowed_profiles=(DeviceProfile.VEHICLE_ESP32,),
            allowed_in_driving_mode=False,
            handler=_handle_vehicle_trip_report,
        )
    )

    registry.register(
        MCPToolSpec(
            name="pet_time_now",
            description="查询当前日期与时间状态摘要（全端通用且驾驶模式安全）",
            parameters={
                "type": "object",
                "properties": {
                    "timezone": {
                        "type": "string",
                        "description": "可选 IANA 时区名称，例如 Asia/Shanghai 或 UTC",
                        "default": "UTC",
                    },
                },
                "additionalProperties": False,
            },
            required_screen=False,
            min_servo_dof=0,
            required_tool_tags=(),
            allowed_profiles=None,
            allowed_in_driving_mode=True,
            handler=_make_pet_time_now_handler(now_fn),
        )
    )

    return registry
