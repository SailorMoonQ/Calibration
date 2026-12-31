"""Native camera mapping, capture lifetime, and portable paths without hardware."""

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.api.routes import stream_ws
from app.calib import _io
from app.main import app
from app.sources import manager, opencv


def test_clip_change_waits_for_a_frame_in_the_new_coordinate_system() -> None:
    src = opencv.CameraSource("test-video")
    src._latest = np.zeros((720, 720, 3), dtype=np.uint8)

    src.set_clip(0, 0)

    assert not src.wait_frame(timeout=0)
    assert src.read() is None

    src._latest = np.zeros((640, 960, 3), dtype=np.uint8)
    src.set_clip(720, 720)

    assert not src.wait_frame(timeout=0)
    assert src.read() is None


def test_linux_device_order(monkeypatch: pytest.MonkeyPatch) -> None:
    nodes = ["/dev/video10", "/dev/video2", "/dev/video0", "/dev/video-aux"]
    monkeypatch.setattr(opencv, "_NATIVE_API", None)
    monkeypatch.setattr(opencv.glob, "glob", lambda _: nodes)

    devices = manager.list_devices()

    assert [row["device"] for row in devices] == ["/dev/video0", "/dev/video2", "/dev/video10"]


@pytest.mark.parametrize("api", [cv2.CAP_DSHOW, cv2.CAP_AVFOUNDATION])
def test_reordered_camera_opens_by_native_identity(api: int, monkeypatch: pytest.MonkeyPatch) -> None:
    camera = SimpleNamespace(index=0, name="USB Camera", path="usb:42")
    scan = Mock(return_value=[camera])
    module = SimpleNamespace(enumerate_cameras=scan)
    monkeypatch.setitem(sys.modules, "cv2_enumerate_cameras", module)
    monkeypatch.setattr(opencv, "_NATIVE_API", api)
    capture = Mock()
    monkeypatch.setattr(cv2, "VideoCapture", capture)

    device, = manager.list_devices()
    camera.index = 3
    opencv._open_device(device["device"])

    assert device["label"] == "0 · USB Camera"
    scan.assert_called_with(api)
    capture.assert_called_once_with(3, api)


def test_unplugged_camera_does_not_fall_back_to_another_device(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(opencv, "_native_cameras", lambda _: [])
    monkeypatch.setattr(opencv, "_NATIVE_API", cv2.CAP_DSHOW)
    capture = Mock()
    monkeypatch.setattr(cv2, "VideoCapture", capture)

    with pytest.raises(RuntimeError, match="disconnected"):
        opencv._open_device("camera:gone")

    capture.assert_not_called()


@pytest.mark.parametrize("operation", ["get", "set", "failure"])
def test_roi_releases_capture(operation: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("CALIB_ROI_STORE", str(tmp_path / "roi.json"))
    src = Mock()
    src.info.return_value = {"open": True, "width": 40, "height": 30}
    src.get_roi.return_value = None
    if operation == "failure":
        src.set_roi.side_effect = RuntimeError("disconnected")
    monkeypatch.setattr(manager, "_sources", {"camera:test": src})
    client = TestClient(app)

    if operation == "get":
        response = client.get("/camera/roi", params={"device": "camera:test"})
    else:
        response = client.post("/camera/roi", json={"device": "camera:test", "clear": True})

    assert response.status_code == 200
    src.start.assert_called_once()
    src.stop.assert_called_once()
    if operation == "failure":
        assert response.json()["applied"] is False


def test_snap_and_read_unicode_folder(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    src = Mock()
    src.read.return_value = np.full((72, 96, 3), 121, dtype=np.uint8)
    monkeypatch.setattr(manager, "_sources", {"camera:test": src})
    folder = tmp_path / "标定 [1]"

    response = TestClient(app).post("/stream/snap", json={"device": "camera:test", "dir": str(folder)})
    path = response.json()["path"]
    gray, size = _io.load_image_gray(path)

    assert _io.list_dataset(str(folder)) == [path]
    assert size == (96, 72)
    assert np.all(gray == 121)
    assert _io.load_image(path).shape == (72, 96, 3)
    src.stop.assert_called_once()


def test_dataset_filters_and_sorts_by_filename(tmp_path: Path) -> None:
    (tmp_path / "folder.jpg").mkdir()
    for name in ["b.JpG", "a.PNG", ".hidden.png", "notes.txt"]:
        (tmp_path / name).touch()

    files = _io.list_dataset(str(tmp_path))

    assert [Path(path).name for path in files] == ["a.PNG", "b.JpG"]
    assert _io.list_dataset("") == []


def test_disconnect_releases_stalled_camera(monkeypatch: pytest.MonkeyPatch) -> None:
    src = Mock()
    src._latest_seq = 1
    src.read.return_value = np.zeros((32, 32, 3), dtype=np.uint8)
    monkeypatch.setattr(manager, "_sources", {"camera:test": src})

    async def run_stream() -> None:
        sent = asyncio.Event()
        ws = AsyncMock()
        ws.send_bytes.side_effect = lambda _: sent.set()

        async def receive() -> dict:
            await sent.wait()
            return {"type": "websocket.disconnect"}

        ws.receive.side_effect = receive
        await asyncio.wait_for(stream_ws(ws, device="camera:test"), timeout=2)
        ws.send_bytes.assert_awaited_once()

    asyncio.run(run_stream())
    src.stop.assert_called_once()
