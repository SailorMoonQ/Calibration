// Exercise the installed layout, IPC, renderer, and native sidecar as one app.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';

const suffix = process.arch === 'arm64' ? '-arm64' : '';
const product = 'Calibration Workbench';
const executable = {
  darwin: join('mac' + suffix, product + '.app', 'Contents', 'MacOS', product),
  linux: join('linux' + suffix + '-unpacked', 'calibration-workbench'),
  win32: join('win-unpacked', product + '.exe'),
}[process.platform];

const scratch = await mkdtemp(join(tmpdir(), 'calib-smoke-'));
const dataset = join(scratch, '校准 images');
const errors = [];
let app;
try {
  const env = { ...process.env, CALIB_DATASET_ROOT: dataset };
  delete env.CALIB_PYTHON;
  delete env.NODE_ENV;
  app = await electron.launch({
    executablePath: process.argv[2] ? resolve(process.argv[2]) : resolve('dist', executable),
    args: ['--disable-gpu', '--user-data-dir=' + join(scratch, 'profile')],
    env,
    timeout: 45000,
  });
  app.process().stderr.on('data', data => process.stderr.write(data));
  const page = await app.firstWindow({ timeout: 45000 });
  page.on('pageerror', err => errors.push(err.message));
  await page.locator('.tab').first().waitFor();
  assert.equal(await page.locator('.tab').count(), 6);
  const version = await app.evaluate(({ app }) => app.getVersion());
  const png = join(dataset, 'board 目标.png');
  const result = await page.evaluate(async (path) => {
    const { baseUrl } = await window.calib.getBackend();
    async function json(route, body) {
      const response = await fetch(baseUrl + route, body && {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(route + ' ' + await response.text());
      return response.json();
    }
    const health = await json('/health');
    const { cameras } = await json('/stream/devices');
    const board = { type: 'charuco', cols: 7, rows: 5, square: 0.025, marker: 0.019, dictionary: 'DICT_4X4_50' };
    await json('/board/export', { ...board, board_type: board.type, path, dpi: 150 });
    const detection = await json('/detect/file', { path, board });
    const calibrationPath = path + '.yaml';
    await json('/calibration/save', {
      path: calibrationPath, kind: 'intrinsics', board,
      result: { ok: true, rms: 0.12, K: [[900,0,320], [0,900,240], [0,0,1]] },
    });
    const calibration = await json('/calibration/load', { path: calibrationPath });
    const recording = await json('/recording/save', {
      session: 'trial', name: 'A', kind: 'vive',
      samples: [{ ts: 1, T: [[1,0,0,0], [0,1,0,0], [0,0,1,0], [0,0,0,1]] }],
    });
    const heartbeat = await new Promise((resolve, reject) => {
      const ws = new WebSocket(baseUrl.replace('http:', 'ws:') + '/stream');
      const timer = setTimeout(() => reject(new Error('No WebSocket heartbeat')), 5000);
      ws.onerror = () => reject(new Error('WebSocket connection failed'));
      ws.onmessage = ({ data }) => {
        clearTimeout(timer);
        ws.close();
        resolve(JSON.parse(data).type);
      };
    });
    return { health, cameras, detection, calibration, recording, heartbeat };
  }, png);
  assert.equal(result.health.version, version);
  assert.ok(Array.isArray(result.cameras));
  assert.equal(result.detection.corners.length, 24);
  assert.equal(result.calibration.data.board.dictionary, 'DICT_4X4_50');
  assert.equal(result.calibration.data.board.marker, 0.019);
  assert.equal(result.heartbeat, 'heartbeat');
  assert.equal(result.recording.path, join(dataset, 'trial', 'A.json'));
  assert.equal(JSON.parse(await readFile(result.recording.path, 'utf8')).meta.n, 1);

  await page.locator('.topbar .seg button').first().click();
  const left = page.locator('.rail').first();
  await left.getByRole('button', { name: 'charuco', exact: true }).click();
  const inputs = left.locator('input[type="number"]');
  for (const [i, value] of ['7', '5', '0.025', '0.019'].entries()) {
    await inputs.nth(i).fill(value);
  }
  await left.locator('select').filter({ has: page.locator('option[value="DICT_4X4_50"]') }).selectOption('DICT_4X4_50');
  const detected = page.waitForResponse(r => r.url().endsWith('/detect/file'), { timeout: 10000 });
  await left.locator('input[placeholder]').first().fill(dataset);
  const preview = await detected;
  assert.equal(preview.request().postDataJSON().board.dictionary, 'DICT_4X4_50');
  assert.equal((await preview.json()).corners.length, 24);
  const solved = page.waitForResponse(r => r.url().endsWith('/calibrate/intrinsics'), { timeout: 10000 });
  await page.keyboard.press('ControlOrMeta+Enter');
  const solve = await solved;
  assert.equal(solve.request().postDataJSON().board.dictionary, 'DICT_4X4_50');
  assert.match((await solve.json()).message, /got 1 /);

  for (const tab of await page.locator('.tab').all()) {
    await tab.click();
    await page.locator('.workspace').waitFor();
  }
  await page.locator('.settings-anchor').first().locator('button').first().click();
  await page.locator('.tools-item').click();
  await page.locator('.boardgen-canvas img').waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
  console.log('Packaged smoke test passed', result.health);
} finally {
  await app?.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
}
