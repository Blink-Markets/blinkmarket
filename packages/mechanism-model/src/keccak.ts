// Keccak-256 (the original Keccak padding that Ethereum uses, not NIST SHA3-256) on BigInt lanes, so the model can
// compute the commitment of spec 4.2.5 (A-13) without any chain library. It is pure and deterministic.

const MASK64 = (1n << 64n) - 1n;
const RATE_BYTES = 136; // 1088 bits: the Keccak-256 rate

function rotl64(value: bigint, shift: number): bigint {
  const s = BigInt(shift % 64);
  return s === 0n ? value : ((value << s) | (value >> (64n - s))) & MASK64;
}

// Keccak-f[1600] on a 5 x 5 array of 64-bit lanes, lanes[x][y], in place.
function keccakF(lanes: bigint[][]): void {
  let lfsr = 1;
  for (let round = 0; round < 24; round++) {
    // theta
    const c = [0, 1, 2, 3, 4].map((x) => lanes[x]![0]! ^ lanes[x]![1]! ^ lanes[x]![2]! ^ lanes[x]![3]! ^ lanes[x]![4]!);
    const d = [0, 1, 2, 3, 4].map((x) => c[(x + 4) % 5]! ^ rotl64(c[(x + 1) % 5]!, 1));
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) lanes[x]![y] = lanes[x]![y]! ^ d[x]!;
    // rho and pi
    let x = 1;
    let y = 0;
    let current = lanes[x]![y]!;
    for (let t = 0; t < 24; t++) {
      [x, y] = [y, (2 * x + 3 * y) % 5];
      const next = lanes[x]![y]!;
      lanes[x]![y] = rotl64(current, ((t + 1) * (t + 2)) / 2);
      current = next;
    }
    // chi
    for (let row = 0; row < 5; row++) {
      const line = [0, 1, 2, 3, 4].map((col) => lanes[col]![row]!);
      for (let col = 0; col < 5; col++) lanes[col]![row] = line[col]! ^ (~line[(col + 1) % 5]! & MASK64 & line[(col + 2) % 5]!);
    }
    // iota: the round constant comes from a linear feedback shift register
    for (let j = 0; j < 7; j++) {
      lfsr = ((lfsr << 1) ^ ((lfsr >> 7) * 0x71)) % 256;
      if (lfsr & 2) lanes[0]![0] = lanes[0]![0]! ^ (1n << BigInt((1 << j) - 1));
    }
  }
}

/** The Keccak-256 digest of `data`, as 32 bytes. */
export function keccak256Bytes(data: Uint8Array): Uint8Array {
  const padded = new Uint8Array(Math.ceil((data.length + 1) / RATE_BYTES) * RATE_BYTES);
  padded.set(data);
  padded[data.length] = padded[data.length]! | 0x01;
  padded[padded.length - 1] = padded[padded.length - 1]! | 0x80;
  const lanes: bigint[][] = [0, 1, 2, 3, 4].map(() => [0n, 0n, 0n, 0n, 0n]);
  for (let offset = 0; offset < padded.length; offset += RATE_BYTES) {
    for (let lane = 0; lane < RATE_BYTES / 8; lane++) {
      let value = 0n;
      for (let byte = 7; byte >= 0; byte--) value = (value << 8n) | BigInt(padded[offset + lane * 8 + byte]!);
      const x = lane % 5;
      const y = Math.floor(lane / 5);
      lanes[x]![y] = lanes[x]![y]! ^ value;
    }
    keccakF(lanes);
  }
  const out = new Uint8Array(32);
  for (let lane = 0; lane < 4; lane++) {
    let value = lanes[lane % 5]![Math.floor(lane / 5)]!;
    for (let byte = 0; byte < 8; byte++) {
      out[lane * 8 + byte] = Number(value & 0xffn);
      value >>= 8n;
    }
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function fromHex(hex: string, length: number, what: string): Uint8Array {
  if (!new RegExp(`^0x[0-9a-fA-F]{${length * 2}}$`).test(hex)) throw new TypeError(`${what} must be ${length} bytes of hex, got ${hex}`);
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  return out;
}

/** The Keccak-256 digest of the UTF-8 bytes of `text`, as 0x-prefixed hex. */
export function keccak256Text(text: string): string {
  return toHex(keccak256Bytes(new TextEncoder().encode(text)));
}

/** The Keccak-256 digest of a 0x-prefixed hex byte string, as 0x-prefixed hex. */
export function keccak256Hex(hex: string): string {
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new TypeError(`not a hex byte string: ${hex}`);
  return toHex(keccak256Bytes(fromHex(hex, (hex.length - 2) / 2, "bytes")));
}

/** `keccak256("BlinkForecastCommit(...)")` of spec 4.2.5 (A-13). */
export const COMMIT_TYPEHASH = keccak256Text(
  "BlinkForecastCommit(uint256 chainId,address bounties,uint256 marketId,uint256 window,address forecaster,uint64 reportWad,bytes32 salt)",
);

export interface CommitmentFields {
  chainId: bigint;
  /** The address of the bounty contract, 0x plus 40 hex digits. */
  bounties: string;
  marketId: bigint;
  window: bigint;
  /** The forecaster's address, 0x plus 40 hex digits. */
  forecaster: string;
  reportWad: bigint;
  /** bytes32 as 0x plus 64 hex digits. */
  salt: string;
}

function word(value: bigint, what: string): Uint8Array {
  if (value < 0n || value >= 1n << 256n) throw new RangeError(`${what} is not a uint256`);
  return fromHex(`0x${value.toString(16).padStart(64, "0")}`, 32, what);
}

function addressWord(address: string, what: string): Uint8Array {
  const out = new Uint8Array(32);
  out.set(fromHex(address, 20, what), 12);
  return out;
}

/**
 * The commitment of spec 4.2.5 (A-13): keccak256(abi.encode(COMMIT_TYPEHASH, chainid, bounties, marketId, window,
 * forecaster, reportWad, salt)). Every field is one 32-byte word, so the encoding is the concatenation of the words.
 */
export function commitmentHash(fields: CommitmentFields): string {
  if (fields.reportWad >= 1n << 64n) throw new RangeError("reportWad is not a uint64");
  const words = [
    fromHex(COMMIT_TYPEHASH, 32, "typehash"),
    word(fields.chainId, "chainId"),
    addressWord(fields.bounties, "bounties"),
    word(fields.marketId, "marketId"),
    word(fields.window, "window"),
    addressWord(fields.forecaster, "forecaster"),
    word(fields.reportWad, "reportWad"),
    fromHex(fields.salt, 32, "salt"),
  ];
  const encoded = new Uint8Array(words.length * 32);
  words.forEach((w, i) => encoded.set(w, i * 32));
  return toHex(keccak256Bytes(encoded));
}
