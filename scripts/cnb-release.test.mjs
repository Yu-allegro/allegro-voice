import assert from 'node:assert/strict'
import { generateKeyPairSync, createHash, verify } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('publish identical assets before signed CNB index, without forwarding credentials', async t => {
  const root = mkdtempSync(join(tmpdir(), 'studio-cnb-'))
  const cwd = process.cwd()
  const env = process.env
  const mode = process.argv[2]
  t.after(() => {
    process.chdir(cwd)
    process.env = env
    process.argv[2] = mode
    rmSync(root, { recursive: true })
  })
  process.chdir(root)
  mkdirSync('app/release', { recursive: true })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  process.env = {
    STUDIO_CNB_REPO: 'test/studio', RELEASE_VERSION: '2.3.0', GITHUB_ENV: 'env',
    STUDIO_UPDATE_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    GH_TOKEN: 'gh', CNB_TOKEN: 'cnb', GITHUB_REPOSITORY: 'test/studio'
  }
  process.argv[2] = 'configure'
  await import('./cnb-release.mjs?configure')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url')
  assert.equal(readFileSync('env', 'utf8').trim(), 'STUDIO_UPDATE_PUBLIC_KEY=' + raw.toString('base64'))
  const name = 'AllegroVoice-Studio-2.3.0-win-x64.exe'
  const zip = 'AllegroVoice-2.3.0-win-x64.zip'
  for (const file of [name, zip]) writeFileSync('app/release/' + file, file)
  const digest = 'sha256:' + createHash('sha256').update(name).digest('hex')
  const files = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { hostname, pathname } = new URL(url)
    if (hostname === 'cnb.cool') {
      assert.equal(options.headers, undefined)
      return new Response(pathname.endsWith('/latest.json') ? files[2] : files[0])
    }
    if (hostname === 'api.github.com') return Response.json([{ tag_name: 'v2.3.0', prerelease: false,
      assets: [{ name, state: 'uploaded', size: name.length, digest }] }])
    if (hostname === 'storage.example') {
      assert.equal(options.headers, undefined)
      files.push(options.body.toString())
      return new Response()
    }
    assert.equal(hostname, 'api.cnb.cool')
    assert.equal(options.headers.Accept, 'application/json')
    assert.equal(options.headers.Authorization, 'Bearer cnb')
    if (pathname.includes('/tags/')) return new Response(null, { status: 404 })
    if (pathname.endsWith('/asset-upload-url')) return Response.json({
      upload_url: 'https://storage.example/object', verify_url: '/confirm'
    }, { status: 201 })
    if (pathname === '/confirm') return new Response()
    return Response.json({ id: '1' }, { status: 201 })
  })
  process.argv[2] = 'publish'
  await import('./cnb-release.mjs?publish')
  assert.deepEqual(files.slice(0, 2), [name, zip])
  const { payload, signature } = JSON.parse(files[2])
  assert.ok(verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64')))
  assert.equal(JSON.parse(payload)[0].assets[0].digest, digest)
})
