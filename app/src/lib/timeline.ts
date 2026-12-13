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
