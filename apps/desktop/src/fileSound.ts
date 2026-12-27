// A short, quiet notification per completed batch or confirmed save.
// Unlock Web Audio during the click or drop, before starting async I/O.
let audio: AudioContext | undefined;
export function prepareSound(enabled: boolean) {
  if (!enabled || !window.AudioContext) return;
  try {
    const context = (audio ??= new AudioContext());
    if (context.state === "suspended") void context.resume().catch(() => {});
  } catch {
    // Sound is optional on devices without an audio output.
  }
}

export function playSuccess(enabled: boolean) {
  if (!enabled || !audio) return;
  try {
    const at = audio.currentTime;
    for (const [frequency, level, duration] of [
      [1032, 0.065, 0.46],
      [2120, 0.018, 0.22],
      [3096, 0.006, 0.12],
    ] as const) {
      const tone = audio.createOscillator();
      const gain = audio.createGain();
      tone.frequency.value = frequency;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(level, at + 0.007);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
      tone.connect(gain).connect(audio.destination);
      tone.start(at);
      tone.stop(at + duration);
    }
  } catch {
    // An audio failure must never turn a completed transfer into a retry.
  }
}
