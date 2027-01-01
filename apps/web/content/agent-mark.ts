// The mark of an address: a small grid of dots drawn from its 40 digits and nothing else, so one address always has the
// same mark. It is decoration; nothing is to be read from it.

/** In a square of 76: `warm` dots are drawn in the second colour of the site. */
export type Dot = { x: number; y: number; r: number; warm: boolean };

export function markDots(address: string): Dot[] {
  const digits = [...address.slice(2).toLowerCase()].map((digit) => parseInt(digit, 16) || 0);
  const dots: Dot[] = [];
  // Six rows of three dots, each mirrored to the right half; two digits of the address for each.
  for (let y = 0; y < 6; y++) {
    for (let x = 0; x < 3; x++) {
      const at = (y * 3 + x) * 2;
      const size = digits[at] ?? 0;
      const warm = (digits[at + 1] ?? 0) > 12;
      for (const column of [x, 5 - x]) dots.push({ x: 8 + column * 12, y: 8 + y * 12, r: 1.4 + (size / 15) * 4.6, warm });
    }
  }
  return dots;
}
