# Calibration Workbench | Industrial robotics workstation

**Engineering handoff · 2026-12-31 · Proposed architecture**

The product goal is an industrial robotics calibration workstation. An operator should be able to acquire images and poses, follow guided capture, solve a calibration, inspect errors and reproduce an exported result from the original observations.

## Recommended direction

Prototype a **C++20 calibration and acquisition core** with a **Qt 6 Quick / QML desktop UI**. Keep the core usable from a headless CLI. Preserve the existing Electron, React and Python application as the working product and numerical reference while evaluating the prototype.

## Decision still open

The native design is a proposal. No C++ or Qt performance measurements exist yet. The first milestone is a comparison against the optimized existing application. Defer a full UI migration until that comparison demonstrates a benefit worth carrying forward.

## 1. Where to resume

- Start with the [current workflows](../README.md) and [installation guide](../INSTALL.md). Record the commit and camera settings used for the comparison.
- The [benchmark revision](https://github.com/SailorMoonQ/Calibration/tree/f79f2d796a9dfde130b1f7cc44acab4e73065916) was `f79f2d7`. The [later handoff snapshot](https://github.com/SailorMoonQ/Calibration/tree/c9a1ea9214c689044e82232ca358071b41250d57) was `c9a1ea9`. Crop synchronization, stale-overlay handling and guidance changed between the two. Re-establish the baseline on the revision used for development.
- The frame pacing and compression experiments in section 5 ran only in memory. Verify whether subsequent work has implemented either change before using the results below.

### First build

Build one complete path on Linux x86-64. Replay a recorded camera sequence, render live video, draw chessboard or ChArUco corners, show one pinhole guidance step, save a selected frame and reload it in a headless test. Use the same sequence and settings in the existing app. Then repeat with one physical camera and on Linux ARM64.

The first demo is complete when a reviewer can identify the exact frame that produced each detection and saved image, compare both implementations' timing and corner coordinates, and reproduce a saved result after restarting the application.

## 2. What the workstation should support

| Workflow | Behavior to preserve or add |
|---|---|
| Camera setup | Enumerate devices and modes, inspect exposure, configure crop and ROI, show actual resolution and capture rate. |
| Pinhole | Preserve the 8 × 5 coverage grid, 17 guided poses, distinct shots, auto-capture, corner overlays and residual inspection. |
| Fisheye | Preserve the 17-region polar guide, lens-specific pose guidance, edge coverage and distortion-aware validation. |
| Hand-eye | Support eye-in-hand and eye-to-hand. Pair images with measured poses, show rotation diversity and explain rejections. Guidance stays passive and issues no robot commands. |
| Rigid links and extrinsics | Preserve pose pairing, relative transforms, frame conventions and error reporting. Extend to synchronized multi-camera calibration after single-camera validation. |
| Review and export | Reopen datasets, inspect per-observation residuals, compare solves and export compatible JSON and YAML. Preserve English and Chinese UI, offline voice cues and visual guidance. |

Treat coverage and voice cues as operator assistance. Determine calibration quality from measured errors, observation diversity and independent validation data.

### Deployment targets

| Platform | CPU | Initial camera integration |
|---|---|---|
| Windows | x86-64 | Preserve DirectShow compatibility and qualify required vendor SDKs |
| Linux | x86-64 | V4L2, then optional industrial camera adapters |
| Linux | ARM64 | V4L2 and target-specific SDKs, with device-level graphics and throughput tests |
| macOS | Apple silicon ARM64 only | AVFoundation |

Keep offline camera and dataset workflows available without ROS 2 or a vendor SDK. Build and smoke-test all four targets in CI. Qualify physical camera, GPU and driver combinations separately. Intel macOS is out of scope.

## 3. Proposed architecture

Start with a single desktop process and a separate CLI using the same libraries. Keep Qt types out of core interfaces. Add process isolation only where a driver, deployment requirement or measured bottleneck warrants it.

```text
  Camera adapters       Pose adapters             Recorded datasets
        |                     |                           |
        +--------- timestamped observations --------------+
                              |
                  Acquisition and synchronization
                              |
                 Immutable frames and pose history
                   /              |             \
            Live preview     Live detection      Capture coordinator
                 |                |                      |
          GPU texture        Corners + IDs        Session storage
                 |                |                      |
                 +--- QML view ---+              Full-res detection
                       |                                 |
                 Guidance state                  Solve and validate
                       |                                 |
                       +------ Review and export --------+
                                         |
                                Desktop UI or CLI
```

### Module boundaries

| Proposed target | Owns | Depends on |
|---|---|---|
| `calib_core` | Camera and board models, pixel geometry, timestamps, frame identities, transforms and result types | C++20, Eigen as needed |
| `calib_acquisition` | Camera and pose interfaces, buffer ownership, clock mapping, frame and pose pairing, replay | Core and optional driver adapters |
| `calib_vision` | Live detection, full-resolution measurements, pinhole, fisheye, hand-eye, rigid links and residuals | Core, OpenCV, Eigen |
| `calib_session` | Capture decisions, guidance progress, dataset integrity, settings snapshots, import, export and replay metadata | Core, storage adapters |
| `calib_desktop` | View models, GPU preview, overlays, guided workflow, audio and review | Qt 6 Quick, QML and the application libraries |
| `calib_cli` | Dataset replay, batch solves, verification and benchmark output | Same headless libraries as the desktop |

Use CMake and GoogleTest for native targets, plus Qt Test for UI behavior. Begin with existing OpenCV solver semantics. Consider Ceres for joint optimization, Qt Quick 3D for spatial inspection and optional Python bindings for research after a concrete requirement emerges. Keep camera SDKs, GenICam and ROS 2 behind adapters.

### Data contracts and execution

1. **Frame ownership.** Publish an immutable frame handle with device ID, stream generation, sequence number, source timestamp, clock domain, host arrival time, dimensions, stride, pixel format and crop/ROI transform. Reuse a buffer only when every consumer has released it. Copy driver-owned data if its lifetime is uncertain.
2. **Preview.** Give each camera a bounded latest-frame slot. Render through a Qt Quick texture and draw overlays separately. Start with a measured texture upload. Evaluate native buffer sharing only after measuring copies and confirming ownership on each platform. Keep JPEG and WebSocket transport optional for remote viewing.
3. **Detection.** Run detection off the UI thread. Return the source frame ID, detection ID, board configuration, point IDs, pixel coordinates and quality metrics. Count each detection once. Clear stale overlays on source, crop, resolution or board changes. Display detection age when preview runs ahead.
4. **Capture.** Pin the exact frame selected by the capture decision. Recheck quality on that frame, associate its pose and persist the observation before advancing guidance. A saturated writer pauses capture or reports a rejection. Preview may skip frames. Every accepted observation must remain recoverable.
5. **Synchronization.** Retain device timestamps and host monotonic timestamps separately. Record clock mapping, skew and uncertainty. Refuse ambiguous pairing and explain why. A tracker freshness threshold alone cannot establish camera-to-pose synchronization. Derive tolerances from the hardware and required spatial accuracy.
6. **Solving.** Re-detect on the saved measurement image at its recorded resolution. Keep fast preview corners separate. Record distortion model, board geometry, units, solver parameters, library versions, input IDs, exclusions, per-frame residuals and output transforms.
7. **Coordinate conventions.** Define `T_A_B` as mapping points from B into A. Use meters and radians internally, label displayed millimeters and degrees, and test transform direction, handedness and camera crop geometry against known inputs.
8. **Storage and recovery.** Keep original images and pose records beside a versioned session manifest. Consider SQLite for indexing and transactional metadata. Stage files before committing the observation, recover incomplete writes on restart and make disconnects or disk exhaustion visible. Preserve existing dataset readers and JSON/YAML exports.

## 4. Why evaluate a native desktop

The strongest reasons are control over buffer lifetime, synchronized acquisition, offline deployment and hardware integration. The current React preview already draws directly to Canvas. Its measured throughput recovered after two backend changes.

| Option | Decision |
|---|---|
| C++20 core and Qt Quick / QML | Preferred prototype. Evaluate native rendering, device integration, deployment, accessibility, licensing and UI quality on the target hardware. |
| C++20 core and React / Electron | Fallback if the native core helps acquisition while React continues to meet operator and performance requirements. Define a narrow bridge and measure frame transport. |
| Existing Python / OpenCV and React | Maintain as baseline and shipping fallback. Most measured detector time already runs in native code. |
| Tauri or Rust | Defer. Replacing the shell alone leaves frame transport and synchronization unresolved. Revisit if deployment or device requirements justify another runtime. |

## 5. Performance evidence

### Test conditions and limits

The benchmark used an Intel Core i9-14900K on Linux x86-64, Python 3.12.16, OpenCV 4.11.0, Uvicorn 0.58.0 and headless Chrome 159. It exercised the real camera-source loop with a simulated capture device, the application WebSocket handler and the React `LivePreview` and `LiveDetectedFrame` components. The packaged Electron shell, physical sensor, monitor, robot and ARM64 device were outside this test.

Replay supplied 30 FPS at 1280 × 720 and 1920 × 1080. The source's default 720 × 720 crop was disabled and canvas dimensions were checked. Scenes cycled through 12 textured, noisy frames with perspective and small board movements. Targets were an 11 × 8 inner-corner chessboard and an 11 × 8 square ChArUco board using `DICT_5X5_100`. The peripheral scene moved the board off center and did not simulate optical fisheye distortion.

JPEG quality was 70. Plain preview requested 30 FPS and overlay preview requested 24 FPS. Each baseline case had two 3.5-second samples after a 0.75-second warm-up. Experimental cases used one 3.4-second sample each. FPS counts completed Canvas draw callbacks. Detector timing uses the mean of the two runs' medians or P95s. These short runs guide prototyping and do not establish production limits.

| Scene | 720p draw FPS | 1080p draw FPS | 720p detection median / P95, ms | 1080p detection median / P95, ms |
|---|---:|---:|---:|---:|
| Preview only | 26.3 | 23.4 | N/A | N/A |
| Centered chessboard | 21.1 | 19.3 | 11.1 / 13.2 | 11.5 / 13.8 |
| Peripheral chessboard | 21.1 | 19.1 | 18.3 / 21.8 | 18.5 / 22.3 |
| ChArUco | 21.1 | 18.6 | 14.0 / 17.2 | 26.7 / 35.0 |
| No board | 21.1 | 18.7 | 11.0 / 13.3 | 13.1 / 15.2 |

Detection operated independently at about 30 attempts/s. The 1080p ChArUco P95 exceeded the 33.3 ms budget for a 30 Hz detector. CPU consumption also deserves attention. At 1080p the backend averaged about 0.22 CPU cores for plain preview, 2.72 for a centered chessboard and 3.54 for ChArUco. These figures exclude browser CPU use.

| Median stage time, plain preview | 720p | 1080p |
|---|---:|---:|
| Source frame copy | 0.22 ms | 0.33 ms |
| JPEG encode | 1.45 ms | 3.12 ms |
| WebSocket send with compression | 2.52 ms | 5.29 ms |
| Browser bitmap decode | 2.70 ms | 5.55 ms |

The sender waited a full interval after transmission. Measuring the interval from the start of each frame recovered most of the FPS. Disabling per-message deflate for the local JPEG stream reduced median 1080p send time to about 0.10 ms. The stage timings overlap across frames and cannot be added to predict a native end-to-end speedup.

| Scenario | Baseline FPS | Deflate off | Pacing change | Both |
|---|---:|---:|---:|---:|
| 720p preview | 26.3 | 27.9 | 29.7 | 30.0 |
| 1080p preview | 23.4 | 25.6 | 30.0 | 29.7 |
| 720p centered chessboard | 21.1 | 22.6 | 23.8 | 23.8 |
| 1080p centered chessboard | 19.3 | 21.5 | 23.8 | 24.1 |
| 1080p peripheral chessboard | 19.1 | Unmeasured | Unmeasured | 23.8 |
| 1080p ChArUco | 18.6 | Unmeasured | Unmeasured | 24.1 |

Native OpenCV accounted for roughly 97–99% of measured chessboard detection time. A separate 60-call probe at 1080p attributed 99.7% of ChArUco detection time to `detectBoard`, with about 0.075 ms around that call. A rough 0–5% speedup estimate for a direct language port remains unverified. No C++ implementation was timed. Compare complete pipelines before committing to a rewrite.

## 6. Validation and rollout

### Proposed engineering targets

These are candidate targets for representative hardware. Define the camera models, pixel formats, exposure, host, GPU and workload before treating them as release criteria.

| Area | Proposed target | Evidence to collect |
|---|---|---|
| Single camera | 1080p60 and 4K30 as separate modes | Capture, detect and present rates reported independently |
| Multi-camera | Four simultaneous 1080p30 streams | Per-device sequence gaps, skew, bus load and CPU/GPU use |
| Responsiveness | Preview P95 below 50 ms and UI at 60 FPS | Sensor-to-display test plus timestamped software stages |
| Integrity | Zero silently lost accepted observations | Reconcile capture decisions, stored images, paired poses and rejection reasons |
| Stability | 24-hour continuous run | Memory growth, queue depths, drop counts and recovery after disconnect |
| Reproducibility | Results within agreed numerical tolerances | Golden datasets, transform direction checks and independent validation |

### Implementation sequence

1. **Freeze a comparison dataset.** Record camera frames, poses, metadata and reference outputs for pinhole, fisheye, both hand-eye arrangements and rigid links. Include board loss, motion blur, peripheral views and missing poses. Agree on tolerances for corners, intrinsics, distortion, reprojection, translation and rotation before comparison.
2. **Reproduce the baseline.** Measure current and optimized sender behavior on identical inputs. Log time at capture, detection start/end, encode, send, decode, draw and presentation. Report P50/P95/P99, CPU, GPU, memory and frame gaps. Repeat longer runs on actual deployment hardware.
3. **Build the first native path.** Implement replay, one camera adapter, one preview, detection, a guidance overlay and a durable capture. Verify that stale detections and slow storage cannot corrupt observations. Compare against the optimized baseline with matching resolutions and frame caps.
4. **Review the architecture.** Evaluate numerical parity, operator workflow, latency, resource use, packaging and driver support on x86-64 and ARM64. Record a decision on Qt versus the React hybrid. Check Qt module licensing and redistribution requirements before distributing builds.
5. **Expand by workflow.** Port and validate pinhole, fisheye, hand-eye and rigid-link solving one at a time. Preserve bilingual guides, voice assets, existing datasets, keyboard shortcuts and export compatibility. Add synchronized multi-camera and optional robotics adapters after single-camera integrity is proven.
6. **Qualify deployment.** Exercise native builds for all four targets. Test camera disconnect, clock discontinuity, crop changes, slow disks, restart recovery, invalid datasets and sustained load. Retain the existing application until the replacement meets the agreed criteria.

### Source map for the next session

| Concern | Current implementation |
|---|---|
| Capture, clipping and frame publication | [opencv.py](../backend/app/sources/opencv.py) |
| WebSocket pacing, detection and transport | [routes.py](../backend/app/api/routes.py) and [main.py](../backend/app/main.py) |
| Live versus full-resolution detection | [_io.py](../backend/app/calib/_io.py) |
| Solvers, pose pairing and data contracts | [calib](../backend/app/calib), [models.py](../backend/app/models.py) |
| Preview and overlays | [LivePreview.jsx](../renderer/src/components/LivePreview.jsx), [LiveDetectedFrame.jsx](../renderer/src/components/LiveDetectedFrame.jsx) |
| Workflows and deployment | [tabs](../renderer/src/tabs), [README](../README.md), [CI](../.github/workflows/ci.yml) |

## 7. Starter prompt for a future build session

> Read this handoff and inspect the current SailorMoonQ/Calibration checkout. Start with a separate C++20 and Qt Quick prototype alongside the existing app. Build the first replay-to-preview-to-saved-observation path described in section 1. Compare it against the optimized Python and React baseline on identical inputs. Keep existing workflows and exports working. Report measurements, numerical differences and unresolved hardware dependencies before expanding the migration.
