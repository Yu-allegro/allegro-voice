import { encodeCanvas } from './stage/canvasEncoder'

// Some WebView2 drivers write full-range samples but omit H.264 VUI. Measure
// native luma before muxing, since decoderConfig.colorSpace can also be absent.
export type VideoColor = 'full709' | 'limited709' | 'full601' | 'limited601'
const profiles: Record<VideoColor, number[]> = {
  full709: [0, 255, 54, 182, 18],
  limited709: [16, 235, 63, 173, 32],
  full601: [0, 255, 76, 150, 29],
  limited601: [16, 235, 81, 145, 41],
}
export function identifyLuma(values: number[]) {
  return (Object.keys(profiles) as VideoColor[]).find((key) =>
    profiles[key].every((expected, i) => Math.abs(values[i] - expected) <= 5),
  )
}

async function readLuma(config: VideoEncoderConfig, data: Uint8Array) {
  let frame: VideoFrame | undefined
  const decoder = new VideoDecoder({
    output: (decoded) => {
      frame?.close()
      frame = decoded
    },
    error: () => {}, // flush rejects on failure, triggering the raw RGBA path
  })
  try {
    decoder.configure({ codec: config.codec, hardwareAcceleration: 'prefer-software' })
    decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data }))
    await decoder.flush()
    if (!frame || !['I420', 'NV12'].includes(frame.format ?? '')) return
    const width = config.width
    const options = { rect: { x: 0, y: 0, width, height: 2 } }
    const bytes = new Uint8Array(frame.allocationSize(options))
    const [y] = await frame.copyTo(bytes, options)
    return identifyLuma(Array.from({ length: 5 }, (_, i) => bytes[y.offset + Math.floor(((i + 0.5) * width) / 5)]))
  } finally {
    frame?.close()
    if (decoder.state !== 'closed') decoder.close()
  }
}

// One isolated WebGL keyframe per configuration. Never render the bars on the
// stage or put them into the export stream. Cache across a whole batch.
const measured = new Map<string, VideoColor>()
export async function canvasColor(
  config: VideoEncoderConfig,
  transform?: (source: HTMLCanvasElement) => HTMLCanvasElement,
) {
  const key = JSON.stringify([config, !!transform])
  if (measured.has(key)) return measured.get(key)
  if (typeof VideoDecoder === 'undefined') return
  const canvas = document.createElement('canvas')
  canvas.width = config.width
  canvas.height = config.height
  const gl = canvas.getContext('webgl2', { antialias: true, preserveDrawingBuffer: true })
  if (!gl) return
  let profile: VideoColor | undefined
  try {
    gl.enable(gl.SCISSOR_TEST)
    const bars = [
      [0, 0, 0],
      [1, 1, 1],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]
    await encodeCanvas(
      canvas,
      config,
      1,
      () => {
        bars.forEach(([r, g, b], i) => {
          gl.scissor(Math.floor((i * canvas.width) / 5), 0, Math.ceil(canvas.width / 5), canvas.height)
          gl.clearColor(r, g, b, 1)
          gl.clear(gl.COLOR_BUFFER_BIT)
        })
      },
      () => false,
      async (data) => {
        profile = await readLuma(config, data)
      },
      () => {},
      transform,
    )
    if (profile) measured.set(key, profile)
    return profile
  } catch {
    return undefined
  } finally {
    gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}
