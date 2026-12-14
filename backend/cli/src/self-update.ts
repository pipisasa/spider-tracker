import type { FetchLike } from "@repo/sdk";
import { chmod, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { binaryUrl } from "./update-check";
import { compareVersions } from "./version";

const FIRST_VERSION_WITH_SUMS = "0.1.3";

/** True when running as a `bun build --compile` binary rather than from source. */
export const isCompiled = () =>
  Bun.main.startsWith("/$bunfs/") || /[\\/]~BUN[\\/]/.test(Bun.main);

export interface ReplaceBinaryOptions {
  /** The binary to replace; defaults to the running one. */
  target?: string;
  platform?: string;
  arch?: string;
  /** Called for a non-fatal problem (a release without SHA256SUMS). */
  warn?: (message: string) => void;
  /** How long to wait for the connection and response headers (default 30 s). */
  connectTimeoutMs?: number;
  /** Abort a body download when no bytes arrive for this long (default 30 s). */
  idleTimeoutMs?: number;
  /** Called after each chunk of the binary with bytes received and the total (if known). */
  onProgress?: (received: number, total: number | undefined) => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Fetches `url` and reads the whole body. The timeout covers only connecting and the headers;
 * after that the download is aborted only when no bytes arrive for `idleMs`, so a slow but
 * steady link never fails however long the body takes.
 */
async function download(
  fetch: FetchLike,
  url: string,
  timeouts: { connectMs: number; idleMs: number },
  onProgress?: (received: number, total: number | undefined) => void,
): Promise<{ res: Response; bytes: Uint8Array }> {
  const controller = new AbortController();
  let timer = setTimeout(
    () =>
      controller.abort(
        new Error(
          `Timed out connecting to ${url} (no response in ${timeouts.connectMs} ms)`,
        ),
      ),
    timeouts.connectMs,
  );
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok || !res.body) {
      return { res, bytes: new Uint8Array() };
    }
    const total = Number(res.headers.get("content-length")) || undefined;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    const aborted = new Promise<never>((_, reject) =>
      controller.signal.addEventListener(
        "abort",
        () => reject(controller.signal.reason),
        { once: true },
      ),
    );
    for (;;) {
      const stalled = new Error(
        `Download stalled: no data from ${url} for ${timeouts.idleMs} ms`,
      );
      timer = setTimeout(() => controller.abort(stalled), timeouts.idleMs);
      const chunk = await Promise.race([reader.read(), aborted]);
      clearTimeout(timer);
      if (chunk.done) break;
      chunks.push(chunk.value);
      received += chunk.value.byteLength;
      onProgress?.(received, total);
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { res, bytes };
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error)
      throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The sha256 SHA256SUMS lists for `asset` (`<hex>  <name>` or `<hex> *<name>` lines). */
export function checksumOf(sums: string, asset: string): string | undefined {
  for (const line of sums.split("\n")) {
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim());
    if (match?.[2] === asset) return match[1]?.toLowerCase();
  }
  return undefined;
}

/**
 * Replaces the binary with release `version`: downloads it, verifies it against the release's
 * SHA256SUMS, writes it next to the binary, checks that it reports `version`, then renames it over
 * the old one in one step. Returns the replaced binary's path.
 */
export async function replaceBinary(
  version: string,
  fetch: FetchLike,
  options: ReplaceBinaryOptions = {},
): Promise<string> {
  const target = options.target ?? (await realpath(process.execPath));
  const dir = dirname(target);
  const temp = join(
    dir,
    `.${basename(target)}-${version}-${process.pid}.download`,
  );
  const url = binaryUrl(version, options.platform, options.arch);
  const asset = basename(url);
  const sumsUrl = `${dirname(url)}/SHA256SUMS`;
  const timeouts = {
    connectMs: options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    idleMs: options.idleTimeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
  try {
    const { res, bytes } = await download(
      fetch,
      url,
      timeouts,
      options.onProgress,
    );
    if (!res.ok)
      throw new Error(`Download failed: ${url} (HTTP ${res.status})`);

    // Releases before cli-v0.1.3 have no SHA256SUMS; from 0.1.3 on a missing file means a broken
    // or tampered release, so it is an error.
    const { res: sumsRes, bytes: sumsBytes } = await download(
      fetch,
      sumsUrl,
      timeouts,
    );
    if (
      sumsRes.status === 404 &&
      compareVersions(version, FIRST_VERSION_WITH_SUMS) >= 0
    ) {
      throw new Error(
        `${sumsUrl} is missing; refusing to install an unverified binary`,
      );
    }
    if (sumsRes.status === 404) {
      options.warn?.(`${sumsUrl} not found; skipping checksum verification`);
    } else {
      if (!sumsRes.ok)
        throw new Error(`Download failed: ${sumsUrl} (HTTP ${sumsRes.status})`);
      const expected = checksumOf(new TextDecoder().decode(sumsBytes), asset);
      if (!expected) throw new Error(`${asset} is not listed in ${sumsUrl}`);
      const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      if (actual !== expected)
        throw new Error(
          `Checksum mismatch for ${asset} (expected ${expected}, got ${actual})`,
        );
    }

    await Bun.write(temp, bytes);
    await chmod(temp, 0o755);
    if (process.platform === "darwin") {
      Bun.spawnSync(["xattr", "-d", "com.apple.quarantine", temp], {
        stdout: "ignore",
        stderr: "ignore",
      });
    }
    const check = Bun.spawnSync([temp, "--version"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 15_000,
    });
    const reported = check.stdout.toString().trim();
    if (check.exitCode !== 0 || reported !== version) {
      throw new Error(
        `The downloaded spider reports "${reported || `exit ${check.exitCode}`}", expected ${version}`,
      );
    }
    await rename(temp, target);
    return target;
  } catch (error) {
    await rm(temp, { force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(
        `Can't write to ${dir}. Reinstall instead: curl -fsSL https://tracker.batele.plus/install.sh | sh`,
      );
    }
    throw error;
  }
}
