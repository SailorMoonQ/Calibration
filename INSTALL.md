# Installing Calibration Workbench

## Choose a native package

Choose the package for your CPU from a local build or a matching release. The desktop app includes its own backend. Installing Python is only necessary for source development or external SDKs.

| System | Package | First launch |
| --- | --- | --- |
| Windows x64 | `*-windows-x64-setup.exe` or `*-windows-x64-portable.exe` | Run the installer or launch the portable executable directly. The builds are unsigned. |
| Linux x86-64 | `*-x86_64.AppImage` | Make the file executable and launch it. |
| Linux ARM64 | `*-arm64.AppImage` | Use the ARM64 file on a 64-bit Linux desktop. |
| macOS Intel | `*-macOS-x64.dmg` | Mount the disk image and drag the app to Applications. |
| macOS Apple silicon | `*-macOS-arm64.dmg` | Use the native ARM64 build. |

The macOS configuration uses ad hoc signing without Apple notarization. macOS or Windows may flag downloaded builds. Verify the build source before opening the app.

On Linux, from a directory containing the matching AppImage:

```sh
arch=$(uname -m | sed 's/aarch64/arm64/')
chmod +x ./Calibration_Workbench-*-"$arch".AppImage
./Calibration_Workbench-*-"$arch".AppImage
```

## Camera and data access

- On Windows, enable camera access for desktop apps. On macOS, grant Camera access to Calibration Workbench. Allow microphone access only if you use voice input.
- On Linux, check read/write access to the relevant `/dev/video*` node. Install `v4l-utils` for driver controls, automatic exposure tuning and advertised resolution lists.
- After connecting or unplugging a camera, use **Rescan** and confirm the camera selection. Close other apps that hold exclusive access to the device.
- Choose a writable dataset folder for image capture. Packaged Link recordings default to `Calibration Workbench/dataset` under the user's Documents folder. Source launches use the repository's `dataset/`. Set `CALIB_DATASET_ROOT` to an absolute path to redirect automatic recordings. Explicit save dialogs still use the chosen path.

## Optional ROS 2 and tracker integrations

The packaged runtime is isolated. To add hardware SDKs, use a checkout matching the app version, install [backend dependencies](backend/requirements.txt) into a separate environment, and point `CALIB_PYTHON` at that interpreter. The app then runs the Python sources bundled with the package. Unset the variable to return to the bundled runtime.

For example, on Linux with ROS 2 Humble and its matching Python 3.10, start from the repository root.

```bash
sudo apt install python3.10-venv ros-humble-rclpy ros-humble-cv-bridge ros-humble-sensor-msgs
source /opt/ros/humble/setup.bash
python3.10 -m venv backend/.venv
source backend/.venv/bin/activate
python -m pip install -r backend/requirements.txt
python -c "import rclpy, cv_bridge, sensor_msgs.msg"
export CALIB_PYTHON="$PWD/backend/.venv/bin/python"
```

Launch the AppImage from the same shell. Select **ros2** and a CompressedImage topic. The requirements keep NumPy below 2 for the Humble `cv_bridge` ABI. Use the version of Python that matches the installed ROS distribution.

For a tracker, activate the appropriate environment and install the adapter before launching. Each SDK has its own platform and hardware requirements.

### SteamVR / Vive

Install SteamVR and start it. The Triad adapter is a source submodule. From the repository root on Linux or macOS:

```bash
git submodule update --init third_party/triad_openvr
python -m pip install -e "./backend[steamvr]"
export PYTHONPATH="$PWD/third_party/triad_openvr${PYTHONPATH:+:$PYTHONPATH}"
export CALIB_PYTHON="$PWD/backend/.venv/bin/python"
python -c "import triad_openvr"
```

### Quest 3 / 3S

Install `adb` and the OculusReader teleop APK. From the repository root:

```bash
git submodule update --init third_party/oculus_reader
python -m pip install -e "./backend[oculus]" ./third_party/oculus_reader
export CALIB_PYTHON="$PWD/backend/.venv/bin/python"
```

### PICO tracker (XRoboToolkit)

`xrobotoolkit_sdk` is built from the source submodule.

1. **Headset:** install the XRoboToolkit client APK on the PICO
   (`adb install <client>.apk`) and launch it.
2. **PC Service:** build and run `XRoboToolkit-PC-Service` (the daemon that
   receives poses from the headset). Start one instance before
   connecting from the Workbench.
3. **Python module:** initialize the submodule and build it into the backend's
   Python environment. The pybind module links a native `libPXREARobotSDK.so`
   that you build from the PC-Service repo first:
   ```bash
   git submodule update --init third_party/XRoboToolkit-PC-Service-Pybind
   cd third_party/XRoboToolkit-PC-Service-Pybind

   # 1. build the native SDK lib
   mkdir -p tmp && cd tmp
   git clone https://github.com/XR-Robotics/XRoboToolkit-PC-Service.git
   (cd XRoboToolkit-PC-Service/RoboticsService/PXREARobotSDK && bash build.sh)
   cd ..

   # 2. stage the header + lib the pybind build expects
   mkdir -p lib include
   cp tmp/XRoboToolkit-PC-Service/RoboticsService/PXREARobotSDK/PXREARobotSDK.h include/
   cp -r tmp/XRoboToolkit-PC-Service/RoboticsService/PXREARobotSDK/nlohmann include/nlohmann/
   cp tmp/XRoboToolkit-PC-Service/RoboticsService/PXREARobotSDK/build/libPXREARobotSDK.so lib/

   # 3. build the Python module into the backend venv
   ../../backend/.venv/bin/pip install pybind11
   ../../backend/.venv/bin/python setup.py install
   ```
   Build prereqs: `cmake` (≥3.1), a C++17 compiler, and the Python dev headers
   (`python3-dev`). The installed module embeds an RPATH to the `lib/` above, so
   keep the submodule's `lib/libPXREARobotSDK.so` in place after building.
4. **Verify:** `backend/.venv/bin/python -c "import xrobotoolkit_sdk; print('ok')"`
   should print `ok` (importable without hardware). With the PC Service running
   and a headset connected, `xrobotoolkit_sdk.init()` then connects to the stream.

In the app, pick **PICO** as the tracker source (Hand-Eye) or slot backend
(Link). Devices: `pico_ctrl_l`, `pico_ctrl_r`, `pico_hmd`. No adb-IP field is
needed. The PC Service owns the headset link.
