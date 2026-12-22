export function canvasPass(width: number, height: number, fragment: string, flipY: boolean) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true })
  if (!gl) return
  const close = () => gl.getExtension('WEBGL_lose_context')?.loseContext()
  try {
    const program = gl.createProgram()
    if (!program) return close(), undefined
    for (const [type, src] of [
      [gl.VERTEX_SHADER, 'void main(){vec2 p=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);gl_Position=vec4(p,0.,1.);}'],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const s = gl.createShader(type)
      if (!s) continue
      gl.shaderSource(s, '#version 300 es\n' + src)
      gl.compileShader(s)
      gl.attachShader(program, s)
      gl.deleteShader(s)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return close(), undefined
    gl.useProgram(program)
    gl.disable(gl.DITHER)
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height)
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) return close(), undefined
    const convert = (source: HTMLCanvasElement) => {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      if (gl.isContextLost()) throw new DOMException('Color transfer context lost')
      return canvas
    }
    return { convert, close, gl }
  } catch {
    return close(), undefined
  }
}

export function alphaPass(width: number, height: number) {
  const pass = canvasPass(width, height, `
    precision highp float;
    uniform highp sampler2D source;
    out vec4 pixel;
    void main() {
      vec4 c = texelFetch(source, ivec2(gl_FragCoord.xy), 0);
      vec4 b = floor(c * 255.0 + 0.5);
      pixel = b.a > 0.0 ? vec4(floor(b.rgb * 255.0 / b.a + 0.5) / 255.0, c.a) : vec4(0.0);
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

export function limitedPass(width: number, height: number) {
  return canvasPass(width, height, `
    precision highp float;
    uniform sampler2D source;
    out vec4 pixel;
    void main() {
      vec3 rgb = texelFetch(source, ivec2(gl_FragCoord.xy), 0).rgb;
      float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
      pixel = vec4((224. * rgb + (16. - 5. * luma)) / 255., 1.);
    }`, true)
}

const INV_ALPHA_LUT = Float64Array.from({ length: 256 }, (_, a) => (a ? 255 / a : 0))
export function straightAlpha(bytes: Uint8Array, width: number) {
  const stride = width * 4
  for (let top = 0, bot = bytes.length - stride; top <= bot; top += stride, bot -= stride) {
    for (let x = 0; x < stride; x += 4) {
      const i = top + x, j = bot + x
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
