const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { resolveBackendCommand } = require('./sidecar');

const resourcesPath = path.resolve('Program Files', '标定', 'resources');
const cwd = path.join(resourcesPath, 'backend');

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`${platform} launches the packaged executable directly`, () => {
    const binary = platform === 'win32' ? 'calib-backend.exe' : 'calib-backend';
    assert.deepEqual(resolveBackendCommand({ resourcesPath, platform }), {
      cmd: path.join(cwd, 'runtime', binary), args: [], cwd,
    });
  });
}

test('the external interpreter runs bundled source without writing into resources', () => {
  const python = path.resolve('Python 3', 'python.exe');
  assert.deepEqual(resolveBackendCommand({ resourcesPath, python }), {
    cmd: python, args: ['-B', '-X', 'utf8', '-m', 'app.main'], cwd,
  });
});

test('development uses the checkout and honors the interpreter override', () => {
  const launch = resolveBackendCommand({ isDev: true, python: 'python3.10' });
  assert.equal(launch.cmd, 'python3.10');
  assert.equal(launch.cwd, path.resolve(__dirname, '..', 'backend'));
});
