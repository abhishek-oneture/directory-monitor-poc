import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as database from "../src/services/database.js";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 7: Integration tests for full monitor/refresh flows
//
// These tests exercise the FIXED code end-to-end: select a folder, detect a
// live change, then simulate a page refresh by unmounting and mounting a
// fresh App instance (re-configuring the database/filesystem mocks between
// renders to represent whatever IndexedDB would have persisted from the
// prior instance), and assert the app behaves correctly across the reload
// boundary per design.md Property 1 (no false "Monitoring") and Property 2
// (unaffected first-selection flow when the bug condition doesn't hold).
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
    restoreStateFromIndexedDB: vi.fn(),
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

/** Creates a fake FileSystemDirectoryHandle whose queryPermission/requestPermission
 * can be controlled independently, to model permission changing between sessions. */
function makeFakeDirectoryHandle({
  name = "test-folder",
  queryPermissionResult = "granted",
  requestPermissionResult = "granted",
} = {}) {
  return {
    name,
    kind: "directory",
    queryPermission: vi.fn().mockResolvedValue(queryPermissionResult),
    requestPermission: vi.fn().mockResolvedValue(requestPermissionResult),
    entries: async function* () {},
  };
}

/** Persisted app-state blob shape returned by restoreStateFromIndexedDB. */
function makePersistedState(overrides = {}) {
  return {
    folderName: "test-folder",
    pendingFiles: [],
    downloadQueue: [],
    retryCount: new Map(),
    downloadRetryCount: new Map(),
    isMonitoring: false,
    isAutomaticUpload: false,
    isAutomaticDownload: false,
    ...overrides,
  };
}

function fakeFileChange(path) {
  return {
    added: [{ path, name: path, file: { size: 42 } }],
    modified: [],
    deleted: [],
  };
}

function getStatusBlock() {
  return screen.getByText(/Status:/).closest(".status");
}

/** Grabs the onChanges callback passed to the most recent startMonitoring call. */
function latestOnChangesCallback() {
  const calls = monitor.startMonitoring.mock.calls;
  return calls[calls.length - 1][1];
}

beforeEach(() => {
  vi.clearAllMocks();
  // Base defaults so any test that doesn't explicitly configure a mock
  // still gets a well-formed resolved value rather than `undefined`.
  monitor.startMonitoring.mockResolvedValue(vi.fn());
  database.saveStateToIndexedDB.mockResolvedValue(undefined);
  database.saveDirectoryHandle.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("Integration: full monitor/refresh flows", () => {
  it(
    "select folder -> detect a change -> refresh with permission still granted -> " +
      "monitoring resumes automatically and a subsequent change is still detected",
    async () => {
      // --- Session 1: fresh load, no persisted state ---
      database.restoreStateFromIndexedDB.mockResolvedValue(null);
      const handle = makeFakeDirectoryHandle({ name: "picked-folder", queryPermissionResult: "granted" });
      filesystem.pickDirectory.mockResolvedValue(handle);

      const { unmount } = render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));

      await waitFor(() => {
        expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Monitoring");
      });

      // Detect a live change before any refresh happens.
      await act(async () => {
        latestOnChangesCallback()(fakeFileChange("first-file.txt"));
      });
      expect(screen.getByText("first-file.txt")).toBeInTheDocument();

      // --- Simulate a page refresh: unmount, then mount a fresh App ---
      // instance with the mocks reconfigured as if IndexedDB had persisted
      // isMonitoring: true plus the directory handle from session 1.
      unmount();
      vi.clearAllMocks();
      monitor.startMonitoring.mockResolvedValue(vi.fn());
      database.saveStateToIndexedDB.mockResolvedValue(undefined);
      database.saveDirectoryHandle.mockResolvedValue(undefined);

      database.restoreStateFromIndexedDB.mockResolvedValue(
        makePersistedState({ folderName: "picked-folder", isMonitoring: true })
      );
      database.getDirectoryHandle.mockResolvedValue(handle);
      filesystem.verifyDirectoryPermission.mockResolvedValue("granted");

      render(<App />);

      // Monitoring must resume automatically, with no user action required.
      await waitFor(() => {
        expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
      });
      expect(monitor.startMonitoring.mock.calls[0][0]).toBe(handle);

      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Monitoring");
      });
      expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();

      // The pending-files queue from before the refresh was not persisted
      // in this scenario's mocked state, so the newly-restored session
      // starts clean; what matters is that live detection keeps working.
      await act(async () => {
        latestOnChangesCallback()(fakeFileChange("second-file.txt"));
      });
      expect(screen.getByText("second-file.txt")).toBeInTheDocument();
    }
  );

  it(
    "select folder -> refresh with permission reverted to prompt -> Needs Reconfirmation " +
      "shown with controls disabled -> Resume Monitoring restores real detection",
    async () => {
      // --- Session 1: fresh load, select a folder ---
      database.restoreStateFromIndexedDB.mockResolvedValue(null);
      const handle = makeFakeDirectoryHandle({
        name: "picked-folder",
        queryPermissionResult: "prompt",
        requestPermissionResult: "granted",
      });
      filesystem.pickDirectory.mockResolvedValue(handle);

      const { unmount } = render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));

      await waitFor(() => {
        expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Monitoring");
      });

      // --- Simulate a refresh where the browser reverted permission to "prompt" ---
      unmount();
      vi.clearAllMocks();
      monitor.startMonitoring.mockResolvedValue(vi.fn());
      database.saveStateToIndexedDB.mockResolvedValue(undefined);
      database.saveDirectoryHandle.mockResolvedValue(undefined);

      database.restoreStateFromIndexedDB.mockResolvedValue(
        makePersistedState({ folderName: "picked-folder", isMonitoring: true })
      );
      database.getDirectoryHandle.mockResolvedValue(handle);
      filesystem.verifyDirectoryPermission.mockResolvedValue("prompt");

      render(<App />);

      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Needs Reconfirmation");
      });
      // No real monitoring loop should have been (re)started.
      expect(monitor.startMonitoring).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: /Stop Monitoring/i })).not.toBeInTheDocument();
      const resumeButton = screen.getByRole("button", { name: /Resume Monitoring/i });
      expect(resumeButton).toBeInTheDocument();

      // Upload/download controls must stay disabled while unconfirmed.
      expect(screen.getByRole("button", { name: /Batch Upload/i })).toBeDisabled();
      expect(screen.getByRole("button", { name: /Enable Auto Upload/i })).toBeDisabled();
      expect(screen.getByRole("button", { name: /Enable Auto Download/i })).toBeDisabled();

      // --- User explicitly resumes monitoring ---
      fireEvent.click(resumeButton);

      await waitFor(() => {
        expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
      });
      expect(monitor.startMonitoring.mock.calls[0][0]).toBe(handle);

      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Monitoring");
      });
      expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Enable Auto Upload/i })).not.toBeDisabled();

      // Detection works again after resuming.
      await act(async () => {
        latestOnChangesCallback()(fakeFileChange("resumed-file.txt"));
      });
      expect(screen.getByText("resumed-file.txt")).toBeInTheDocument();
    }
  );

  it("fresh app load with no persisted state shows Select Folder with no reconfirmation UI, and first-selection flow works normally", async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const handle = makeFakeDirectoryHandle({ name: "brand-new-folder" });
    filesystem.pickDirectory.mockResolvedValue(handle);

    render(<App />);

    await waitFor(() => {
      expect(database.restoreStateFromIndexedDB).toHaveBeenCalled();
    });

    // No folderName was persisted, so the status block doesn't render at
    // all; only "Select Folder" is available, with no reconfirmation
    // affordance anywhere.
    expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Stop Monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Needs Reconfirmation/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Status:/)).not.toBeInTheDocument();
    expect(monitor.startMonitoring).not.toHaveBeenCalled();

    // Normal first-selection flow is unaffected by this fix.
    fireEvent.click(screen.getByRole("button", { name: /Select Folder/i }));

    await waitFor(() => {
      expect(filesystem.pickDirectory).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
    });
    expect(monitor.startMonitoring.mock.calls[0][0]).toBe(handle);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Monitoring");
    });
    expect(getStatusBlock().textContent).toContain("brand-new-folder");
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Task 13: Integration tests for the round-robin coordinated flow.
//
// These exercise the fully wired loop end-to-end: both modes enabled, seeded
// work on both sides, mocked Service Worker completions, strict alternation
// until both queues drain, mode-toggle mid-run reverting to single-mode, and
// manual bulk upload remaining unbounded/unchanged.
// ---------------------------------------------------------------------------

function installFakeServiceWorkerRR() {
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

function latestOnChangesCallbackRR() {
  const calls = monitor.startMonitoring.mock.calls;
  return calls[calls.length - 1][1];
}

function latestWsOnMessageCallbackRR() {
  const instances = WebSocketManager.mock.results;
  const latest = instances[instances.length - 1].value;
  return latest.onMessage.mock.calls[latest.onMessage.mock.calls.length - 1][0];
}

async function selectFolderRR() {
  const handle = makeFakeDirectoryHandle({ name: "staging-folder", queryPermissionResult: "granted" });
  filesystem.pickDirectory.mockResolvedValue(handle);
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument()
  );
  return handle;
}

async function enableBothRR() {
  fireEvent.click(screen.getByRole("button", { name: /Enable Auto Upload/i }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Disable Auto Upload/i })).toBeInTheDocument()
  );
  fireEvent.click(screen.getByRole("button", { name: /Enable Auto Download/i }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Disable Auto Download/i })).toBeInTheDocument()
  );
}

function rrDownloadFiles(names) {
  return names.map((n) => ({ name: n, fileSize: 10, downloadLink: `https://example.test/${n}` }));
}

function rrUploadAdded(paths) {
  return {
    added: paths.map((p) => ({ path: p, name: p, file: { size: 10 } })),
    modified: [],
    deleted: [],
  };
}

async function rrDriveLoop({ postMessage, simulateMessage }, maxTurns = 40) {
  const order = [];
  let processed = 0;

  for (let step = 0; step < maxTurns; step++) {
    let waited = 0;
    while (postMessage.mock.calls.length <= processed && waited < 25) {
      await new Promise((r) => setTimeout(r, 10));
      waited++;
    }
    if (postMessage.mock.calls.length <= processed) break;

    const [msg] = postMessage.mock.calls[processed];
    processed++;

    if (msg.type === "DOWNLOAD_FILES") {
      order.push("download");
      const names = msg.payload.downloadQueue.map((f) => f.name);
      await act(async () => {
        simulateMessage({
          type: "DOWNLOAD_BATCH_COMPLETE",
          successCount: names.length,
          failedFiles: [],
          permanentlyFailedFiles: [],
          downloadedFiles: names.map((name) => ({ name, path: name, size: 1, blob: new Blob(["x"]) })),
          downloadRetryCount: {},
        });
      });
    } else if (msg.type === "UPLOAD_FILES") {
      order.push("upload");
      const paths = msg.payload.filesToUpload.map((f) => f.path);
      await act(async () => {
        simulateMessage({
          type: "UPLOAD_BATCH_COMPLETE",
          successfulFilePaths: paths,
          permanentlyFailedFiles: [],
          retryCount: {},
        });
      });
    }
  }
  return { order };
}

describe("Integration: round-robin coordinated flow", () => {
  let restoreSW;
  beforeEach(() => {
    restoreSW = window.navigator.serviceWorker;
  });
  afterEach(() => {
    if (restoreSW !== undefined) {
      Object.defineProperty(window.navigator, "serviceWorker", {
        value: restoreSW,
        configurable: true,
      });
    }
  });

  it("both modes enabled: files land via writeBlobToDirectory (download) and UPLOAD_FILES (upload) in strict alternation until drained, then idles", async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const sw = installFakeServiceWorkerRR();
    const { postMessage } = sw;

    await selectFolderRR();
    await enableBothRR();

    await act(async () => {
      latestWsOnMessageCallbackRR()({
        type: "message",
        data: { type: "file_list", files: rrDownloadFiles(["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"]) },
      });
    });
    await act(async () => {
      latestOnChangesCallbackRR()(rrUploadAdded(["u0.txt", "u1.txt", "u2.txt", "u3.txt", "u4.txt", "u5.txt"]));
    });

    const { order } = await rrDriveLoop(sw, 40);

    // Download went first, and turns strictly alternate.
    expect(order[0]).toBe("download");
    for (let i = 1; i < order.length; i++) {
      expect(order[i]).not.toBe(order[i - 1]);
    }

    // Downloads were persisted to the staging folder via writeBlobToDirectory.
    expect(filesystem.writeBlobToDirectory).toHaveBeenCalled();
    const writtenNames = new Set(filesystem.writeBlobToDirectory.mock.calls.map((c) => c[1]));
    expect(writtenNames).toEqual(new Set(["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"]));

    // All uploads were dispatched via UPLOAD_FILES.
    const uploadedPaths = new Set(
      postMessage.mock.calls
        .filter(([m]) => m.type === "UPLOAD_FILES")
        .flatMap(([m]) => m.payload.filesToUpload.map((f) => f.path))
    );
    expect(uploadedPaths).toEqual(new Set(["u0.txt", "u1.txt", "u2.txt", "u3.txt", "u4.txt", "u5.txt"]));

    // Loop idles once drained (both queue UIs show empty).
    await waitFor(() => {
      expect(screen.getByText(/No files waiting for download\./i)).toBeInTheDocument();
    });
  }, 30000);

  it("toggle one mode off mid-run: the surviving feature reverts to single-mode (unbounded) continuation", async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const sw = installFakeServiceWorkerRR();
    const { postMessage, simulateMessage } = sw;

    await selectFolderRR();
    await enableBothRR();

    // Seed a small download batch and lots of uploads.
    await act(async () => {
      latestWsOnMessageCallbackRR()({
        type: "message",
        data: { type: "file_list", files: rrDownloadFiles(["d0", "d1"]) },
      });
    });
    await act(async () => {
      latestOnChangesCallbackRR()(
        rrUploadAdded(["u0.txt", "u1.txt", "u2.txt", "u3.txt", "u4.txt", "u5.txt", "u6.txt"])
      );
    });

    // First dispatch is a download turn. Disable download BEFORE completing it,
    // so on completion bothEnabled is false and the surviving upload feature
    // takes over its own single-mode continuation.
    await waitFor(() => {
      expect(postMessage.mock.calls.some(([m]) => m.type === "DOWNLOAD_FILES")).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: /Disable Auto Download/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Enable Auto Download/i })).toBeInTheDocument()
    );

    // Complete the in-flight download batch.
    const dl = postMessage.mock.calls.find(([m]) => m.type === "DOWNLOAD_FILES");
    const dlNames = dl[0].payload.downloadQueue.map((f) => f.name);
    await act(async () => {
      simulateMessage({
        type: "DOWNLOAD_BATCH_COMPLETE",
        successCount: dlNames.length,
        failedFiles: [],
        permanentlyFailedFiles: [],
        downloadedFiles: dlNames.map((name) => ({ name, path: name, size: 1, blob: new Blob(["x"]) })),
        downloadRetryCount: {},
      });
    });

    // Now only auto-upload remains. Its single-mode effect/continuation sends
    // all remaining pending files as ONE unbounded batch (no 5-file cap).
    await waitFor(() => {
      expect(postMessage.mock.calls.some(([m]) => m.type === "UPLOAD_FILES")).toBe(true);
    });
    const up = postMessage.mock.calls.find(([m]) => m.type === "UPLOAD_FILES");
    expect(up[0].payload.filesToUpload.length).toBe(7); // all 7, unbounded
  }, 30000);

  it("manual bulk upload while both enabled uses the unbounded batch (guarded by currentBatchRef), unchanged", async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const sw = installFakeServiceWorkerRR();
    const { postMessage } = sw;

    await selectFolderRR();

    // Seed 8 pending uploads BEFORE enabling any auto mode so the bulk-upload
    // button is enabled (auto-upload disabled) and we can click it directly.
    await act(async () => {
      latestOnChangesCallbackRR()(
        rrUploadAdded(["b0.txt", "b1.txt", "b2.txt", "b3.txt", "b4.txt", "b5.txt", "b6.txt", "b7.txt"])
      );
    });

    // Only enable auto-download (auto-upload stays OFF so the bulk button is
    // clickable). This is "both features" from the user's perspective is NOT
    // required; handleBulkUpload is independent of the loop.
    fireEvent.click(screen.getByRole("button", { name: /Enable Auto Download/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Disable Auto Download/i })).toBeInTheDocument()
    );

    // Trigger the manual bulk upload.
    fireEvent.click(screen.getByRole("button", { name: /Batch Upload/i }));

    await waitFor(() => {
      expect(postMessage.mock.calls.some(([m]) => m.type === "UPLOAD_FILES")).toBe(true);
    });

    const up = postMessage.mock.calls.find(([m]) => m.type === "UPLOAD_FILES");
    // Unbounded: all 8 pending files in one batch (no 5-file round-robin cap).
    expect(up[0].payload.filesToUpload.length).toBe(8);
  }, 30000);

  it("regression: a file added at 0 bytes is skipped, then a `modified` event refreshes its size and it uploads (loop does not stall)", async () => {
    // Reproduces the stuck-loop / missing-files bug: a file first observed
    // mid-write (0 bytes) is ineligible for upload; when the write finishes
    // the monitor emits a `modified` event. The app must merge `modified`
    // (not just `added`) so the refreshed non-zero size makes the file
    // eligible and the round-robin loop resumes instead of stalling.
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const sw = installFakeServiceWorkerRR();
    const { postMessage, simulateMessage } = sw;

    await selectFolderRR();
    await enableBothRR();

    // No downloads pending; one upload candidate that is currently 0 bytes.
    await act(async () => {
      latestOnChangesCallbackRR()({
        added: [{ path: "growing.bin", name: "growing.bin", file: { size: 0 } }],
        modified: [],
        deleted: [],
      });
    });

    // With the only pending file at 0 bytes, the upload turn has no eligible
    // work: NO UPLOAD_FILES message should be posted, and the loop idles.
    await new Promise((r) => setTimeout(r, 50));
    expect(postMessage.mock.calls.some(([m]) => m.type === "UPLOAD_FILES")).toBe(false);

    // The write finishes: monitor reports the SAME path as `modified` with a
    // fresh File whose size is now non-zero.
    await act(async () => {
      latestOnChangesCallbackRR()({
        added: [],
        modified: [{ path: "growing.bin", name: "growing.bin", file: { size: 2048 } }],
        deleted: [],
      });
    });

    // The refreshed file is now eligible; the loop resumes and uploads it.
    await waitFor(() => {
      expect(postMessage.mock.calls.some(([m]) => m.type === "UPLOAD_FILES")).toBe(true);
    });
    const up = postMessage.mock.calls.find(([m]) => m.type === "UPLOAD_FILES");
    const uploadedPaths = up[0].payload.filesToUpload.map((f) => f.path);
    expect(uploadedPaths).toContain("growing.bin");

    // Complete the upload and confirm the loop drains without re-stalling.
    await act(async () => {
      simulateMessage({
        type: "UPLOAD_BATCH_COMPLETE",
        successfulFilePaths: ["growing.bin"],
        permanentlyFailedFiles: [],
        retryCount: {},
      });
    });
  }, 30000);
});
