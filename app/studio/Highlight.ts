import { h } from 'vue'
import { highlightSegments } from './lib/search'

export function Highlight(props: { text: string; tokens: string[] }) {
  return highlightSegments(props.text, props.tokens).map((seg, i) =>
    seg.hit ? h('mark', { key: i }, seg.text) : seg.text,
  )
}
Highlight.props = ['text', 'tokens']
