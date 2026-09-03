import { describe, it, expect, vi } from "vitest";
import {
  verifyDirectoryPermission,
  requestDirectoryPermission,
} from "../src/services/filesystem.js";

function makeFakeDirectoryHandle({ queryResult, requestResult } = {}) {
  return {
    name: "test-folder",
    kind: "directory",
    queryPermission: vi.fn().mockResolvedValue(queryResult),
    requestPermission: vi.fn().mockResolvedValue(requestResult),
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
