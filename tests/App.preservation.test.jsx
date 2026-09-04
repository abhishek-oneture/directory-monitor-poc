import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import fc from "fast-check";
import App from "../src/components/App.jsx";
import * as database from "../src/services/database.js";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";

// ---------------------------------------------------------------------------
// Task 2: Preservation property tests (written BEFORE implementing the fix).
//
// Property 2 (design.md): "For any input where none of the three bug
// conditions hold ... the fixed code SHALL produce exactly the same result
// and side effects as the original code."
//
// IMPORTANT: these tests are run against UNFIXED code FIRST to observe and
// record actual baseline behavior. They are expected to PASS now, and must
// continue to PASS after each fix (tasks 3.3, 4.3, 5.5) without being
// rewritten.
// ---------------------------------------------------------------------------

const MAX_BATCH_SIZE = 520 * 1024 * 1024; // 520MB, mirrors App.jsx's constant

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
  };
});

vi.mock("../src/utils/monitor.js", async () => {
  const actual = await vi.importActual("../src/utils/monitor.js");
  return {
    ...actual,
    startMonitoring: vi.fn(),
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

function installFakeServiceWorker() {
  const postMessage = vi.fn();
  const registration = { active: { postMessage } };

  Object.defineProperty(window.navigator, "serviceWorker", {
    value: {
      ready: Promise.resolve(registration),
      controller: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
    configurable: true,
  });

  return { postMessage };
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

// ---------------------------------------------------------------------------
// Preservation 1: Upload batching (selectBatchWithinSizeLimit for uploads)
// never exceeds MAX_BATCH_SIZE, and a queue already within the limit is
// sent in full as a single batch.
//
// selectBatchWithinSizeLimit is not exported from App.jsx, so this is
// observed through the public behavior it drives: clicking "Batch Upload"
// posts a UPLOAD_FILES message to the Service Worker whose filesToUpload
// batch total never exceeds MAX_BATCH_SIZE.
// ---------------------------------------------------------------------------
describe("Preservation: upload batching never exceeds MAX_BATCH_SIZE (observed on unfixed code)", () => {
  const pendingFileArb = fc
    .array(
      fc.record({
        path: fc.string({ minLength: 1, maxLength: 12 }),
        size: fc.integer({ min: 0, max: 300 * 1024 * 1024 }),
      }),
      { minLength: 1, maxLength: 6 }
    )
    .map((files) => {
      // Ensure unique paths (mergeByKey/pendingFiles keys on path).
      const seen = new Set();
      return files
        .filter((f) => {
          if (seen.has(f.path)) return false;
          seen.add(f.path);
          return true;
        })
        .map((f, i) => ({ path: `${f.path}-${i}`, size: f.size, file: { size: f.size } }));
    });

  it("property: the posted upload batch total size never exceeds MAX_BATCH_SIZE, and a queue within the limit is sent whole", async () => {
    await fc.assert(
      fc.asyncProperty(pendingFileArb, async (pendingFiles) => {
        // At least one file with real bytes is required, otherwise the 0-byte
        // skip (Requirement 5) means no UPLOAD_FILES batch is ever posted.
        fc.pre(pendingFiles.some((f) => f.size > 0));

        vi.clearAllMocks();
        database.restoreStateFromIndexedDB.mockResolvedValue(null);
        monitor.startMonitoring.mockResolvedValue(vi.fn());
        const { postMessage } = installFakeServiceWorker();

        const handle = makeFakeDirectoryHandle();
        filesystem.pickDirectory.mockResolvedValue(handle);

        render(<App />);
        fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));
        await waitFor(() => {
          expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
        });

        // Seed pendingFiles via a simulated monitor change (mirrors real flow).
        const onChangesCallback = monitor.startMonitoring.mock.calls[0][1];
        act(() => {
          onChangesCallback({ added: pendingFiles, modified: [], deleted: [] });
        });

        await waitFor(() => {
          expect(
            screen.getByRole("button", { name: new RegExp(`Batch Upload \\(${pendingFiles.length}\\)`) })
          ).toBeInTheDocument();
        });

        fireEvent.click(screen.getByRole("button", { name: /Batch Upload/i }));

        await waitFor(() => {
          expect(postMessage).toHaveBeenCalled();
        });

        const [message] = postMessage.mock.calls[0];
        expect(message.type).toBe("UPLOAD_FILES");
        const batch = message.payload.filesToUpload;
        const batchTotal = batch.reduce((sum, f) => sum + (f.size || 0), 0);

        // 0-byte files are intentionally skipped (still-being-written guard,
        // Requirement 5 of download-upload-round-robin-coordination) and left
        // pending, so the upload batch is built only from files with real
        // bytes. Compare against the eligible (non-zero) files accordingly.
        const eligibleFiles = pendingFiles.filter((f) => f.size > 0);
        const eligibleTotal = eligibleFiles.reduce((sum, f) => sum + f.size, 0);

        // Invariant: batch total size never exceeds the limit.
        expect(batchTotal).toBeLessThanOrEqual(MAX_BATCH_SIZE);

        // If all eligible (non-zero) files fit within the limit, every one of
        // them must be sent as a single batch.
        if (eligibleTotal <= MAX_BATCH_SIZE) {
          expect(batch).toHaveLength(eligibleFiles.length);
        }

        cleanup();
      }),
      { numRuns: 15 }
    );
  });
});

// ---------------------------------------------------------------------------
// Preservation 2: WebSocketManager exponential backoff reconnection logic.
//
// The real class cannot be exercised from THIS file because
// ../src/services/websocket.js is mocked at module scope above (for the App
// rendering tests). It is tested directly, unmocked, in
// tests/websocket.test.js instead - see that file for the property test.
// This describe block documents the split and the invariant it covers.
// ---------------------------------------------------------------------------
describe("Preservation: WebSocketManager exponential backoff reconnection", () => {
  it("is covered by the unmocked property test in tests/websocket.test.js", () => {
    expect(true).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Preservation 3: handleClearDownloadQueue resets downloadQueue to [] and
// downloadRetryCount to an empty Map after confirmation.
// ---------------------------------------------------------------------------
describe("Preservation: handleClearDownloadQueue resets queue and retry count (observed on unfixed code)", () => {
  const downloadFileArb = fc
    .array(
      fc.record({
        name: fc.string({ minLength: 1, maxLength: 12 }),
        fileSize: fc.nat({ max: 10_000_000 }),
      }),
      { minLength: 1, maxLength: 6 }
    )
    .map((files) => {
      const seen = new Set();
      return files
        .filter((f) => {
          if (seen.has(f.name)) return false;
          seen.add(f.name);
          return true;
        })
        .map((f, i) => ({
          name: `${f.name}-${i}`,
          fileSize: f.fileSize,
          downloadLink: "https://example.test/f",
        }));
    });

  it("property: for arbitrary non-empty downloadQueue starting states, confirming clear resets to [] and retry Map to empty", async () => {
    await fc.assert(
      fc.asyncProperty(downloadFileArb, async (downloadQueue) => {
        vi.clearAllMocks();
        database.restoreStateFromIndexedDB.mockResolvedValue({
          folderName: "test-folder",
          pendingFiles: [],
          downloadQueue,
          retryCount: new Map(),
          downloadRetryCount: new Map(downloadQueue.map((f) => [f.name, 1])),
          isMonitoring: false,
          isAutomaticUpload: false,
          isAutomaticDownload: false,
        });

        const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

        render(<App />);

        await waitFor(() => {
          expect(
            screen.getByRole("button", { name: /Clear Download Queue/i })
          ).not.toBeDisabled();
        });

        fireEvent.click(screen.getByRole("button", { name: /Clear Download Queue/i }));

        expect(confirmSpy).toHaveBeenCalledWith("Clear all pending downloads?");

        await waitFor(() => {
          expect(screen.getByText(/No files waiting for download\./i)).toBeInTheDocument();
        });
        expect(
          screen.getByRole("button", { name: /Clear Download Queue/i })
        ).toBeDisabled();

        confirmSpy.mockRestore();
        cleanup();
      }),
      { numRuns: 15 }
    );
  });

  it("example: declining the confirmation dialog leaves the queue untouched", async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue({
      folderName: "test-folder",
      pendingFiles: [],
      downloadQueue: [{ name: "a.txt", fileSize: 10, downloadLink: "https://example.test/a" }],
      retryCount: new Map(),
      downloadRetryCount: new Map(),
      isMonitoring: false,
      isAutomaticUpload: false,
      isAutomaticDownload: false,
    });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("a.txt (0.01 KB)")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Clear Download Queue/i }));

    expect(screen.getByText("a.txt (0.01 KB)")).toBeInTheDocument();
    confirmSpy.mockRestore();
  });
});
