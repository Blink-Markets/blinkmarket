// Apart from motion.ts, so that a test can import it without Remotion.
export function shake(t: number, at: number, duration?: number) {
  if (t < at || t >= at + (duration ?? .8)) return 0;
  return duration === undefined ? 9 * Math.sin((t - at) * Math.PI * 5) : -9 * Math.sin((t - at) * Math.PI * 4);
}
