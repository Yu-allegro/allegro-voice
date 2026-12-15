// Encode the WebGL canvas before crossing the renderer / Python boundary.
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
  let failure: DOMException | undefined;
  const encoder = new VideoEncoder({ output: (chunk) => chunks.push(chunk), error: (e) => { failure = e; } });
  const fps = config.framerate!;
  const time = (frame: number) => Math.round((frame * 1e6) / fps);

  try {
    encoder.configure(config);
    let sent = 0;
    for (let f = 0; f < totalFrames; f++) {
      if (cancelled()) return;
      render(f);
      const frame = new VideoFrame(transform ? transform(canvas) : canvas, { timestamp: time(f), duration: time(f + 1) - time(f), alpha: 'discard' });
      try {
        encoder.encode(frame, { keyFrame: f % (2 * fps) === 0 });
      } finally {
        frame.close();
      }
      if ((f + 1) % 12 !== 0 && f + 1 !== totalFrames) continue;
      await encoder.flush();
      if (failure) throw failure;
      // Realtime drivers may drop frames under load. Never mux a shortened clip.
      let totalBytes = 0;
      const expected = f + 1 - sent;
      if (chunks.length !== expected) throw new Error('显卡未返回全部画面');
      for (let i = 0; i < chunks.length; i++) {
        if (chunks[i].timestamp !== time(sent + i)) throw new Error('显卡未返回全部画面');
        totalBytes += chunks[i].byteLength;
      }
      const bytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (let i = 0; i < chunks.length; i++) {
        chunks[i].copyTo(bytes.subarray(offset));
        offset += chunks[i].byteLength;
      }
      if (cancelled()) return;
      await send(bytes, chunks.length);
      chunks.length = 0;
      sent = f + 1;
      progress(sent, totalFrames);
    }
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}
