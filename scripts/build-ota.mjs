import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const appDir = path.join(rootDir, 'app');
const distDir = path.join(appDir, 'dist');
const releasesDir = path.join(rootDir, 'releases');

const require = createRequire(import.meta.url);
const AdmZip = require(path.join(appDir, 'node_modules', 'adm-zip'));

const args = process.argv.slice(2);
const skipBuild = args.includes('--skip-build');
const verFlagIdx = args.indexOf('--version');
const changelogFlagIdx = args.indexOf('--changelog');
const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf-8'));
const version = verFlagIdx !== -1 && args[verFlagIdx + 1] ? args[verFlagIdx + 1] : pkg.version || '1.0.0';
const customChangelog =
  changelogFlagIdx !== -1 && args[changelogFlagIdx + 1]
    ? args[changelogFlagIdx + 1]
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;

if (!skipBuild) {
  const localTmp = path.join(rootDir, '.cache', 'tmp');
  fs.mkdirSync(localTmp, { recursive: true });
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, ['--prefix', 'app', 'run', 'build'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, TEMP: localTmp, TMP: localTmp },
  });
}

if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  throw new Error(`Missing built dist/index.html at ${distDir}`);
}

fs.mkdirSync(releasesDir, { recursive: true });
const zip = new AdmZip();

function addTree(curDir, relPrefix) {
  for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
    const full = path.join(curDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) addTree(full, rel);
    else if (entry.isFile()) zip.addFile(rel, fs.readFileSync(full));
  }
}

addTree(distDir, '');

const bundleName = `web-bundle-${version}.zip`;
const bundlePath = path.join(releasesDir, bundleName);
const zipBuffer = zip.toBuffer();
fs.writeFileSync(bundlePath, zipBuffer);

const webSha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');

const shells = {};
const winReleaseDir = path.join(appDir, 'release');
if (fs.existsSync(winReleaseDir)) {
  const candidates = [];
  for (const kind of ['setup', 'portable']) {
    candidates.push(`AllegroVoice-${pkg.version}-${kind}.exe`);
    candidates.push(`SekaiVoice-${pkg.version}-${kind}.exe`);
  }
  const preferred = candidates.find((file) => fs.existsSync(path.join(winReleaseDir, file)));
  if (preferred) {
    const buf = fs.readFileSync(path.join(winReleaseDir, preferred));
    shells.win = {
      version: pkg.version || version,
      url: `./${preferred}`,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      size: buf.length,
    };
  }
}

function toBeijingIso(d = new Date()) {
  const bjt = new Date(d.getTime() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${bjt.getUTCFullYear()}-${pad(bjt.getUTCMonth() + 1)}-${pad(bjt.getUTCDate())}T${pad(bjt.getUTCHours())}:${pad(bjt.getUTCMinutes())}:${pad(bjt.getUTCSeconds())}+08:00`;
}

const manifest = {
  webVersion: version,
  webBundleUrl: `./${bundleName}`,
  webSha256,
  webSize: zipBuffer.length,
  releasedAt: toBeijingIso(),
  changelog: customChangelog ?? [
    `Allegro Voice ${version}：采用轻量 WebGL 与官方 Live2D 内核构建，画面还原游戏原版档案与主界面风格`,
    '支持单遍 60fps 极速离线导出 MP4 与透明背景 WebM / MOV 视频，并支持整组批量导出与台词文本生成',
  ],
  shells,
};

const manifestPath = path.join(releasesDir, 'manifest.json');
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');

console.log(`[build-ota] wrote ${bundleName} (${(zipBuffer.length / 1048576).toFixed(2)} MB, sha256=${webSha256})`);
console.log(`[build-ota] wrote ${manifestPath}`);
