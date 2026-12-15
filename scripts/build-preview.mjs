import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
const out = path.join(root, 'app/release/AllegroVoice-Studio')
if (process.platform !== 'win32') throw Error('Preview targets Windows only.')
const args = ['--manifest-path', 'app/src-tauri/Cargo.toml', '--locked']
function cargo(cmd, ...flags) {
  const result = spawnSync('cargo', [cmd, ...args, ...flags], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (result.error || result.status) throw result.error || Error(`cargo ${cmd} failed`)
  return result.stdout
}
cargo('build', '--release')
const { target_directory: target, packages } = JSON.parse(cargo('metadata', '--no-deps', '--format-version', '1'))
fs.mkdirSync(out, { recursive: true })
fs.copyFileSync(path.join(target, 'release', 'allegro-voice-preview.exe'), path.join(out, 'AllegroVoice.exe'))
for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'app/src-tauri/验收说明.md'])
  fs.copyFileSync(path.join(root, file), path.join(out, path.basename(file)))
const AdmZip = createRequire(path.join(root, 'app/package.json'))('adm-zip')
const zip = new AdmZip()
for (const file of ['AllegroVoice.exe', 'LICENSE', 'THIRD_PARTY_NOTICES.md', '验收说明.md'])
  zip.addLocalFile(path.join(out, file), path.basename(out))
const version = packages[0].version
const archive = path.join(path.dirname(out), 'AllegroVoice-' + version + '-win-x64.zip')
zip.writeZip(archive)
const update = path.join(path.dirname(out), 'AllegroVoice-Studio-' + version + '-win-x64.exe')
fs.copyFileSync(path.join(out, 'AllegroVoice.exe'), update)
console.log(out, archive, update)
