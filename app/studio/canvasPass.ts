export function canvasPass(width: number, height: number, fragment: string, flipY: boolean) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true })
  if (!gl) return
  const close = () => gl.getExtension('WEBGL_lose_context')?.loseContext()
  try {
    const program = gl.createProgram()
    if (!program) {
      close()
      return
    }
    const add = (type: number, src: string) => {
      const shader = gl.createShader(type)
      if (!shader) return
      gl.shaderSource(shader, '#version 300 es\n' + src)
      gl.compileShader(shader)
      gl.attachShader(program, shader)
      gl.deleteShader(shader)
    }
    add(
      gl.VERTEX_SHADER,
      `
      void main() {
        vec2 p = vec2(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1.);
        gl_Position = vec4(p, 0., 1.);
      }`,
    )
    add(gl.FRAGMENT_SHADER, fragment)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      close()
      return
    }
    gl.useProgram(program)
    gl.disable(gl.DITHER)
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height)
    // A later export can run out of GPU memory even if its profile was cached.
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) {
      close()
      return
    }
    function convert(source: HTMLCanvasElement) {
      gl!.texSubImage2D(gl!.TEXTURE_2D, 0, 0, 0, gl!.RGBA, gl!.UNSIGNED_BYTE, source)
      gl!.drawArrays(gl!.TRIANGLES, 0, 3)
      if (gl!.isContextLost()) throw new DOMException('Color transfer context lost')
      return canvas
    }
    return { convert, close, gl }
  } catch {
    close()
    return
  }
}
