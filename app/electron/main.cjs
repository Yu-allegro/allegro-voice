const { app, BrowserWindow, dialog, ipcMain, protocol, safeStorage, shell } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');

const GITHUB_RELEASE_API = 'https://api.github.com/repos/Yu-allegro/allegro-voice/releases/latest';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.moc3': 'application/octet-stream',
  '.wav': 'audio/wav',
};

const appRoot = path.resolve(__dirname, '..');
const isSmokeTest =
  process.env.ALLEGRO_VOICE_SMOKE_TEST === '1' || process.env.SEKAI_VOICE_SMOKE_TEST === '1';

if (isSmokeTest) {
  const smokeUserData = path.resolve(appRoot, '..', '.cache', 'smoke-userdata');
  fs.mkdirSync(smokeUserData, { recursive: true });
  app.setPath('userData', smokeUserData);
}

const bundledDistDir = path.join(appRoot, 'dist');
const pkgJson = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf-8'));

function userPaths() {
  const base = app.getPath('userData');
  const defaultOut = path.join(app.getPath('videos'), 'AllegroVoice');
  return {
    base,
    configFile: path.join(base, 'config.json'),
    cacheDir: path.join(base, 'data-cache'),
    otaDir: path.join(base, 'ota'),
    otaMetaFile: path.join(base, 'ota', 'meta.json'),
    updatesDir: path.join(base, 'updates'),
    defaultOutputDir: defaultOut,
  };
}

function safeJoin(rootDir, relPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relPath || '');
  } catch {
    return null;
  }
  const cleanRel = decoded.replace(/^\/+/, '').replace(/\\/g, '/');
  const resolved = path.resolve(rootDir, cleanRel || 'index.html');
  const rootResolved = path.resolve(rootDir);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    return null;
  }
  return resolved;
}

function isInsideDir(parentDir, targetPath) {
  const parent = path.resolve(parentDir);
  const resolved = path.resolve(targetPath);
  return resolved.startsWith(parent + path.sep);
}

function compareSemver(a, b) {
  const pa = String(a || '0.0.0')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0')
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

function sanitizeVersionToken(version) {
  const trimmed = String(version || '').trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function isSameOrigin(targetUrl, serverBase) {
  if (!targetUrl || !serverBase) return false;
  try {
    return new URL(targetUrl).origin === new URL(serverBase).origin;
  } catch {
    return false;
  }
}

function migrateLegacyUserData() {
  if (isSmokeTest) return;
  const { base, configFile } = userPaths();
  if (fs.existsSync(configFile)) return;
  const appDataRoot = path.dirname(base);
  const legacyConfig = ['sekai-voice-app', 'SekaiVoice']
    .map((dir) => path.join(appDataRoot, dir, 'config.json'))
    .find((fp) => fs.existsSync(fp));
  if (!legacyConfig) return;
  try {
    const raw = JSON.parse(fs.readFileSync(legacyConfig, 'utf-8'));
    if (!raw || typeof raw !== 'object') return;
    if (typeof raw.localServerDir === 'string' && raw.localServerDir && !fs.existsSync(raw.localServerDir)) {
      raw.localServerDir = '';
    }
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(raw, null, 2), 'utf-8');
  } catch {
    // ignore malformed legacy config
  }
}

function readOtaMeta() {
  const { otaDir, otaMetaFile } = userPaths();
  try {
    if (!fs.existsSync(otaMetaFile)) return null;
    const meta = JSON.parse(fs.readFileSync(otaMetaFile, 'utf-8'));
    const shellVer = pkgJson.version || '1.1.0';
    const validVersion = meta && compareSemver(meta.version, shellVer) > 0;
    const validPath =
      meta &&
      typeof meta.activeDir === 'string' &&
      isInsideDir(otaDir, meta.activeDir) &&
      fs.existsSync(path.join(meta.activeDir, 'index.html'));
    if (validVersion && validPath) {
      return meta;
    }
    fs.rmSync(otaMetaFile, { force: true });
  } catch {
    // ignore corrupt meta
  }
  return null;
}

function loadConfigFromDisk() {
  const { configFile, defaultOutputDir } = userPaths();
  const defaults = {
    serverUrl: '',
    username: '',
    password: '',
    updateManifestUrl: '',
    localServerDir: '',
    ffmpegPath: '',
    outputDir: defaultOutputDir,
  };
  try {
    if (!fs.existsSync(configFile)) return defaults;
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
    let password = typeof raw.password === 'string' ? raw.password : '';
    if (!password && typeof raw.passwordEnc === 'string' && safeStorage.isEncryptionAvailable()) {
      try {
        password = safeStorage.decryptString(Buffer.from(raw.passwordEnc, 'base64'));
      } catch {
        password = '';
      }
    }
    return {
      ...defaults,
      ...raw,
      password,
    };
  } catch {
    return defaults;
  }
}

function saveConfigToDisk(cfg) {
  const { base, configFile, defaultOutputDir } = userPaths();
  fs.mkdirSync(base, { recursive: true });
  const toSave = {
    serverUrl: cfg.serverUrl || '',
    username: cfg.username || '',
    updateManifestUrl: cfg.updateManifestUrl || '',
    localServerDir: cfg.localServerDir || '',
    ffmpegPath: cfg.ffmpegPath || '',
    outputDir: cfg.outputDir || defaultOutputDir,
  };
  if (cfg.password) {
    if (safeStorage.isEncryptionAvailable()) {
      toSave.passwordEnc = safeStorage.encryptString(cfg.password).toString('base64');
    } else {
      toSave.password = cfg.password;
    }
  }
  fs.writeFileSync(configFile, JSON.stringify(toSave, null, 2), 'utf-8');
}

function buildBasicAuth(username, password) {
  if (!username && !password) return undefined;
  return 'Basic ' + Buffer.from(`${username}:${password}`, 'utf-8').toString('base64');
}

function resolveManifestUrl(cfg) {
  const custom = (cfg.updateManifestUrl || '').trim();
  if (custom) return custom;
  const base = (cfg.serverUrl || '').trim().replace(/\/+$/, '');
  return base ? `${base}/allegro-voice-updates/manifest.json` : '';
}

function resolveBackendLaunch() {
  const binName = process.platform === 'win32' ? 'allegro-voice-backend.exe' : 'allegro-voice-backend';
  if (app.isPackaged) {
    const packagedBin = path.join(process.resourcesPath, 'backend', binName);
    if (fs.existsSync(packagedBin)) {
      return { cmd: packagedBin, prefixArgs: [], cwd: path.dirname(packagedBin) };
    }
  }
  if (process.env.ALLEGRO_VOICE_USE_FROZEN === '1') {
    const devFrozenBin = path.resolve(appRoot, '..', 'backend', 'dist', 'allegro-voice-backend', binName);
    if (fs.existsSync(devFrozenBin)) {
      return { cmd: devFrozenBin, prefixArgs: [], cwd: path.dirname(devFrozenBin) };
    }
  }

  const scriptPath = app.isPackaged
    ? path.join(process.resourcesPath, 'backend', 'sekai_voice_backend.py')
    : path.resolve(appRoot, '..', 'backend', 'sekai_voice_backend.py');
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`未找到后台服务程序：${scriptPath}`);
  }

  const candidates = [];
  const envPy = (process.env.ALLEGRO_VOICE_PYTHON || process.env.PYTHON || '').trim();
  if (envPy) candidates.push([envPy, []]);
  candidates.push(['python', []]);
  if (process.platform === 'win32') {
    candidates.push(['py', ['-3']]);
  } else {
    candidates.push(['python3', []]);
  }

  for (const [cmd, prefix] of candidates) {
    const probe = spawnSync(cmd, [...prefix, '-c', 'import sys; assert sys.version_info >= (3, 10)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (!probe.error && probe.status === 0) {
      return { cmd, prefixArgs: [...prefix, scriptPath], cwd: path.dirname(scriptPath) };
    }
  }

  throw new Error('未找到可用的 Python 3.10+ 运行环境。如使用源码运行，请先安装 Python 3 并执行 pip install -r backend/requirements.txt。');
}

let backendProc = null;
let backendConn = null;

function stopBackend() {
  const proc = backendProc;
  const conn = backendConn;
  backendProc = null;
  backendConn = null;

  if (conn) {
    try {
      void fetch(`${conn.baseUrl}/api/shutdown`, {
        method: 'POST',
        headers: { 'X-AllegroVoice-Token': conn.token },
        signal: AbortSignal.timeout(800),
      }).catch(() => undefined);
    } catch {
      // ignore shutdown ping errors
    }
  }

  if (!proc) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
}

function startBackend() {
  let launch;
  try {
    launch = resolveBackendLaunch();
  } catch (err) {
    return Promise.reject(err);
  }

  const { cacheDir } = userPaths();
  const cfg = loadConfigFromDisk();
  const token = crypto.randomBytes(24).toString('hex');

  return new Promise((resolve, reject) => {
    const args = [
      ...launch.prefixArgs,
      '--port', '0',
      '--cache-dir', cacheDir,
      '--local-server-dir', cfg.localServerDir || '',
    ];
    if (cfg.ffmpegPath) {
      args.push('--ffmpeg-path', cfg.ffmpegPath);
    }

    const childEnv = {
      ...process.env,
      ALLEGRO_VOICE_TOKEN: token,
      ...(cfg.ffmpegPath ? { ALLEGRO_VOICE_FFMPEG: cfg.ffmpegPath } : {}),
    };

    const proc = spawn(launch.cmd, args, {
      cwd: launch.cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    backendProc = proc;

    let buf = '';
    let errBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        stopBackend();
        reject(new Error(`后台服务启动超时：${errBuf || '无输出'}`));
      }
    }, 20000);

    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        backendProc = null;
        reject(new Error(`无法启动后台服务：${err.message}`));
      }
    });

    proc.stdout.on('data', (chunk) => {
      if (settled) return;
      buf += chunk.toString('utf-8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.startsWith('READY ')) {
          try {
            const info = JSON.parse(line.slice(6));
            settled = true;
            buf = '';
            clearTimeout(timer);
            backendConn = {
              baseUrl: `http://127.0.0.1:${info.port}`,
              token,
              pid: info.pid,
            };
            resolve(backendConn);
            return;
          } catch (err) {
            settled = true;
            buf = '';
            clearTimeout(timer);
            stopBackend();
            reject(err);
            return;
          }
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      errBuf += chunk.toString('utf-8');
      if (errBuf.length > 4000) errBuf = errBuf.slice(-4000);
    });

    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        backendProc = null;
        reject(new Error(`后台服务退出 (${code})：${errBuf}`));
      } else if (backendProc === proc) {
        backendProc = null;
      }
    });
  });
}

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1040,
    minHeight: 700,
    title: 'Allegro Voice',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadURL('app://local/index.html');

  if (isSmokeTest) {
    let smokeConsoleError = null;
    const failTimer = setTimeout(() => {
      console.error('Smoke test timed out');
      stopBackend();
      app.exit(1);
    }, 25000);

    mainWindow.webContents.on('console-message', (ev) => {
      if (typeof ev?.level === 'number' && ev.level >= 3) {
        smokeConsoleError = ev.message || 'Renderer console error';
        console.error('Renderer console error:', smokeConsoleError);
      }
    });

    mainWindow.webContents.on('render-process-gone', (_ev, details) => {
      clearTimeout(failTimer);
      console.error('Smoke test renderer crashed:', details?.reason || 'unknown');
      stopBackend();
      app.exit(1);
    });

    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        if (!backendConn) throw new Error('Missing backend connection');
        const h = await fetch(`${backendConn.baseUrl}/api/health`);
        if (!h.ok) throw new Error(`Backend health HTTP ${h.status}`);
        let rendered = false;
        for (let i = 0; i < 50; i++) {
          if (smokeConsoleError) {
            throw new Error(`Renderer console error: ${smokeConsoleError}`);
          }
          rendered = await mainWindow.webContents.executeJavaScript(
            'Boolean(window.Live2DCubismCore && (document.getElementById("root")?.childElementCount ?? 0) > 0)',
          );
          if (rendered) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!rendered) {
          throw new Error('Live2DCubismCore missing or React root remained empty');
        }
        if (smokeConsoleError) {
          throw new Error(`Renderer console error: ${smokeConsoleError}`);
        }
        clearTimeout(failTimer);
        setTimeout(() => {
          stopBackend();
          app.exit(0);
        }, 300);
      } catch (err) {
        clearTimeout(failTimer);
        console.error('Smoke test failed:', err);
        stopBackend();
        app.exit(1);
      }
    });
  }
}

app.whenReady().then(async () => {
  migrateLegacyUserData();

  protocol.handle('app', async (request) => {
    const url = new URL(request.url);
    const rel = url.pathname === '/' ? 'index.html' : url.pathname;
    const ota = readOtaMeta();

    const candidates = [];
    if (ota && ota.activeDir) {
      const p = safeJoin(ota.activeDir, rel);
      if (p) candidates.push(p);
    }
    const bundled = safeJoin(bundledDistDir, rel);
    if (bundled) candidates.push(bundled);

    for (const fp of candidates) {
      try {
        if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
          const ext = path.extname(fp).toLowerCase();
          const data = await fs.promises.readFile(fp);
          return new Response(data, {
            status: 200,
            headers: {
              'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
              'Cache-Control': 'no-cache',
            },
          });
        }
      } catch {
        // try next candidate if OTA directory changed concurrently
      }
    }
    return new Response('Not Found', { status: 404 });
  });

  try {
    await startBackend();
  } catch (err) {
    console.error('Failed to start backend:', err);
    if (isSmokeTest) {
      app.exit(1);
      return;
    }
    dialog.showErrorBox('Allegro Voice 启动失败', err instanceof Error ? err.message : String(err));
  }

  ipcMain.handle('backend:getConnection', () => backendConn);
  ipcMain.handle('backend:restart', async () => {
    stopBackend();
    try {
      const conn = await startBackend();
      return { ok: true, conn };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('app:getInfo', () => {
    const ota = readOtaMeta();
    const { defaultOutputDir, cacheDir } = userPaths();
    return {
      platform: 'electron',
      shellVersion: pkgJson.version || '1.1.0',
      webVersion: ota?.version || pkgJson.version || '1.1.0',
      otaActive: Boolean(ota),
      defaultOutputDir,
      cacheDir,
    };
  });

  ipcMain.handle('config:load', () => loadConfigFromDisk());
  ipcMain.handle('config:save', (_ev, cfg) => {
    saveConfigToDisk(cfg);
    return { ok: true };
  });

  ipcMain.handle('config:importServerJson', async () => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择更新服务器配置文件',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths?.length) {
      return { ok: false, canceled: true };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(picked.filePaths[0], 'utf-8'));
      const ah = raw && typeof raw.assets_http === 'object' ? raw.assets_http : null;
      if (!ah) {
        return { ok: false, error: '所选文件缺少服务器连接信息，请手动填写地址与凭据' };
      }
      const serverUrl = typeof ah.base === 'string' ? ah.base.trim().replace(/\/+$/, '') : '';
      const username = typeof ah.user === 'string' ? ah.user.trim() : '';
      const password = typeof ah.password === 'string' ? ah.password : '';
      if (!serverUrl || !username || !password) {
        return { ok: false, error: '配置文件中的服务器地址、账号或密码不完整' };
      }
      return { ok: true, serverUrl, username, password };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('dialog:pickImage', async () => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择自定义背景图片',
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths?.length) return { ok: false, canceled: true };
    const fp = picked.filePaths[0];
    const ext = path.extname(fp).toLowerCase().replace('.', '') || 'png';
    const b64 = fs.readFileSync(fp).toString('base64');
    return { ok: true, path: fp, dataUrl: `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${b64}` };
  });

  ipcMain.handle('dialog:pickDir', async (_ev, title) => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: title || '选择文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (picked.canceled || !picked.filePaths?.length) return { ok: false, canceled: true };
    return { ok: true, path: picked.filePaths[0] };
  });

  ipcMain.handle('dialog:pickExecutable', async (_ev, title) => {
    const filters = process.platform === 'win32'
      ? [{ name: '可执行文件', extensions: ['exe'] }]
      : [{ name: '所有文件', extensions: ['*'] }];
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: title || '选择 FFmpeg 可执行文件',
      filters,
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths?.length) return { ok: false, canceled: true };
    return { ok: true, path: picked.filePaths[0] };
  });

  ipcMain.handle('shell:openPath', async (_ev, targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      return { ok: false, error: '目录路径无效' };
    }
    const resolved = path.resolve(targetPath);
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      return { ok: false, error: '只能打开文件夹路径' };
    }
    fs.mkdirSync(resolved, { recursive: true });
    await shell.openPath(resolved);
    return { ok: true };
  });

  ipcMain.handle('shell:openExternal', async (_ev, targetUrl) => {
    if (typeof targetUrl !== 'string') return { ok: false, error: '链接无效' };
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol !== 'https:') {
        return { ok: false, error: '仅支持打开安全的 HTTPS 链接' };
      }
      await shell.openExternal(parsed.toString());
      return { ok: true };
    } catch {
      return { ok: false, error: '链接格式无效' };
    }
  });

  ipcMain.handle('update:check', async (_ev, cfg) => {
    const manifestUrl = resolveManifestUrl(cfg || {});
    const ota = readOtaMeta();
    const curWeb = ota?.version || pkgJson.version || '1.1.0';
    const curShell = pkgJson.version || '1.1.0';

    if (!manifestUrl) {
      try {
        const res = await fetch(GITHUB_RELEASE_API, {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `AllegroVoice/${curShell}`,
          },
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          return { ok: false, error: `检查 GitHub 新版本失败（状态码 ${res.status}）` };
        }
        const rel = await res.json();
        const latestVersion = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
        if (!latestVersion) {
          return { ok: false, error: '未在发布信息中找到版本号' };
        }
        const hasShellUpdate = compareSemver(latestVersion, curShell) > 0;
        return {
          ok: true,
          source: 'github',
          latestVersion,
          releaseUrl: typeof rel.html_url === 'string' ? rel.html_url : 'https://github.com/Yu-allegro/allegro-voice/releases',
          releaseNotes: typeof rel.body === 'string' ? rel.body.slice(0, 600) : '',
          hasShellUpdate,
          hasWebUpdate: false,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const sameServer = isSameOrigin(manifestUrl, cfg?.serverUrl);
    const auth = sameServer ? buildBasicAuth(cfg?.username || '', cfg?.password || '') : undefined;
    const headers = auth ? { Authorization: auth } : {};

    try {
      const res = await fetch(manifestUrl, { headers, signal: AbortSignal.timeout(15000) });
      if (res.status === 401) {
        return { ok: false, error: '更新服务器验证失败，请核对账号和密码' };
      }
      if (!res.ok) {
        return { ok: false, error: `检查更新失败（状态码 ${res.status}）` };
      }
      const manifest = await res.json();
      const hasWebUpdate = compareSemver(manifest.webVersion, curWeb) > 0;
      const winTarget = manifest.shells?.win;
      const hasShellUpdate = winTarget ? compareSemver(winTarget.version, curShell) > 0 : false;
      return { ok: true, source: 'custom', manifest, hasWebUpdate, hasShellUpdate };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('update:applyWeb', async (_ev, cfg, manifest) => {
    const safeVer = sanitizeVersionToken(manifest?.webVersion);
    if (!safeVer) return { ok: false, error: '更新版本号无效，已取消更新' };
    const expectedSha = typeof manifest?.webSha256 === 'string' ? manifest.webSha256.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
      return { ok: false, error: '更新清单缺少有效的完整性校验值，已取消更新' };
    }

    const manifestUrl = resolveManifestUrl(cfg || {});
    const bundleUrl = /^https?:\/\//i.test(manifest.webBundleUrl)
      ? manifest.webBundleUrl
      : new URL(manifest.webBundleUrl, manifestUrl).toString();
    const sameServer = isSameOrigin(bundleUrl, cfg?.serverUrl);
    const auth = sameServer ? buildBasicAuth(cfg?.username || '', cfg?.password || '') : undefined;
    const headers = auth ? { Authorization: auth } : {};

    try {
      const res = await fetch(bundleUrl, { headers, signal: AbortSignal.timeout(60000) });
      if (!res.ok) return { ok: false, error: `下载在线更新包失败（状态码 ${res.status}）` };
      const buf = Buffer.from(await res.arrayBuffer());
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
      if (actualSha !== expectedSha) {
        return { ok: false, error: '更新文件完整性校验未通过，已取消更新' };
      }

      const { otaDir, otaMetaFile } = userPaths();
      const stagingDir = safeJoin(otaDir, `v-${safeVer}-${Date.now()}`);
      if (!stagingDir) return { ok: false, error: '更新目录路径异常，已取消更新' };
      fs.mkdirSync(stagingDir, { recursive: true });

      const zip = new AdmZip(buf);
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const target = safeJoin(stagingDir, entry.entryName);
        if (!target) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
          return { ok: false, error: '更新包内容异常，已取消更新' };
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, entry.getData());
      }

      if (!fs.existsSync(path.join(stagingDir, 'index.html'))) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        return { ok: false, error: '更新包内容不完整，已取消更新' };
      }

      const prevMeta = readOtaMeta();
      const nextMeta = {
        version: safeVer,
        activeDir: stagingDir,
        previousDir: prevMeta?.activeDir || null,
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(otaMetaFile, JSON.stringify(nextMeta, null, 2), 'utf-8');

      for (const name of fs.readdirSync(otaDir)) {
        const full = path.join(otaDir, name);
        if (
          fs.statSync(full).isDirectory() &&
          full !== nextMeta.activeDir &&
          full !== nextMeta.previousDir
        ) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      }

      return { ok: true, version: safeVer };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('update:downloadShell', async (_ev, cfg, manifest) => {
    const winTarget = manifest?.shells?.win;
    if (!winTarget) return { ok: false, error: '清单中未包含安装包' };
    const safeVer = sanitizeVersionToken(winTarget.version);
    if (!safeVer) return { ok: false, error: '安装包版本号无效，已取消下载' };
    const expectedSha = typeof winTarget.sha256 === 'string' ? winTarget.sha256.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
      return { ok: false, error: '安装包缺少有效的完整性校验值，已取消下载' };
    }

    const manifestUrl = resolveManifestUrl(cfg || {});
    const exeUrl = /^https?:\/\//i.test(winTarget.url)
      ? winTarget.url
      : new URL(winTarget.url, manifestUrl).toString();
    const sameServer = isSameOrigin(exeUrl, cfg?.serverUrl);
    const auth = sameServer ? buildBasicAuth(cfg?.username || '', cfg?.password || '') : undefined;
    const headers = auth ? { Authorization: auth } : {};

    try {
      const res = await fetch(exeUrl, { headers, signal: AbortSignal.timeout(180000) });
      if (!res.ok) return { ok: false, error: `下载新版安装包失败（状态码 ${res.status}）` };
      const buf = Buffer.from(await res.arrayBuffer());
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
      if (actualSha !== expectedSha) {
        return { ok: false, error: '安装包完整性校验未通过，已取消安装' };
      }
      const { updatesDir } = userPaths();
      fs.mkdirSync(updatesDir, { recursive: true });
      const filePath = safeJoin(updatesDir, `AllegroVoice-${safeVer}.exe`);
      if (!filePath) return { ok: false, error: '安装包保存路径异常' };
      fs.writeFileSync(filePath, buf);
      await shell.openPath(filePath);
      return { ok: true, filePath };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('update:resetOta', () => {
    const { otaMetaFile } = userPaths();
    if (fs.existsSync(otaMetaFile)) fs.rmSync(otaMetaFile, { force: true });
    return { ok: true };
  });

  ipcMain.handle('app:reload', () => {
    if (mainWindow) mainWindow.reload();
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  stopBackend();
});

app.on('window-all-closed', () => {
  stopBackend();
  if (process.platform !== 'darwin') app.quit();
});
