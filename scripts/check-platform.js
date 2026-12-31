const { accessSync, constants } = require('node:fs');
const { join } = require('node:path');
const { Arch } = require('electron-builder');

// The PyInstaller runtime belongs to the build host. A cross-build would ship
// a working Electron shell with a backend that cannot start on the target.
module.exports = ({ electronPlatformName, arch, packager }) => {
  if (electronPlatformName === 'darwin' && arch !== Arch.arm64) {
    throw new Error('macOS builds require Apple silicon (arm64).');
  }
  if (electronPlatformName !== process.platform || Arch[arch] !== process.arch) {
    throw new Error(`Build on a native ${electronPlatformName}/${Arch[arch]} host with matching Node and Python.`);
  }
  const binary = process.platform === 'win32' ? 'calib-backend.exe' : 'calib-backend';
  accessSync(join(packager.projectDir, 'backend/dist/calib-backend', binary), constants.X_OK);
};
