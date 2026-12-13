import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const localTmp = path.join(rootDir, '.cache', 'tmp');
fs.mkdirSync(localTmp, { recursive: true });
const args = new Set(process.argv.slice(2));
const skipSmoke = args.has('--fast') || args.has('--skip-smoke');
const testsOnly = args.has('--tests-only');
const packagedMode = args.has('--packaged');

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
  for (const [cmd, prefix] of candidates) {
    const probe = spawnSync(cmd, [...prefix, '-c', 'import sys; assert sys.version_info >= (3, 10)'], {
      cwd: rootDir,
      stdio: 'ignore',
    });
    if (!probe.error && probe.status === 0) {
      return { cmd, prefix };
    }
  }
  throw new Error('Could not find a Python 3.10+ interpreter.');
}

function assertVersionAlignment() {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'));
  const appPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'app', 'package.json'), 'utf-8'));
  if (rootPkg.version !== appPkg.version) {
    throw new Error(`Version mismatch: package.json=${rootPkg.version} vs app/package.json=${appPkg.version}`);
  }
}

function runStep(label, cmd, cmdArgs, extraEnv = {}) {
  console.log(`==> ${label}`);
  const env = { ...process.env, TEMP: localTmp, TMP: localTmp, ...extraEnv };
  let res;
  if (process.platform === 'win32' && cmd === 'npm') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    res = spawnSync(comspec, ['/d', '/s', '/c', `npm ${cmdArgs.join(' ')}`], {
      stdio: 'inherit',
      cwd: rootDir,
      env,
    });
  } else {
    res = spawnSync(cmd, cmdArgs, {
      stdio: 'inherit',
      cwd: rootDir,
      env,
    });
  }
  if (res.error) {
    console.error(`Step error (${label}): ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`Step failed (${label}) with code ${res.status ?? 1}`);
    process.exit(res.status ?? 1);
  }
}

const started = performance.now();
assertVersionAlignment();

if (packagedMode) {
  const frozenBin = path.join(
    rootDir,
    'backend',
    'dist',
    'allegro-voice-backend',
    process.platform === 'win32' ? 'allegro-voice-backend.exe' : 'allegro-voice-backend',
  );
  if (!fs.existsSync(frozenBin)) {
    throw new Error(`Missing frozen backend binary: ${frozenBin}`);
  }
  runStep('[1/2] Frozen backend self-test', frozenBin, ['--self-test']);

  const packagedExe = path.join(
    rootDir,
    'app',
    'release',
    'win-unpacked',
    process.platform === 'win32' ? 'Allegro Voice.exe' : 'allegro-voice',
  );
  if (!fs.existsSync(packagedExe)) {
    throw new Error(`Missing packaged app executable: ${packagedExe}`);
  }
  const extraArgs = process.env.CI === 'true' ? ['--use-gl=angle', '--use-angle=swiftshader'] : [];
  runStep('[2/2] Packaged Electron startup & Live2D Core smoke test', packagedExe, extraArgs, {
    ALLEGRO_VOICE_SMOKE_TEST: '1',
  });
} else {
  const py = resolvePython();
  runStep('[1/5] UI copy guard', process.execPath, ['scripts/check-ui-copy.mjs']);
  runStep('[2/5] Python backend tests', py.cmd, [
    ...py.prefix,
    '-m',
    'unittest',
    'discover',
    '-s',
    'backend/tests',
    '-v',
  ]);
  runStep('[3/5] Frontend unit tests (Vitest)', 'npm', ['--prefix', 'app', 'run', 'test']);

  if (testsOnly) {
    console.log('==> [4-5/5] Build & Electron smoke test skipped via --tests-only');
  } else {
    runStep('[4/5] Type-check & web bundle build', 'npm', ['--prefix', 'app', 'run', 'build']);
    if (skipSmoke) {
      console.log('==> [5/5] Electron smoke test skipped via --fast');
    } else {
      const electronBin = path.join(
        rootDir,
        'app',
        'node_modules',
        'electron',
        'dist',
        process.platform === 'win32' ? 'electron.exe' : 'electron',
      );
      const electronArgs = ['app'];
      if (process.env.CI === 'true') {
        electronArgs.push('--use-gl=angle', '--use-angle=swiftshader');
      }
      runStep('[5/5] Electron startup & Live2D Core smoke test', electronBin, electronArgs, {
        ALLEGRO_VOICE_SMOKE_TEST: '1',
      });
    }
  }
}

const elapsed = ((performance.now() - started) / 1000).toFixed(2);
console.log(`ALL CHECKS PASSED (${elapsed}s)`);
