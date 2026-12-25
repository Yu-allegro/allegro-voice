// Encode on the WebView side so only the H.264 bitstream crosses IPC.
export async function canvasCodec(width: number, height: number, fps: number) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return;
  const config: VideoEncoderConfig = {
    codec: width * height > 1920 * 1080 ? 'avc1.640034' : 'avc1.64002a',
    width,
    height,
    framerate: fps,
    bitrate: Math.round(Math.min(80_000_000, width * height * fps * 0.22)),
    hardwareAcceleration: 'prefer-hardware',
    latencyMode: 'realtime',
    avc: { format: 'annexb' },
  };
  try {
    if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
  } catch { /* Use the FFmpeg path on older runtimes. */ }
}

export async function encodeCanvas(
  canvas: HTMLCanvasElement,
  config: VideoEncoderConfig,
  totalFrames: number,
  render: (frame: number) => void,
  cancelled: () => boolean,
  send: (bytes: Uint8Array, frames: number) => Promise<void>,
  progress: (frame: number, total: number) => void,
  transform?: (source: HTMLCanvasElement) => HTMLCanvasElement,
) {
  const chunks: EncodedVideoChunk[] = [];
  let failure: unknown, bytes = 0, sent = 0
  let pending: Promise<void> | undefined
  const fps = config.framerate!
  const time = (frame: number) => Math.round((frame * 1e6) / fps)
  const encoder = new VideoEncoder({
    output(chunk) {
      chunks.push(chunk)
      bytes += chunk.byteLength
    },
    error(e) { failure = e },
  })

  // Keep one IPC write in flight. A slow pipe must backpressure the producer,
  // and the native frame counter must advance strictly in submission order.
  async function submit() {
    if (pending) await pending
    if (failure) throw failure
    if (cancelled() || !chunks.length) return
    const count = chunks.length
    const data = new Uint8Array(bytes)
    let offset = 0
    for (let i = 0; i < count; i++) {
      if (chunks[i].timestamp !== time(sent + i)) throw Error('显卡未返回全部画面')
      chunks[i].copyTo(data.subarray(offset))
      offset += chunks[i].byteLength
    }
    chunks.length = bytes = 0
    sent += count
    const end = sent
    pending = send(data, count).then(() => progress(end, totalFrames)).catch(e => { failure = e })
  }

  try {
    encoder.configure(config)
    for (let f = 0; f < totalFrames; f++) {
      const deadline = performance.now() + 10000
      while (!failure && encoder.encodeQueueSize >= 8) {
        if (cancelled()) return
        if (performance.now() >= deadline) throw Error('显卡未返回全部画面')
        // Also wake on cancellation or a driver error without a dequeue event.
        await new Promise<void>(resolve => {
          const wake = () => {
            clearTimeout(timer)
            encoder.removeEventListener('dequeue', wake)
            resolve()
          }
          const timer = setTimeout(wake, 100)
          encoder.addEventListener('dequeue', wake)
        })
      }
      if (failure) throw failure
      if (cancelled()) return
      render(f)
      const frame = new VideoFrame(transform ? transform(canvas) : canvas, {
        timestamp: time(f), duration: time(f + 1) - time(f), alpha: 'discard',
      })
      try {
        encoder.encode(frame, { keyFrame: f % (2 * fps) === 0 })
      } finally {
        frame.close()
      }
      if (chunks.length >= 12 || bytes >= 1024 * 1024 || (f + 1) % 12 === 0) await submit()
    }
    const flushPromise = Promise.resolve(encoder.flush())
    void flushPromise.catch(() => {})
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const deadline = performance.now() + 15000
      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        clearInterval(watch)
        fn()
      }
      const watch = setInterval(() => {
        if (cancelled()) done(resolve)
        else if (failure) done(() => reject(failure))
        else if (performance.now() >= deadline) done(() => reject(Error('显卡未返回全部画面')))
      }, 25)
      flushPromise.then(() => done(resolve), err => done(() => reject(err)))
    })
    if (failure) throw failure
    if (cancelled()) return
    if (sent + chunks.length !== totalFrames) throw Error('显卡未返回全部画面')
    await submit()
    await pending
    if (failure) throw failure
  } finally {
    if (encoder.state !== 'closed') encoder.close()
    await pending
  }
}
