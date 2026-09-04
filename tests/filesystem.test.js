import { describe, it, expect, vi } from "vitest";
import {
  verifyDirectoryPermission,
  requestDirectoryPermission,
  getDirectorySnapshot,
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
