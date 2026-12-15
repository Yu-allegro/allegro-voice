// Cover the final audio sample, including a partial last video frame.
export function frameCount(duration: number, tail: number, fps: number): number {
  const exact = Math.max(0.5, duration + tail) * fps
  if (!Number.isFinite(exact) || exact > 0xffffffff || !Number.isInteger(fps) || fps <= 0 || fps > 120)
    throw Error('请检查语音时长和帧率')
  return Math.ceil(exact - Number.EPSILON * exact)
}

// Use the voice as the clock while audible, then let the silent tail run on its own.
export function previewTime(
  time: number, elapsed: number, end: number, voiceEnd: number,
  audio: Pick<HTMLAudioElement, 'currentTime' | 'ended' | 'paused' | 'seeking'> | null,
): number {
  if (audio && time < voiceEnd && !audio.ended) {
    if (audio.seeking) return time;
    if (!audio.paused) return Math.min(end, Math.max(time, audio.currentTime));
  }
  return Math.min(end, time + elapsed);
}
