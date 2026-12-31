from pathlib import Path

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.models import CalibrationSavePayload
from app.utils.yaml_io import load_calibration, save_calibration


def test_handeye_separates_rotation_and_translation_on_disk_and_in_api(tmp_path: Path) -> None:
    rotations = np.array([[0, 0, 0], [0.5, 0, 0], [0, 0.4, 0], [0, 0, 0.7], [0.2, 0.3, 0.1]])
    board_poses = []
    tracker_poses = []
    for i, rotation in enumerate(rotations):
        pose = np.eye(4)
        pose[:3, :3] = cv2.Rodrigues(rotation)[0]
        tracker_poses.append(pose.tolist())

        board = np.linalg.inv(pose)
        board[0, 3] += i * 0.002
        board_poses.append(board.tolist())

    response = TestClient(app).post("/calibrate/handeye", json={"A": board_poses, "B": tracker_poses})
    result = response.json()
    assert result["ok"]
    assert max(result["per_frame_rotation_deg"]) < 1e-4
    assert result["final_cost"] > 0.1
    assert np.sqrt(np.mean(np.square(result["per_frame_err"]))) == pytest.approx(result["final_cost"])

    payload = CalibrationSavePayload(path=str(tmp_path / "handeye.yaml"), kind="handeye", result=result)
    saved = save_calibration(payload)
    loaded = load_calibration(str(saved)).data

    assert loaded["pos_rms"] == pytest.approx(result["final_cost"], abs=1e-6)
    assert loaded["frames"]["per_frame_rotation_deg"] == pytest.approx(result["per_frame_rotation_deg"], abs=1e-6)
    assert loaded["frames"]["per_frame_err"] == pytest.approx(result["per_frame_err"], abs=1e-6)
    assert loaded["frames"]["names"] == result["detected_paths"]
