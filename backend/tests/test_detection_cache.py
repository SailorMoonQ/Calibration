"""Regression checks for full-resolution detection reuse."""

import os
from collections import OrderedDict
from pathlib import Path
from unittest.mock import Mock

import cv2
import numpy as np
import pytest

from app.calib import _io, intrinsics
from app.models import Board


@pytest.fixture
def detector(monkeypatch: pytest.MonkeyPatch) -> Mock:
    monkeypatch.setattr(_io, "_detections", OrderedDict())
    detect = Mock(return_value=(np.ones((6, 2)), np.ones((6, 3))))
    monkeypatch.setattr(_io, "detect_board", detect)
    return detect


def _write_frame(path: Path, value: int) -> str:
    image = np.full((80, 90), value, np.uint8)
    path.write_bytes(cv2.imencode(".bmp", image)[1])
    return str(path)


def test_preview_and_solve_share_points(detector: Mock, tmp_path: Path) -> None:
    path = _write_frame(tmp_path / "a.bmp", 42)
    board = Board()
    preview = intrinsics.detect_board_file(path, board)

    detections, skipped = _io.detect_many([path], board)

    assert not skipped
    detector.assert_called_once()
    assert preview.image_size == detections[0].image_size == (90, 80)
    np.testing.assert_array_equal(preview.corners, detections[0].corners)
    assert not detections[0].corners.flags.writeable


def test_replaced_frame_with_same_size_and_time_is_redetected(detector: Mock, tmp_path: Path) -> None:
    path = tmp_path / "a.bmp"
    _io.detect_file(_write_frame(path, 7), Board())
    stat = path.stat()
    _write_frame(path, 8)
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))

    _io.detect_file(str(path), Board())

    assert detector.call_count == 2


@pytest.mark.parametrize("change", [{"square": 0.03}, {"dictionary": "DICT_4X4_50"}, {"cols": 6}])
def test_changed_target_invalidates_misses(detector: Mock, tmp_path: Path, change: dict) -> None:
    detector.return_value = None
    path = _write_frame(tmp_path / "a.bmp", 0)
    board = Board(type="charuco", marker=0.01)

    for target in [board, board, board.model_copy(update=change)]:
        _io.detect_file(path, target)

    assert detector.call_count == 2


def test_cache_evicts_least_recently_used(detector: Mock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_io, "_MAX_DETECTIONS", 2)
    paths = [_write_frame(tmp_path / f"{i}.bmp", i) for i in range(3)]

    for i in [0, 1, 0, 2, 0, 1]:
        _io.detect_file(paths[i], Board())

    assert detector.call_count == 4


def test_empty_image_is_skipped_before_detection(detector: Mock, tmp_path: Path) -> None:
    path = tmp_path / "empty.jpg"
    path.touch()

    detected, skipped = _io.detect_many([str(path)], Board())

    assert detected == []
    assert skipped == [str(path)]
    detector.assert_not_called()
