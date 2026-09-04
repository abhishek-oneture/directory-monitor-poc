import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 9: Round-robin alternation ordering + mutual-exclusion (never overlap).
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

function downloadFiles(n) {
  return Array.from({ length: n }, (_, i) => ({
    name: `d${i}.bin`,
    fileSize: 10,
    downloadLink: `https://example.test/d${i}.bin`,
  }));
}

function uploadAdded(n) {
  return {
    added: Array.from({ length: n }, (_, i) => ({
      path: `u${i}.txt`,
      name: `u${i}.txt`,
      file: { size: 10 },
    })),
    modified: [],
    deleted: [],
  };
}

/**
 * Drives the coordinated loop by repeatedly resolving whichever batch was
 * dispatched last. Returns the recorded turn order ("download"/"upload") and
 * an overlap flag that is set if a new dispatch of the opposite type is seen
 * before the in-flight one completes.
 */
async function driveLoop({ postMessage, simulateMessage }, maxTurns = 20) {
  const order = [];
  let processed = 0;
  let overlap = false;

  for (let step = 0; step < maxTurns; step++) {
    // Wait briefly for a new dispatch to appear.
    let waited = 0;
    while (postMessage.mock.calls.length <= processed && waited < 30) {
      await new Promise((r) => setTimeout(r, 10));
      waited++;
    }
    if (postMessage.mock.calls.length <= processed) break; // loop idled

    // Mutual exclusion invariant: the scheduler dispatches exactly one batch
    // and waits for its completion before the next. At the moment we pick up
    // a dispatch, there must never be more than one unprocessed dispatch
    // outstanding (which would mean two operations were in flight at once).
    if (postMessage.mock.calls.length - processed > 1) {
      overlap = true;
    }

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
          downloadedFiles: names.map((name) => ({
            name,
            path: name,
            size: 1,
            blob: new Blob(["x"]),
          })),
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

  return { order, overlap };
}

describe("Round-robin: strict alternation ordering", () => {
  it("dispatches download-turn, upload-turn, download-turn... each turn <= 5 files, until both drain", async () => {
    const sw = installFakeServiceWorker();
    const { postMessage } = sw;
    await selectFolder();
    await enableBoth();

    // Seed downloads first so the download turn goes first, then uploads.
    await act(async () => {
      latestWsOnMessageCallback()({
        type: "message",
        data: { type: "file_list", files: downloadFiles(12) },
      });
    });
    await act(async () => {
      latestOnChangesCallback()(uploadAdded(12));
    });

    const { order } = await driveLoop(sw, 40);

    // First turn is a download.
    expect(order[0]).toBe("download");
    // Strict alternation: no two consecutive turns of the same side.
    for (let i = 1; i < order.length; i++) {
      expect(order[i]).not.toBe(order[i - 1]);
    }
    // Both sides were exercised.
    expect(order).toContain("download");
    expect(order).toContain("upload");

    // Every dispatched turn respected the 5-file cap.
    for (const [msg] of postMessage.mock.calls) {
      if (msg.type === "DOWNLOAD_FILES") {
        expect(msg.payload.downloadQueue.length).toBeLessThanOrEqual(ROUND_ROBIN_BATCH_COUNT);
      } else if (msg.type === "UPLOAD_FILES") {
        expect(msg.payload.filesToUpload.length).toBeLessThanOrEqual(ROUND_ROBIN_BATCH_COUNT);
      }
    }
  });
});

describe("Round-robin: mutual exclusion (never overlap)", () => {
  it("never dispatches a batch of the opposite type while one is in flight", async () => {
    const sw = installFakeServiceWorker();
    await selectFolder();
    await enableBoth();

    await act(async () => {
      latestWsOnMessageCallback()({
        type: "message",
        data: { type: "file_list", files: downloadFiles(10) },
      });
    });
    await act(async () => {
      latestOnChangesCallback()(uploadAdded(10));
    });

    const { overlap, order } = await driveLoop(sw, 40);

    expect(overlap).toBe(false);
    // Sanity: the loop actually ran multiple turns.
    expect(order.length).toBeGreaterThan(2);
  });
});
