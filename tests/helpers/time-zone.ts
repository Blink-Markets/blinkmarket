/** Runs `read` with this process in the time zone `zone` (Node reads TZ again when it is set), then puts it back. */
export function inZone<T>(zone: string, read: () => T): T {
  const before = process.env["TZ"];
  process.env["TZ"] = zone;
  try {
    return read();
  } finally {
    if (before === undefined) delete process.env["TZ"];
    else process.env["TZ"] = before;
  }
}
