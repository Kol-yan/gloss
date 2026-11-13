import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  checkPreflightStatus,
  chooseCutoffs,
  firstLineFromPrefix,
  normalizedToken,
  parseLine,
  serializeTable,
} from "../../scripts/build-frequency-bands";

describe("preflight range probe", () => {
  it("refuses a 200 response to a Range request", () => {
    expect(() => checkPreflightStatus(15, 200)).toThrow(/range required/);
    expect(() => checkPreflightStatus(15, 206)).not.toThrow();
  });

  it("reads the first line from a bounded prefix", () => {
    const line = firstLineFromPrefix(gzipSync("Trichiulus_NOUN\t1826,2,2\nnext\t1,1,1\n"));
    expect(line).toBe("Trichiulus_NOUN\t1826,2,2");
  });

  it("accepts a gzip prefix that contains a complete first record without a trailer", () => {
    const full = gzipSync("Trichiulus_NOUN\t1826,2,2\nnext\t1,1,1\n");
    expect(firstLineFromPrefix(full.subarray(0, full.length - 8))).toBe("Trichiulus_NOUN\t1826,2,2");
  });

  it("rejects a truncated Range body instead of parsing it", () => {
    const full = gzipSync("Trichiulus_NOUN\t1826,2,2\n");
    expect(() => firstLineFromPrefix(Buffer.from(full.subarray(0, 10)))).toThrow();
  });
});

describe("corpus tokenization", () => {
  it("counts only raw untagged lower-case spellings", () => {
    expect(normalizedToken("the")).toBe("the");
    expect(normalizedToken("the_NOUN")).toBeNull();
    expect(normalizedToken("The")).toBeNull();
    expect(normalizedToken("well-being")).toBeNull();
  });

  it("sums yearly match counts and drops tagged forms", () => {
    expect(parseLine("the\t1900,100,10\t2000,50,5")).toEqual({ word: "the", count: 150 });
    expect(parseLine("the_NOUN\t1900,100,10")).toBeNull();
  });
});

describe("band cutoffs", () => {
  it("separates ordered labels at changing counts", () => {
    const cutoffs = chooseCutoffs([
      { text: "a", band: "core", count: 1000 },
      { text: "b", band: "core", count: 900 },
      { text: "c", band: "common", count: 500 },
      { text: "d", band: "common", count: 400 },
      { text: "e", band: "uncommon", count: 100 },
      { text: "f", band: "rare", count: 10 },
    ]);
    expect(cutoffs).toEqual({ coreMin: 900, commonMin: 400, uncommonMin: 100 });
    const table = serializeTable(
      new Map([
        ["a", 1000],
        ["b", 900],
        ["c", 500],
        ["d", 400],
        ["e", 100],
        ["f", 10],
      ]),
      cutoffs,
    );
    expect(table.wordCount).toBe(6);
    expect(table.byBand).toEqual({ core: 2, common: 2, uncommon: 1, rare: 1 });
  });
});

describe("generated frequency table", () => {
  it("matches its own metadata and stays within the size budget", async () => {
    const data = await import("@/server/learning/priority/frequency-bands-data");
    const table = await import("@/server/learning/priority/frequency-bands");
    const parsed = table.frequencyTable();
    expect(parsed.size).toBe(data.FREQUENCY_TABLE_WORD_COUNT);
    expect(data.FREQUENCY_TABLE_BYTES).toBeLessThanOrEqual(1_500_000);
    expect(Buffer.byteLength(data.FREQUENCY_TABLE_DATA, "utf8")).toBe(data.FREQUENCY_TABLE_BYTES);
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(data.FREQUENCY_TABLE_DATA).digest("hex")).toBe(
      data.FREQUENCY_TABLE_SHA256,
    );
    const counts = { core: 0, common: 0, uncommon: 0, rare: 0 };
    for (const band of parsed.values()) counts[band] += 1;
    expect(counts).toEqual(data.FREQUENCY_TABLE_BAND_COUNTS);
    expect(parsed.size).toBeGreaterThan(100_000);
  });
});


describe("CLI fixture run", () => {
  it("builds a table from fixture exports and removes scratch files", async () => {
    const { createServer } = await import("node:http");
    const { gzipSync } = await import("node:zlib");
    const { mkdtempSync, existsSync, readdirSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawn } = await import("node:child_process");

    const firstLines: Record<number, string> = {
      14: "Shenane_NOUN\t2000,5,5\n",
      15: "Trichiulus_NOUN\t2000,5,5\n",
      23: "www.socialstudies\t2000,5,5\n",
    };
    const body =
      "the\t2000,100,1\ntime\t2000,50,1\non\t2000,70,1\ncut\t2000,30,1\ncorners\t2000,5,1\nbit\t2000,40,1\na\t2000,200,1\nmake\t2000,80,1\ndecision\t2000,10,1\n";
    const fixtures = new Map<string, Buffer>();
    for (let index = 14; index <= 23; index += 1) {
      const text = `${firstLines[index] ?? "apple\t2000,7,1\n"}${index === 15 ? body : ""}`;
      fixtures.set(`/eng/1-${String(index).padStart(5, "0")}-of-00024.gz`, gzipSync(text));
    }
    const server = createServer((request, response) => {
      const data = fixtures.get(request.url ?? "");
      if (!data) {
        response.writeHead(404);
        response.end();
        return;
      }
      const range = request.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]), data.length - 1);
        response.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${data.length}`,
          "Content-Length": end - start + 1,
        });
        response.end(data.subarray(start, end + 1));
        return;
      }
      response.writeHead(200, { "Content-Length": data.length });
      response.end(data);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), "gloss-ngram-fixture-"));
    try {
      const out = join(dir, "frequency-bands-data.ts");
      const started = Date.now();
      // Async spawn: spawnSync would block the event loop and starve this
      // in-process fixture server, deadlocking the child.
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "scripts/build-frequency-bands.ts", "--cache-dir", dir, "--out", out, "--max-bytes", "50000", "--max-minutes", "1"],
        {
          cwd: new URL("../..", import.meta.url),
          env: { ...process.env, NGRAM_EXPORT_BASE: `http://127.0.0.1:${port}/eng/` },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      const status = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve(null);
        }, 10_000);
        child.on("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.on("error", () => {
          clearTimeout(timer);
          resolve(null);
        });
      });
      const elapsed = Date.now() - started;
      expect(status, stderr).toBe(0);
      expect(elapsed).toBeLessThan(10_000);
      expect(stdout).toMatch(/starter agreement: \d+\/\d+/);
      const written = readFileSync(out, "utf8");
      expect(written).toMatch(/FREQUENCY_TABLE_WORD_COUNT = [1-9]/);
      expect(readdirSync(dir).filter((name) => name.endsWith(".gz"))).toEqual([]);
      expect(existsSync(out)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});
