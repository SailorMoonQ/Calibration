# Calibration Workbench

A desktop app for pinhole, fisheye, hand-eye and rigid-link calibration. Capture images, inspect detections and residuals, and export calibration results as YAML or JSON. The interface supports English and Chinese.

## Desktop builds

| System | CPU | Package | Live camera |
| --- | --- | --- | --- |
| Windows | x86-64 | Setup or portable EXE | DirectShow |
| Linux | x86-64, ARM64 | AppImage per architecture | V4L2 |
| macOS | Apple silicon (ARM64) | DMG | AVFoundation |

Each native build includes Electron, the renderer, fonts and a Python/OpenCV runtime. Ordinary camera and dataset workflows run offline without installing Python or Node.js. Exposure presets, automatic tuning and driver mode enumeration require Linux V4L2 and `v4l2-ctl`. ROS 2 and tracker SDKs use a separate Python environment.

See [installation and optional hardware](INSTALL.md) for permissions, save locations, signing status and SDK setup.

## Live capture guides

Enable **Settings > Voice > spoken prompts** for offline guidance in the interface language. The 24 English cues were generated with OpenAI Sound and edited for short, independent playback. Chinese uses the existing Mandarin clips, with visual instructions for additional steps. Phone voice control is separate.

- **Pinhole** uses an 8 × 5 grid. Select **coverage sweep** for a suggested row and column or **guided steps** to follow 17 poses with two distinct shots per step. At least three detected corners are needed for a region to count.
- **Fish-eye** uses a 17-region polar dial. The same guided steps use lens-specific distance and angle thresholds. For either lens, choose a camera and dataset folder, then turn on **auto-capture** for hands-free steering and capture.
- **Hand-Eye** offers **pose guide** in live view. Choose a folder and connect a live tracker. Keep the board fixed for eye-in-hand or the camera fixed for eye-to-hand. The first saved pair sets the reference. Green marks show sampled rotation directions and amber suggests a missing axis. The guide is passive and never commands motion.

In pose guide, auto-capture requires a detectable board, a tracker reading within 200 ms, a 500 ms steady hold and at least 12° separation from each saved rotation. Coverage reflects pairs saved in this session. Check the solve residuals to assess accuracy. Use **free capture** for image-only sessions or existing pose files.

## Development

Use Node.js 24 and CPython 3.12 with the same architecture as the target. Run these commands at the repository root. Python 3.10 and 3.11 are also supported for source development.

On Linux or macOS, create and activate a virtual environment.

```sh
python3.12 -m venv backend/.venv
source backend/.venv/bin/activate
```

On Windows, use PowerShell.

```powershell
py -3.12 -m venv backend\.venv
.\backend\.venv\Scripts\Activate.ps1
```

Then install dependencies and start the desktop app.

```sh
python -m pip install -e "./backend[dev]"
npm ci
npm run dev
```

For a quick source launch on Linux or macOS, `./scripts/dev.sh` uses `python3` to create the environment if missing, installs runtime dependencies, and starts the app. Restart after backend changes. Vite reloads the renderer automatically.

## Tests and packaging

Run from the repository root with the environment activated. Build separately on each OS and CPU architecture, since PyInstaller freezes the host Python runtime. Use a clean virtual environment for packaging.

```sh
python -m ruff check backend
python -m pytest -q backend/tests
npm run lint
npm test
npm run build
npm run smoke
```

`npm run build` checks translations, builds the renderer, freezes the backend into `backend/dist/calib-backend/`, and packages the native app under `dist/`. The platform aliases are `build:linux`, `build:win` and `build:mac`. Local builds never publish releases.

`npm run smoke` launches the unpacked app with a temporary profile and dataset. It tests startup, native camera discovery, a WebSocket heartbeat, ChArUco detection, Unicode paths, recording, the solver shortcut and navigation. On headless Linux use `xvfb-run -a npm run smoke`. To exercise an AppImage directly, pass its path after `npm run smoke --`.

[CI](.github/workflows/ci.yml) runs the checks on four native runners. The [release workflow](.github/workflows/release.yml) reuses those jobs for version tags and checks that all five installers exist before publishing.

## Runtime

- [Electron](electron/main.js) manages the desktop window, native dialogs and keyboard conventions. [The launcher](electron/sidecar.js) starts one loopback service on an available port, waits for its health check and stops it on quit.
- [The renderer](renderer/src) uses local HTTP and WebSocket connections. Use Ctrl+Enter to solve, Ctrl+S to save and Ctrl+Comma for settings. On macOS use Command in place of Ctrl.
- [The backend](backend/app) performs camera capture, detection and solving. Preview and solve share up to 256 full-resolution detection results keyed by image content and board parameters. The cache keeps corner coordinates, never decoded images.
