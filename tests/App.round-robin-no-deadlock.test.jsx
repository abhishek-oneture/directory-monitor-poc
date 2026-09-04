import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 10: No-deadlock empty-turn tests. When one side has no work on its
// turn, the loop flips to the other side without stalling; when both are
// empty, it idles and resumes when new work appears.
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
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument()
  );
  return handle;
}

function latestOnChangesCallback() {
  const calls = monitor.startMonitoring.mock.calls;
  return calls[calls.length - 1][1];
}

function latestWsOnMessageCallback() {
  const instances = WebSocketManager.mock.results;
  const latest = instances[instances.length - 1].value;
  return latest.onMessage.mock.calls[latest.onMessage.mock.calls.length - 1][0];
}

async function enableBoth() {
  fireEvent.click(screen.getByRole("button", { name: /Enable Auto Upload/i }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Disable Auto Upload/i })).toBeInTheDocument()
  );
  fireEvent.click(screen.getByRole("button", { name: /Enable Auto Download/i }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Disable Auto Download/i })).toBeInTheDocument()
  );
}

function uploadAdded(paths) {
  return {
    added: paths.map((p) => ({ path: p, name: p, file: { size: 10 } })),
    modified: [],
    deleted: [],
  };
}

function downloadFiles(names) {
  return names.map((n) => ({
    name: n,
    fileSize: 10,
    downloadLink: `https://example.test/${n}`,
  }));
}

function typeOf(call) {
  return call[0].type;
}

describe("Round-robin: no deadlock on empty turn", () => {
  it("download queue empty on the download turn -> first dispatch is an upload turn (flip)", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();
    await enableBoth();

    // Only uploads present; nextTurnRef default = "download" but download has
    // no work, so the scheduler flips and dispatches an upload turn.
    await act(async () => {
      latestOnChangesCallback()(uploadAdded(["u0.txt", "u1.txt"]));
    });

    await waitFor(() => {
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "UPLOAD_FILES")).toBe(true);
    });
    expect(typeOf(postMessage.mock.calls[0])).toBe("UPLOAD_FILES");
    expect(postMessage.mock.calls.some((c) => typeOf(c) === "DOWNLOAD_FILES")).toBe(false);
  });

  it("upload side empty on the upload turn -> flips to download and proceeds", async () => {
    const sw = installFakeServiceWorker();
    const { postMessage, simulateMessage } = sw;
    await selectFolder();
    await enableBoth();

    // Seed downloads only. First turn is download; after it completes, the
    // upload turn is empty and must flip back to download (which now also
    // drained), then idle - never stalling.
    await act(async () => {
      latestWsOnMessageCallback()({
        type: "message",
        data: { type: "file_list", files: downloadFiles(["d0.bin", "d1.bin"]) },
      });
    });

    await waitFor(() => {
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "DOWNLOAD_FILES")).toBe(true);
    });

    // Complete the download batch. The upload turn is empty -> flips to
    // download, which is now empty -> idles. No error, no stall.
    const dl = postMessage.mock.calls.find((c) => typeOf(c) === "DOWNLOAD_FILES");
    const names = dl[0].payload.downloadQueue.map((f) => f.name);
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

    // No upload was ever dispatched (upload side always empty).
    expect(postMessage.mock.calls.some((c) => typeOf(c) === "UPLOAD_FILES")).toBe(false);
  });

  it("both empty, then work appears on either side -> the loop resumes", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();
    await enableBoth();

    // Both empty initially: no dispatch, loop idles.
    await new Promise((r) => setTimeout(r, 60));
    expect(postMessage.mock.calls).toHaveLength(0);

    // New download work appears -> driving effect re-enters runNextTurn.
    await act(async () => {
      latestWsOnMessageCallback()({
        type: "message",
        data: { type: "file_list", files: downloadFiles(["late.bin"]) },
      });
    });

    await waitFor(() => {
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "DOWNLOAD_FILES")).toBe(true);
    });
  });
});
