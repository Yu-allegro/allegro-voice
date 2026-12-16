import { canvasPass } from './canvasPass'

// A full-range BT.709 hardware encoder needs limited-range *samples* before
// muxing. Preserve the preview by processing only a separate export canvas.
export function limitedPass(width: number, height: number) {
  // Y' = (16 + 219Y) / 255, chroma scales by 224/255 around neutral.
  return canvasPass(width, height,
    `
    precision highp float;
    uniform sampler2D source;
    out vec4 pixel;
    void main() {
      vec3 rgb = texelFetch(source, ivec2(gl_FragCoord.xy), 0).rgb;
      float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
      pixel = vec4((224. * rgb + (16. - 5. * luma)) / 255., 1.);
    }`, true,
  )
}
