import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { BuiltinMemoryPressure } from "./server";

// The native supervisor is the only writer on the inherited pipe. Use line
// framing because a stream chunk can contain half a line or several signals.
export function readBuiltinPressure(input: Readable, update: (pressure: BuiltinMemoryPressure) => void): void {
  createInterface({ input, crlfDelay: Infinity }).on("line", (line) => {
    const pressure = /^memory-pressure (normal|warning|critical)$/.exec(line)?.[1];
    if (pressure === "normal" || pressure === "warning" || pressure === "critical") update(pressure);
  });
}
