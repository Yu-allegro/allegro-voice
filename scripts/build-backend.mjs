import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const backendDir = path.join(rootDir, 'backend');
const distRoot = path.join(backendDir, 'dist');
const workRoot = path.join(backendDir, 'build');
const outDir = path.join(distRoot, 'allegro-voice-backend');
const localTmp = path.join(rootDir, '.cache', 'tmp');
fs.mkdirSync(localTmp, { recursive: true });

function canRun(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: rootDir,
    encoding: 'utf-8',
    stdio: 'pipe',
  });
  return !res.error && res.status === 0;
}

function resolvePython() {
  const candidates = [];
  const envPy = (process.env.ALLEGRO_VOICE_PYTHON || process.env.PYTHON || '').trim();
  if (envPy) candidates.push([envPy, []]);
  candidates.push(['python', []]);
  if (process.platform === 'win32') {
    candidates.push(['py', ['-3']]);
  } else {
    candidates.push(['python3', []]);
  }

  for (const [cmd, prefixArgs] of candidates) {
    if (canRun(cmd, [...prefixArgs, '-c', 'import sys, PyInstaller; assert sys.version_info >= (3, 10)'])) {
      return { cmd, prefixArgs };
    }
  }
  throw new Error('Could not find a Python 3.10+ interpreter with PyInstaller installed. Run: pip install -r backend/requirements-dev.txt');
}

const py = resolvePython();
const env = { ...process.env, TEMP: localTmp, TMP: localTmp };

fs.rmSync(outDir, { recursive: true, force: true });
fs.rmSync(workRoot, { recursive: true, force: true });

const pyInstallerArgs = [
  ...py.prefixArgs,
  '-m',
  'PyInstaller',
  '--onedir',
  '--noconfirm',
  '--clean',
  '--name',
  'allegro-voice-backend',
  '--distpath',
  distRoot,
  '--workpath',
  workRoot,
  '--specpath',
  workRoot,
  '--paths',
  backendDir,
  '--collect-all',
  'unity_rs',
  '--collect-all',
  'cridecoder',
  '--collect-binaries',
  'cryptography',
  '--hidden-import',
  '_cffi_backend',
  '--hidden-import',
  'msgpack',
  path.join(backendDir, 'sekai_voice_backend.py'),
];

console.log(`[build-backend] Running PyInstaller with ${py.cmd}...`);
const buildRes = spawnSync(py.cmd, pyInstallerArgs, {
  cwd: rootDir,
  stdio: 'inherit',
  env,
});
if (buildRes.error || buildRes.status !== 0) {
  throw new Error(`PyInstaller failed with exit code ${buildRes.status ?? 1}`);
}

const binName = process.platform === 'win32' ? 'allegro-voice-backend.exe' : 'allegro-voice-backend';
const binPath = path.join(outDir, binName);
if (!fs.existsSync(binPath)) {
  throw new Error(`Frozen backend binary missing at ${binPath}`);
}

if (process.platform === 'win32') {
  console.log('[build-backend] Setting Medium Mandatory Level on backend/dist/allegro-voice-backend...');
  const icaclsRes = spawnSync('icacls', [outDir, '/T', '/C', '/Q', '/setintegritylevel', 'Medium'], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  if (icaclsRes.error || icaclsRes.status !== 0) {
    console.warn(`[build-backend] Warning: icacls returned ${icaclsRes.status ?? 1}`);
  }
}

console.log(`[build-backend] Running self-test on ${binPath}...`);
const selfTestRes = spawnSync(binPath, ['--self-test'], {
  cwd: rootDir,
  encoding: 'utf-8',
  env,
});
if (selfTestRes.error || selfTestRes.status !== 0) {
  throw new Error(`Frozen backend self-test failed (${selfTestRes.status ?? 1}): ${selfTestRes.stderr || selfTestRes.stdout}`);
}
let parsed;
try {
  parsed = JSON.parse((selfTestRes.stdout || '').trim());
} catch {
  throw new Error(`Frozen backend self-test returned invalid JSON: ${selfTestRes.stdout}`);
}
if (!parsed || parsed.ok !== true) {
  throw new Error(`Frozen backend self-test returned non-ok payload: ${selfTestRes.stdout}`);
}

console.log(`[build-backend] PASS: ${binPath} (ffmpeg=${parsed.ffmpeg?.available ? parsed.ffmpeg.path : 'not found'})`);
