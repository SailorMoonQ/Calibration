const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

let proc = null;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, signal) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
      });
      if (res.ok && (await res.json()).ok) return;
    } catch {
      // The socket only starts listening after the Python imports finish.
    }
    await delay(100, undefined, { signal });
  }
  throw new Error('Calibration backend did not become ready within 30 seconds.');
}

function resolveBackendCommand({ isDev, resourcesPath, python, platform = process.platform }) {
  const cwd = path.join(isDev ? path.resolve(__dirname, '..') : resourcesPath, 'backend');
  if (python || isDev) {
    // An explicit interpreter lets the source backend use ROS or vendor SDKs.
    const windows = platform === 'win32';
    const venv = path.join(cwd, '.venv', windows ? 'Scripts/python.exe' : 'bin/python');
    const cmd = python || (fs.existsSync(venv) ? venv : windows ? 'python' : 'python3');
    return { cmd, args: ['-B', '-X', 'utf8', '-m', 'app.main'], cwd };
  }

  const binary = platform === 'win32' ? 'calib-backend.exe' : 'calib-backend';
  return { cmd: path.join(cwd, 'runtime', binary), args: [], cwd };
}

async function startSidecar({ isDev, datasetRoot }) {
  const port = await getFreePort();
  const python = process.env.CALIB_PYTHON;
  const { cmd, args, cwd } = resolveBackendCommand({ isDev, resourcesPath: process.resourcesPath, python });
  const env = { ...process.env, CALIB_PORT: String(port), CALIB_HOST: '127.0.0.1' };
  if (datasetRoot) env.CALIB_DATASET_ROOT ||= datasetRoot;
  if (!isDev && !python) {
    delete env.PYTHONPATH;
    delete env.PYTHONHOME;
  }

  const child = spawn(cmd, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  proc = child;
  let diagnostics = '';
  child.stdout.on('data', (b) => process.stdout.write(`[backend] ${b}`));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (s) => {
    diagnostics = (diagnostics + s).slice(-1500);
    process.stderr.write(`[backend] ${s}`);
  });
  const died = new Promise((_resolve, reject) => {
    child.once('error', (err) => {
      if (proc === child) proc = null;
      reject(new Error(`Failed to start ${cmd}: ${err.message}`));
    });
    child.once('exit', (code, signal) => {
      if (proc === child) proc = null;
      reject(new Error(`Backend exited (${signal || code}).\n${diagnostics.trim()}`));
    });
  });

  const controller = new AbortController();
  try {
    await Promise.race([waitForHealth(port, controller.signal), died]);
    return { port };
  } catch (err) {
    await stopSidecar();
    throw err;
  } finally {
    controller.abort();
  }
}

function stopSidecar() {
  const child = proc;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
    child.once('close', () => {
      clearTimeout(killTimer);
      resolve();
    });
    child.kill();
  });
}

module.exports = { resolveBackendCommand, startSidecar, stopSidecar };
