import { canvasPass } from './canvasPass'

// Without unpack flipping the canvas top row becomes readPixels row zero.
export function alphaPass(width: number, height: number) {
  const pass = canvasPass(width, height, `
    precision highp float;
    uniform highp sampler2D source;
    out vec4 pixel;
    void main() {
      vec4 c = texelFetch(source, ivec2(gl_FragCoord.xy), 0);
      vec4 bytes = floor(c * 255.0 + 0.5);
      pixel = bytes.a > 0.0 ? vec4(floor(bytes.rgb * 255.0 / bytes.a + 0.5) / 255.0, c.a) : vec4(0.0);
    }`, false)
  if (!pass) return
  const { gl, convert, close } = pass
  return {
    close,
    read(source: HTMLCanvasElement, bytes: Uint8Array) {
      try {
        convert(source)
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
        return !gl.isContextLost() && gl.getError() === gl.NO_ERROR
      } catch { return false }
    },
  }
}

const INV_ALPHA_LUT = Float64Array.from({ length: 256 }, (_, a) => a ? 255 / a : 0)
export function straightAlpha(bytes: Uint8Array, width: number) {
  const stride = width * 4
  for (let top = 0, bottom = bytes.length - stride; top <= bottom; top += stride, bottom -= stride) {
    for (let x = 0; x < stride; x += 4) {
      const i = top + x, j = bottom + x
      const a = bytes[i + 3], b = bytes[j + 3]
      for (let k = 0; k < 3; k++) {
        const v = bytes[i + k]
        bytes[i + k] = Math.min(255, Math.round(bytes[j + k] * INV_ALPHA_LUT[b]))
        bytes[j + k] = Math.min(255, Math.round(v * INV_ALPHA_LUT[a]))
      }
      bytes[i + 3] = b
      bytes[j + 3] = a
    }
  }
}
