import { createHash, generateKeyPairSync, sign as signP256 } from "node:crypto";
import { numberToHex, type Hex } from "viem";

/** Code that verifies one good P-256 signature at precompile 0x100 again and again, as long as it has gas. */
export function slowLoop(): Hex {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const message = Buffer.from("slow");
  const rs = signP256("sha256", message, { key: privateKey, dsaEncoding: "ieee-p1363" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const words = [
    createHash("sha256").update(message).digest(),
    rs.subarray(0, 32),
    rs.subarray(32),
    Buffer.from(x!, "base64url"),
    Buffer.from(y!, "base64url"),
  ];
  const head = words.map((w, i) => `7f${w.toString("hex")}60${numberToHex(i * 32, { size: 1 }).slice(2)}52`).join("");
  const loop = numberToHex(head.length / 2, { size: 2 }).slice(2);
  return `0x${head}5b602060a060a05f6101005afa5061${loop}56`;
}
