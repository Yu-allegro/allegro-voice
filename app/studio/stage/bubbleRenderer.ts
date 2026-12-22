/**
 * Pixel-accurate speech bubble layout & renderer matching PJSK UIPartsLive2DTalkWindow.prefab.
 */
export const BUBBLE_WIDTH = 592, BUBBLE_HEIGHT = 192, BUBBLE_BOTTOM = 61, BUBBLE_SLICE_BORDER = 34
export const TAIL_WIDTH = 60, TAIL_HEIGHT = 28, TAIL_OFFSET_X = -160
export const BUBBLE_TINT = 'rgba(68, 68, 102, 0.80)'
export const TEXT_PAD_LEFT = 54, TEXT_PAD_RIGHT = 54, TEXT_PAD_TOP = 40, TEXT_PAD_BOTTOM = 24
export const FONT_MAX_PX = 32, FONT_MIN_PX = 18, LINE_HEIGHT_RATIO = 1.24
export const FONT_FAMILY = '"FOT-RodinNTLGPro-DB", "Yu Gothic UI", "Meiryo UI", "Microsoft YaHei UI", sans-serif'

export interface WrappedTextResult { fontSize: number; lineHeight: number; lines: string[] }
export interface BubbleSprites { bubbleImg: HTMLImageElement | null; tailImg: HTMLImageElement | null }

let maskCanvas: HTMLCanvasElement | null = null
let maskCtx: CanvasRenderingContext2D | null = null

export function wrapTextLines(text: string, maxWidth: number, measureWidth: (str: string) => number): string[] {
  const paragraphs = (text || '').replace(/\r\n/g, '\n').split('\n')
  const lines: string[] = []
  for (const para of paragraphs) {
    if (!para) { lines.push(''); continue }
    let cur = ''
    for (const ch of para) {
      const next = cur + ch
      if (cur.length > 0 && measureWidth(next) > maxWidth) {
        lines.push(cur)
        cur = ch === ' ' ? '' : ch
      } else cur = next
    }
    if (cur.length > 0 || paragraphs.length === 1) lines.push(cur)
  }
  return lines
}

export function fitBubbleText(
  text: string, boxWidth: number, boxHeight: number,
  measure: (fontSize: number, str: string) => number,
): WrappedTextResult {
  const full = wrapTextLines(text, boxWidth, s => measure(FONT_MAX_PX, s))
  const fullH = Math.round(FONT_MAX_PX * LINE_HEIGHT_RATIO)
  if (full.length * fullH <= boxHeight) return { fontSize: FONT_MAX_PX, lineHeight: fullH, lines: full }
  let low = FONT_MIN_PX, high = FONT_MAX_PX - 1, best: WrappedTextResult | undefined
  while (low <= high) {
    const size = Math.floor((low + high) / 2)
    const lines = wrapTextLines(text, boxWidth, s => measure(size, s))
    const lineHeight = Math.round(size * LINE_HEIGHT_RATIO)
    if (lines.length * lineHeight <= boxHeight || size === FONT_MIN_PX) {
      best = { fontSize: size, lineHeight, lines }; low = size + 1
    } else high = size - 1
  }
  return best!
}

function drawNineSlice(ctx: CanvasRenderingContext2D, img: HTMLImageElement, dx: number, dy: number, dw: number, dh: number, border: number) {
  const sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height
  const b = Math.min(border, Math.floor(sw / 2), Math.floor(sh / 2))
  const sx = [0, b, sw - b, sw], sy = [0, b, sh - b, sh]
  const tx = [dx, dx + b, dx + dw - b, dx + dw], ty = [dy, dy + b, dy + dh - b, dy + dh]
  for (let r = 0; r < 3; r++) {
    const sH = sy[r + 1] - sy[r], dH = ty[r + 1] - ty[r]
    if (sH <= 0 || dH <= 0) continue
    for (let c = 0; c < 3; c++) {
      const sW = sx[c + 1] - sx[c], dW = tx[c + 1] - tx[c]
      if (sW > 0 && dW > 0) ctx.drawImage(img, sx[c], sy[r], sW, sH, tx[c], ty[r], dW, dH)
    }
  }
}

export async function loadBubbleSprites(): Promise<BubbleSprites> {
  const load = (src: string) => new Promise<HTMLImageElement | null>(resolve => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = src
  })
  const [bubbleImg, tailImg] = await Promise.all([load('./game-ui/bg_base_r30_wh.png'), load('./game-ui/balloon_talk_direction_wh.png')])
  return { bubbleImg, tailImg }
}

export function renderBubbleCanvas(canvas: HTMLCanvasElement, text: string, sprites: BubbleSprites) {
  const width = BUBBLE_WIDTH + 16, height = BUBBLE_HEIGHT + TAIL_HEIGHT + 16
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, width, height)
  const bx = 8, by = TAIL_HEIGHT + 8
  if (!maskCanvas) { maskCanvas = document.createElement('canvas'); maskCtx = maskCanvas.getContext('2d') }
  if (maskCanvas.width !== width || maskCanvas.height !== height) { maskCanvas.width = width; maskCanvas.height = height }
  if (maskCtx) {
    maskCtx.globalCompositeOperation = 'source-over'
    maskCtx.clearRect(0, 0, width, height)
    if (sprites.bubbleImg) drawNineSlice(maskCtx, sprites.bubbleImg, bx, by, BUBBLE_WIDTH, BUBBLE_HEIGHT, BUBBLE_SLICE_BORDER)
    else { maskCtx.fillStyle = '#FFFFFF'; maskCtx.beginPath(); maskCtx.roundRect(bx, by, BUBBLE_WIDTH, BUBBLE_HEIGHT, 30); maskCtx.fill() }
    const tailX = bx + BUBBLE_WIDTH / 2 + TAIL_OFFSET_X - TAIL_WIDTH / 2, tailY = by - TAIL_HEIGHT + 1
    if (sprites.tailImg) maskCtx.drawImage(sprites.tailImg, tailX, tailY, TAIL_WIDTH, TAIL_HEIGHT)
    else {
      maskCtx.beginPath(); maskCtx.moveTo(tailX + 6, by + 1); maskCtx.lineTo(tailX + 18, tailY)
      maskCtx.lineTo(tailX + TAIL_WIDTH - 4, by + 1); maskCtx.closePath(); maskCtx.fill()
    }
    maskCtx.globalCompositeOperation = 'source-in'
    maskCtx.fillStyle = BUBBLE_TINT
    maskCtx.fillRect(0, 0, width, height)
    ctx.drawImage(maskCanvas, 0, 0)
  }
  const content = (text || '').trim()
  if (!content) return
  const boxW = BUBBLE_WIDTH - TEXT_PAD_LEFT - TEXT_PAD_RIGHT, boxH = BUBBLE_HEIGHT - TEXT_PAD_TOP - TEXT_PAD_BOTTOM
  let lastSize = -1
  const fitted = fitBubbleText(content, boxW, boxH, (sz, s) => {
    if (sz !== lastSize) { lastSize = sz; ctx.font = `${sz}px ${FONT_FAMILY}` }
    return ctx.measureText(s).width
  })
  if (fitted.fontSize !== lastSize) ctx.font = `${fitted.fontSize}px ${FONT_FAMILY}`
  ctx.fillStyle = '#FFFFFF'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left'
  const startY = by + TEXT_PAD_TOP + (boxH - fitted.lines.length * fitted.lineHeight) / 2 + fitted.lineHeight / 2
  fitted.lines.forEach((line, i) => ctx.fillText(line, bx + TEXT_PAD_LEFT, startY + i * fitted.lineHeight))
}
