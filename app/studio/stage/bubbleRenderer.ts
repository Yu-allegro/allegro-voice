/**
 * Pixel-accurate speech bubble layout & renderer matching PJSK UIPartsLive2DTalkWindow.prefab.
 */

export const BUBBLE_WIDTH = 592;
export const BUBBLE_HEIGHT = 192;
export const BUBBLE_BOTTOM = 61;
export const BUBBLE_SLICE_BORDER = 34;
export const TAIL_WIDTH = 60;
export const TAIL_HEIGHT = 28;
export const TAIL_OFFSET_X = -160;
export const BUBBLE_TINT = 'rgba(68, 68, 102, 0.80)';

export const TEXT_PAD_LEFT = 54;
export const TEXT_PAD_RIGHT = 54;
export const TEXT_PAD_TOP = 40;
export const TEXT_PAD_BOTTOM = 24;
export const FONT_MAX_PX = 32;
export const FONT_MIN_PX = 18;
export const LINE_HEIGHT_RATIO = 1.24;
export const FONT_FAMILY = '"FOT-RodinNTLGPro-DB", "Yu Gothic UI", "Meiryo UI", "Microsoft YaHei UI", sans-serif';

export interface WrappedTextResult {
  fontSize: number;
  lineHeight: number;
  lines: string[];
}

export interface BubbleSprites {
  bubbleImg: HTMLImageElement | null;
  tailImg: HTMLImageElement | null;
}

let sharedMask: HTMLCanvasElement | null = null;
let sharedMaskCtx: CanvasRenderingContext2D | null = null;

function getMaskBuffer(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null } {
  if (!sharedMask) {
    sharedMask = document.createElement('canvas');
    sharedMaskCtx = sharedMask.getContext('2d');
  }
  if (sharedMask.width !== width || sharedMask.height !== height) {
    sharedMask.width = width;
    sharedMask.height = height;
  }
  return { canvas: sharedMask, ctx: sharedMaskCtx };
}

export function wrapTextLines(
  text: string,
  maxWidth: number,
  measureWidth: (str: string) => number,
): string[] {
  const normalized = (text || '').replace(/\r\n/g, '\n');
  const paragraphs = normalized.split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const ch of para) {
      const candidate = current + ch;
      if (current.length > 0 && measureWidth(candidate) > maxWidth) {
        lines.push(current);
        current = ch === ' ' ? '' : ch;
      } else {
        current = candidate;
      }
    }
    if (current.length > 0 || paragraphs.length === 1) {
      lines.push(current);
    }
  }
  return lines;
}

export function fitBubbleText(
  text: string,
  boxWidth: number,
  boxHeight: number,
  measureWithFont: (fontSize: number, str: string) => number,
): WrappedTextResult {
  // Most dialogue fits at full size. Keep the one-pass path for short lines.
  const full = wrapTextLines(text, boxWidth, s => measureWithFont(FONT_MAX_PX, s));
  const fullHeight = Math.round(FONT_MAX_PX * LINE_HEIGHT_RATIO);
  if (full.length * fullHeight <= boxHeight)
    return { fontSize: FONT_MAX_PX, lineHeight: fullHeight, lines: full };
  let low = FONT_MIN_PX, high = FONT_MAX_PX - 1;
  let best: WrappedTextResult | undefined;
  while (low <= high) {
    const size = Math.floor((low + high) / 2);
    const lines = wrapTextLines(text, boxWidth, (s) => measureWithFont(size, s));
    const lineHeight = Math.round(size * LINE_HEIGHT_RATIO);
    if (lines.length * lineHeight <= boxHeight || size === FONT_MIN_PX) {
      best = { fontSize: size, lineHeight, lines };
      low = size + 1;
    } else high = size - 1;
  }
  return best!;
}

function drawNineSlice(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  border: number,
): void {
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const b = Math.min(border, Math.floor(sw / 2), Math.floor(sh / 2));
  const sx = [0, b, sw - b, sw];
  const sy = [0, b, sh - b, sh];
  const tx = [dx, dx + b, dx + dw - b, dx + dw];
  const ty = [dy, dy + b, dy + dh - b, dy + dh];

  for (let row = 0; row < 3; row++) {
    const sH = sy[row + 1] - sy[row];
    const dH = ty[row + 1] - ty[row];
    if (sH <= 0 || dH <= 0) continue;
    for (let col = 0; col < 3; col++) {
      const sW = sx[col + 1] - sx[col];
      const dW = tx[col + 1] - tx[col];
      if (sW > 0 && dW > 0) {
        ctx.drawImage(img, sx[col], sy[row], sW, sH, tx[col], ty[row], dW, dH);
      }
    }
  }
}

export async function loadBubbleSprites(): Promise<BubbleSprites> {
  const loadImg = (src: string): Promise<HTMLImageElement | null> =>
    new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  const [bubbleImg, tailImg] = await Promise.all([
    loadImg('./game-ui/bg_base_r30_wh.png'),
    loadImg('./game-ui/balloon_talk_direction_wh.png'),
  ]);
  return { bubbleImg, tailImg };
}

export function renderBubbleCanvas(
  canvas: HTMLCanvasElement,
  text: string,
  sprites: BubbleSprites,
): void {
  const width = BUBBLE_WIDTH + 16;
  const height = BUBBLE_HEIGHT + TAIL_HEIGHT + 16;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, width, height);

  const bx = 8;
  const by = TAIL_HEIGHT + 8;

  const { canvas: mask, ctx: mctx } = getMaskBuffer(width, height);
  if (mctx) {
    mctx.globalCompositeOperation = 'source-over';
    mctx.clearRect(0, 0, width, height);
    if (sprites.bubbleImg) {
      drawNineSlice(mctx, sprites.bubbleImg, bx, by, BUBBLE_WIDTH, BUBBLE_HEIGHT, BUBBLE_SLICE_BORDER);
    } else {
      mctx.fillStyle = '#FFFFFF';
      mctx.beginPath();
      mctx.roundRect(bx, by, BUBBLE_WIDTH, BUBBLE_HEIGHT, 30);
      mctx.fill();
    }

    const tailX = bx + BUBBLE_WIDTH / 2 + TAIL_OFFSET_X - TAIL_WIDTH / 2;
    const tailY = by - TAIL_HEIGHT + 1;
    if (sprites.tailImg) {
      mctx.drawImage(sprites.tailImg, tailX, tailY, TAIL_WIDTH, TAIL_HEIGHT);
    } else {
      mctx.beginPath();
      mctx.moveTo(tailX + 6, by + 1);
      mctx.lineTo(tailX + 18, tailY);
      mctx.lineTo(tailX + TAIL_WIDTH - 4, by + 1);
      mctx.closePath();
      mctx.fill();
    }

    mctx.globalCompositeOperation = 'source-in';
    mctx.fillStyle = BUBBLE_TINT;
    mctx.fillRect(0, 0, width, height);
    ctx.drawImage(mask, 0, 0);
  }

  const content = (text || '').trim();
  if (!content) return;

  const boxW = BUBBLE_WIDTH - TEXT_PAD_LEFT - TEXT_PAD_RIGHT;
  const boxH = BUBBLE_HEIGHT - TEXT_PAD_TOP - TEXT_PAD_BOTTOM;
  let lastFontSize = -1;
  const fitted = fitBubbleText(content, boxW, boxH, (fontSize, s) => {
    if (fontSize !== lastFontSize) {
      lastFontSize = fontSize;
      ctx.font = `${fontSize}px ${FONT_FAMILY}`;
    }
    return ctx.measureText(s).width;
  });

  if (fitted.fontSize !== lastFontSize) {
    ctx.font = `${fitted.fontSize}px ${FONT_FAMILY}`;
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  const totalTextH = fitted.lines.length * fitted.lineHeight;
  const startY = by + TEXT_PAD_TOP + (boxH - totalTextH) / 2 + fitted.lineHeight / 2;
  const startX = bx + TEXT_PAD_LEFT;
  for (let i = 0; i < fitted.lines.length; i++) {
    ctx.fillText(fitted.lines[i], startX, startY + i * fitted.lineHeight);
  }
}
