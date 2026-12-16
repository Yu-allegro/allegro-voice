import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2]
const { ok, id } = JSON.parse(readFileSync(join(root, 'report.json'), 'utf8'))
assert(ok && id, 'Run the standard Studio smoke test first')
const dir = join(root, 'exports')
const png = readdirSync(dir).find(name => name.startsWith(id + '_') && name.endsWith('.png'))
assert(png, 'Missing preview reference')
const width = 640, height = 360, count = width * height
function decode(file, decoder = []) {
  const bytes = execFileSync('ffmpeg', ['-v', 'error', ...decoder, '-i', join(dir, file),
    '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'])
  assert.equal(bytes.length, count * 4)
  return bytes
}
const reference = decode(png)
for (const ext of ['webm', 'mov']) {
  // FFmpeg's native VP9 decoder ignores WebM's separate alpha stream.
  const frame = decode('sample.' + ext, ext === 'webm' ? ['-c:v', 'libvpx-vp9'] : [])
  let clear = 0, solid = 0, edge = 0, delta = 0, flipped = 0, edgeDelta = 0, rgb = 0
  for (let i = 0; i < count; i++) {
    const a = i * 4 + 3, y = Math.floor(i / width)
    const err = Math.abs(reference[a] - frame[a])
    delta += err
    flipped += Math.abs(reference[a] - frame[a + (height - 1 - 2 * y) * width * 4])
    if (frame[a] <= 2) clear++
    if (frame[a] >= 253) solid++
    if (reference[a] > 0 && reference[a] < 255) {
      edge++
      edgeDelta += err
    }
    for (let c = a - 3; c < a; c++) rgb += Math.abs(reference[c] * reference[a] - frame[c] * frame[a]) / 255
  }
  const alphaMAE = delta / count, edgeMAE = edgeDelta / edge, rgbMAE = rgb / (count * 3)
  console.log({ ext, clear, solid, edge, alphaMAE, edgeMAE, rgbMAE, flippedMAE: flipped / count })
  assert(clear && solid && edge && delta < flipped, 'Missing alpha or upside-down frame')
  assert(alphaMAE < 2 && edgeMAE < 12 && rgbMAE < 5, 'Check straight alpha and edge colors')
}
