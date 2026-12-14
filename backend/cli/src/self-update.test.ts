import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksumOf, replaceBinary } from "./self-update";
import { binaryUrl } from "./update-check";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const VERSION = "9.9.9";
const URL = binaryUrl(VERSION, "linux", "x64");
const SUMS_URL = URL.replace(/[^/]+$/, "SHA256SUMS");
const NEW_BINARY = `#!/bin/sh\necho ${VERSION}\n`;
const OLD_BINARY = "#!/bin/sh\necho 0.0.1\n";
const sha256 = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** A temp dir holding the installed (old) binary. */
function installed() {
  const dir = mkdtempSync(join(tmpdir(), "spider-self-update-"));
  dirs.push(dir);
  const target = join(dir, "spider");
  writeFileSync(target, OLD_BINARY, { mode: 0o755 });
  return { dir, target };
}

/** Fake GitHub release: the binary, and SHA256SUMS unless `sums` is null. */
function release(sums: string | null) {
  const urls: string[] = [];
  const fetch = async (input: string) => {
    urls.push(input);
    if (input === URL) return new Response(NEW_BINARY);
    if (input === SUMS_URL && sums !== null) return new Response(sums);
    return new Response("Not Found", { status: 404 });
  };
  return { fetch, urls };
}

const replace = (
  target: string,
  fetch: (input: string) => Promise<Response>,
  warnings: string[] = [],
) =>
  replaceBinary(VERSION, fetch, {
    target,
    platform: "linux",
    arch: "x64",
    warn: (message) => warnings.push(message),
  });

test("checksumOf reads text and binary mode lines", () => {
  const hex = "a".repeat(64);
  expect(checksumOf(`${hex}  spider-linux-x64\n`, "spider-linux-x64")).toBe(
    hex,
  );
  expect(checksumOf(`${hex} *spider-linux-x64\n`, "spider-linux-x64")).toBe(
    hex,
  );
  expect(
    checksumOf(`${hex}  spider-linux-arm64\n`, "spider-linux-x64"),
  ).toBeUndefined();
});

test("a matching checksum replaces the binary", async () => {
  const { dir, target } = installed();
  const gh = release(
    `${"0".repeat(64)}  spider-darwin-arm64\n${sha256(NEW_BINARY)}  spider-linux-x64\n`,
  );
  const warnings: string[] = [];
  expect(await replace(target, gh.fetch, warnings)).toBe(target);
  expect(gh.urls).toEqual([URL, SUMS_URL]);
  expect(warnings).toEqual([]);
  expect(readFileSync(target, "utf8")).toBe(NEW_BINARY);
  expect(statSync(target).mode & 0o777).toBe(0o755);
  expect(readdirSync(dir)).toEqual(["spider"]);
});

test("a checksum mismatch fails and leaves the old binary", async () => {
  const { dir, target } = installed();
  const gh = release(`${sha256("something else")}  spider-linux-x64\n`);
  await expect(replace(target, gh.fetch)).rejects.toThrow(
    "Checksum mismatch for spider-linux-x64",
  );
  expect(readFileSync(target, "utf8")).toBe(OLD_BINARY);
  expect(readdirSync(dir)).toEqual(["spider"]);
});

test("an asset missing from SHA256SUMS fails and leaves the old binary", async () => {
  const { target } = installed();
  const gh = release(`${sha256(NEW_BINARY)}  spider-darwin-arm64\n`);
  await expect(replace(target, gh.fetch)).rejects.toThrow(
    "spider-linux-x64 is not listed",
  );
  expect(readFileSync(target, "utf8")).toBe(OLD_BINARY);
});

test("a release from 0.1.3 on without SHA256SUMS fails and leaves the old binary", async () => {
  const { target } = installed();
  await expect(replace(target, release(null).fetch)).rejects.toThrow(
    "refusing to install an unverified binary",
  );
  expect(readFileSync(target, "utf8")).toBe(OLD_BINARY);
});

test("an older release without SHA256SUMS (before 0.1.3) warns and still replaces the binary", async () => {
  const { target } = installed();
  const old = "0.1.2";
  const oldUrl = binaryUrl(old, "linux", "x64");
  const oldBinary = `#!/bin/sh\necho ${old}\n`;
  const fetch = async (input: string) =>
    input === oldUrl
      ? new Response(oldBinary)
      : new Response("Not Found", { status: 404 });
  const warnings: string[] = [];
  await replaceBinary(old, fetch, {
    target,
    platform: "linux",
    arch: "x64",
    warn: (m) => warnings.push(m),
  });
  expect(warnings).toEqual([
    `${oldUrl.replace(/[^/]+$/, "SHA256SUMS")} not found; skipping checksum verification`,
  ]);
  expect(readFileSync(target, "utf8")).toBe(oldBinary);
});

test("a binary that reports another version is not installed", async () => {
  const { dir, target } = installed();
  const fetch = async (input: string) =>
    input === URL
      ? new Response(OLD_BINARY)
      : new Response(`${sha256(OLD_BINARY)}  spider-linux-x64\n`);
  await expect(replace(target, fetch)).rejects.toThrow(
    `The downloaded spider reports "0.0.1", expected ${VERSION}`,
  );
  expect(readFileSync(target, "utf8")).toBe(OLD_BINARY);
  expect(readdirSync(dir)).toEqual(["spider"]);
});

const PAD = "# padding\n";

/**
 * A fetch serving the binary as `chunks` chunks `gapMs` apart (NEW_BINARY, then comment padding),
 * then closing, or hanging forever when `stall` is set. Returns the full body for checksums.
 */
function trickle(chunks: number, gapMs: number, stall = false) {
  const full = NEW_BINARY + PAD.repeat(chunks - 1);
  const fetch = async (input: string, init?: RequestInit) => {
    if (input !== URL)
      return new Response(`${sha256(full)}  spider-linux-x64\n`);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, gapMs));
        if (init?.signal?.aborted) return;
        if (sent < chunks) {
          controller.enqueue(
            new TextEncoder().encode(sent === 0 ? NEW_BINARY : PAD),
          );
          sent++;
        } else if (!stall) controller.close();
      },
    });
    return new Response(body);
  };
  return { fetch, full };
}

test("a slow but steady download longer than the idle timeout in total succeeds", async () => {
  const { target } = installed();
  const { fetch, full } = trickle(12, 20);
  const progress: number[] = [];
  const started = Date.now();
  await replaceBinary(VERSION, fetch, {
    target,
    platform: "linux",
    arch: "x64",
    connectTimeoutMs: 100,
    idleTimeoutMs: 100,
    onProgress: (received) => progress.push(received),
  });
  expect(Date.now() - started).toBeGreaterThan(200);
  expect(progress.at(-1)).toBe(full.length);
  expect(readFileSync(target, "utf8")).toBe(full);
});

test("a stalled download fails with a clear message and leaves the binary alone", async () => {
  const { dir, target } = installed();
  const { fetch } = trickle(2, 10, true);
  await expect(
    replaceBinary(VERSION, fetch, {
      target,
      platform: "linux",
      arch: "x64",
      idleTimeoutMs: 80,
    }),
  ).rejects.toThrow(/Download stalled: no data from .* for 80 ms/);
  expect(readFileSync(target, "utf8")).toBe(OLD_BINARY);
  expect(readdirSync(dir)).toEqual(["spider"]);
});

test("a server that never answers fails with a connect timeout", async () => {
  const { target } = installed();
  const hang = (_input: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) =>
      init?.signal?.addEventListener("abort", () =>
        reject(init.signal?.reason),
      ),
    );
  await expect(
    replaceBinary(VERSION, hang, {
      target,
      platform: "linux",
      arch: "x64",
      connectTimeoutMs: 50,
    }),
  ).rejects.toThrow(/Timed out connecting to .* \(no response in 50 ms\)/);
});
