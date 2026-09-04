import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as database from "../src/services/database.js";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";

// ---------------------------------------------------------------------------
// Task 2.1: Unit tests for the 0-byte live-size skip in uploadNextBatch.
//
// A pending file whose live size (f.file.size) is 0 must be skipped when a
// batch is built, must remain in pendingFiles, and must be included later
// once its live size becomes non-zero. Items without a live `file` object
// fall back to snapshot `size` and are not spuriously skipped.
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

  return { postMessage, simulateMessage };
}

let restoreServiceWorker;

beforeEach(() => {
  vi.clearAllMocks();
  monitor.startMonitoring.mockResolvedValue(vi.fn());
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

async function selectFolder() {
  const handle = makeFakeDirectoryHandle("staging-folder");
  filesystem.pickDirectory.mockResolvedValue(handle);

  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
  });
  return handle;
}

function latestOnChangesCallback() {
  const calls = monitor.startMonitoring.mock.calls;
  return calls[calls.length - 1][1];
}

/** Emits an `added` change carrying a `file` object with the given live size. */
function addedChange(entries) {
  return {
    added: entries.map((e) => ({
      path: e.path,
      name: e.path,
      file: { size: e.liveSize },
    })),
    modified: [],
    deleted: [],
  };
}

function uploadPostCalls(postMessage) {
  return postMessage.mock.calls.filter(([m]) => m.type === "UPLOAD_FILES");
}

async function enableAutoUpload() {
  fireEvent.click(screen.getByRole("button", { name: /Enable Auto Upload/i }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /Disable Auto Upload/i })).toBeInTheDocument();
  });
}

describe("Unit: uploadNextBatch 0-byte skip", () => {
  it("excludes a 0-byte file from the dispatched batch but includes non-zero files", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    await act(async () => {
      latestOnChangesCallback()(
        addedChange([
          { path: "empty.txt", liveSize: 0 },
          { path: "ready.txt", liveSize: 100 },
        ])
      );
    });

    await enableAutoUpload();

    await waitFor(() => {
      expect(uploadPostCalls(postMessage).length).toBeGreaterThan(0);
    });

    const batch = uploadPostCalls(postMessage)[0][0].payload.filesToUpload;
    const paths = batch.map((f) => f.path);
    expect(paths).toContain("ready.txt");
    expect(paths).not.toContain("empty.txt");
  });

  it("keeps the skipped 0-byte file in pendingFiles (Next Batch / not dropped)", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    await act(async () => {
      latestOnChangesCallback()(addedChange([{ path: "empty.txt", liveSize: 0 }]));
    });

    await enableAutoUpload();

    // No upload should be dispatched (all pending are 0-byte).
    await waitFor(() => {
      expect(database.saveStateToIndexedDB).toHaveBeenCalled();
    });
    expect(uploadPostCalls(postMessage)).toHaveLength(0);

    // The 0-byte file was NOT removed from pendingFiles: it still shows in
    // the queue UI (rendered in the Next Batch list).
    expect(screen.getByText("empty.txt")).toBeInTheDocument();
  });

  it("includes a previously-skipped file once its live size becomes non-zero", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    // Add a file that starts at 0 bytes (mergeByKey stores {..., size: 0}).
    // Then re-emit the same path with a non-zero live size to update it.
    await act(async () => {
      latestOnChangesCallback()(addedChange([{ path: "growing.txt", liveSize: 0 }]));
    });

    await enableAutoUpload();

    // Nothing uploaded yet - still 0 bytes.
    expect(uploadPostCalls(postMessage)).toHaveLength(0);

    // The file finishes writing: same path, now non-zero live size.
    await act(async () => {
      latestOnChangesCallback()(addedChange([{ path: "growing.txt", liveSize: 500 }]));
    });

    await waitFor(() => {
      expect(uploadPostCalls(postMessage).length).toBeGreaterThan(0);
    });
    const batch = uploadPostCalls(postMessage)[0][0].payload.filesToUpload;
    expect(batch.map((f) => f.path)).toContain("growing.txt");
  });

  it("all-zero pending set -> empty batch, no upload dispatched, isUploading cleared", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    await act(async () => {
      latestOnChangesCallback()(
        addedChange([
          { path: "a.txt", liveSize: 0 },
          { path: "b.txt", liveSize: 0 },
        ])
      );
    });

    await enableAutoUpload();

    await waitFor(() => {
      expect(database.saveStateToIndexedDB).toHaveBeenCalled();
    });
    expect(uploadPostCalls(postMessage)).toHaveLength(0);
    // The bulk-upload button label reverts from "Uploading..." (isUploading
    // cleared) - it reads "Batch Upload (2)" while both files remain pending.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Batch Upload \(2\)/i })
      ).toBeInTheDocument();
    });
  });
});

describe("Unit: uploadNextBatch fallback to snapshot size when no live file handle", () => {
  it("does not spuriously skip a restored item that lacks a live `file` object but has snapshot size > 0", async () => {
    const { postMessage } = installFakeServiceWorker();

    // Restore persisted pending files that have snapshot `size` but no live
    // `file` handle (as happens after a page refresh from IndexedDB).
    const handle = makeFakeDirectoryHandle("staging-folder");
    database.restoreStateFromIndexedDB.mockResolvedValue({
      folderName: "staging-folder",
      pendingFiles: [{ path: "restored.txt", name: "restored.txt", size: 250 }],
      downloadQueue: [],
      retryCount: new Map(),
      downloadRetryCount: new Map(),
      isMonitoring: true,
      isAutomaticUpload: false,
      isAutomaticDownload: false,
    });
    database.getDirectoryHandle.mockResolvedValue(handle);
    filesystem.verifyDirectoryPermission.mockResolvedValue("granted");

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("restored.txt")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
    });

    await enableAutoUpload();

    await waitFor(() => {
      expect(uploadPostCalls(postMessage).length).toBeGreaterThan(0);
    });
    const batch = uploadPostCalls(postMessage)[0][0].payload.filesToUpload;
    // Falls back to snapshot size (250 > 0) -> included.
    expect(batch.map((f) => f.path)).toContain("restored.txt");
  });
});
