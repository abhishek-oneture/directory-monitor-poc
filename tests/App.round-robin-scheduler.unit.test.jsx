import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 8: Behavioral unit tests for the round-robin scheduler runNextTurn.
//
// runNextTurn is a component-internal function; we exercise it through the
// public surface (mode toggles + seeded work) and observe the messages the
// scheduler dispatches to the mocked Service Worker.
// ---------------------------------------------------------------------------

const ROUND_ROBIN_BATCH_COUNT = 5;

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

function latestWsOnMessageCallback() {
  const instances = WebSocketManager.mock.results;
  const latest = instances[instances.length - 1].value;
  return latest.onMessage.mock.calls[latest.onMessage.mock.calls.length - 1][0];
}

function downloadFilesList(fileSize, n) {
  return Array.from({ length: n }, (_, i) => ({
    name: `d${i}.bin`,
    fileSize,
    downloadLink: `https://example.test/d${i}.bin`,
  }));
}

function addedUploads(entries) {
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

async function enableUpload() {
  fireEvent.click(screen.getByRole("button", { name: /Enable Auto Upload/i }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Disable Auto Upload/i })).toBeInTheDocument()
  );
}

async function enableDownload() {
  fireEvent.click(screen.getByRole("button", { name: /Enable Auto Download/i }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Disable Auto Download/i })).toBeInTheDocument()
  );
}

function typeOf(call) {
  return call[0].type;
}

describe("Unit: runNextTurn scheduler", () => {
  it("both-enabled + work on both sides -> dispatches the download side first (nextTurnRef default) with maxCount 5", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    // Enable BOTH modes while there is no work yet, so no single-mode
    // dispatch happens during the transition; the scheduler idles.
    await enableUpload();
    await enableDownload();

    // Now seed work. Seed downloads first: the scheduler's nextTurnRef
    // default is "download", so the download turn dispatches immediately and
    // acquires the lock; the later upload seed is gated behind that lock.
    await act(async () => {
      latestWsOnMessageCallback()({
        type: "message",
        data: { type: "file_list", files: downloadFilesList(10, 8) },
      });
    });
    await act(async () => {
      latestOnChangesCallback()(
        addedUploads([
          { path: "u0.txt", liveSize: 10 },
          { path: "u1.txt", liveSize: 10 },
        ])
      );
    });

    await waitFor(() => {
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "DOWNLOAD_FILES")).toBe(true);
    });

    const firstDispatch = postMessage.mock.calls[0];
    // Download goes first (nextTurnRef default = "download").
    expect(typeOf(firstDispatch)).toBe("DOWNLOAD_FILES");
    // Count-capped at 5.
    expect(firstDispatch[0].payload.downloadQueue).toHaveLength(ROUND_ROBIN_BATCH_COUNT);
  });

  it("not-both-enabled -> scheduler is inert (only single-mode download effect dispatches, unbounded)", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    // Only download enabled.
    await enableDownload();

    await act(async () => {
      latestWsOnMessageCallback()({
        type: "message",
        data: { type: "file_list", files: downloadFilesList(10, 8) },
      });
    });

    await waitFor(() => {
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "DOWNLOAD_FILES")).toBe(true);
    });

    const dl = postMessage.mock.calls.find((c) => typeOf(c) === "DOWNLOAD_FILES");
    // Single-mode -> no 5-file cap: all 8 tiny files sent in one batch.
    expect(dl[0].payload.downloadQueue).toHaveLength(8);
  });

  it("current side (download) empty -> flips to upload and dispatches the upload turn", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    // Uploads present, download queue empty. nextTurnRef default = download,
    // but download has no work so the scheduler flips to upload.
    await act(async () => {
      latestOnChangesCallback()(
        addedUploads([
          { path: "u0.txt", liveSize: 10 },
          { path: "u1.txt", liveSize: 10 },
        ])
      );
    });
    await enableUpload();
    await enableDownload();

    await waitFor(() => {
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "UPLOAD_FILES")).toBe(true);
    });

    // The very first dispatch is an upload (download turn was empty -> flipped).
    expect(typeOf(postMessage.mock.calls[0])).toBe("UPLOAD_FILES");
    // No download was dispatched (queue empty).
    expect(postMessage.mock.calls.some((c) => typeOf(c) === "DOWNLOAD_FILES")).toBe(false);
  });

  it("both sides empty -> idles, no dispatch (no busy-loop)", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    // Enable both with no work on either side.
    await enableUpload();
    await enableDownload();

    await new Promise((r) => setTimeout(r, 80));

    expect(postMessage.mock.calls.filter((c) => typeOf(c) === "DOWNLOAD_FILES")).toHaveLength(0);
    expect(postMessage.mock.calls.filter((c) => typeOf(c) === "UPLOAD_FILES")).toHaveLength(0);
  });

  it("lock held (a batch in flight) -> no second dispatch until completion", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolder();

    // Enable both while empty, then seed downloads so a download batch is
    // dispatched and holds the shared lock.
    await enableUpload();
    await enableDownload();

    await act(async () => {
      latestWsOnMessageCallback()({
        type: "message",
        data: { type: "file_list", files: downloadFilesList(10, 3) },
      });
    });

    await waitFor(() => {
      expect(postMessage.mock.calls.some((c) => typeOf(c) === "DOWNLOAD_FILES")).toBe(true);
    });

    const countAfterFirst = postMessage.mock.calls.length;

    // Add more upload work while the download batch is still in flight (no
    // completion simulated). The lock must prevent any new dispatch.
    await act(async () => {
      latestOnChangesCallback()(addedUploads([{ path: "u1.txt", liveSize: 10 }]));
    });
    await new Promise((r) => setTimeout(r, 60));

    expect(postMessage.mock.calls.length).toBe(countAfterFirst);
  });
});
