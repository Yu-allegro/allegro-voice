import { appendFileSync, readFileSync } from 'node:fs'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const env = process.env
const repo = env.STUDIO_CNB_REPO
const origin = 'https://api.cnb.cool'
const base = origin + '/' + repo + '/-/releases'
const format = { type: 'pkcs8', format: 'der' }

async function request(url, method = 'GET', body) {
  if (new URL(url).origin !== origin) throw Error('Unexpected CNB confirmation host')
  const res = await fetch(url, {
    method, redirect: 'error',
    headers: { Authorization: 'Bearer ' + env.CNB_TOKEN, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (res.status === 404 && method === 'GET') return null
  if (!res.ok) {
    const error = await res.json().catch(() => null)
    const code = Number(error?.errcode)
    throw Error('CNB ' + method + ' failed: ' + res.status + (code ? ' code ' + code : ''))
  }
  if (method === 'GET' || res.status === 201) return res.json()
}

async function release(tag, body, prerelease) {
  const fields = { name: tag, body, prerelease, make_latest: prerelease ? 'false' : 'true' }
  const existing = await request(base + '/tags/' + tag)
  if (existing) {
    await request(base + '/' + existing.id, 'PATCH', fields)
    return existing.id
  }
  const created = await request(base, 'POST', { ...fields, tag_name: tag, target_commitish: 'main' })
  return created.id
}

async function upload(id, name, bytes) {
  const info = await request(base + '/' + id + '/asset-upload-url', 'POST', {
    asset_name: name, size: bytes.length, overwrite: true, ttl: 0
  })
  if (new URL(info.upload_url).protocol !== 'https:') throw Error('Invalid upload URL')
  const result = await fetch(info.upload_url, { method: 'PUT', body: bytes, redirect: 'error' })
  if (!result.ok) throw Error('CNB upload failed: ' + result.status)
  await request(new URL(info.verify_url, origin), 'POST')
  console.log('Uploaded ' + name)
}

async function checkPublicDownload(tag, name, expected) {
  const url = 'https://cnb.cool/' + repo + '/-/releases/download/' + tag + '/' + name
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 5000))
    const res = await fetch(url, { signal: AbortSignal.timeout(90000) })
    if (res.ok && Buffer.from(await res.arrayBuffer()).equals(expected)) return
  }
  throw Error('Anonymous CNB download failed or content mismatch: ' + name)
}

async function publish(key) {
  const version = env.RELEASE_VERSION
  const name = 'AllegroVoice-Studio-' + version + '-win-x64.exe'
  const zip = 'AllegroVoice-' + version + '-win-x64.zip'
  const response = await fetch('https://api.github.com/repos/' + env.GITHUB_REPOSITORY + '/releases?per_page=100', {
    headers: { Authorization: 'Bearer ' + env.GH_TOKEN }
  })
  if (!response.ok) throw Error('GitHub release list failed: ' + response.status)
  const feed = (await response.json()).filter(r => !r.draft && r.tag_name.startsWith('v2.'))
    .map(({ tag_name, prerelease, body, assets }) => ({
      tag_name, draft: false, prerelease, body: (body || '').slice(0, 3000),
      assets: assets.filter(a => a.name === 'AllegroVoice-Studio-' + tag_name.slice(1) + '-win-x64.exe')
        .map(({ name, state, size, digest }) => ({ name, state, size, digest }))
    }))
  const current = feed.find(r => r.tag_name === 'v' + version)
  const exe = readFileSync('app/release/' + name)
  if (current?.assets[0]?.digest !== 'sha256:' + createHash('sha256').update(exe).digest('hex'))
    throw Error('GitHub EXE digest mismatch')
  const id = await release(current.tag_name, current.body, current.prerelease)
  await upload(id, name, exe)
  await upload(id, zip, readFileSync('app/release/' + zip))
  await checkPublicDownload(current.tag_name, name, exe)
  const payload = JSON.stringify(feed)
  const signature = sign(null, Buffer.from(payload), key).toString('base64')
  const index = await release('studio-index', 'Studio 自动更新清单，请勿删除。', true)
  const manifest = Buffer.from(JSON.stringify({ payload, signature }))
  await upload(index, 'latest.json', manifest)
  await checkPublicDownload('studio-index', 'latest.json', manifest)
}

const mode = process.argv[2]
if (mode === 'setup') {
  const target = ['--repo', 'Yu-allegro/allegro-voice']
  const existing = spawnSync('gh', ['secret', 'list', ...target, '--json', 'name'], { encoding: 'utf8' })
  if (existing.status !== 0) throw Error('Cannot check repository secrets. Check gh auth status.')
  if (JSON.parse(existing.stdout).some(s => s.name === 'STUDIO_UPDATE_KEY'))
    throw Error('Signing key already configured. Keep it for existing clients.')
  const secret = generateKeyPairSync('ed25519').privateKey.export(format).toString('base64')
  const result = spawnSync('gh', ['secret', 'set', 'STUDIO_UPDATE_KEY', ...target],
    { input: secret, stdio: ['pipe', 'inherit', 'inherit'] })
  if (result.status !== 0) throw Error('Could not set signing key. Check gh auth status.')
} else {
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(repo || '') || repo.split('/').some(s => /^\.{1,2}$/.test(s)))
    throw Error('Invalid STUDIO_CNB_REPO')
  const key = createPrivateKey({ ...format, key: Buffer.from(env.STUDIO_UPDATE_KEY, 'base64') })
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Expected Ed25519')
  if (mode === 'configure') {
    const publicKey = createPublicKey(key).export({ format: 'jwk' }).x
    appendFileSync(env.GITHUB_ENV, 'STUDIO_UPDATE_PUBLIC_KEY=' + Buffer.from(publicKey, 'base64url').toString('base64') + '\n')
  } else if (mode === 'publish') {
    if (!env.CNB_TOKEN) throw Error('Missing CNB_TOKEN')
    await publish(key)
  } else throw Error('Unknown mode')
}
