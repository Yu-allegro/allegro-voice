// At most one pipe write in flight. The other slot can be rendered without
// touching bytes owned by the writer. Always drain before releasing a mapping.
export async function streamFrames(
  slots: [Uint8Array, Uint8Array], count: number,
  render: (index: number, target: Uint8Array) => void,
  send: (bytes: Uint8Array, count: number) => Promise<void>,
  cancelled: () => boolean, progress: (done: number, total: number) => void,
  frameBytes: number,
) {
  const capacity = slots[0].length / frameBytes
  if (!Number.isInteger(capacity) || capacity < 1 || slots[1].length !== slots[0].length)
    throw Error('画面缓冲区大小不匹配')
  let pending: Promise<void> | undefined
  try {
    for (let i = 0; i < count && !cancelled(); i += capacity) {
      const target = slots[(i / capacity) % 2]
      const n = Math.min(capacity, count - i)
      for (let j = 0; j < n; j++) {
        if (cancelled()) return
        render(i + j, capacity === 1 ? target : target.subarray(j * frameBytes, (j + 1) * frameBytes))
      }
      if (pending) await pending
      if (cancelled()) return
      pending = send(n === capacity ? target : target.subarray(0, n * frameBytes), n)
        .then(() => progress(i + n, count))
    }
  } finally {
    await pending
  }
}

type SharedEvent = Event & { additionalData: string; getBuffer(): ArrayBuffer }
type WebView = EventTarget & { releaseBuffer: (buffer: ArrayBuffer) => void }

export async function sharedFrames(jobId: string, stride: number, request: () => Promise<void>) {
  const view = (window as Window & { chrome?: { webview?: WebView } }).chrome?.webview
  if (!view?.releaseBuffer) return
  let timeout = 0
  let received: ArrayBuffer | undefined
  let handedOff = false
  let receive: EventListener
  const delivered = new Promise<ArrayBuffer | undefined>((resolve) => {
    receive = (event) => {
      const e = event as SharedEvent
      if (e.additionalData === jobId) {
        received = e.getBuffer()
        resolve(received)
      }
    }
    view.addEventListener('sharedbufferreceived', receive)
    timeout = window.setTimeout(resolve, 3000)
  })
  try {
    await request()
    const buffer = await delivered
    if (!buffer) return
    if (buffer.byteLength !== 2 * stride) return
    const slots: [Uint8Array, Uint8Array] = [
      new Uint8Array(buffer, 0, stride), new Uint8Array(buffer, stride, stride),
    ]
    handedOff = true
    return { slots, close: () => view.releaseBuffer(buffer) }
  } catch {
    // Older WebView2 runtimes and low-memory systems can use binary IPC.
    return
  } finally {
    clearTimeout(timeout)
    view.removeEventListener('sharedbufferreceived', receive!)
    if (received && !handedOff) view.releaseBuffer(received)
  }
}
