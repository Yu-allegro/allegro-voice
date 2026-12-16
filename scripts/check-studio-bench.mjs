import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2]
const report = JSON.parse(readFileSync(join(root, 'report.json'), 'utf8'))
assert(report.ok && report.results?.length === 4, 'Run Studio with ALLEGRO_TEST_BENCH=1 first')
const hashes = new Set()
for (const [i, name] of ['first', 'repeat', 'uhd', 'binary'].entries()) {
  const result = report.results[i]
  assert.equal(result.name, name)
  const path = join(root, 'exports', name + '.mov')
  const { streams: [video, audio] } = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path]),
  )
  const uhd = name === 'uhd'
  assert.equal(video.width, uhd ? 3840 : 640)
  assert.equal(video.height, uhd ? 2160 : 360)
  assert.equal(result.bytes, video.width * video.height * 4 * 30)
  assert.equal(+video.nb_frames, 30)
  assert.equal(video.avg_frame_rate, '60/1')
  assert.equal(video.codec_name, 'prores')
  assert.match(video.pix_fmt, /^yuva444p/)
  assert.equal(audio.codec_name, 'pcm_s16le')
  for (const stream of [video, audio]) {
    const [num, den] = stream.time_base.split('/').map(Number)
    assert.equal(+stream.start_pts, 0)
    assert.equal(2 * stream.duration_ts * num, den)
  }
  if (!uhd) {
    const hash = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:v', '-f', 'hash', '-']).toString().trim()
    hashes.add(hash)
    if (report.softwareRendering) assert.equal(result.differences, 0)
  }
}
if (report.softwareRendering) assert.equal(hashes.size, 1, 'Decoded ProRes frames changed')
console.table(report.results)
for (const [i, width] of [1920, 3840].entries()) {
  const result = report.mp4[i]
  assert.equal(result.width, width)
  const { streams: [video, audio] } = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_streams', '-of', 'json', join(root, 'exports', width + '.mp4'),
  ]))
  assert.equal(video.width, width)
  assert.equal(video.height, width * 9 / 16)
  assert.equal(+video.nb_frames, 60)
  assert.equal(video.avg_frame_rate, '60/1')
  assert.equal(video.codec_name, 'h264')
  assert.equal(video.color_space, 'bt709')
  assert.equal(video.color_range, 'tv')
  assert.equal(+audio.duration, 1)
}
console.table(report.mp4)
console.log({ readyMs: report.readyMs, seekMs: report.seekMs, decodedHashes: [...hashes] })
