// At most one pipe write in flight. The other slot can be rendered without
// touching bytes owned by the writer. Always drain before releasing a mapping.
export async function streamFrames(
  slots: [Uint8Array, Uint8Array], count: number,
  render: (index: number, target: Uint8Array) => void,
  send: (bytes: Uint8Array, count: number) => Promise<void>,
  cancelled: () => boolean, progress: (done: number, total: number) => void,
) {
  let pending: Promise<void> | undefined
  try {
    for (let i = 0; i < count && !cancelled(); i++) {
      const target = slots[i % 2]
      render(i, target)
      if (pending) await pending
      if (cancelled()) return
      pending = send(target, 1).then(() => progress(i + 1, count))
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
  let receive: EventListener
  const delivered = new Promise<ArrayBuffer | undefined>((resolve) => {
    receive = (event) => {
      const e = event as SharedEvent
      if (e.additionalData === jobId) resolve(e.getBuffer())
    }
    view.addEventListener('sharedbufferreceived', receive)
    timeout = window.setTimeout(resolve, 3000)
  })
  try {
    await request()
    const buffer = await delivered
    if (!buffer) return
    if (buffer.byteLength !== 2 * stride) {
      view.releaseBuffer(buffer)
      return
    }
    const slots: [Uint8Array, Uint8Array] = [
      new Uint8Array(buffer, 0, stride), new Uint8Array(buffer, stride, stride),
    ]
    return { slots, close: () => view.releaseBuffer(buffer) }
  } catch {
    // Older WebView2 runtimes and low-memory systems can use binary IPC.
    return
  } finally {
    clearTimeout(timeout)
    view.removeEventListener('sharedbufferreceived', receive!)
  }
}
