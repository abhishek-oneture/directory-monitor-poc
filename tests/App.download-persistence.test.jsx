import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as filesystem from "../src/services/filesystem.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 1, sub-tests (b) and (c): Bug condition exploration tests for the
// missing blob-persistence step and the missing 520MB download batch limit.
//
// CRITICAL: these tests MUST FAIL (or demonstrate the gap) on unfixed code -
// failure confirms the bugs exist. DO NOT attempt to fix the tests or the
// code here when they fail.
// ---------------------------------------------------------------------------

vi.mock("../src/services/websocket.js", () => {
  return {
    WebSocketManager: vi.fn().mockImplementation(function FakeWebSocketManager() {
      this.onMessage = vi.fn();
      this.connect = vi.fn();
      this.send = vi.fn();
      this.close = vi.fn();
      this.isConnected = vi.fn().mockReturnValue(false);
    }),
  };
});

vi.mock("../src/services/database.js", async () => {
  const actual = await vi.importActual("../src/services/database.js");
  return {
    ...actual,
    initDB: vi.fn().mockResolvedValue(undefined),
    saveStateToIndexedDB: vi.fn().mockResolvedValue(undefined),
    restoreStateFromIndexedDB: vi.fn().mockResolvedValue(null),
    getDirectoryHandle: vi.fn(),
    saveDirectoryHandle: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../src/services/filesystem.js", async () => {
  const actual = await vi.importActual("../src/services/filesystem.js");
  return {
    ...actual,
    pickDirectory: vi.fn(),
    verifyDirectoryPermission: vi.fn(),
    writeBlobToDirectory: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../src/utils/monitor.js", async () => {
  const actual = await vi.importActual("../src/utils/monitor.js");
  return {
    ...actual,
    startMonitoring: vi.fn().mockResolvedValue(vi.fn()),
  };
});

function makeFakeDirectoryHandle(name = "test-folder") {
  return {
    name,
    kind: "directory",
    queryPermission: vi.fn().mockResolvedValue("granted"),
    requestPermission: vi.fn().mockResolvedValue("granted"),
    entries: async function* () {},
  };
}

/**
 * Installs a fake `navigator.serviceWorker` with a `ready` promise that
 * resolves to a registration whose `.active.postMessage` is spy-able, and
 * whose message-event listeners can be triggered manually to simulate the
 * real Service Worker posting messages back to the client (as
 * notifyClients() does in public/sw.js).
 */
function installFakeServiceWorker() {
  const postMessage = vi.fn();
  const registration = { active: { postMessage } };
  const messageHandlers = [];

  const fakeServiceWorker = {
    ready: Promise.resolve(registration),
    controller: null,
    addEventListener: vi.fn((type, handler) => {
      if (type === "message") messageHandlers.push(handler);
    }),
    removeEventListener: vi.fn((type, handler) => {
      if (type === "message") {
        const idx = messageHandlers.indexOf(handler);
        if (idx >= 0) messageHandlers.splice(idx, 1);
      }
    }),
  };

  Object.defineProperty(window.navigator, "serviceWorker", {
    value: fakeServiceWorker,
    configurable: true,
  });

  const simulateMessage = (data) => {
    for (const handler of [...messageHandlers]) {
      handler({ data });
    }
  };

  return { postMessage, simulateMessage, registration };
}

let restoreServiceWorker;

beforeEach(() => {
  vi.clearAllMocks();
  restoreServiceWorker = window.navigator.serviceWorker;
});

afterEach(() => {
  cleanup();
  if (restoreServiceWorker !== undefined) {
    Object.defineProperty(window.navigator, "serviceWorker", {
      value: restoreServiceWorker,
      configurable: true,
    });
  }
});

/** Selects a folder (so directoryHandleRef.current is set) and enables auto-download. */
async function selectFolderAndEnableAutoDownload() {
  const handle = makeFakeDirectoryHandle("staging-folder");
  filesystem.pickDirectory.mockResolvedValue(handle);

  render(<App />);

  fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
  });

  fireEvent.click(screen.getByRole("button", { name: /Enable Auto Download/i }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /Disable Auto Download/i })).toBeInTheDocument();
  });

  return handle;
}

/** Grabs the onMessage callback registered on the most recently constructed WebSocketManager mock. */
function latestWsOnMessageCallback() {
  const instances = WebSocketManager.mock.results;
  const latest = instances[instances.length - 1].value;
  return latest.onMessage.mock.calls[latest.onMessage.mock.calls.length - 1][0];
}

describe("Task 1 sub-test (b) / Property 2: Bug Condition - downloaded blobs must be persisted to disk", () => {
  it(
    "writeBlobToDirectory SHALL be called once per file in downloadedFiles with " +
      "(directoryHandleRef.current, file.name, file.blob) when a DOWNLOAD_BATCH_COMPLETE " +
      "message with a populated blob is received (design.md Property 2 / Requirement 2.2)",
    async () => {
      const { simulateMessage } = installFakeServiceWorker();
      const handle = await selectFolderAndEnableAutoDownload();

      const fakeBlob = new Blob(["file contents"], { type: "application/octet-stream" });

      await act(async () => {
        simulateMessage({
          type: "DOWNLOAD_BATCH_COMPLETE",
          successCount: 1,
          failedFiles: [],
          permanentlyFailedFiles: [],
          downloadedFiles: [{ name: "report.csv", path: "report.csv", size: 13, blob: fakeBlob }],
          downloadRetryCount: {},
        });
      });

      console.log(
        `[Exploration b] writeBlobToDirectory call count after DOWNLOAD_BATCH_COMPLETE: ` +
          `${filesystem.writeBlobToDirectory.mock.calls.length} ` +
          `(EXPECTED on unfixed code: 0 - this is the bug. EXPECTED after fix: 1.)`
      );

      // EXPECTED on unfixed code: FAILS (never called) - this failure IS
      // the counterexample proving the bug exists. Do not fix the test or
      // the code here.
      // EXPECTED after the fix (task 4): PASSES.
      expect(filesystem.writeBlobToDirectory).toHaveBeenCalledTimes(1);
      expect(filesystem.writeBlobToDirectory).toHaveBeenCalledWith(handle, "report.csv", fakeBlob);
    }
  );
});

describe("Task 1 sub-test (c) / Property 3: Bug Condition - download queue must be batched within 520MB", () => {
  it(
    "an oversized downloadQueue (>520MB) SHALL be posted to the Service Worker as a size-bounded " +
      "batch (<=520MB), not the entire queue in one message (design.md Property 3 / Requirement 2.3)",
    async () => {
      const { postMessage } = installFakeServiceWorker();
      await selectFolderAndEnableAutoDownload();

      const MAX_BATCH_SIZE = 520 * 1024 * 1024;
      const oneFileSize = 200 * 1024 * 1024; // 200MB
      const files = Array.from({ length: 5 }, (_, i) => ({
        name: `big-file-${i}.bin`,
        fileSize: oneFileSize,
        downloadLink: `http://localhost:3000/api/download_to_staging-from-disk/big-file-${i}.bin`,
      }));
      const totalSize = files.reduce((sum, f) => sum + f.fileSize, 0);
      expect(totalSize).toBeGreaterThan(MAX_BATCH_SIZE);

      const onMessageCallback = latestWsOnMessageCallback();

      await act(async () => {
        onMessageCallback({ type: "message", data: { type: "file_list", files } });
      });

      await waitFor(() => {
        expect(postMessage).toHaveBeenCalled();
      });

      const [message] = postMessage.mock.calls[0];
      const postedTotalSize = message.payload.downloadQueue.reduce(
        (sum, f) => sum + f.fileSize,
        0
      );

      console.log(
        `[Exploration c] DOWNLOAD_FILES posted with ${message.payload.downloadQueue.length} files, ` +
          `totaling ${postedTotalSize} bytes (limit is ${MAX_BATCH_SIZE} bytes, full queue is ` +
          `${totalSize} bytes). EXPECTED on unfixed code: postedTotalSize === totalSize (bug). ` +
          `EXPECTED after fix: postedTotalSize <= ${MAX_BATCH_SIZE}.`
      );

      // EXPECTED on unfixed code: FAILS (the full, unbounded queue is
      // posted) - this failure IS the counterexample proving the bug
      // exists. Do not fix the test or the code here.
      // EXPECTED after the fix (task 5): PASSES.
      expect(message.type).toBe("DOWNLOAD_FILES");
      expect(postedTotalSize).toBeLessThanOrEqual(MAX_BATCH_SIZE);
      expect(message.payload.downloadQueue.length).toBeLessThan(files.length);
    }
  );
});
