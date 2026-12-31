from __future__ import annotations

import asyncio
import json
import logging
import os
import platform
import re
import struct
import time
from pathlib import Path

import cv2
import numpy as np
from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response, StreamingResponse
from PIL import Image
from pydantic import ValidationError

from app import __version__, voice
from app.calib import _io, boardgen, chain, extrinsics, fisheye, handeye, intrinsics
from app.models import (
    Board,
    CalibrationLoadResponse,
    CalibrationResult,
    CalibrationSavePayload,
    ChainRequest,
    DatasetListResponse,
    DetectFileRequest,
    DetectRequest,
    DetectResponse,
    ExtrinsicsRequest,
    FisheyeRequest,
    HandEyeRequest,
    IntrinsicsRequest,
    LinkRequest,
)
from app.sources import autotune as autotune_mod
from app.sources import control_store, roi_store, ros2_context, v4l2_controls
from app.sources import manager as source_manager
from app.sources import opencv as opencv_source
from app.utils import yaml_io

log = logging.getLogger("calib.api")
router = APIRouter()

# Packaged apps run from read-only resources. Development keeps its local dataset.
_DATASET_ROOT = Path(os.environ.get("CALIB_DATASET_ROOT", Path(__file__).resolve().parents[3] / "dataset"))
_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _safe_name(s: object) -> str:
    """Collapse a user-supplied path segment to a traversal-safe basename."""
    cleaned = _SAFE_NAME_RE.sub("_", str(s or "").strip())
    return "" if cleaned in ("", ".", "..") else cleaned


@router.get("/health")
async def health() -> dict:
    return {"ok": True, "version": __version__, "platform": platform.platform()}


@router.get("/voice/info")
async def voice_info() -> dict:
    return voice.info()


@router.post("/voice/stop")
async def voice_stop() -> dict:
    voice.stop_mobile_server()
    return {"ok": True}


@router.get("/voice/events")
async def voice_events() -> StreamingResponse:
    return voice.events_response()


@router.get("/voice/qrcode.svg")
async def voice_qrcode() -> Response:
    return voice.qrcode_svg_response()


@router.get("/sources")
def list_sources() -> dict:
    cameras = source_manager.list_devices()
    return {
        "cameras": cameras,
        "steamvr": {"hmd": None, "bases": [], "trackers": []},
    }


@router.get("/stream/devices")
def stream_devices() -> dict:
    return {"cameras": source_manager.list_devices()}


@router.get("/stream/ros2_topics")
def stream_ros2_topics() -> dict:
    """Live discovery of sensor_msgs/CompressedImage topics on the ROS2 graph.
    503 when rclpy isn't importable so the renderer can show a clear hint."""
    try:
        topics = ros2_context.list_compressed_image_topics()
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e)) from e
    return {"topics": topics}


@router.get("/stream/info")
def stream_info(device: str) -> dict:
    """Per-source live info. ros2:<topic> sources can fail to start when their
    deps aren't installed — surface that as a 503 with the actionable message
    rather than an opaque 500 from the source's RuntimeError."""
    try:
        src = source_manager.get(device)
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e)) from e
    try:
        src.wait_frame(timeout=2.0)
        return src.info()
    finally:
        source_manager.release(device)


@router.get("/stream/resolutions")
def stream_resolutions(device: str) -> dict:
    """Driver-advertised modes for a USB camera, surfaced as a list the renderer
    can hand to a <datalist>. ros2 sources have no static mode list (the publisher
    decides), so we return [] rather than 400 — keeps the call site uniform."""
    if device.startswith(source_manager.ROS2_PREFIX):
        return {"resolutions": []}
    sizes = opencv_source.list_resolutions(device)
    return {"resolutions": [list(wh) for wh in sizes]}


@router.post("/stream/resolution")
def stream_set_resolution(body: dict) -> dict:
    """Bounce a USB camera at a new width×height. ros2:<topic> sources have no
    knob — the publisher dictates the size — so we 400 those rather than silently
    no-op. Bumping refs around the call keeps the underlying source alive past the
    restart so in-flight MJPEG consumers see the new frames flow back without
    needing to reconnect."""
    device = body.get("device")
    width = body.get("width")
    height = body.get("height")
    if not device or not isinstance(width, int) or not isinstance(height, int):
        raise HTTPException(status_code=400, detail="need device + integer width/height")
    if device.startswith(source_manager.ROS2_PREFIX):
        raise HTTPException(status_code=400, detail="ros2 sources cannot be resized client-side")
    try:
        src = source_manager.get(device)
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e)) from e
    try:
        try:
            src.set_resolution(width, height)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        src.wait_frame(timeout=2.0)
        return src.info()
    finally:
        source_manager.release(device)


def _control_key(device: str) -> tuple[str, str]:
    """Storage identity for a camera: USB serial when readable, device path
    otherwise. Shared by every /camera/* route so a preset saved through one
    endpoint is found by the others."""
    serial = v4l2_controls.device_serial(device)
    return control_store.device_key(device, serial)


@router.get("/camera/controls")
def camera_controls(device: str) -> dict:
    """Enumerate the camera's V4L2 controls, plus its stored presets.

    Returns supported=False with a reason (rather than an error) for sources that
    cannot carry V4L2 controls — ROS2 topics are owned by their driver node — so
    the UI can say why instead of rendering an inert panel."""
    if not device:
        raise HTTPException(status_code=400, detail="need device")
    result = v4l2_controls.list_controls(device)
    key, keyed_by = _control_key(device)
    result["key"] = key
    result["keyed_by"] = keyed_by
    result["presets"] = control_store.list_presets(key)
    result["hw_crop"] = v4l2_controls.supports_hw_crop(device)
    return result


@router.post("/camera/control")
def camera_set_control(body: dict) -> dict:
    """Set one control and return the REFRESHED full list.

    Returning the whole list is deliberate: changing one control can lock or
    unlock another (exposure_time_absolute follows auto_exposure), and only the
    driver knows the new state. Re-enumerating costs one v4l2-ctl call and keeps
    the UI from having to guess."""
    device = body.get("device")
    name = body.get("name")
    value = body.get("value")
    if not device or not name or value is None:
        raise HTTPException(status_code=400, detail="need device/name/value")
    try:
        value = int(value)
    except (TypeError, ValueError) as e:
        raise HTTPException(status_code=400, detail="value must be an integer") from e
    r = v4l2_controls.set_control(device, name, value)
    key, keyed_by = _control_key(device)
    if r["ok"]:
        # Persist the edit into the active preset (creating an implicit one when
        # the user has not named any). Without this, a slider change would be
        # silently reverted the next time the stream restarts — a resolution
        # switch or tab change would quietly undo the operator's work, which is
        # exactly the failure mode this feature exists to remove.
        control_store.remember_value(key, keyed_by, name, value)
    result = v4l2_controls.list_controls(device)
    result["set"] = r
    result["key"] = key
    result["keyed_by"] = keyed_by
    result["presets"] = control_store.list_presets(key)
    return result


@router.get("/camera/presets")
async def camera_presets(device: str) -> dict:
    if not device:
        raise HTTPException(status_code=400, detail="need device")
    key, keyed_by = _control_key(device)
    return {"key": key, "keyed_by": keyed_by, **control_store.list_presets(key)}


@router.post("/camera/presets")
async def camera_presets_mutate(body: dict) -> dict:
    """save | delete | activate | reset.

    `reset` writes every control back to the value the driver reports as its
    default and clears the active preset, which also restores the legacy
    force-auto-exposure behaviour on the next stream open."""
    device = body.get("device")
    action = body.get("action")
    if not device or action not in ("save", "delete", "activate", "reset"):
        raise HTTPException(status_code=400, detail="need device + action save|delete|activate|reset")
    key, keyed_by = _control_key(device)

    if action == "save":
        name = body.get("name")
        values = body.get("values")
        if not name or not isinstance(values, dict):
            raise HTTPException(status_code=400, detail="save needs name + values")
        try:
            info = control_store.save_preset(key, keyed_by, name, values)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        v4l2_controls.apply_controls(device, {k: int(v) for k, v in values.items()})
    elif action == "delete":
        name = body.get("name")
        if not name:
            raise HTTPException(status_code=400, detail="delete needs name")
        info = control_store.delete_preset(key, name)
    elif action == "activate":
        name = body.get("name")
        try:
            info = control_store.set_active(key, keyed_by, name)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no such preset: {name}") from e
        values = info["presets"].get(name) if name else None
        if values:
            v4l2_controls.apply_controls(device, {k: int(v) for k, v in values.items()})
    else:  # reset
        listing = v4l2_controls.list_controls(device)
        defaults = {
            c["id"]: c["default"]
            for c in listing.get("controls", [])
            if c.get("default") is not None
        }
        if defaults:
            v4l2_controls.apply_controls(device, defaults)
        info = control_store.set_active(key, keyed_by, None)

    return {"key": key, "keyed_by": keyed_by, **info}


@router.post("/camera/autotune")
def camera_autotune(body: dict) -> dict:
    """Drive exposure and gain to a measured target, closed loop.

    Closed loop rather than a formula because V4L2 does not define what a gain
    unit means — on the test rig gain=0 is unity (p95=39, not black) and the
    ISP's gamma makes the exposure exponent drift from 0.81 to 0.44 across the
    range. Measuring the camera's own response sidesteps all of that.

    Runs in a worker thread: each iteration sleeps to let the sensor settle, and
    blocking the event loop for that would stall every other request including
    the video stream the loop is measuring."""
    device = body.get("device")
    if not device:
        raise HTTPException(status_code=400, detail="need device")
    if not v4l2_controls.is_v4l2_device(device):
        raise HTTPException(status_code=400, detail="autotune needs a v4l2 device")

    listing = v4l2_controls.list_controls(device)
    if not listing.get("supported"):
        raise HTTPException(status_code=400, detail=listing.get("reason") or "no controls")
    by = {c["id"]: c for c in listing["controls"]}
    exp = by.get("exposure_time_absolute") or by.get("exposure_absolute")
    if not exp:
        raise HTTPException(status_code=400, detail="camera exposes no exposure control")
    gain = by.get("gain")

    # Manual exposure is a precondition, not a suggestion: with the driver's own
    # AE running, every write we make is immediately overridden and the loop
    # would be measuring the driver's decisions rather than its own.
    ae = by.get("auto_exposure") or by.get("exposure_auto")
    if ae is not None and ae.get("value") != 1:
        v4l2_controls.set_control(device, ae["id"], 1, listing["controls"])
        listing = v4l2_controls.list_controls(device)
        by = {c["id"]: c for c in listing["controls"]}
        exp = by.get("exposure_time_absolute") or by.get("exposure_absolute")
        gain = by.get("gain")
        if not exp or exp.get("inactive"):
            raise HTTPException(status_code=409,
                                detail="exposure stayed locked after switching to manual")

    t = autotune_mod.Targets()
    for key in ("p95", "p95_tol", "clip_high_max", "clip_low_max", "exposure_max_ms",
                "fps_target", "allow_exceed_blur", "max_iterations"):
        if key in body and body[key] is not None:
            setattr(t, key, type(getattr(t, key))(body[key]))

    limits = autotune_mod.Limits(
        exp_min=int(exp["min"]), exp_max=int(exp["max"]), exp_step=int(exp.get("step") or 1),
        gain_min=int(gain["min"]) if gain else 0,
        gain_max=int(gain["max"]) if gain else 0,
        gain_step=int(gain.get("step") or 1) if gain else 1,
        has_gain=gain is not None and not gain.get("inactive"),
    )
    names = {"exposure": exp["id"], "gain": gain["id"] if gain else None}

    def apply_control(which, value):
        name = names.get(which)
        if name:
            v4l2_controls.set_control(device, name, int(value))

    src = source_manager.get(device)
    try:
        if not src.wait_frame(timeout=3.0):
            raise HTTPException(status_code=503, detail="camera produced no frame")
        start = autotune_mod.State(
            exposure=int(exp.get("value") or exp["min"]),
            gain=int(gain.get("value") or gain["min"]) if gain else 0,
        )
        result = autotune_mod.run_autotune(
            src, apply_control, limits, t,
            float(body.get("settle_s") or 0.28), start,
        )
    finally:
        source_manager.release(device)

    # Persist whatever the loop settled on, so it survives the stream restarts
    # that a resolution change or a tab switch causes.
    key, keyed_by = _control_key(device)
    control_store.remember_value(key, keyed_by, names["exposure"], result["state"]["exposure"])
    if names["gain"]:
        control_store.remember_value(key, keyed_by, names["gain"], result["state"]["gain"])

    result["controls"] = v4l2_controls.list_controls(device).get("controls", [])
    result["presets"] = control_store.list_presets(key)
    return result


@router.get("/camera/roi")
def camera_get_roi(device: str) -> dict:
    """Current ROI, the source's frame size, and whether the driver could do the
    crop in hardware.

    The size is what a caller needs to reason about the crop, and it must be the
    size CONSUMERS see (post-clip), because that is the coordinate system the
    principal point from a calibration is expressed in."""
    if not device:
        raise HTTPException(status_code=400, detail="need device")
    key, keyed_by = _control_key(device)
    stored = roi_store.get_roi(key)
    size = None
    live = None
    src = None
    try:
        src = source_manager.get(device)
        info = src.info()
        if info.get("open"):
            size = [info.get("width"), info.get("height")]
        live = src.get_roi() if hasattr(src, "get_roi") else None
    except Exception:
        # Not streaming yet is normal — the stored ROI is still meaningful.
        pass
    finally:
        if src is not None:
            source_manager.release(device)
    # Ask the source whether it is applying the crop rather than re-deriving it:
    # the size reported to consumers is the size AFTER cropping, so comparing
    # that against for_size would flag every working crop as stale.
    stale = bool(stored and live and live.get("applied") is False)
    # The uncropped frame size — the coordinate system an ROI is expressed in.
    source_size = (live or {}).get("source_size") or size
    return {
        "key": key, "keyed_by": keyed_by,
        "roi": stored, "live_roi": live, "size": size,
        "source_size": source_size, "stale": stale,
        "hw_crop": v4l2_controls.supports_hw_crop(device),
    }


@router.post("/camera/roi")
def camera_set_roi(body: dict) -> dict:
    """Set or clear the ROI. `{clear: true}` removes it.

    Applied to the running source immediately (no restart — cropping happens
    after each grab) and persisted, so it survives the resolution changes and tab
    switches that tear the stream down."""
    device = body.get("device")
    if not device:
        raise HTTPException(status_code=400, detail="need device")
    key, keyed_by = _control_key(device)
    clear = bool(body.get("clear"))
    roi = None
    if not clear:
        try:
            roi = {k: int(body[k]) for k in ("left", "top", "width", "height")}
        except (KeyError, TypeError, ValueError) as e:
            raise HTTPException(status_code=400, detail="need left/top/width/height") from e
        if roi["width"] <= 0 or roi["height"] <= 0:
            raise HTTPException(status_code=400, detail="width/height must be positive")
        if roi["left"] < 0 or roi["top"] < 0:
            raise HTTPException(status_code=400, detail="left/top must not be negative")
        # The frame size the caller measured against. Without it a crop cannot be
        # told apart from one left over from another resolution, and applying the
        # stale one silently crops the wrong region.
        fs = body.get("for_size")
        if isinstance(fs, (list, tuple)) and len(fs) == 2:
            roi["for_size"] = [int(fs[0]), int(fs[1])]
    stored = roi_store.set_roi(key, keyed_by, roi)
    src = None
    try:
        src = source_manager.get(device)
        if hasattr(src, "set_roi"):
            if roi:
                src.set_roi(roi["left"], roi["top"], roi["width"], roi["height"],
                            roi.get("for_size"))
            else:
                src.set_roi(0, 0, 0, 0)
    except Exception as e:
        # Persisted but not live: say so rather than reporting plain success,
        # because the preview will not match what was just saved.
        return {"key": key, "roi": stored, "applied": False, "error": str(e)}
    finally:
        if src is not None:
            source_manager.release(device)
    return {"key": key, "roi": stored, "applied": True, "error": None}


@router.post("/stream/clip")
def stream_set_clip(body: dict) -> dict:
    """Update the post-grab clip target for a USB source. width/height of 0 (or
    omitted) disables clipping. ros2 sources don't run through the same clip path
    so we 400 those — there's no useful action to take."""
    device = body.get("device")
    width = body.get("width") or 0
    height = body.get("height") or 0
    if not device:
        raise HTTPException(status_code=400, detail="need device")
    if not isinstance(width, int) or not isinstance(height, int):
        raise HTTPException(status_code=400, detail="width/height must be integers")
    if device.startswith(source_manager.ROS2_PREFIX):
        raise HTTPException(status_code=400, detail="ros2 sources have no clip stage")
    try:
        src = source_manager.get(device)
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e)) from e
    try:
        src.set_clip(width, height)
        if not src.wait_frame(timeout=2.0):
            raise HTTPException(status_code=503, detail="no frame after changing clip size")
        return src.info()
    finally:
        source_manager.release(device)


@router.get("/stream/mjpeg")
def stream_mjpeg(device: str, fps: int = 30, quality: int = 70):
    src = source_manager.get(device)
    if not src.wait_frame(timeout=3.0):
        source_manager.release(device)
        raise HTTPException(status_code=503, detail="camera did not produce a frame")
    boundary = b"--frame"
    min_interval = 1.0 / max(1, fps)  # upper cap on send rate, not a floor.

    async def gen():
        last_seq = -1
        last_sent = 0.0
        try:
            while True:
                # Wait for a *new* frame so we never resend stale content.
                while src._latest_seq == last_seq:
                    await asyncio.sleep(0.003)
                # Rate cap (do not over-serve past target fps).
                now = time.time()
                if last_sent and now - last_sent < min_interval:
                    await asyncio.sleep(min_interval - (now - last_sent))
                frame = src.read()
                if frame is None:
                    await asyncio.sleep(0.003)
                    continue
                last_seq = src._latest_seq
                ok, buf = await asyncio.to_thread(
                    cv2.imencode, ".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, int(quality)]
                )
                if not ok:
                    continue
                yield (
                    boundary + b"\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    b"Content-Length: " + str(buf.size).encode() + b"\r\n\r\n"
                    + buf.tobytes() + b"\r\n"
                )
                last_sent = time.time()
        except asyncio.CancelledError:
            pass
        finally:
            source_manager.release(device)

    return StreamingResponse(
        gen(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={"Cache-Control": "no-cache, no-store, private", "Pragma": "no-cache"},
    )


@router.get("/stream/mjpeg_rect")
def stream_mjpeg_rect(
    device: str,
    fx: float, fy: float, cx: float, cy: float,
    k1: float = 0.0, k2: float = 0.0, k3: float = 0.0, k4: float = 0.0,
    k5: float = 0.0, k6: float = 0.0,
    p1: float = 0.0, p2: float = 0.0,
    model: str = "fisheye",
    balance: float = 0.5, fov_scale: float = 1.0,
    alpha: float = 0.5,
    method: str = "remap",
    fps: int = 30, quality: int = 70,
):
    """Live-rectified MJPEG. `model='fisheye'` uses cv2.fisheye.* with k1..k4 +
    balance/fov_scale; `model='pinhole'` uses cv2.* (non-fisheye) with the full
    Brown-Conrady [k1, k2, p1, p2, k3, k4, k5, k6] vector + alpha. Maps are built
    once from the first frame's image_size; flip a query param to rebuild."""
    method = method.lower()
    model = model.lower()
    if method not in ("remap", "undistort"):
        raise HTTPException(status_code=400, detail=f"unknown method: {method}")
    if model not in ("fisheye", "pinhole"):
        raise HTTPException(status_code=400, detail=f"unknown model: {model}")
    src = source_manager.get(device)
    if not src.wait_frame(timeout=3.0):
        source_manager.release(device)
        raise HTTPException(status_code=503, detail="camera did not produce a frame")

    probe = src.read()
    if probe is None:
        source_manager.release(device)
        raise HTTPException(status_code=503, detail="no frame yet")
    h, w = probe.shape[:2]
    K = np.array([[fx, 0.0, cx], [0.0, fy, cy], [0.0, 0.0, 1.0]], dtype=np.float64)
    if model == "fisheye":
        D = np.array([k1, k2, k3, k4], dtype=np.float64).reshape(-1, 1)
        new_K = _new_K("fisheye", K, D, w, h, balance=balance, fov_scale=fov_scale)
    else:
        D = np.array([k1, k2, p1, p2, k3, k4, k5, k6], dtype=np.float64).reshape(-1, 1)
        new_K = _new_K("pinhole", K, D, w, h, alpha=alpha)

    try:
        if method == "remap":
            if model == "fisheye":
                map1, map2 = cv2.fisheye.initUndistortRectifyMap(
                    K, D, np.eye(3), new_K, (w, h), cv2.CV_16SC2,
                )
            else:
                map1, map2 = cv2.initUndistortRectifyMap(
                    K, D, np.eye(3), new_K, (w, h), cv2.CV_16SC2,
                )
    except cv2.error as e:
        source_manager.release(device)
        raise HTTPException(status_code=400, detail=f"rectify init failed: {e}") from e

    boundary = b"--frame"
    min_interval = 1.0 / max(1, fps)

    async def gen():
        last_seq = -1
        last_sent = 0.0
        try:
            while True:
                while src._latest_seq == last_seq:
                    await asyncio.sleep(0.003)
                now = time.time()
                if last_sent and now - last_sent < min_interval:
                    await asyncio.sleep(min_interval - (now - last_sent))
                frame = src.read()
                if frame is None:
                    await asyncio.sleep(0.003)
                    continue
                last_seq = src._latest_seq
                if method == "remap":
                    rect = cv2.remap(frame, map1, map2,
                                     interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
                elif model == "fisheye":
                    rect = cv2.fisheye.undistortImage(frame, K, D, Knew=new_K, new_size=(w, h))
                else:
                    rect = cv2.undistort(frame, K, D, None, new_K)
                ok, buf = await asyncio.to_thread(
                    cv2.imencode, ".jpg", rect, [cv2.IMWRITE_JPEG_QUALITY, int(quality)]
                )
                if not ok:
                    continue
                yield (
                    boundary + b"\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    b"Content-Length: " + str(buf.size).encode() + b"\r\n\r\n"
                    + buf.tobytes() + b"\r\n"
                )
                last_sent = time.time()
        except asyncio.CancelledError:
            pass
        finally:
            source_manager.release(device)

    return StreamingResponse(
        gen(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={"Cache-Control": "no-cache, no-store, private", "Pragma": "no-cache"},
    )


@router.post("/stream/snap")
def stream_snap(body: dict) -> dict:
    device = body.get("device")
    out_dir = body.get("dir")
    if not device or not out_dir:
        raise HTTPException(status_code=400, detail="need device + dir")
    src = source_manager.get(device)
    try:
        if not src.wait_frame(timeout=3.0):
            raise HTTPException(status_code=503, detail="no frame yet")
        frame = src.read()
        if frame is None:
            raise HTTPException(status_code=503, detail="no frame yet")
        os.makedirs(out_dir, exist_ok=True)
        ts = time.strftime("%Y%m%d_%H%M%S")
        ms = int((time.time() % 1) * 1000)
        path = os.path.join(out_dir, f"snap_{ts}_{ms:03d}.jpg")
        try:
            _io.save_jpeg(path, frame)
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"write failed: {path}") from exc
        h, w = frame.shape[:2]
        return {"ok": True, "path": path, "image_size": [w, h]}
    finally:
        source_manager.release(device)


@router.post("/stream/snap_pair")
def stream_snap_pair(body: dict) -> dict:
    """Snap both cameras with a shared filename. Required for stereo: the solver pairs by basename."""
    device0 = body.get("device0")
    device1 = body.get("device1")
    dir0 = body.get("dir0")
    dir1 = body.get("dir1")
    if not (device0 and device1 and dir0 and dir1):
        raise HTTPException(status_code=400, detail="need device0/device1 + dir0/dir1")
    src0 = source_manager.get(device0)
    src1 = None
    try:
        src1 = source_manager.get(device1)
        if not (src0.wait_frame(timeout=3.0) and src1.wait_frame(timeout=3.0)):
            raise HTTPException(status_code=503, detail="one of the cameras produced no frame")
        f0 = src0.read()
        f1 = src1.read()
        if f0 is None or f1 is None:
            raise HTTPException(status_code=503, detail="no frame yet")
        os.makedirs(dir0, exist_ok=True)
        os.makedirs(dir1, exist_ok=True)
        ts = time.strftime("%Y%m%d_%H%M%S")
        ms = int((time.time() % 1) * 1000)
        name = f"pair_{ts}_{ms:03d}.jpg"
        p0 = os.path.join(dir0, name)
        p1 = os.path.join(dir1, name)
        try:
            _io.save_jpeg(p0, f0)
            _io.save_jpeg(p1, f1)
        except OSError as exc:
            raise HTTPException(status_code=500, detail="write failed") from exc
        return {"ok": True, "path0": p0, "path1": p1,
                "image_size0": [f0.shape[1], f0.shape[0]],
                "image_size1": [f1.shape[1], f1.shape[0]]}
    finally:
        source_manager.release(device0)
        if src1 is not None:
            source_manager.release(device1)


@router.get("/dataset/list", response_model=DatasetListResponse)
def dataset_list(path: str) -> DatasetListResponse:
    files = _io.list_dataset(path)
    return DatasetListResponse(path=path, count=len(files), files=files)


@router.get("/dataset/frame")
async def dataset_frame(path: str):
    """Serve a single image by absolute path. Called by the renderer to show frame previews."""
    if not path or not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="not found")
    return FileResponse(path)


def _new_K(model: str, K: np.ndarray, D: np.ndarray, w: int, h: int, **kwargs) -> np.ndarray:
    """Pick the new camera matrix for rectification, dispatching by model.

    Each branch falls back to scaling K's own focal and recentring if the
    OpenCV estimator returns a degenerate matrix (fx<1 or fy<1) — keeps the
    rectified preview sensible even when the distortion vector is bad."""
    if model == "fisheye":
        balance = float(kwargs.get("balance", 0.5))
        fov_scale = float(kwargs.get("fov_scale", 1.0))
        try:
            nK = cv2.fisheye.estimateNewCameraMatrixForUndistortRectify(
                K, D, (w, h), np.eye(3), balance=balance, fov_scale=fov_scale,
            )
        except cv2.error:
            nK = None
        if nK is None or nK[0, 0] < 1.0 or nK[1, 1] < 1.0:
            nK = K.copy()
            nK[0, 0] *= fov_scale
            nK[1, 1] *= fov_scale
            nK[0, 2] = w / 2.0
            nK[1, 2] = h / 2.0
        return nK
    if model == "pinhole":
        alpha_raw = float(kwargs.get("alpha", 0.5))
        alpha = max(0.0, min(1.0, alpha_raw))
        try:
            nK, _roi = cv2.getOptimalNewCameraMatrix(K, D, (w, h), alpha)
        except cv2.error:
            nK = None
        if nK is None or nK[0, 0] < 1.0 or nK[1, 1] < 1.0:
            nK = K.copy()
            nK[0, 2] = w / 2.0
            nK[1, 2] = h / 2.0
        return np.asarray(nK, dtype=np.float64)
    raise ValueError(f"unknown model: {model!r}")


@router.post("/dataset/delete")
async def dataset_delete(body: dict):
    """Soft-delete: move the file into <dataset_dir>/.trash/ so the renderer can undo
    the action by hitting /dataset/restore. Restricted to image extensions so a stray
    POST with `path: '/etc/passwd'` can't move arbitrary files."""
    path = body.get("path")
    if not path or not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="not found")
    ext = os.path.splitext(path)[1].lower()
    if ext not in _io.IMAGE_EXTS:
        raise HTTPException(status_code=400, detail=f"refusing to delete non-image: {ext}")
    parent = os.path.dirname(path)
    trash_dir = os.path.join(parent, ".trash")
    base = os.path.basename(path)
    try:
        os.makedirs(trash_dir, exist_ok=True)
        dest = os.path.join(trash_dir, base)
        if os.path.exists(dest):
            stem, suf = os.path.splitext(base)
            dest = os.path.join(trash_dir, f"{stem}_{int(time.time() * 1000)}{suf}")
        os.rename(path, dest)
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"delete failed: {e}") from e
    return {"ok": True, "path": path, "trash_path": dest}


@router.post("/dataset/clear")
async def dataset_clear(body: dict):
    """Soft-delete every image directly inside <path> into <path>/.trash/, leaving
    the folder itself in place. Returns the moved files so the renderer can offer a
    single undo. Non-image files, sub-directories, and the .trash dir are untouched."""
    path = body.get("path")
    if not path or not os.path.isdir(path):
        raise HTTPException(status_code=404, detail="folder not found")
    trash_dir = os.path.join(path, ".trash")
    moved: list[dict] = []
    try:
        os.makedirs(trash_dir, exist_ok=True)
        for name in sorted(os.listdir(path)):
            src = os.path.join(path, name)
            if not os.path.isfile(src):
                continue
            if os.path.splitext(name)[1].lower() not in _io.IMAGE_EXTS:
                continue
            dest = os.path.join(trash_dir, name)
            if os.path.exists(dest):
                stem, suf = os.path.splitext(name)
                dest = os.path.join(trash_dir, f"{stem}_{int(time.time() * 1000)}{suf}")
            os.rename(src, dest)
            moved.append({"path": src, "trash_path": dest})
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"clear failed: {e}") from e
    return {"ok": True, "moved": moved, "count": len(moved)}


@router.post("/dataset/restore")
async def dataset_restore(body: dict):
    """Move a file out of the trash back to its original dataset path. Used by the
    renderer's undo flow. Both paths are validated to image extensions."""
    trash_path = body.get("trash_path")
    original = body.get("original_path")
    if not trash_path or not os.path.isfile(trash_path):
        raise HTTPException(status_code=404, detail="trash file not found")
    if not original:
        raise HTTPException(status_code=400, detail="need original_path")
    for p in (trash_path, original):
        if os.path.splitext(p)[1].lower() not in _io.IMAGE_EXTS:
            raise HTTPException(status_code=400, detail=f"non-image path: {p}")
    if os.path.exists(original):
        raise HTTPException(status_code=409, detail=f"original path already exists: {original}")
    try:
        os.makedirs(os.path.dirname(original), exist_ok=True)
        os.rename(trash_path, original)
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"restore failed: {e}") from e
    return {"ok": True, "path": original}


@router.post("/dataset/rectified")
def dataset_rectified(body: dict):
    """Rectify the image at `path` with {K, D, model, ...params, method}.

    `model` selects the rectification family:
      - "fisheye" (default): cv2.fisheye.* with k1..k4 + balance/fov_scale.
      - "pinhole":           cv2.* (non-fisheye) with full Brown-Conrady D + alpha.
    `method` selects the implementation:
      - "remap"     (default): initUndistortRectifyMap + cv2.remap.
      - "undistort":           cv2.fisheye.undistortImage / cv2.undistort.
    Returns JPEG bytes.
    """
    path = body.get("path")
    if not path or not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="not found")
    try:
        K = np.array(body["K"], dtype=np.float64)
        D = np.array(body["D"], dtype=np.float64).reshape(-1, 1)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"bad K/D: {e}") from e
    model = (body.get("model") or "fisheye").lower()
    if model not in ("fisheye", "pinhole"):
        raise HTTPException(status_code=400, detail=f"unknown model: {model}")
    method = (body.get("method") or "remap").lower()
    if method not in ("remap", "undistort"):
        raise HTTPException(status_code=400, detail=f"unknown method: {method}")

    try:
        img = _io.load_image(path)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=415, detail="cannot decode image") from exc
    h, w = img.shape[:2]
    if model == "fisheye":
        balance = float(body.get("balance", 0.5))
        fov_scale = float(body.get("fov_scale", 1.0))
        new_K = _new_K("fisheye", K, D, w, h, balance=balance, fov_scale=fov_scale)
    else:
        alpha = float(body.get("alpha", 0.5))
        new_K = _new_K("pinhole", K, D, w, h, alpha=alpha)
    try:
        if method == "undistort":
            if model == "fisheye":
                rect = cv2.fisheye.undistortImage(img, K, D, Knew=new_K, new_size=(w, h))
            else:
                rect = cv2.undistort(img, K, D, None, new_K)
        else:
            if model == "fisheye":
                map1, map2 = cv2.fisheye.initUndistortRectifyMap(
                    K, D, np.eye(3), new_K, (w, h), cv2.CV_16SC2,
                )
            else:
                map1, map2 = cv2.initUndistortRectifyMap(
                    K, D, np.eye(3), new_K, (w, h), cv2.CV_16SC2,
                )
            rect = cv2.remap(img, map1, map2, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
    except cv2.error as e:
        raise HTTPException(status_code=500, detail=f"rectify failed: {e}") from e

    ok, buf = cv2.imencode(".jpg", rect, [cv2.IMWRITE_JPEG_QUALITY, 85])
    if not ok:
        raise HTTPException(status_code=500, detail="encode failed")
    return Response(content=buf.tobytes(), media_type="image/jpeg",
                    headers={"Cache-Control": "no-cache, no-store"})


def _board_from_query(board_type: str, cols: int, rows: int, square: float,
                      marker: float | None, dictionary: str) -> Board:
    try:
        return Board(type=board_type, cols=cols, rows=rows, square=square,
                     marker=marker, dictionary=dictionary)
    except ValidationError as e:
        raise HTTPException(status_code=400, detail=f"invalid board: {e}") from e


def _render_requested(board: Board, mode: str, dpi: int, paper: str,
                      margin_mm: float) -> np.ndarray:
    try:
        if mode == "board":
            return boardgen.render_board(board, dpi)
        if mode == "page":
            return boardgen.compose_page(board, dpi, paper, margin_mm)
    except (ValueError, KeyError) as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    raise HTTPException(status_code=400, detail=f"unknown mode: {mode}")


@router.get("/board/preview.png")
def board_preview(
    board_type: str = "charuco",
    cols: int = 11,
    rows: int = 8,
    square: float = 0.045,
    marker: float | None = 0.034,
    dictionary: str = "DICT_5X5_100",
    mode: str = "page",
    dpi: int = 300,
    paper: str = "A4",
    margin_mm: float = 10.0,
    max_px: int = 1600,
) -> Response:
    """Preview raster for the generator dialog.

    `max_px` only downsamples the finished render — the layout is computed in
    millimetres at the real `dpi` first, so what the dialog shows is the page
    that will be exported, not a separately-laid-out approximation of it.
    """
    board = _board_from_query(board_type, cols, rows, square, marker, dictionary)
    image = _render_requested(board, mode, dpi, paper, margin_mm)
    if max_px > 0 and max(image.shape[:2]) > max_px:
        scale = max_px / max(image.shape[:2])
        image = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".png", image)
    if not ok:
        raise HTTPException(status_code=500, detail="encode failed")
    return Response(content=buf.tobytes(), media_type="image/png",
                    headers={"Cache-Control": "no-cache, no-store"})


@router.post("/board/export")
def board_export(body: dict) -> dict:
    """Writes the board to `path` as PNG or PDF, at full `dpi` — never downsampled.

    PDF goes through Pillow because the page has to carry its size in points; a
    PNG's DPI tag is advisory and print dialogs routinely scale it away.
    """
    path = str(body.get("path") or "").strip()
    if not path:
        raise HTTPException(status_code=400, detail="path is required")
    fmt = str(body.get("format", "png")).lower()
    if fmt not in ("png", "pdf"):
        raise HTTPException(status_code=400, detail=f"unknown format: {fmt}")

    board = _board_from_query(
        str(body.get("board_type", "charuco")), int(body.get("cols", 11)),
        int(body.get("rows", 8)), float(body.get("square", 0.045)),
        body.get("marker"), str(body.get("dictionary", "DICT_5X5_100")),
    )
    dpi = int(body.get("dpi", 300))
    image = _render_requested(board, str(body.get("mode", "page")), dpi,
                              str(body.get("paper", "A4")),
                              float(body.get("margin_mm", 10.0)))

    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    if fmt == "png":
        ok, buf = cv2.imencode(".png", image)
        if not ok:
            raise HTTPException(status_code=500, detail="encode failed")
        with open(path, "wb") as f:
            f.write(buf.tobytes())
    else:
        Image.fromarray(image).save(path, format="PDF", resolution=float(dpi))
    return {"ok": True, "path": path,
            "square_m": boardgen.actual_square_m(board.square, dpi)}


@router.post("/detect", response_model=DetectResponse)
def detect(req: DetectRequest) -> DetectResponse:
    return intrinsics.detect_board(req.image_b64, req.board)


@router.post("/detect/file", response_model=DetectResponse)
def detect_file(req: DetectFileRequest) -> DetectResponse:
    if not os.path.isfile(req.path):
        raise HTTPException(status_code=404, detail="not found")
    try:
        return intrinsics.detect_board_file(req.path, req.board)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=415, detail="cannot decode image") from exc


@router.post("/calibrate/intrinsics", response_model=CalibrationResult)
def calibrate_intrinsics(req: IntrinsicsRequest) -> CalibrationResult:
    return intrinsics.calibrate(req)


@router.post("/calibrate/fisheye", response_model=CalibrationResult)
def calibrate_fisheye(req: FisheyeRequest) -> CalibrationResult:
    return fisheye.calibrate(req)


@router.post("/calibrate/extrinsics", response_model=CalibrationResult)
def calibrate_extrinsics(req: ExtrinsicsRequest) -> CalibrationResult:
    return extrinsics.calibrate(req)


@router.post("/calibrate/handeye", response_model=CalibrationResult)
def calibrate_handeye(req: HandEyeRequest) -> CalibrationResult:
    return handeye.calibrate(req)


@router.post("/calibrate/chain", response_model=CalibrationResult)
def calibrate_chain(req: ChainRequest) -> CalibrationResult:
    return chain.calibrate(req)


@router.post("/calibrate/link", response_model=CalibrationResult)
def calibrate_link(req: LinkRequest) -> CalibrationResult:
    """Inline rigid-link solver. Same math as /calibrate/chain, poses passed as dicts."""
    return chain.calibrate_link(req)


@router.post("/calibration/save")
async def calibration_save(payload: CalibrationSavePayload) -> dict:
    path = yaml_io.save_calibration(payload)
    return {"ok": True, "path": str(path)}


@router.post("/calibration/export_camera_intrix")
async def calibration_export_camera_intrix(body: dict) -> dict:
    """Merge a fisheye solve into the robot's shared camera_intrix.yaml, keyed by
    camera mount (head/left/right/back). Backs up the existing file first."""
    slot = body.get("slot")
    K = body.get("K")
    D = body.get("D") or []
    image_size = body.get("image_size")
    path = body.get("path")
    if not slot:
        raise HTTPException(status_code=400, detail="missing camera slot")
    try:
        res = yaml_io.export_camera_intrinsics(slot, K, D, image_size=image_size, path=path)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return {"ok": True, **res}


@router.post("/calibration/load", response_model=CalibrationLoadResponse)
async def calibration_load(body: dict) -> CalibrationLoadResponse:
    path = body.get("path")
    if not path or not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="yaml not found")
    try:
        return yaml_io.load_calibration(path, slot=body.get("slot"))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.post("/recording/save")
async def recording_save(body: dict) -> dict:
    """Write a canonical pose-list JSON to disk.

    Two addressing modes:
      - explicit `path`: write exactly there (file-dialog callers).
      - `session` + `name`: auto-place at <dataset root>/<session>/<name>.json
        — used by the Link tab's one-click capture, so no save dialog is
        needed. With `unique` set, a pre-existing session folder is suffixed
        (`_2`, `_3`, …) so a capture never overwrites an earlier one; the
        resolved session is returned so the paired slot can target the
        same folder by passing it back without `unique`.
    """
    kind = body.get("kind")
    samples = body.get("samples")
    path = body.get("path")
    if kind not in ("vive", "umi"):
        raise HTTPException(status_code=400, detail=f"unknown kind: {kind}")
    if not isinstance(samples, list) or not samples:
        raise HTTPException(status_code=400, detail="samples must be a non-empty list")
    for i, s in enumerate(samples[:5]):
        if not isinstance(s, dict) or "ts" not in s or "T" not in s:
            raise HTTPException(status_code=400, detail=f"sample[{i}] must have ts and T")

    session = _safe_name(body.get("session"))
    if not path:
        name = _safe_name(body.get("name"))
        if not session or not name:
            raise HTTPException(status_code=400, detail="provide `path`, or `session` + `name`")
        out_dir = _DATASET_ROOT / session
        if body.get("unique") and out_dir.exists():
            n = 2
            while (_DATASET_ROOT / f"{session}_{n}").exists():
                n += 1
            session = f"{session}_{n}"
            out_dir = _DATASET_ROOT / session
        path = str(out_dir / f"{name}.json")

    try:
        ts_list = [float(s["ts"]) for s in samples]
        out = {
            "meta": {
                "kind": kind,
                "n": len(samples),
                "t_first": ts_list[0],
                "t_last": ts_list[-1],
            },
            "samples": samples,
        }
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(path, "w") as f:
            json.dump(out, f)
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"write failed: {e}") from e
    return {"ok": True, "path": path, "n": len(samples), "session": session}


@router.post("/handeye/append_pose")
async def handeye_append_pose(body: dict) -> dict:
    """Append one paired (image, pose) entry to poses.json next to the
    images. On first call (poses.meta.json absent) writes the meta sidecar
    too. Uses tmp+rename for atomicity so an interrupted call leaves the
    previous file intact."""
    poses_path = body.get("poses_path")
    basename = body.get("basename")
    T = body.get("T")
    ts = body.get("ts")
    meta = body.get("meta") or {}
    if not poses_path or not basename or T is None:
        raise HTTPException(status_code=400, detail="need poses_path + basename + T")
    # Validate T shape: 4x4 nested lists of numbers.
    try:
        arr = np.array(T, dtype=np.float64)
    except Exception:
        raise HTTPException(status_code=400, detail="T must be a numeric 4x4 array") from None
    if arr.shape != (4, 4):
        raise HTTPException(status_code=400, detail=f"T must be 4x4, got {arr.shape}")

    out_dir = os.path.dirname(poses_path) or "."
    os.makedirs(out_dir, exist_ok=True)

    if os.path.exists(poses_path):
        try:
            with open(poses_path) as f:
                poses_doc = json.load(f)
            if not isinstance(poses_doc, dict):
                raise ValueError("poses.json root must be a dict")
        except (OSError, ValueError, json.JSONDecodeError) as e:
            raise HTTPException(status_code=500, detail=f"read failed: {e}") from e
    else:
        poses_doc = {}

    entry: dict = {
        "image_name": basename,
        "T": [list(map(float, row)) for row in arr.tolist()],
    }
    if ts is not None:
        try:
            entry["ts"] = float(ts)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="ts must be numeric") from None
    poses_doc[basename] = entry

    tmp = poses_path + ".tmp"
    try:
        with open(tmp, "w") as f:
            json.dump(poses_doc, f, indent=2)
        os.replace(tmp, poses_path)
    except OSError as e:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise HTTPException(status_code=500, detail=f"poses.json write failed: {e}") from e

    # poses.meta.json — first-write captures source/device/kind, n updated each call.
    meta_path = os.path.join(out_dir, "poses.meta.json")
    if os.path.exists(meta_path):
        try:
            with open(meta_path) as f:
                meta_doc = json.load(f)
        except (OSError, json.JSONDecodeError):
            meta_doc = {}
    else:
        meta_doc = {
            "tracker_source": meta.get("tracker_source"),
            "device": meta.get("device"),
            "kind": meta.get("kind"),
            "started_at": time.time(),
        }
    meta_doc["n"] = len(poses_doc)

    meta_tmp = meta_path + ".tmp"
    try:
        with open(meta_tmp, "w") as f:
            json.dump(meta_doc, f, indent=2)
        os.replace(meta_tmp, meta_path)
    except OSError as e:
        try:
            os.remove(meta_tmp)
        except OSError:
            pass
        raise HTTPException(status_code=500, detail=f"poses.meta.json write failed: {e}") from e

    return {"ok": True, "n": len(poses_doc), "poses_path": poses_path, "meta_path": meta_path}


@router.post("/recording/import_mcap")
def recording_import_mcap(body: dict) -> dict:
    """Read an MCAP file and extract foxglove.PoseInFrame messages on the given topic.

    Body: { mcap_path, topic, out_path }
    Writes a canonical pose-list JSON to out_path.
    Returns { ok, count, t_first, t_last, path }.
    """
    mcap_path = body.get("mcap_path")
    topic = body.get("topic")
    out_path = body.get("out_path")
    if not mcap_path or not os.path.isfile(mcap_path):
        raise HTTPException(status_code=404, detail="mcap not found")
    if not topic:
        raise HTTPException(status_code=400, detail="topic is required")
    if not out_path:
        raise HTTPException(status_code=400, detail="out_path is required")

    from mcap.reader import make_reader
    from mcap_protobuf.decoder import DecoderFactory

    samples = []
    n_drop_quat = 0
    n_seen = 0
    try:
        with open(mcap_path, "rb") as f:
            reader = make_reader(f, decoder_factories=[DecoderFactory()])
            iter_decoded = reader.iter_decoded_messages(topics=[topic])
            for _schema, _channel, _msg, pb in iter_decoded:
                n_seen += 1
                ts = pb.timestamp.seconds + pb.timestamp.nanos / 1e9
                qx = pb.pose.orientation.x
                qy = pb.pose.orientation.y
                qz = pb.pose.orientation.z
                qw = pb.pose.orientation.w
                qnorm = (qx * qx + qy * qy + qz * qz + qw * qw) ** 0.5
                if qnorm < 0.5:
                    n_drop_quat += 1
                    continue
                qx, qy, qz, qw = qx / qnorm, qy / qnorm, qz / qnorm, qw / qnorm
                R = np.array([
                    [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
                    [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
                    [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
                ], dtype=np.float64)
                T = np.eye(4)
                T[:3, :3] = R
                T[:3, 3] = [pb.pose.position.x, pb.pose.position.y, pb.pose.position.z]
                samples.append({"ts": ts, "T": T.tolist()})
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"mcap read failed: {e}") from e

    if n_seen == 0:
        raise HTTPException(status_code=400, detail=f"no messages found on topic {topic!r}")

    if not samples:
        raise HTTPException(status_code=400, detail=f"all {n_seen} messages had degenerate quaternions")

    out = {
        "meta": {
            "kind": "umi",
            "n": len(samples),
            "t_first": samples[0]["ts"],
            "t_last": samples[-1]["ts"],
            "topic": topic,
            "n_dropped_quat": n_drop_quat,
        },
        "samples": samples,
    }
    try:
        os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
        with open(out_path, "w") as f:
            json.dump(out, f)
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"write failed: {e}") from e

    return {
        "ok": True,
        "count": len(samples),
        "t_first": out["meta"]["t_first"],
        "t_last": out["meta"]["t_last"],
        "path": out_path,
    }


def _load_two_streams(body: dict) -> tuple[str, str, dict, dict]:
    a_path = body.get("a_path") or body.get("vive_path")
    b_path = body.get("b_path") or body.get("umi_path")
    if not (a_path and os.path.isfile(a_path)):
        raise HTTPException(status_code=404, detail="a_path not found")
    if not (b_path and os.path.isfile(b_path)):
        raise HTTPException(status_code=404, detail="b_path not found")
    with open(a_path) as f:
        a_data = json.load(f)
    with open(b_path) as f:
        b_data = json.load(f)
    return a_path, b_path, a_data, b_data


@router.post("/recording/sync/estimate")
def recording_sync_estimate(body: dict) -> dict:
    """Cross-correlate speed signals to estimate Δt. No pairing, no file write.

    Returned Δt is what the user fine-tunes in the UI before calling /recording/sync.
    """
    from app.calib.sync import estimate_delta_t

    _, _, a_data, b_data = _load_two_streams(body)
    max_skew_s = float(body.get("max_skew_s", 5.0))

    res = estimate_delta_t(a_data["samples"], b_data["samples"], max_skew_s=max_skew_s)
    if not res["ok"]:
        raise HTTPException(status_code=400, detail=res.get("reason") or "estimate failed")

    return {
        "ok": True,
        "delta_t": res["delta_t"],
        "snr": res["snr"],
        "vive_rot_deg": res["vive_rot_deg"],
        "umi_rot_deg": res["umi_rot_deg"],
        "a_rot_deg": res["vive_rot_deg"],
        "b_rot_deg": res["umi_rot_deg"],
    }


@router.post("/recording/sync")
def recording_sync(body: dict) -> dict:
    """Sync two pose recordings into a paired-sample JSON.

    Body accepts new keys (a_path, b_path) or legacy keys (vive_path, umi_path).
    Pass delta_t_override to skip the cross-correlation and pair at a user-tuned
    offset (e.g. nudged from the estimate returned by /recording/sync/estimate).
    Response carries both naming conventions for back-compat.
    """
    from app.calib.sync import sync_streams

    _, _, a_data, b_data = _load_two_streams(body)
    out_path = body.get("out_path")
    if not out_path:
        raise HTTPException(status_code=400, detail="out_path required")

    max_skew_s = float(body.get("max_skew_s", 5.0))
    max_pair_gap_s = float(body.get("max_pair_gap_s", 0.05))
    raw_override = body.get("delta_t_override")
    delta_t_override = float(raw_override) if raw_override is not None else None

    res = sync_streams(
        a_data["samples"], b_data["samples"],
        max_skew_s=max_skew_s, max_pair_gap_s=max_pair_gap_s,
        delta_t_override=delta_t_override,
    )
    if not res["ok"]:
        raise HTTPException(status_code=400, detail=res.get("reason") or "sync failed")
    if res["n_pairs"] < 50:
        raise HTTPException(status_code=400, detail=f"only {res['n_pairs']} pairs after sync (need >= 50)")

    out = {
        "meta": {
            "kind": "synced",
            "n": res["n_pairs"],
            "delta_t": res["delta_t"],
            "a_rot_deg": res["vive_rot_deg"],
            "b_rot_deg": res["umi_rot_deg"],
        },
        "samples": res["pairs"],
    }
    try:
        os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
        with open(out_path, "w") as f:
            json.dump(out, f)
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"write failed: {e}") from e

    return {
        "ok": True,
        "n_pairs": res["n_pairs"],
        "delta_t": res["delta_t"],
        "snr": res.get("snr"),
        "vive_rot_deg": res["vive_rot_deg"],
        "umi_rot_deg": res["umi_rot_deg"],
        "a_rot_deg": res["vive_rot_deg"],
        "b_rot_deg": res["umi_rot_deg"],
        "path": out_path,
    }


@router.post("/calibrate/handeye_pose")
def calibrate_handeye_pose(body: dict) -> CalibrationResult:
    """Solve the rigid link X between two synced pose streams.
    Body: { synced_path, method = "daniilidis", pattern = "eye_in_hand" }.
    """
    from app.calib.handeye_pose import solve_handeye_pose

    synced_path = body.get("synced_path")
    method = (body.get("method") or "daniilidis").lower()
    pattern = (body.get("pattern") or "eye_in_hand").lower()
    if not (synced_path and os.path.isfile(synced_path)):
        raise HTTPException(status_code=404, detail="synced_path not found")
    if method not in ("tsai", "park", "horaud", "andreff", "daniilidis"):
        raise HTTPException(status_code=400, detail=f"unknown method: {method}")
    if pattern not in ("eye_in_hand", "eye_to_hand"):
        raise HTTPException(status_code=400, detail=f"unknown pattern: {pattern}")

    with open(synced_path) as f:
        data = json.load(f)
    pairs = data.get("samples") or []
    return solve_handeye_pose(pairs, method=method, pattern=pattern)


@router.post("/calibrate/handeye_pose_all")
def calibrate_handeye_pose_all(body: dict) -> dict:
    """Solve the rigid link X with all five cv2.calibrateHandEye methods.

    Body: { synced_path, pattern = "eye_in_hand" }. Each method's rotation and
    position RMS is computed; methods are ranked by a normalized blend of the
    two (each axis min-max scaled across the candidates, then averaged 50/50),
    and the lowest-score method is returned as `best`.
    """
    from app.calib.handeye_pose import _per_pair_residuals, solve_handeye_pose

    synced_path = body.get("synced_path")
    pattern = (body.get("pattern") or "eye_in_hand").lower()
    if not (synced_path and os.path.isfile(synced_path)):
        raise HTTPException(status_code=404, detail="synced_path not found")
    if pattern not in ("eye_in_hand", "eye_to_hand"):
        raise HTTPException(status_code=400, detail=f"unknown pattern: {pattern}")

    with open(synced_path) as f:
        pairs = json.load(f).get("samples") or []

    T_v = [np.asarray(p["T_vive"], float) for p in pairs]
    T_u = [np.asarray(p["T_umi"], float) for p in pairs]
    T_v_eff = [np.linalg.inv(T) for T in T_v] if pattern == "eye_to_hand" else T_v

    results = []
    for m in ("daniilidis", "tsai", "park", "horaud", "andreff"):
        res = solve_handeye_pose(pairs, method=m, pattern=pattern)
        entry = {
            "method": m,
            "ok": bool(res.ok),
            "T": res.T,
            "rms": float(res.rms),
            "rot_rms": None,
            "pos_rms": None,
            "score": None,
            "per_frame_err": list(res.per_frame_err or []),
            "iterations": int(res.iterations or 0),
            "final_cost": float(res.final_cost or 0.0),
            "message": res.message or "",
        }
        if res.ok and res.T is not None:
            rot, pos = _per_pair_residuals(T_v_eff, T_u, np.asarray(res.T, float), pattern)
            if rot and pos:
                entry["rot_rms"] = float(np.sqrt(np.mean(np.square(rot))))
                entry["pos_rms"] = float(np.sqrt(np.mean(np.square(pos))))
        results.append(entry)

    rankable = [r for r in results if r["rot_rms"] is not None and r["pos_rms"] is not None]
    best = None
    if rankable:
        pr = [r["pos_rms"] for r in rankable]
        rr = [r["rot_rms"] for r in rankable]
        p_lo, p_hi = min(pr), max(pr)
        r_lo, r_hi = min(rr), max(rr)

        def _norm(v: float, lo: float, hi: float) -> float:
            return 0.0 if hi <= lo else (v - lo) / (hi - lo)

        for r in rankable:
            r["score"] = (0.5 * _norm(r["pos_rms"], p_lo, p_hi)
                          + 0.5 * _norm(r["rot_rms"], r_lo, r_hi))
        best = min(rankable, key=lambda r: r["score"])["method"]

    return {"ok": best is not None, "best": best, "pattern": pattern, "results": results}


@router.get("/recording/list_topics")
def recording_list_topics(mcap_path: str) -> dict:
    """Peek at the MCAP file and return topics whose schema is foxglove.PoseInFrame."""
    if not mcap_path or not os.path.isfile(mcap_path):
        raise HTTPException(status_code=404, detail="mcap not found")
    from mcap.reader import make_reader
    try:
        with open(mcap_path, "rb") as f:
            reader = make_reader(f)
            summary = reader.get_summary()
            schemas = summary.schemas
            channels = summary.channels
            stats = summary.statistics.channel_message_counts
            pose_schema_ids = {
                s.id for s in schemas.values()
                if s.name == "foxglove.PoseInFrame"
            }
            topics = [
                {
                    "topic": ch.topic,
                    "n": int(stats.get(ch.id, 0)),
                    "schema": schemas[ch.schema_id].name if ch.schema_id in schemas else None,
                }
                for ch in channels.values()
                if ch.schema_id in pose_schema_ids
            ]
            topics.sort(key=lambda t: -t["n"])
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"mcap read failed: {e}") from e
    return {"topics": topics}


@router.post("/recording/import_file")
def recording_import_file(body: dict) -> dict:
    """Normalize a json or yaml pose recording into the canonical on-disk shape.

    Body: { path, format = "json" | "yaml" }.
    Returns { ok, path, count, t_first, t_last, device? }.
    """
    src_path = body.get("path")
    fmt = (body.get("format") or "").lower()
    if not src_path or not os.path.isfile(src_path):
        raise HTTPException(status_code=404, detail="path not found")
    if fmt not in ("json", "yaml"):
        raise HTTPException(status_code=400, detail=f"unknown format: {fmt!r}")

    try:
        if fmt == "json":
            with open(src_path) as f:
                data = json.load(f)
        else:
            from ruamel.yaml import YAML
            from ruamel.yaml.error import YAMLError
            _y = YAML(typ="safe", pure=True)
            try:
                with open(src_path) as f:
                    data = _y.load(f) or {}
            except YAMLError as e:
                raise HTTPException(status_code=400, detail=f"read failed: {e}") from e
    except (OSError, ValueError) as e:
        raise HTTPException(status_code=400, detail=f"read failed: {e}") from e

    if not isinstance(data, dict) or "samples" not in data:
        raise HTTPException(status_code=400, detail="invalid recording: missing 'samples'")
    samples = data["samples"]
    if not isinstance(samples, list) or not samples:
        raise HTTPException(status_code=400, detail="invalid recording: 'samples' must be non-empty list")
    for i, s in enumerate(samples):
        if not isinstance(s, dict) or "ts" not in s or "T" not in s:
            raise HTTPException(status_code=400, detail=f"sample[{i}] missing 'ts' or 'T'")
        if not isinstance(s["ts"], (int, float)):
            raise HTTPException(status_code=400, detail=f"sample[{i}].ts is not numeric")
        T = s["T"]
        if (not isinstance(T, list) or len(T) != 4
                or any(not isinstance(row, list) or len(row) != 4 for row in T)):
            raise HTTPException(status_code=400, detail=f"sample[{i}].T is not 4x4")

    meta = data.get("meta") or {}
    device = meta.get("device") if isinstance(meta, dict) else None
    t_first = float(samples[0]["ts"])
    t_last = float(samples[-1]["ts"])

    if fmt == "json":
        out_path = src_path
    else:
        # YAML inputs are normalized to a sibling .json so the rest of the pipeline
        # (sync, solve) reads JSON only — same approach the mcap importer uses.
        base, _ = os.path.splitext(src_path)
        out_path = base + ".normalized.json"
        out_doc = {
            "meta": {**meta, "kind": meta.get("kind") or "imported", "n": len(samples),
                     "t_first": t_first, "t_last": t_last},
            "samples": samples,
        }
        try:
            with open(out_path, "w") as f:
                json.dump(out_doc, f)
        except OSError as e:
            raise HTTPException(status_code=500, detail=f"write failed: {e}") from e

    return {
        "ok": True,
        "path": out_path,
        "count": len(samples),
        "t_first": t_first,
        "t_last": t_last,
        "device": device,
    }


@router.websocket("/stream")
async def stream(ws: WebSocket) -> None:
    """Pushes camera frames + tracker poses. Scaffold: emits a heartbeat tick."""
    await ws.accept()
    try:
        while True:
            await ws.send_text(json.dumps({"t": time.time(), "type": "heartbeat"}))
            await asyncio.sleep(1.0)
    except WebSocketDisconnect:
        log.info("stream client disconnected")


# ---- pose stream -----------------------------------------------------------
# Multiplexes one or more pluggable `PoseSource`s behind `?sources=a,b,...`.
# Wire format: first message is `hello` with the concatenated device list; then
# `sample` messages carry a merged {device_id: 4x4 pose} dict per tick. Sources
# sample independently, so the merged tick conflates up to ~one period of skew
# between them — acceptable for slow rigid-body calibration.

from app.sources.poses import PoseSource  # noqa: E402
from app.sources.poses import manager as pose_manager  # noqa: E402


def _parse_sources(sources: str) -> list[str]:
    names = [s.strip().lower() for s in (sources or "steamvr").split(",") if s.strip()]
    return names or ["steamvr"]


@router.websocket("/poses/stream")
async def poses_stream(
    ws: WebSocket,
    fps: int = 30,
    sources: str = "steamvr",
    ip: str | None = None,
) -> None:
    """Streams merged poses from one or more sources.

    Query params:
      - fps:     tick rate (clamped ≥ 1)
      - sources: comma list, e.g. "steamvr", "oculus,steamvr", or "pico"
      - ip:      optional IP for network ADB (oculus only; ignored by pico/steamvr)
    """
    await ws.accept()
    names = _parse_sources(sources)
    built: list[tuple[str, PoseSource]] = []
    try:
        for name in names:
            try:
                built.append((name, pose_manager.get(name, ip=ip)))
            except Exception as e:
                log.warning("pose source %r failed to init: %s", name, e)
                # Release anything we already acquired before bailing out.
                for prior_name, _src in built:
                    pose_manager.release(prior_name)
                built.clear()
                await ws.send_text(json.dumps({
                    "type": "error",
                    "source": name,
                    "message": str(e),
                }))
                await ws.close(code=1011)
                return

        # Merge hello envelopes: union of device lists (ordered by source),
        # first non-null gt_T_a_b wins (no real source sets it today, but the
        # field is retained for future ground-truth-aware backends),
        # max bases wins (only steamvr sets non-zero).
        all_devices: list[str] = []
        seen: set[str] = set()
        gt_link = None
        bases = 0
        for _name, src in built:
            h = src.hello()
            for d in h.get("devices") or []:
                if d not in seen:
                    seen.add(d)
                    all_devices.append(d)
            if gt_link is None and h.get("gt_T_a_b") is not None:
                gt_link = h["gt_T_a_b"]
            bases = max(bases, int(h.get("bases") or 0))

        await ws.send_text(json.dumps({
            "type": "hello",
            "sources": names,
            "fps": int(fps),
            "devices": all_devices,
            "gt_T_a_b": gt_link,
            "bases": bases,
        }))

        period = 1.0 / max(1, fps)
        seq = 0
        t0 = time.monotonic()
        while True:
            t = time.monotonic() - t0
            merged: dict = {}
            for _name, src in built:
                merged.update(src.poll(t))
            msg = {"type": "sample", "seq": seq, "ts": t, "wall_ts": time.time(), "poses": merged}
            try:
                await ws.send_text(json.dumps(msg))
            except (WebSocketDisconnect, RuntimeError):
                break
            seq += 1
            await asyncio.sleep(period)
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("poses/stream failed")
    finally:
        for name, _src in built:
            pose_manager.release(name)


async def _wait_for_disconnect(ws: WebSocket) -> None:
    # A stalled camera blocks the next send, so listen for close independently.
    while True:
        message = await ws.receive()
        if message["type"] == "websocket.disconnect":
            return


@router.websocket("/stream/ws")
async def stream_ws(
    ws: WebSocket,
    device: str,
    fps: int = 10,
    quality: int = 70,
    detect: bool = False,
    board_type: str = "chess",
    cols: int = 9,
    rows: int = 6,
    square: float = 0.025,
    marker: float | None = None,
    dictionary: str = "DICT_5X5_100",
) -> None:
    """Live-detect stream. Each binary message frames as:
        [u32 LE json_len] [json meta] [jpeg bytes]
    `meta` carries {seq, ts, image_size:[w,h], corners:[[x,y],...], ids}.
    When `detect=0`, corners is empty and encoding is the only per-frame work.
    """
    await ws.accept()
    try:
        src = await asyncio.to_thread(source_manager.get, device)
    except RuntimeError:
        await ws.close(code=1011, reason="camera unavailable")
        return

    try:
        if not await asyncio.to_thread(src.wait_frame, timeout=3.0):
            await ws.close(code=1011, reason="no frame from camera")
            return

        board = Board(
            type=board_type, cols=cols, rows=rows,
            square=square, marker=marker, dictionary=dictionary,
        )
        min_interval = 1.0 / max(1, fps)
        last_sent = 0.0

        # Board detection (findChessboardCornersSB) is the slow step — tens to
        # hundreds of ms per frame. Running it inline once per frame caps the SEND
        # rate at 1/detect_time (≈5 fps on a busy fisheye scene), so the live video
        # crawls even when the camera delivers 60. Decouple them: a detector task
        # chews the freshest frame as fast as it can and publishes its latest result
        # into `det_state`; the send loop ships JPEG frames at the camera/fps rate
        # and tags each with the MOST RECENT detection. Overlay corners then lag the
        # pixels by at most one detect period — invisible for a hand-held board, and
        # the solver never uses these (it re-detects from saved full-res images).
        # `det_seq` increments on every detection UPDATE (not every video frame), so
        # the client can tell a fresh detection from the same one repainted across
        # several video frames — and only then accumulate footprint heat / run the
        # auto-capture stillness gate. Without it the 22 fps video upsamples a 10/s
        # detection: identical corners repeat, footprint greens far too fast, and the
        # motion gate reads a moving board as "still".
        det_state: dict = {"corners": [], "ids": None, "sharpness": None, "det_seq": 0}
        det_n = 0
        det_stop = False
        # Last detected board centroid (px) — lets the detector skip the doomed
        # downscaled pass and go straight to full-res once the board works the FOV
        # periphery (where the fisheye compresses it past what 640px can resolve).
        last_centroid: list | None = None

        async def detector() -> None:
            nonlocal det_state, last_centroid, det_n
            last_det_seq = -1
            while not det_stop:
                if src._latest_seq == last_det_seq:
                    await asyncio.sleep(0.003)
                    continue
                frame = src.read()
                if frame is None:
                    await asyncio.sleep(0.003)
                    continue
                last_det_seq = src._latest_seq
                h, w = frame.shape[:2]
                gray = await asyncio.to_thread(cv2.cvtColor, frame, cv2.COLOR_BGR2GRAY)
                hi_res = False
                if last_centroid is not None:
                    rr = np.hypot(last_centroid[0] - w / 2.0, last_centroid[1] - h / 2.0)
                    hi_res = rr > 0.5 * (min(w, h) / 2.0)
                res = await asyncio.to_thread(_io.detect_board_live, gray, board, hi_res=hi_res)
                if res is not None:
                    corners_arr, _obj = res
                    last_centroid = [float(corners_arr[:, 0].mean()), float(corners_arr[:, 1].mean())]
                    # Sharpness = variance of the Laplacian over the board ROI.
                    # Drives the client's auto-capture blur gate. Cheap (small crop,
                    # only when a board is present). Live-only; never the solver.
                    pts = corners_arr
                    x0, y0 = pts.min(0)
                    x1, y1 = pts.max(0)
                    xa, ya = max(0, int(x0) - 8), max(0, int(y0) - 8)
                    xb, yb = min(w, int(x1) + 8), min(h, int(y1) + 8)
                    sharpness = None
                    if xb > xa and yb > ya:
                        roi = gray[ya:yb, xa:xb]
                        sharpness = float(cv2.Laplacian(roi, cv2.CV_64F).var())
                    det_n += 1
                    det_state = {
                        "size": (w, h),
                        "corners": corners_arr.tolist(),
                        "ids": None,
                        "sharpness": sharpness,
                        "det_seq": det_n,
                    }
                else:
                    last_centroid = None
                    det_n += 1
                    det_state = {"corners": [], "ids": None, "sharpness": None, "det_seq": det_n}

        det_task = asyncio.create_task(detector()) if detect else None
        disconnect = asyncio.create_task(_wait_for_disconnect(ws))
        try:
            last_seq = -1
            while not disconnect.done():
                if src._latest_seq == last_seq:
                    await asyncio.sleep(0.003)
                    continue
                now = time.monotonic()
                if last_sent and now - last_sent < min_interval:
                    await asyncio.sleep(min_interval - (now - last_sent))
                frame = src.read()
                if frame is None:
                    await asyncio.sleep(0.003)
                    continue
                seq = src._latest_seq
                last_seq = seq
                h, w = frame.shape[:2]

                ok, buf = await asyncio.to_thread(
                    cv2.imencode, ".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, int(quality)]
                )
                if not ok:
                    continue

                ds = det_state
                # The detector can still be working on a pre-crop frame.
                if ds.get("size") != (w, h):
                    ds = {"corners": [], "ids": None, "sharpness": None, "det_seq": ds["det_seq"]}

                meta = {
                    "seq": int(seq), "ts": time.time(),
                    "image_size": [int(w), int(h)],
                    "corners": ds["corners"], "ids": ds["ids"],
                    "sharpness": ds["sharpness"],
                    "det_seq": ds.get("det_seq", 0),
                }
                header = json.dumps(meta).encode("utf-8")
                payload = struct.pack("<I", len(header)) + header + buf.tobytes()
                try:
                    await ws.send_bytes(payload)
                except (WebSocketDisconnect, RuntimeError):
                    break
                last_sent = time.monotonic()
        finally:
            det_stop = True
            disconnect.cancel()
            if det_task is not None:
                det_task.cancel()
                await asyncio.gather(det_task, return_exceptions=True)
            await asyncio.gather(disconnect, return_exceptions=True)
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("stream/ws failed")
    finally:
        await asyncio.to_thread(source_manager.release, device)
