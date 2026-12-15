"""Unit tests for the capability-filtered MCP Tool Registry (P2/P3 Wave 1)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import pytest
from pydantic import ValidationError

from app.protocol.schemas import AudioCodec, DeviceCapabilities, DeviceProfile
from app.tools import (
    MCPToolError,
    MCPToolRegistry,
    MCPToolSpec,
    ToolNotAllowedError,
    ToolNotFoundError,
    create_default_mcp_registry,
    format_tools_summary,
    to_openai_tool_schema,
)

# ---------------------------------------------------------------------------
# Helpers & Capability Presets
# ---------------------------------------------------------------------------


def _pc_caps(*, screen: bool = True, tools: list[str] | None = None) -> DeviceCapabilities:
    return DeviceCapabilities(
        audio_in=AudioCodec.PCM_16K,
        audio_out=AudioCodec.PCM_16K,
        screen=screen,
        servo_dof=0,
        tools=list(tools or []),
        driving_mode_capable=False,
    )


def _esp32_desk_caps(
    *,
    screen: bool = True,
    servo_dof: int = 2,
    tools: list[str] | None = None,
) -> DeviceCapabilities:
    return DeviceCapabilities(
        audio_in=AudioCodec.OPUS,
        audio_out=AudioCodec.OPUS,
        screen=screen,
        servo_dof=servo_dof,
        tools=list(tools or []),
        driving_mode_capable=False,
    )


def _vehicle_caps(
    *,
    screen: bool = False,
    servo_dof: int = 0,
    tools: list[str] | None = None,
    driving_mode_capable: bool = True,
) -> DeviceCapabilities:
    return DeviceCapabilities(
        audio_in=AudioCodec.OPUS,
        audio_out=AudioCodec.OPUS,
        screen=screen,
        servo_dof=servo_dof,
        tools=list(tools or []),
        driving_mode_capable=driving_mode_capable,
    )


async def _echo_handler(args: dict[str, Any]) -> dict[str, Any]:
    args["mutated_inside_handler"] = True
    return {"echo": args}


# ---------------------------------------------------------------------------
# Spec Validation & Normalization
# ---------------------------------------------------------------------------


def test_tool_spec_normalizes_lists_parameters_and_is_frozen() -> None:
    raw_params: dict[str, Any] = {
        "type": "object",
        "properties": {"query": {"type": "string"}},
    }
    spec = MCPToolSpec(
        name="  sample_tool-1  ",
        description="  Sample abstract tool  ",
        parameters=raw_params,
        required_tool_tags=["tag_a", "tag_a", " tag_b "],
        allowed_profiles=[DeviceProfile.PC_DESKTOP, DeviceProfile.PC_DESKTOP],
        allowed_in_driving_mode=False,
        handler=_echo_handler,
    )

    # Mutating caller's dict after construction must not affect the spec.
    raw_params["properties"]["injected"] = {"type": "number"}

    assert spec.name == "sample_tool-1"
    assert spec.description == "Sample abstract tool"
    assert spec.required_tool_tags == ("tag_a", "tag_b")
    assert spec.allowed_profiles == (DeviceProfile.PC_DESKTOP,)
    assert "injected" not in spec.parameters["properties"]
    assert "handler" not in spec.model_dump()

    with pytest.raises(ValidationError):
        spec.name = "renamed"  # type: ignore[misc]


def test_tool_spec_empty_parameters_normalized_to_object_schema() -> None:
    spec = MCPToolSpec(name="empty_params_tool", description="No args tool", parameters={})
    assert spec.parameters == {"type": "object", "properties": {}}


def test_tool_spec_rejects_invalid_fields() -> None:
    with pytest.raises(ValidationError):
        MCPToolSpec(name="bad tool name!", description="Invalid name")

    with pytest.raises(ValidationError):
        MCPToolSpec(name="valid_name", description="   ")

    with pytest.raises(ValidationError):
        MCPToolSpec(name="valid_name", description="Negative DOF", min_servo_dof=-1)

    with pytest.raises(ValidationError):
        MCPToolSpec(
            name="valid_name",
            description="Wrong schema type",
            parameters={"type": "array"},
        )

    with pytest.raises(ValidationError):
        MCPToolSpec(
            name="valid_name",
            description="Blank tag",
            required_tool_tags=["ok", "   "],
        )

    with pytest.raises(ValidationError):
        MCPToolSpec(
            name="valid_name",
            description="Non-callable handler",
            handler="not_a_callable",  # type: ignore[arg-type]
        )


def test_tool_spec_empty_allowed_profiles_denies_all_unlike_none() -> None:
    registry = MCPToolRegistry(
        [
            MCPToolSpec(
                name="nobody_tool",
                description="Allowed on no profiles",
                allowed_profiles=[],
                allowed_in_driving_mode=True,
            ),
            MCPToolSpec(
                name="universal_tool",
                description="Allowed on all profiles",
                allowed_profiles=None,
                allowed_in_driving_mode=True,
            ),
        ]
    )

    for profile, caps in (
        (DeviceProfile.PC_DESKTOP, _pc_caps()),
        (DeviceProfile.ESP32_DESK, _esp32_desk_caps()),
        (DeviceProfile.VEHICLE_ESP32, _vehicle_caps()),
    ):
        names = [t.name for t in registry.filter_for_device(profile, caps)]
        assert names == ["universal_tool"]


# ---------------------------------------------------------------------------
# Registry CRUD & Duplicate Guard
# ---------------------------------------------------------------------------


def test_registry_register_duplicate_replace_unregister_and_lookup() -> None:
    registry = MCPToolRegistry()
    tool_v1 = MCPToolSpec(name="ping_status", description="Version 1")
    tool_v2 = MCPToolSpec(name="ping_status", description="Version 2")

    assert len(registry) == 0
    assert "ping_status" not in registry
    assert registry.get("ping_status") is None

    registry.register(tool_v1)
    assert len(registry) == 1
    assert "ping_status" in registry
    assert registry.get("ping_status") == tool_v1
    assert [t.name for t in registry.list_all()] == ["ping_status"]

    with pytest.raises(ValueError, match="already registered"):
        registry.register(tool_v2)

    registry.register(tool_v2, replace=True)
    assert registry.get("ping_status") == tool_v2
    assert len(registry) == 1

    assert registry.unregister("ping_status") is True
    assert registry.unregister("ping_status") is False
    assert len(registry) == 0

    with pytest.raises(TypeError, match="MCPToolSpec"):
        registry.register("not_a_spec")  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# Default Registry Profile & Driving-Mode Filtering (roadmap.md §4.3)
# ---------------------------------------------------------------------------


def test_default_registry_pc_desktop_visibility() -> None:
    registry = create_default_mcp_registry()

    # Standard PC desktop (screen=True, servo_dof=0, no extra tags)
    pc_tools = registry.filter_for_device(DeviceProfile.PC_DESKTOP, _pc_caps())
    pc_names = [t.name for t in pc_tools]

    assert "desktop_active_window" in pc_names
    assert "desktop_clipboard_note" in pc_names
    assert "pet_time_now" in pc_names
    # Tag-gated desktop_notify is hidden until device advertises "desktop_notify"
    assert "desktop_notify" not in pc_names
    # Robot servo and vehicle-only tools are hidden on PC desktop
    assert "desk_track_face" not in pc_names
    assert "vehicle_nav_eta" not in pc_names
    assert "vehicle_safety_alert" not in pc_names
    assert "vehicle_trip_report" not in pc_names

    # PC desktop advertising "desktop_notify" unlocks desktop_notify
    pc_tagged = registry.filter_for_device(
        DeviceProfile.PC_DESKTOP,
        _pc_caps(tools=["desktop_notify"]),
    )
    assert "desktop_notify" in [t.name for t in pc_tagged]

    # Headless PC (screen=False) hides all required_screen=True desktop tools
    headless_names = [
        t.name
        for t in registry.filter_for_device(DeviceProfile.PC_DESKTOP, _pc_caps(screen=False))
    ]
    assert headless_names == ["pet_time_now"]


def test_default_registry_esp32_desk_visibility() -> None:
    registry = create_default_mcp_registry()

    # ESP32 desk robot (servo_dof=2, screen=True): hides desktop/vehicle tools, exposes servo tool
    desk_tools = registry.filter_for_device(
        DeviceProfile.ESP32_DESK,
        _esp32_desk_caps(screen=True, servo_dof=2),
    )
    desk_names = [t.name for t in desk_tools]

    assert "desk_track_face" in desk_names
    assert "pet_time_now" in desk_names
    assert "desktop_active_window" not in desk_names
    assert "desktop_clipboard_note" not in desk_names
    assert "desktop_notify" not in desk_names
    assert "vehicle_nav_eta" not in desk_names
    assert "vehicle_safety_alert" not in desk_names
    assert "vehicle_trip_report" not in desk_names

    # Insufficient servo DOF (1 < 2) hides desk_track_face
    low_dof_names = [
        t.name
        for t in registry.filter_for_device(
            DeviceProfile.ESP32_DESK,
            _esp32_desk_caps(screen=True, servo_dof=1),
        )
    ]
    assert low_dof_names == ["pet_time_now"]


def test_default_registry_vehicle_driving_mode_visibility() -> None:
    registry = create_default_mcp_registry()
    veh_caps = _vehicle_caps(screen=False, servo_dof=0, driving_mode_capable=True)

    # Actively driving: ONLY allowed_in_driving_mode=True tools are exposed
    driving_tools = registry.filter_for_device(
        DeviceProfile.VEHICLE_ESP32,
        veh_caps,
        driving_mode=True,
    )
    driving_names = [t.name for t in driving_tools]

    assert driving_tools
    assert all(t.allowed_in_driving_mode for t in driving_tools)
    assert set(driving_names) == {
        "vehicle_nav_eta",
        "vehicle_safety_alert",
        "pet_time_now",
    }
    assert "desktop_active_window" not in driving_names
    assert "desktop_clipboard_note" not in driving_names
    assert "desk_track_face" not in driving_names
    assert "vehicle_trip_report" not in driving_names

    # Parked (driving_mode=False): parked-only vehicle_trip_report becomes available
    parked_names = [
        t.name
        for t in registry.filter_for_device(
            DeviceProfile.VEHICLE_ESP32,
            veh_caps,
            driving_mode=False,
        )
    ]
    assert "vehicle_trip_report" in parked_names
    assert "vehicle_nav_eta" in parked_names
    assert "vehicle_safety_alert" in parked_names
    assert "pet_time_now" in parked_names
    assert "desktop_active_window" not in parked_names
    assert "desk_track_face" not in parked_names

    # Even if PC desktop enters driving_mode=True, non-driving tools are stripped
    pc_driving_names = [
        t.name
        for t in registry.filter_for_device(
            DeviceProfile.PC_DESKTOP,
            _pc_caps(),
            driving_mode=True,
        )
    ]
    assert pc_driving_names == ["pet_time_now"]


def test_get_tools_for_device_alias_matches_filter_for_device() -> None:
    registry = create_default_mcp_registry()
    caps = _vehicle_caps()
    assert registry.get_tools_for_device(
        DeviceProfile.VEHICLE_ESP32,
        caps,
        True,
    ) == registry.filter_for_device(
        DeviceProfile.VEHICLE_ESP32,
        caps,
        driving_mode=True,
    )
    # String profile coercion is supported cleanly
    assert registry.filter_for_device("pc_desktop", _pc_caps()) == registry.filter_for_device(
        DeviceProfile.PC_DESKTOP,
        _pc_caps(),
    )
    with pytest.raises(ValueError):
        registry.filter_for_device("unknown_body", _pc_caps())


# ---------------------------------------------------------------------------
# Fine-Grained Filtering Rules (tags, screen, min_servo_dof)
# ---------------------------------------------------------------------------


def test_capability_filtering_tags_screen_and_servo_boundaries() -> None:
    registry = MCPToolRegistry(
        [
            MCPToolSpec(
                name="multi_tag_tool",
                description="Requires two capability tags",
                required_tool_tags=("tag_alpha", "tag_beta"),
            ),
            MCPToolSpec(
                name="screen_tool",
                description="Requires visual screen",
                required_screen=True,
            ),
            MCPToolSpec(
                name="servo_3dof_tool",
                description="Requires at least 3-DOF actuator",
                min_servo_dof=3,
            ),
        ]
    )

    # Missing second tag -> excluded
    partial_caps = _esp32_desk_caps(screen=False, servo_dof=2, tools=["tag_alpha"])
    assert registry.filter_for_device(DeviceProfile.ESP32_DESK, partial_caps) == []

    # Exact boundary match (with whitespace around device tags) -> all 3 allowed
    full_caps = _esp32_desk_caps(
        screen=True,
        servo_dof=3,
        tools=[" tag_alpha ", "tag_beta", "extra_tag"],
    )
    assert [t.name for t in registry.filter_for_device(DeviceProfile.ESP32_DESK, full_caps)] == [
        "multi_tag_tool",
        "screen_tool",
        "servo_3dof_tool",
    ]
    assert registry.is_tool_allowed(
        "servo_3dof_tool",
        profile=DeviceProfile.ESP32_DESK,
        capabilities=full_caps,
    )
    assert not registry.is_tool_allowed(
        "missing_tool",
        profile=DeviceProfile.ESP32_DESK,
        capabilities=full_caps,
    )


# ---------------------------------------------------------------------------
# OpenAI Schema Export & Prompt Summary
# ---------------------------------------------------------------------------


def test_openai_tool_schema_format_and_deep_copy_isolation() -> None:
    registry = create_default_mcp_registry()
    spec = registry.get("desktop_clipboard_note")
    assert spec is not None

    schema = to_openai_tool_schema(spec)
    assert schema == MCPToolRegistry.to_openai_tool_schema(spec)
    assert set(schema.keys()) == {"type", "function"}
    assert schema["type"] == "function"
    assert set(schema["function"].keys()) == {"name", "description", "parameters"}
    assert schema["function"]["name"] == "desktop_clipboard_note"
    assert schema["function"]["description"] == spec.description
    assert schema["function"]["parameters"]["type"] == "object"
    assert "text" in schema["function"]["parameters"]["properties"]

    # Mutating returned schema must not corrupt registry spec
    schema["function"]["parameters"]["properties"]["corrupted"] = {"type": "string"}
    fresh = registry.to_openai_tool_schema(spec)
    assert "corrupted" not in fresh["function"]["parameters"]["properties"]

    # get_openai_tools_for_device matches filtered driving-safe tool set
    vehicle_schemas = registry.get_openai_tools_for_device(
        DeviceProfile.VEHICLE_ESP32,
        _vehicle_caps(),
        driving_mode=True,
    )
    assert [item["function"]["name"] for item in vehicle_schemas] == [
        "vehicle_nav_eta",
        "vehicle_safety_alert",
        "pet_time_now",
    ]
    for item in vehicle_schemas:
        assert item["type"] == "function"
        assert item["function"]["parameters"]["type"] == "object"


def test_format_tools_summary_empty_and_non_empty() -> None:
    assert format_tools_summary([]) == ""
    assert MCPToolRegistry.format_tools_summary([]) == ""

    registry = create_default_mcp_registry()
    tools = registry.filter_for_device(
        DeviceProfile.VEHICLE_ESP32,
        _vehicle_caps(),
        driving_mode=True,
    )
    summary = registry.format_tools_summary(tools)
    assert summary == format_tools_summary(tools)
    assert "[当前设备可用工具" in summary
    assert "- vehicle_nav_eta(destination):" in summary
    assert "- vehicle_safety_alert(summary, level):" in summary
    assert "- pet_time_now(timezone):" in summary
    assert "desktop_active_window" not in summary

    zero_arg_tool = MCPToolSpec(name="simple_ping", description="Zero-arg ping tool")
    assert "- simple_ping: Zero-arg ping tool" in format_tools_summary([zero_arg_tool])


# ---------------------------------------------------------------------------
# Async Invocation & Authorization Guard
# ---------------------------------------------------------------------------


async def test_invoke_enforces_authorization_before_calling_handler() -> None:
    called = False

    async def _guarded_handler(args: dict[str, Any]) -> dict[str, Any]:
        nonlocal called
        called = True
        return {"ok": True, "args": args}

    registry = create_default_mcp_registry()
    registry.register(
        MCPToolSpec(
            name="desktop_guarded",
            description="Guarded desktop-only tool",
            required_screen=True,
            allowed_profiles=[DeviceProfile.PC_DESKTOP],
            allowed_in_driving_mode=False,
            handler=_guarded_handler,
        )
    )

    veh_caps = _vehicle_caps()

    # Vehicle in driving_mode cannot invoke desktop tool or parked-only vehicle tool
    with pytest.raises(ToolNotAllowedError) as exc_info:
        await registry.invoke(
            "desktop_guarded",
            {"note": "blocked"},
            profile=DeviceProfile.VEHICLE_ESP32,
            capabilities=veh_caps,
            driving_mode=True,
        )
    assert not called
    assert exc_info.value.tool_name == "desktop_guarded"
    assert exc_info.value.profile == DeviceProfile.VEHICLE_ESP32
    assert exc_info.value.driving_mode is True
    assert len(exc_info.value.reasons) >= 3  # profile + screen + driving_mode

    with pytest.raises(ToolNotAllowedError) as parked_exc:
        await registry.invoke(
            "vehicle_trip_report",
            {},
            profile=DeviceProfile.VEHICLE_ESP32,
            capabilities=veh_caps,
            driving_mode=True,
        )
    assert "driving_mode" in str(parked_exc.value)

    # Parked vehicle CAN invoke vehicle_trip_report
    report = await registry.invoke(
        "vehicle_trip_report",
        {"include_highlights": False},
        profile=DeviceProfile.VEHICLE_ESP32,
        capabilities=veh_caps,
        driving_mode=False,
    )
    assert report == {
        "status": "ok",
        "intent": "vehicle_trip_report",
        "include_highlights": False,
    }

    # Authorized PC desktop invocation runs the handler
    res = await registry.invoke(
        "desktop_guarded",
        {"note": "allowed"},
        profile=DeviceProfile.PC_DESKTOP,
        capabilities=_pc_caps(),
        driving_mode=False,
    )
    assert called is True
    assert res == {"ok": True, "args": {"note": "allowed"}}


async def test_invoke_builtin_tools_and_error_cases() -> None:
    fixed_dt = datetime(2026, 12, 15, 7, 30, 0, tzinfo=UTC)
    registry = create_default_mcp_registry(now_fn=lambda: fixed_dt)

    # Universal time tool works across profiles and in driving mode (including None args)
    time_utc = await registry.invoke(
        "pet_time_now",
        None,
        profile=DeviceProfile.VEHICLE_ESP32,
        capabilities=_vehicle_caps(),
        driving_mode=True,
    )
    assert time_utc["date"] == "2026-12-15"
    assert time_utc["time"] == "07:30:00"
    assert time_utc["timezone"] == "UTC"

    # Valid IANA timezone conversion
    time_sh = await registry.invoke(
        "pet_time_now",
        {"timezone": "Asia/Shanghai"},
        profile=DeviceProfile.VEHICLE_ESP32,
        capabilities=_vehicle_caps(),
        driving_mode=True,
    )
    assert time_sh["timezone"] == "Asia/Shanghai"
    assert time_sh["time"] == "15:30:00"

    # Unknown timezone safely falls back to UTC
    time_fallback = await registry.invoke(
        "pet_time_now",
        {"timezone": "Invalid/Nowhere"},
        profile=DeviceProfile.PC_DESKTOP,
        capabilities=_pc_caps(),
    )
    assert time_fallback["timezone"] == "UTC"
    assert time_fallback["date"] == "2026-12-15"

    # Built-in vehicle driving-safe tools succeed in driving_mode=True
    eta = await registry.invoke(
        "vehicle_nav_eta",
        {"destination": "公司"},
        profile=DeviceProfile.VEHICLE_ESP32,
        capabilities=_vehicle_caps(),
        driving_mode=True,
    )
    assert eta["intent"] == "vehicle_nav_eta"
    assert eta["destination"] == "公司"
    assert eta["voice_safe"] is True

    alert = await registry.invoke(
        "vehicle_safety_alert",
        {"summary": "前方路口慢行", "level": "caution"},
        profile=DeviceProfile.VEHICLE_ESP32,
        capabilities=_vehicle_caps(),
        driving_mode=True,
    )
    assert alert["intent"] == "vehicle_safety_alert"
    assert alert["voice_safe"] is True

    # Built-in desk robot tool works on 2-DOF esp32_desk, rejected on 0-DOF pc_desktop
    track = await registry.invoke(
        "desk_track_face",
        {"enabled": True, "mode": "gentle"},
        profile=DeviceProfile.ESP32_DESK,
        capabilities=_esp32_desk_caps(servo_dof=2),
    )
    assert track == {
        "status": "accepted",
        "intent": "desk_track_face",
        "enabled": True,
        "mode": "gentle",
    }
    with pytest.raises(ToolNotAllowedError):
        await registry.invoke(
            "desk_track_face",
            {"enabled": True},
            profile=DeviceProfile.PC_DESKTOP,
            capabilities=_pc_caps(),
        )

    # Built-in PC desktop tools work on PC desktop (desktop_notify needs tag)
    win = await registry.invoke(
        "desktop_active_window",
        {},
        profile=DeviceProfile.PC_DESKTOP,
        capabilities=_pc_caps(),
    )
    assert win["intent"] == "desktop_active_window"

    clip = await registry.invoke(
        "desktop_clipboard_note",
        {"text": "喝口水", "label": "提醒"},
        profile=DeviceProfile.PC_DESKTOP,
        capabilities=_pc_caps(),
    )
    assert clip["text"] == "喝口水"

    with pytest.raises(ToolNotAllowedError):
        await registry.invoke(
            "desktop_notify",
            {"title": "Hi", "message": "Break"},
            profile=DeviceProfile.PC_DESKTOP,
            capabilities=_pc_caps(tools=[]),
        )
    notify = await registry.invoke(
        "desktop_notify",
        {"title": "Hi", "message": "Break"},
        profile=DeviceProfile.PC_DESKTOP,
        capabilities=_pc_caps(tools=["desktop_notify"]),
    )
    assert notify["intent"] == "desktop_notify"

    # Unknown tool -> ToolNotFoundError
    with pytest.raises(ToolNotFoundError) as nf_exc:
        await registry.invoke(
            "nonexistent_tool",
            {},
            profile=DeviceProfile.PC_DESKTOP,
            capabilities=_pc_caps(),
        )
    assert nf_exc.value.tool_name == "nonexistent_tool"


async def test_invoke_handler_missing_and_input_isolation_and_sync_handler_error() -> None:
    registry = MCPToolRegistry(
        [
            MCPToolSpec(
                name="no_handler_tool",
                description="Schema-only tool",
                required_screen=True,
                handler=None,
            ),
            MCPToolSpec(
                name="echo_tool",
                description="Mutates its copy of args",
                handler=_echo_handler,
            ),
            MCPToolSpec(
                name="bad_sync_tool",
                description="Returns non-awaitable",
                handler=lambda args: args,  # type: ignore[arg-type,return-value]
            ),
        ]
    )

    # Authorization check runs before missing-handler check
    with pytest.raises(ToolNotAllowedError):
        await registry.invoke(
            "no_handler_tool",
            {},
            profile=DeviceProfile.VEHICLE_ESP32,
            capabilities=_vehicle_caps(screen=False),
        )

    # Authorized call with handler=None raises MCPToolError
    with pytest.raises(MCPToolError, match="no async handler"):
        await registry.invoke(
            "no_handler_tool",
            {},
            profile=DeviceProfile.PC_DESKTOP,
            capabilities=_pc_caps(screen=True),
        )

    # Caller's arguments dict is not mutated by handler
    caller_args: dict[str, Any] = {"hello": "world"}
    res = await registry.invoke(
        "echo_tool",
        caller_args,
        profile=DeviceProfile.PC_DESKTOP,
        capabilities=_pc_caps(),
    )
    assert caller_args == {"hello": "world"}
    assert res["echo"]["mutated_inside_handler"] is True

    # Non-dict arguments rejected
    with pytest.raises(TypeError, match="dict"):
        await registry.invoke(
            "echo_tool",
            ["not", "a", "dict"],  # type: ignore[arg-type]
            profile=DeviceProfile.PC_DESKTOP,
            capabilities=_pc_caps(),
        )

    # Sync handler returning non-awaitable rejected
    with pytest.raises(TypeError, match="awaitable"):
        await registry.invoke(
            "bad_sync_tool",
            {},
            profile=DeviceProfile.PC_DESKTOP,
            capabilities=_pc_caps(),
        )


# ---------------------------------------------------------------------------
# Brain / Body Decoupling Audit (C1 Constraint)
# ---------------------------------------------------------------------------


def test_builtin_tools_strictly_respect_brain_body_decoupling() -> None:
    """Verify no built-in tool schema leaks UI coordinates, DOM/CSS, or servo angles."""
    forbidden_terms = {
        "px",
        "pixel",
        "coord",
        "x",
        "y",
        "width",
        "height",
        "angle",
        "degree",
        "deg",
        "pwm",
        "pitch",
        "yaw",
        "canvas",
        "css",
        "dom",
    }
    registry = create_default_mcp_registry()
    for tool in registry.list_all():
        schema = registry.to_openai_tool_schema(tool)
        props = schema["function"]["parameters"].get("properties", {})
        for key in props:
            lower_key = key.lower()
            assert lower_key not in forbidden_terms, (
                f"Tool {tool.name!r} leaked body-layer parameter {key!r}"
            )
