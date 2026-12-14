const { app, BrowserWindow, dialog, ipcMain, protocol, safeStorage, shell } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');

const GITHUB_RELEASE_API = 'https://api.github.com/repos/Yu-allegro/allegro-voice/releases/latest';
const MIME_MAP = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.otf': 'font/otf',
  '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
  '.moc3': 'application/octet-stream', '.wav': 'audio/wav',
};

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const appRoot = path.resolve(__dirname, '..');
const isSmokeTest = process.env.ALLEGRO_VOICE_SMOKE_TEST === '1' || process.env.SEKAI_VOICE_SMOKE_TEST === '1';
if (isSmokeTest) {
  const smokeUserData = path.resolve(appRoot, '..', '.cache', 'smoke-userdata');
  fs.mkdirSync(smokeUserData, { recursive: true });
  app.setPath('userData', smokeUserData);
}

const bundledDistDir = path.join(appRoot, 'dist');
const pkgJson = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf-8'));
const errMsg = (err) => (err instanceof Error ? err.message : String(err));

function userPaths() {
  const base = app.getPath('userData');
  const otaDir = path.join(base, 'ota');
  return {
    base,
    configFile: path.join(base, 'config.json'),
    cacheDir: path.join(base, 'data-cache'),
    otaDir,
    otaMetaFile: path.join(otaDir, 'meta.json'),
    updatesDir: path.join(base, 'updates'),
    defaultOutputDir: path.join(app.getPath('videos'), 'AllegroVoice'),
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
  return resolved === rootResolved || resolved.startsWith(rootResolved + path.sep) ? resolved : null;
}

function compareSemver(a, b) {
  const parse = (v) => String(v || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const [pa, pb] = [parse(a), parse(b)];
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function sanitizeVersionToken(version) {
  const trimmed = String(version || '').trim();
  return /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(trimmed) ? trimmed : null;
}

function resolveManifestUrl(cfg) {
  const custom = (cfg?.updateManifestUrl || '').trim();
  if (custom) return custom;
  const base = (cfg?.serverUrl || '').trim().replace(/\/+$/, '');
  return base ? `${base}/allegro-voice-updates/manifest.json` : '';
}

function authHeadersFor(targetUrl, cfg) {
  try {
    if (!targetUrl || !cfg?.serverUrl || new URL(targetUrl).origin !== new URL(cfg.serverUrl).origin) return {};
  } catch {
    return {};
  }
  const user = cfg.username || '';
  const pass = cfg.password || '';
  return user || pass ? { Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf-8').toString('base64') } : {};
}

function migrateLegacyUserData() {
  if (isSmokeTest) return;
  const { base, configFile } = userPaths();
  if (fs.existsSync(configFile)) return;
  const legacyConfig = ['sekai-voice-app', 'SekaiVoice']
    .map((dir) => path.join(path.dirname(base), dir, 'config.json'))
    .find((fp) => fs.existsSync(fp));
  if (!legacyConfig) return;
  try {
    const raw = JSON.parse(fs.readFileSync(legacyConfig, 'utf-8'));
    if (!raw || typeof raw !== 'object') return;
    if (typeof raw.localServerDir === 'string' && raw.localServerDir && !fs.existsSync(raw.localServerDir)) raw.localServerDir = '';
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(raw, null, 2), 'utf-8');
  } catch { /* ignore malformed legacy config */ }
}

function readOtaMeta() {
  const { otaDir, otaMetaFile } = userPaths();
  try {
    if (!fs.existsSync(otaMetaFile)) return null;
    const meta = JSON.parse(fs.readFileSync(otaMetaFile, 'utf-8'));
    const active = typeof meta?.activeDir === 'string' ? path.resolve(meta.activeDir) : '';
    const valid = meta && compareSemver(meta.version, pkgJson.version || '1.1.0') > 0 &&
      active.startsWith(path.resolve(otaDir) + path.sep) && fs.existsSync(path.join(active, 'index.html'));
    if (valid) return meta;
    fs.rmSync(otaMetaFile, { force: true });
  } catch { /* ignore corrupt meta */ }
  return null;
}

function loadConfigFromDisk() {
  const { configFile, defaultOutputDir } = userPaths();
  const defaults = { serverUrl: '', username: '', password: '', updateManifestUrl: '', localServerDir: '', ffmpegPath: '', outputDir: defaultOutputDir };
  try {
    if (!fs.existsSync(configFile)) return defaults;
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
    let password = typeof raw.password === 'string' ? raw.password : '';
    if (!password && typeof raw.passwordEnc === 'string' && safeStorage.isEncryptionAvailable()) {
      try { password = safeStorage.decryptString(Buffer.from(raw.passwordEnc, 'base64')); } catch { password = ''; }
    }
    return { ...defaults, ...raw, password };
  } catch {
    return defaults;
  }
}

function saveConfigToDisk(cfg) {
  const { base, configFile, defaultOutputDir } = userPaths();
  fs.mkdirSync(base, { recursive: true });
  const toSave = {
    serverUrl: cfg.serverUrl || '', username: cfg.username || '',
    updateManifestUrl: cfg.updateManifestUrl || '', localServerDir: cfg.localServerDir || '',
    ffmpegPath: cfg.ffmpegPath || '', outputDir: cfg.outputDir || defaultOutputDir,
  };
  if (cfg.password) {
    if (safeStorage.isEncryptionAvailable()) toSave.passwordEnc = safeStorage.encryptString(cfg.password).toString('base64');
    else toSave.password = cfg.password;
  }
  fs.writeFileSync(configFile, JSON.stringify(toSave, null, 2), 'utf-8');
}

function resolveBackendLaunch() {
  const binName = process.platform === 'win32' ? 'allegro-voice-backend.exe' : 'allegro-voice-backend';
  const frozenCandidates = [
    app.isPackaged ? path.join(process.resourcesPath, 'backend', binName) : '',
    process.env.ALLEGRO_VOICE_USE_FROZEN === '1' ? path.resolve(appRoot, '..', 'backend', 'dist', 'allegro-voice-backend', binName) : '',
  ].filter(Boolean);
  for (const binPath of frozenCandidates) {
    if (fs.existsSync(binPath)) return { cmd: binPath, prefixArgs: [], cwd: path.dirname(binPath) };
  }

  const scriptPath = app.isPackaged
    ? path.join(process.resourcesPath, 'backend', 'sekai_voice_backend.py')
    : path.resolve(appRoot, '..', 'backend', 'sekai_voice_backend.py');
  if (!fs.existsSync(scriptPath)) throw new Error(`未找到后台服务程序：${scriptPath}`);

  const envPy = (process.env.ALLEGRO_VOICE_PYTHON || process.env.PYTHON || '').trim();
  const candidates = [...(envPy ? [[envPy, []]] : []), ['python', []], process.platform === 'win32' ? ['py', ['-3']] : ['python3', []]];
  for (const [cmd, prefix] of candidates) {
    const probe = spawnSync(cmd, [...prefix, '-c', 'import sys; assert sys.version_info >= (3, 10)'], { stdio: 'ignore', windowsHide: true });
    if (!probe.error && probe.status === 0) return { cmd, prefixArgs: [...prefix, scriptPath], cwd: path.dirname(scriptPath) };
  }
  throw new Error('未找到可用的 Python 3.10+ 运行环境。如使用源码运行，请先安装 Python 3 并执行 pip install -r backend/requirements.txt。');
}

let backendProc = null;
let backendConn = null;
let mainWindow = null;

function stopBackend() {
  const [proc, conn] = [backendProc, backendConn];
  backendProc = backendConn = null;
  if (conn) {
    try {
      void fetch(`${conn.baseUrl}/api/shutdown`, { method: 'POST', headers: { 'X-AllegroVoice-Token': conn.token }, signal: AbortSignal.timeout(800) }).catch(() => undefined);
    } catch { /* ignore */ }
  }
  if (!proc) return;
  try {
    if (process.platform === 'win32' && proc.pid) spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else proc.kill('SIGTERM');
  } catch { /* ignore */ }
}

function startBackend() {
  const launch = resolveBackendLaunch();
  const { cacheDir } = userPaths();
  const cfg = loadConfigFromDisk();
  const token = crypto.randomBytes(24).toString('hex');

  return new Promise((resolve, reject) => {
    const args = [...launch.prefixArgs, '--port', '0', '--cache-dir', cacheDir, '--local-server-dir', cfg.localServerDir || ''];
    if (cfg.ffmpegPath) args.push('--ffmpeg-path', cfg.ffmpegPath);
    const env = { ...process.env, ALLEGRO_VOICE_TOKEN: token, ...(cfg.ffmpegPath ? { ALLEGRO_VOICE_FFMPEG: cfg.ffmpegPath } : {}) };
    const proc = spawn(launch.cmd, args, { cwd: launch.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    backendProc = proc;

    let buf = '';
    let errBuf = '';
    let settled = false;
    const finish = (err, conn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) { stopBackend(); reject(err); }
      else { backendConn = conn; resolve(conn); }
    };

    const timer = setTimeout(() => finish(new Error(`后台服务启动超时：${errBuf || '无输出'}`)), 20000);
    proc.on('error', (err) => finish(new Error(`无法启动后台服务：${err.message}`)));
    proc.stderr.on('data', (chunk) => { errBuf = (errBuf + chunk.toString('utf-8')).slice(-4000); });
    proc.on('exit', (code) => {
      if (!settled) finish(new Error(`后台服务退出 (${code})：${errBuf}`));
      else if (backendProc === proc) backendProc = null;
    });
    proc.stdout.on('data', (chunk) => {
      if (settled) return;
      buf += chunk.toString('utf-8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('READY ')) continue;
        try {
          const info = JSON.parse(line.slice(6));
          finish(null, { baseUrl: `http://127.0.0.1:${info.port}`, token, pid: info.pid });
        } catch (err) { finish(err); }
        return;
      }
    });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 920, minWidth: 1040, minHeight: 700,
    title: 'Allegro Voice', icon: path.join(__dirname, 'icon.png'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWindow.loadURL('app://local/index.html');
  if (!isSmokeTest) return;

  let smokeErr = null;
  const abortSmoke = (msg) => { clearTimeout(failTimer); console.error(msg); stopBackend(); app.exit(1); };
  const failTimer = setTimeout(() => abortSmoke('Smoke test timed out'), 25000);
  mainWindow.webContents.on('console-message', (ev) => {
    if (typeof ev?.level === 'number' && ev.level >= 3) {
      smokeErr = ev.message || 'Renderer console error';
      console.error('Renderer console error:', smokeErr);
    }
  });
  mainWindow.webContents.on('render-process-gone', (_ev, d) => abortSmoke(`Smoke test renderer crashed: ${d?.reason || 'unknown'}`));
  mainWindow.webContents.once('did-finish-load', async () => {
    try {
      if (!backendConn) throw new Error('Missing backend connection');
      const h = await fetch(`${backendConn.baseUrl}/api/health`);
      if (!h.ok) throw new Error(`Backend health HTTP ${h.status}`);
      let rendered = false;
      for (let i = 0; i < 50; i++) {
        if (smokeErr) throw new Error(`Renderer console error: ${smokeErr}`);
        rendered = await mainWindow.webContents.executeJavaScript('Boolean(window.Live2DCubismCore && (document.getElementById("root")?.childElementCount ?? 0) > 0)');
        if (rendered) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!rendered) throw new Error('Live2DCubismCore missing or React root remained empty');
      if (smokeErr) throw new Error(`Renderer console error: ${smokeErr}`);
      clearTimeout(failTimer);
      setTimeout(() => { stopBackend(); app.exit(0); }, 300);
    } catch (err) { abortSmoke(`Smoke test failed: ${errMsg(err)}`); }
  });
}

async function pickPath(options) {
  const picked = await dialog.showOpenDialog(mainWindow, options);
  return picked.canceled || !picked.filePaths?.length ? null : picked.filePaths[0];
}

async function fetchVerifiedArtifact(cfg, version, rawUrl, rawSha, timeoutMs, label) {
  const safeVer = sanitizeVersionToken(version);
  if (!safeVer) return { ok: false, error: `${label}版本号无效，已取消` };
  const expectedSha = typeof rawSha === 'string' ? rawSha.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) return { ok: false, error: `${label}缺少有效的完整性校验值，已取消` };

  const targetUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : new URL(rawUrl, resolveManifestUrl(cfg || {})).toString();
  const res = await fetch(targetUrl, { headers: authHeadersFor(targetUrl, cfg), signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) return { ok: false, error: `下载${label}失败（状态码 ${res.status}）` };
  const buf = Buffer.from(await res.arrayBuffer());
  if (crypto.createHash('sha256').update(buf).digest('hex').toLowerCase() !== expectedSha) {
    return { ok: false, error: `${label}完整性校验未通过，已取消` };
  }
  return { ok: true, safeVer, buf };
}

app.whenReady().then(async () => {
  migrateLegacyUserData();

  protocol.handle('app', async (request) => {
    const rel = new URL(request.url).pathname === '/' ? 'index.html' : new URL(request.url).pathname;
    const ota = readOtaMeta();
    for (const fp of [ota?.activeDir ? safeJoin(ota.activeDir, rel) : null, safeJoin(bundledDistDir, rel)].filter(Boolean)) {
      try {
        if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
          return new Response(await fs.promises.readFile(fp), {
            status: 200,
            headers: { 'Content-Type': MIME_MAP[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' },
          });
        }
      } catch { /* try fallback */ }
    }
    return new Response('Not Found', { status: 404 });
  });

  try {
    await startBackend();
  } catch (err) {
    console.error('Failed to start backend:', err);
    if (isSmokeTest) return app.exit(1);
    dialog.showErrorBox('Allegro Voice 启动失败', errMsg(err));
  }

  const handlers = {
    'backend:getConnection': () => backendConn,
    'backend:restart': async () => {
      stopBackend();
      try { return { ok: true, conn: await startBackend() }; }
      catch (err) { return { ok: false, error: errMsg(err) }; }
    },
    'app:getInfo': () => {
      const ota = readOtaMeta();
      const { defaultOutputDir, cacheDir } = userPaths();
      return {
        platform: 'electron', shellVersion: pkgJson.version || '1.1.0',
        webVersion: ota?.version || pkgJson.version || '1.1.0', otaActive: Boolean(ota), defaultOutputDir, cacheDir,
      };
    },
    'config:load': () => loadConfigFromDisk(),
    'config:save': (_ev, cfg) => { saveConfigToDisk(cfg); return { ok: true }; },
    'config:importServerJson': async () => {
      const fp = await pickPath({ title: '选择更新服务器配置文件', filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile'] });
      if (!fp) return { ok: false, canceled: true };
      try {
        const raw = JSON.parse(fs.readFileSync(fp, 'utf-8'));
        const ah = raw && typeof raw.assets_http === 'object' ? raw.assets_http : null;
        if (!ah) return { ok: false, error: '所选文件缺少服务器连接信息，请手动填写地址与凭据' };
        const serverUrl = typeof ah.base === 'string' ? ah.base.trim().replace(/\/+$/, '') : '';
        const username = typeof ah.user === 'string' ? ah.user.trim() : '';
        const password = typeof ah.password === 'string' ? ah.password : '';
        return serverUrl && username && password ? { ok: true, serverUrl, username, password } : { ok: false, error: '配置文件中的服务器地址、账号或密码不完整' };
      } catch (err) { return { ok: false, error: errMsg(err) }; }
    },
    'dialog:pickImage': async () => {
      const fp = await pickPath({ title: '选择自定义背景图片', filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }], properties: ['openFile'] });
      if (!fp) return { ok: false, canceled: true };
      const ext = path.extname(fp).toLowerCase().replace('.', '') || 'png';
      return { ok: true, path: fp, dataUrl: `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${fs.readFileSync(fp).toString('base64')}` };
    },
    'dialog:pickDir': async (_ev, title) => {
      const fp = await pickPath({ title: title || '选择文件夹', properties: ['openDirectory', 'createDirectory'] });
      return fp ? { ok: true, path: fp } : { ok: false, canceled: true };
    },
    'dialog:pickExecutable': async (_ev, title) => {
      const filters = process.platform === 'win32' ? [{ name: '可执行文件', extensions: ['exe'] }] : [{ name: '所有文件', extensions: ['*'] }];
      const fp = await pickPath({ title: title || '选择 FFmpeg 可执行文件', filters, properties: ['openFile'] });
      return fp ? { ok: true, path: fp } : { ok: false, canceled: true };
    },
    'shell:openPath': async (_ev, targetPath) => {
      if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false, error: '目录路径无效' };
      const resolved = path.resolve(targetPath);
      if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) return { ok: false, error: '只能打开文件夹路径' };
      fs.mkdirSync(resolved, { recursive: true });
      await shell.openPath(resolved);
      return { ok: true };
    },
    'shell:openExternal': async (_ev, targetUrl) => {
      if (typeof targetUrl !== 'string') return { ok: false, error: '链接无效' };
      try {
        const parsed = new URL(targetUrl);
        if (parsed.protocol !== 'https:') return { ok: false, error: '仅支持打开安全的 HTTPS 链接' };
        await shell.openExternal(parsed.toString());
        return { ok: true };
      } catch { return { ok: false, error: '链接格式无效' }; }
    },
    'update:check': async (_ev, cfg) => {
      const manifestUrl = resolveManifestUrl(cfg || {});
      const curWeb = readOtaMeta()?.version || pkgJson.version || '1.1.0';
      const curShell = pkgJson.version || '1.1.0';
      try {
        if (!manifestUrl) {
          const res = await fetch(GITHUB_RELEASE_API, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': `AllegroVoice/${curShell}` }, signal: AbortSignal.timeout(15000) });
          if (!res.ok) return { ok: false, error: `检查 GitHub 新版本失败（状态码 ${res.status}）` };
          const rel = await res.json();
          const latestVersion = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
          if (!latestVersion) return { ok: false, error: '未在发布信息中找到版本号' };
          return {
            ok: true, source: 'github', latestVersion,
            releaseUrl: typeof rel.html_url === 'string' ? rel.html_url : 'https://github.com/Yu-allegro/allegro-voice/releases',
            releaseNotes: typeof rel.body === 'string' ? rel.body.slice(0, 600) : '',
            hasShellUpdate: compareSemver(latestVersion, curShell) > 0, hasWebUpdate: false,
          };
        }
        const res = await fetch(manifestUrl, { headers: authHeadersFor(manifestUrl, cfg), signal: AbortSignal.timeout(15000) });
        if (res.status === 401) return { ok: false, error: '更新服务器验证失败，请核对账号和密码' };
        if (!res.ok) return { ok: false, error: `检查更新失败（状态码 ${res.status}）` };
        const manifest = await res.json();
        const winTarget = manifest.shells?.win;
        return {
          ok: true, source: 'custom', manifest,
          hasWebUpdate: compareSemver(manifest.webVersion, curWeb) > 0,
          hasShellUpdate: winTarget ? compareSemver(winTarget.version, curShell) > 0 : false,
        };
      } catch (err) { return { ok: false, error: errMsg(err) }; }
    },
    'update:applyWeb': async (_ev, cfg, manifest) => {
      try {
        const dl = await fetchVerifiedArtifact(cfg, manifest?.webVersion, manifest?.webBundleUrl, manifest?.webSha256, 60000, '在线更新包');
        if (!dl.ok) return dl;
        const { otaDir, otaMetaFile } = userPaths();
        const stagingDir = safeJoin(otaDir, `v-${dl.safeVer}-${Date.now()}`);
        if (!stagingDir) return { ok: false, error: '更新目录路径异常，已取消更新' };
        fs.mkdirSync(stagingDir, { recursive: true });
        for (const entry of new AdmZip(dl.buf).getEntries()) {
          if (entry.isDirectory) continue;
          const target = safeJoin(stagingDir, entry.entryName);
          if (!target) { fs.rmSync(stagingDir, { recursive: true, force: true }); return { ok: false, error: '更新包内容异常，已取消更新' }; }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, entry.getData());
        }
        if (!fs.existsSync(path.join(stagingDir, 'index.html'))) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
          return { ok: false, error: '更新包内容不完整，已取消更新' };
        }
        const nextMeta = { version: dl.safeVer, activeDir: stagingDir, previousDir: readOtaMeta()?.activeDir || null, updatedAt: new Date().toISOString() };
        fs.writeFileSync(otaMetaFile, JSON.stringify(nextMeta, null, 2), 'utf-8');
        for (const name of fs.readdirSync(otaDir)) {
          const full = path.join(otaDir, name);
          if (fs.statSync(full).isDirectory() && full !== nextMeta.activeDir && full !== nextMeta.previousDir) fs.rmSync(full, { recursive: true, force: true });
        }
        return { ok: true, version: dl.safeVer };
      } catch (err) { return { ok: false, error: errMsg(err) }; }
    },
    'update:downloadShell': async (_ev, cfg, manifest) => {
      const winTarget = manifest?.shells?.win;
      if (!winTarget) return { ok: false, error: '清单中未包含安装包' };
      try {
        const dl = await fetchVerifiedArtifact(cfg, winTarget.version, winTarget.url, winTarget.sha256, 180000, '新版安装包');
        if (!dl.ok) return dl;
        const { updatesDir } = userPaths();
        fs.mkdirSync(updatesDir, { recursive: true });
        const filePath = safeJoin(updatesDir, `AllegroVoice-${dl.safeVer}.exe`);
        if (!filePath) return { ok: false, error: '安装包保存路径异常' };
        fs.writeFileSync(filePath, dl.buf);
        await shell.openPath(filePath);
        return { ok: true, filePath };
      } catch (err) { return { ok: false, error: errMsg(err) }; }
    },
    'update:resetOta': () => { fs.rmSync(userPaths().otaMetaFile, { force: true }); return { ok: true }; },
    'app:reload': () => mainWindow?.reload(),
  };

  for (const [channel, fn] of Object.entries(handlers)) ipcMain.handle(channel, fn);
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', stopBackend);
app.on('window-all-closed', () => { stopBackend(); if (process.platform !== 'darwin') app.quit(); });
