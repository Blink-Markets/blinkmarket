// Redaction for every log line the LLM runner writes (Q13 plan, section 4.3, "Key"). It is modelled on `redact` in
// examples/llm-agent/src/tools.ts, which a scripts/ file may not import, and widened: besides the secrets it is given it
// removes the forms a key takes inside a log line (JSON-escaped, URL-encoded, base64) and anything shaped like an
// Anthropic key, and `scrub` drops header fields from records before they are written.
//
// Spec-silent choices:
// - Header fields are removed by name, at any depth, case-insensitively (HEADER_FIELDS below).
// - A secret that is empty or only blanks is ignored, so a missing value cannot wipe a whole log.
// - A circular value is replaced by "[Circular]" instead of failing the log write.
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export const REDACTED = "[REDACTED]";

const HEADER_FIELDS = new Set(["headers", "x-api-key", "api-key", "authorization", "proxy-authorization", "cookie", "set-cookie"]);
// The shape of an Anthropic key: sk-ant-<kind>-<token>. Eight token characters or more, so the bare prefix is left alone.
const KEY_SHAPE = /sk-ant-[A-Za-z0-9_-]{8,}/g;

function forms(secret: string): string[] {
  return [
    secret,
    JSON.stringify(secret).slice(1, -1),
    encodeURIComponent(secret),
    Buffer.from(secret).toString("base64"),
    Buffer.from(secret).toString("base64url"),
  ];
}

export function redact(text: string, secrets: readonly string[]): string {
  const all = secrets.filter((secret) => secret.trim() !== "").flatMap(forms);
  // Longest first, so a form that contains another is replaced whole.
  const ordered = [...new Set(all)].sort((a, b) => b.length - a.length);
  const replaced = ordered.reduce((out, form) => out.replaceAll(form, REDACTED), text);
  return replaced.replace(KEY_SHAPE, REDACTED);
}

export function scrub(value: unknown, secrets: readonly string[]): unknown {
  const seen = new WeakSet<object>();
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return redact(node, secrets);
    if (node === null || typeof node !== "object") return node;
    if (seen.has(node)) return "[Circular]";
    seen.add(node);
    const out = Array.isArray(node)
      ? node.map(walk)
      : Object.fromEntries(
          Object.entries(node)
            .filter(([key]) => !HEADER_FIELDS.has(key.toLowerCase()))
            .map(([key, child]) => [redact(key, secrets), walk(child)]),
        );
    seen.delete(node);
    return out;
  };
  return walk(value);
}

// The one place the runner writes a log. Every record goes through `scrub`, and the finished text through `redact` again,
// so a key that only forms once the record is serialized (an escape, a joined string) is caught as well.
export class LogWriter {
  readonly root: string;
  readonly #secrets: readonly string[];

  constructor(root: string, secrets: readonly string[]) {
    this.root = resolve(root);
    this.#secrets = [...secrets];
  }

  #path(name: string): string {
    const path = resolve(this.root, name);
    const inside = relative(this.root, path);
    if (name === "" || isAbsolute(name) || inside === "" || inside.startsWith("..") || isAbsolute(inside))
      throw new RangeError(`log path ${JSON.stringify(name)} is not inside the log folder`);
    return path;
  }

  #text(value: unknown): string {
    return redact(JSON.stringify(scrub(value, this.#secrets)), this.#secrets);
  }

  appendLine(name: string, record: unknown): void {
    const path = this.#path(name);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${this.#text(record)}\n`);
  }

  writeJson(name: string, value: unknown): void {
    const path = this.#path(name);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, `${this.#text(value)}\n`);
    renameSync(temporary, path);
  }
}
