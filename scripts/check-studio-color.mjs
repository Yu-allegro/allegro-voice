import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// Run against a disposable Studio smoke profile with ALLEGRO_TEST_COLOR=1.
const root = process.argv[2]
const { ok, rgb, results, id } = JSON.parse(readFileSync(join(root, 'report.json'), 'utf8'))
assert(
  ok && id === 7450 && rgb.length === 3 && rgb.every((frame) => frame.length === 4800),
  'Missing preview reference',
)
for (const [index, name] of ['hardware', 'software', 'fast'].entries()) {
  const path = join(root, 'exports', `${name}.mp4`)
  const {
    streams: [video],
  } = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_streams', '-of', 'json', path]),
  )
  const profile = results[index].encodedColor ?? 'limited709'
  if (name !== 'fast') assert.equal(profile, 'limited709')
  assert.equal(video.color_range, profile.startsWith('full') ? 'pc' : 'tv')
  assert.equal(video.color_space, profile.endsWith('709') ? 'bt709' : 'smpte170m')
  assert.equal(video.color_transfer, 'bt709')
  assert.equal(video.color_primaries, 'bt709')
  assert.equal(video.width, 1024)
  assert.equal(video.height, 1600)
  assert.equal(Number(video.nb_frames), results[index].frames)
  const decoded = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
    { maxBuffer: 6000000 },
  )
  assert.equal(decoded.length, 1024 * 1600 * 3)
  const blocks = new Array(rgb[index].length).fill(0)
  for (let y = 0; y < 1600; y++)
    for (let x = 0; x < 1024; x++) {
      const tile = ((y >> 5) * 32 + (x >> 5)) * 3
      for (let c = 0; c < 3; c++) blocks[tile + c] += decoded[(y * 1024 + x) * 3 + c] / 1024
    }
  const delta = blocks.map((v, i) => Math.abs(v - rgb[index][i])).sort((a, b) => a - b)
  const mean = delta.reduce((a, b) => a + b, 0) / delta.length
  const p95 = delta[Math.floor(0.95 * delta.length)]
  console.log({ name, profile, encoder: results[index].encoder, mean, p95 })
  assert(mean < 4 && p95 < 8, 'Check video range and YUV matrix against the WebGL preview')
}
