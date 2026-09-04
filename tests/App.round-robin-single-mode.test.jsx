import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 11: Single-mode regression. With exactly one mode enabled, batching is
// size-based with NO 5-file cap and uses the existing continuation loop; the
// round-robin scheduler stays inert.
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

function typeOf(call) {
  return call[0].type;
}

describe("Single-mode: only auto-download", () => {
  it("size-based batching with no 5-file cap; scheduler inert (all fitting files in one batch)", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    fireEvent.click(screen.getByRole("button", { name: /Enable Auto Download/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Disable Auto Download/i })).toBeInTheDocument()
    );

    // 9 tiny files, all fit under the size cap -> single-mode sends all 9
    // (no 5-file round-robin cap).
    const files = Array.from({ length: 9 }, (_, i) => ({
      name: `d${i}.bin`,
      fileSize: 10,
      downloadLink: `https://example.test/d${i}.bin`,
    }));
    await act(async () => {
      latestWsOnMessageCallback()({ type: "message", data: { type: "file_list", files } });
    });

    await waitFor(() =>
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "DOWNLOAD_FILES")).toBe(true)
    );

    const dl = postMessage.mock.calls.find((c) => typeOf(c) === "DOWNLOAD_FILES");
    expect(dl[0].payload.downloadQueue).toHaveLength(9);
    // No upload should ever be dispatched in download-only mode.
    expect(postMessage.mock.calls.some((c) => typeOf(c) === "UPLOAD_FILES")).toBe(false);
  });
});

describe("Single-mode: only auto-upload", () => {
  it("size-based batching with no 5-file cap; scheduler inert (all fitting files in one batch)", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    // 9 tiny pending files.
    await act(async () => {
      latestOnChangesCallback()({
        added: Array.from({ length: 9 }, (_, i) => ({
          path: `u${i}.txt`,
          name: `u${i}.txt`,
          file: { size: 10 },
        })),
        modified: [],
        deleted: [],
      });
    });

    fireEvent.click(screen.getByRole("button", { name: /Enable Auto Upload/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Disable Auto Upload/i })).toBeInTheDocument()
    );

    await waitFor(() =>
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "UPLOAD_FILES")).toBe(true)
    );

    const up = postMessage.mock.calls.find((c) => typeOf(c) === "UPLOAD_FILES");
    // Single-mode -> no 5-file cap: all 9 sent in one batch.
    expect(up[0].payload.filesToUpload).toHaveLength(9);
    // No download dispatched in upload-only mode.
    expect(postMessage.mock.calls.some((c) => typeOf(c) === "DOWNLOAD_FILES")).toBe(false);
  });

  it("continuation loop unchanged: after a batch completes, the next pending batch is sent", async () => {
    const sw = installFakeServiceWorker();
    const { postMessage, simulateMessage } = sw;
    await selectFolder();

    await act(async () => {
      latestOnChangesCallback()({
        added: [
          { path: "u0.txt", name: "u0.txt", file: { size: 10 } },
          { path: "u1.txt", name: "u1.txt", file: { size: 10 } },
        ],
        modified: [],
        deleted: [],
      });
    });

    fireEvent.click(screen.getByRole("button", { name: /Enable Auto Upload/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Disable Auto Upload/i })).toBeInTheDocument()
    );

    await waitFor(() =>
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "UPLOAD_FILES")).toBe(true)
    );

    const firstUp = postMessage.mock.calls.find((c) => typeOf(c) === "UPLOAD_FILES");
    // Only u0 completes; u1 remains -> continuation should send u1 next.
    await act(async () => {
      simulateMessage({
        type: "UPLOAD_BATCH_COMPLETE",
        successfulFilePaths: ["u0.txt"],
        permanentlyFailedFiles: [],
        retryCount: {},
      });
    });

    // A new upload batch (for the remaining file) is dispatched by the
    // single-mode continuation.
    await waitFor(() => {
      const uploads = postMessage.mock.calls.filter((c) => typeOf(c) === "UPLOAD_FILES");
      expect(uploads.length).toBeGreaterThan(1);
    });
    void firstUp;
  });
});
