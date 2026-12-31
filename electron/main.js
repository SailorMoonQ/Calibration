const { app, BrowserWindow, Menu, dialog, ipcMain, shell, screen, session } = require('electron');
const path = require('path');
const { startSidecar, stopSidecar } = require('./sidecar');

const isDev = !app.isPackaged && process.env.NODE_ENV === 'development';
let mainWindow = null;
let backend = null;

async function createWindow() {
  // Idempotent: on macOS `activate` re-creates the window while the sidecar
  // from the first launch is still running.
  if (!backend) {
    const datasetRoot = app.isPackaged
      ? path.join(app.getPath('documents'), 'Calibration Workbench', 'dataset')
      : undefined;
    backend = await startSidecar({ isDev, datasetRoot });
  }

  // Voice commands use the browser SpeechRecognition / getUserMedia, which
  // require microphone permission. The page is loaded over file:// (packaged)
  // or localhost (dev), so Electron's default handler denies the mic request
  // and the renderer sees a `not-allowed` error. Grant audio capture here.
  const grantMic = (permission) => permission === 'media' || permission === 'audioCapture';
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(grantMic(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => grantMic(permission));

  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' },
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }

  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  mainWindow = new BrowserWindow({
    width: Math.min(width, 1600),
    height: Math.min(height, 1000),
    minWidth: Math.min(width, 1024),
    minHeight: Math.min(height, 640),
    backgroundColor: '#0f1216',
    title: 'Calibration Workbench',
    autoHideMenuBar: true,
    // Frameless: no native OS title bar. The in-app Topbar doubles as the
    // window drag handle (see .topbar in app.css).
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.on('will-navigate', (e, url) => {
    e.preventDefault();
    if (url.startsWith('https://')) shell.openExternal(url);
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  if (isDev) {
    await mainWindow.loadURL('http://127.0.0.1:5173');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    await mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => { mainWindow = null; });
}

ipcMain.handle('backend:info', () => backend ? { port: backend.port, baseUrl: `http://127.0.0.1:${backend.port}` } : null);

// Window controls for the frameless window — the in-app Topbar buttons drive these.
ipcMain.handle('window:minimize', () => { mainWindow?.minimize(); });
ipcMain.handle('window:toggleMaximize', () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) { mainWindow.unmaximize(); return false; }
  mainWindow.maximize();
  return true;
});
ipcMain.handle('window:close', () => { mainWindow?.close(); });

ipcMain.handle('dialog:pickFolder', async (_evt, defaultPath) => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Select calibration dataset folder',
    defaultPath: defaultPath || undefined,
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

ipcMain.handle('dialog:pickSaveFile', async (_evt, { defaultPath, filters } = {}) => {
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'Save calibration',
    defaultPath: defaultPath || 'calibration.yaml',
    filters: filters || [
      { name: 'Calibration (YAML / JSON)', extensions: ['yaml', 'yml', 'json'] },
      { name: 'YAML', extensions: ['yaml', 'yml'] },
      { name: 'JSON', extensions: ['json'] },
    ],
  });
  if (res.canceled || !res.filePath) return null;
  return res.filePath;
});

ipcMain.handle('shell:openPath', async (_evt, p) => {
  if (!p) return 'no path';
  return shell.openPath(p);  // returns '' on success, error string otherwise
});

ipcMain.handle('dialog:pickOpenFile', async (_evt, { defaultPath, filters } = {}) => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Load calibration',
    defaultPath: defaultPath || undefined,
    properties: ['openFile'],
    filters: filters || [
      { name: 'Calibration (YAML / JSON)', extensions: ['yaml', 'yml', 'json'] },
      { name: 'YAML', extensions: ['yaml', 'yml'] },
      { name: 'JSON', extensions: ['json'] },
    ],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

let starting = null;
function startApp() {
  if (starting) return starting;
  starting = createWindow().catch((err) => {
    console.error('startup failed:', err);
    dialog.showErrorBox('Calibration Workbench failed to start', String(err.message || err));
    app.quit();
  }).finally(() => { starting = null; });
  return starting;
}

app.whenReady().then(startApp);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) startApp();
});

// stopSidecar resolves only once the backend process is gone; hold the quit
// until then so the Python sidecar can't outlive the app.
let sidecarStopped = false;
app.on('before-quit', (e) => {
  if (sidecarStopped) return;
  e.preventDefault();
  stopSidecar().then(() => {
    sidecarStopped = true;
    app.quit();
  });
});
