import { describe, it, expect, vi } from "vitest";
import {
  verifyDirectoryPermission,
  requestDirectoryPermission,
  getDirectorySnapshot,
  computeContentHash,
} from "../src/services/filesystem.js";

function makeFakeDirectoryHandle({ queryResult, requestResult } = {}) {
  return {
    name: "test-folder",
    kind: "directory",
    queryPermission: vi.fn().mockResolvedValue(queryResult),
    requestPermission: vi.fn().mockResolvedValue(requestResult),
  };
}

/**
 * Builds a fake FileSystemDirectoryHandle whose entries() yields the given
 * files. Each file's size/lastModified is derived from its name length so
 * the snapshot has stable, inspectable values.
 */
function makeScannableDirectoryHandle(fileNames) {
  return {
    name: "scan-folder",
    kind: "directory",
    async *entries() {
      for (const name of fileNames) {
        const fileHandle = {
          kind: "file",
          getFile: async () => ({
            name,
            size: name.length,
            lastModified: 1000,
          }),
        };
        yield [name, fileHandle];
      }
    },
  };
}

/**
 * Builds a scannable directory handle whose files expose real bytes via
 * arrayBuffer(), so getDirectorySnapshot can compute a contentHash.
 * `contents` is a map of fileName -> string content.
 */
function makeHashableDirectoryHandle(contents) {
  const encoder = new TextEncoder();
  return {
    name: "hash-folder",
    kind: "directory",
    async *entries() {
      for (const [name, text] of Object.entries(contents)) {
        const bytes = encoder.encode(text);
        const fileHandle = {
          kind: "file",
          getFile: async () => ({
            name,
            size: bytes.byteLength,
            lastModified: 1000,
            arrayBuffer: async () => bytes.buffer.slice(0),
          }),
        };
        yield [name, fileHandle];
      }
    },
  };
}

describe("filesystem: verifyDirectoryPermission", () => {
  it.each(["granted", "prompt", "denied"])(
    'resolves "%s" when queryPermission resolves "%s", and calls it with { mode: "read" }',
    async (permissionState) => {
      const handle = makeFakeDirectoryHandle({ queryResult: permissionState });

      const result = await verifyDirectoryPermission(handle);

      expect(result).toBe(permissionState);
      expect(handle.queryPermission).toHaveBeenCalledTimes(1);
      expect(handle.queryPermission).toHaveBeenCalledWith({ mode: "read" });
      expect(handle.requestPermission).not.toHaveBeenCalled();
    }
  );
});

describe("filesystem: requestDirectoryPermission", () => {
  it.each(["granted", "prompt", "denied"])(
    'resolves "%s" when requestPermission resolves "%s", and calls it with { mode: "read" }',
    async (permissionState) => {
      const handle = makeFakeDirectoryHandle({ requestResult: permissionState });

      const result = await requestDirectoryPermission(handle);

      expect(result).toBe(permissionState);
      expect(handle.requestPermission).toHaveBeenCalledTimes(1);
      expect(handle.requestPermission).toHaveBeenCalledWith({ mode: "read" });
      expect(handle.queryPermission).not.toHaveBeenCalled();
    }
  );
});

describe("filesystem: getDirectorySnapshot ignores .crswap swap files", () => {
  it("excludes transient .crswap files while keeping real files", async () => {
    const handle = makeScannableDirectoryHandle([
      "report.csv",
      "report.csv.crswap",
      "data.bin",
      "data.bin.crswap",
    ]);

    const snapshot = await getDirectorySnapshot(handle);

    expect([...snapshot.keys()].sort()).toEqual(["data.bin", "report.csv"]);
    expect(snapshot.has("report.csv.crswap")).toBe(false);
    expect(snapshot.has("data.bin.crswap")).toBe(false);
  });

  it("returns real files unchanged when no swap files are present", async () => {
    const handle = makeScannableDirectoryHandle(["a.txt", "b.txt"]);

    const snapshot = await getDirectorySnapshot(handle);

    expect([...snapshot.keys()].sort()).toEqual(["a.txt", "b.txt"]);
  });
});

describe("filesystem: getDirectorySnapshot does not hash (cheap scan)", () => {
  it("does not compute a contentHash during scanning", async () => {
    // Hashing was intentionally moved out of the scan (which runs every poll)
    // and into the monitor's selective, cached hash phase. The snapshot should
    // carry only cheap metadata.
    const snapshot = await getDirectorySnapshot(
      makeHashableDirectoryHandle({ "a.txt": "hello" })
    );
    expect(snapshot.get("a.txt").contentHash).toBeUndefined();
    expect(snapshot.get("a.txt")).toMatchObject({
      name: "a.txt",
      path: "a.txt",
      size: 5,
    });
  });
});

describe("filesystem: computeContentHash", () => {
  const encoder = new TextEncoder();
  const fileOf = (text) => {
    const bytes = encoder.encode(text);
    return { arrayBuffer: async () => bytes.buffer.slice(0) };
  };
  const hasSubtle = typeof crypto !== "undefined" && !!crypto.subtle;

  it.runIf(hasSubtle)(
    "produces a stable 64-char hex hash and distinguishes different contents",
    async () => {
      const h1 = await computeContentHash(fileOf("hello"));
      const h2 = await computeContentHash(fileOf("hello"));
      const h3 = await computeContentHash(fileOf("world"));

      expect(typeof h1).toBe("string");
      expect(h1.length).toBe(64); // SHA-256 hex
      expect(h1).toBe(h2); // deterministic
      expect(h3).not.toBe(h1);
    }
  );

  it("returns null (no throw) when the input has no arrayBuffer()", async () => {
    expect(await computeContentHash({ size: 5 })).toBeNull();
  });
});
