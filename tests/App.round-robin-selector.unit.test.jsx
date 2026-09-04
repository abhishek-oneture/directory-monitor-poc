import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as filesystem from "../src/services/filesystem.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 1.1: Unit tests for selectBatchWithinSizeLimit count + size capping.
//
// selectBatchWithinSizeLimit is a module-private pure helper. We exercise it
// behaviorally through the download dispatch path (which passes "fileSize" as
// the size key). In single-mode (only auto-download enabled) it is called with
// no maxCount (Infinity) -> today's size-only behavior. In round-robin mode
// (both enabled) it is called with maxCount = ROUND_ROBIN_BATCH_COUNT (5).
// ---------------------------------------------------------------------------

const MAX_BATCH_SIZE = 520 * 1024 * 1024;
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

async function enableAutoDownloadOnly() {
  await selectFolder();
  fireEvent.click(screen.getByRole("button", { name: /Enable Auto Download/i }));
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /Disable Auto Download/i })).toBeInTheDocument();
  });
}

function latestWsOnMessageCallback() {
  const instances = WebSocketManager.mock.results;
  const latest = instances[instances.length - 1].value;
  return latest.onMessage.mock.calls[latest.onMessage.mock.calls.length - 1][0];
}

function makeFiles(n, fileSize) {
  return Array.from({ length: n }, (_, i) => ({
    name: `f${i}.bin`,
    fileSize,
    downloadLink: `https://example.test/f${i}.bin`,
  }));
}

describe("Unit: selectBatchWithinSizeLimit size-only behavior (single-mode / Infinity)", () => {
  it("single-mode: no 5-file count cap - sends all small files that fit under MAX_BATCH_SIZE in one batch", async () => {
    const { postMessage } = installFakeServiceWorker();
    await enableAutoDownloadOnly();

    // 8 tiny files (well over the 5-count cap) that together fit under the size cap.
    const files = makeFiles(8, 10);
    const onMessageCallback = latestWsOnMessageCallback();
    await act(async () => {
      onMessageCallback({ type: "message", data: { type: "file_list", files } });
    });

    await waitFor(() => expect(postMessage).toHaveBeenCalled());

    const [message] = postMessage.mock.calls[0];
    const batch = message.payload.downloadQueue;
    // Single-mode -> Infinity -> no count cap: all 8 sent.
    expect(batch).toHaveLength(8);
  });

  it("single-mode: a single file larger than MAX_BATCH_SIZE is excluded (size cap never bypassed)", async () => {
    const { postMessage } = installFakeServiceWorker();
    await enableAutoDownloadOnly();

    // First file alone exceeds the size cap; it must not be sent.
    const files = [
      { name: "huge.bin", fileSize: MAX_BATCH_SIZE + 1, downloadLink: "https://example.test/huge.bin" },
      { name: "small.bin", fileSize: 10, downloadLink: "https://example.test/small.bin" },
    ];
    const onMessageCallback = latestWsOnMessageCallback();
    await act(async () => {
      onMessageCallback({ type: "message", data: { type: "file_list", files } });
    });

    // The batch is empty (first file alone exceeds the cap; iteration stops),
    // so no DOWNLOAD_FILES message is ever posted - identical to today.
    await new Promise((r) => setTimeout(r, 50));
    const downloadCalls = postMessage.mock.calls.filter(
      ([m]) => m.type === "DOWNLOAD_FILES"
    );
    expect(downloadCalls).toHaveLength(0);
  });
});

describe("Unit: selectBatchWithinSizeLimit count cap (round-robin / maxCount=5)", () => {
  async function enableBothWithEmptyUpload() {
    await selectFolder();
    // Enable both modes; upload side has no pending files, so the first
    // dispatched turn is a download turn (flip happens on empty upload).
    fireEvent.click(screen.getByRole("button", { name: /Enable Auto Upload/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Disable Auto Upload/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Enable Auto Download/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Disable Auto Download/i })).toBeInTheDocument();
    });
  }

  it("count cap alone: given N > 5 tiny files, the round-robin download turn sends exactly 5", async () => {
    const { postMessage } = installFakeServiceWorker();
    await enableBothWithEmptyUpload();

    const files = makeFiles(9, 10); // 9 tiny files
    const onMessageCallback = latestWsOnMessageCallback();
    await act(async () => {
      onMessageCallback({ type: "message", data: { type: "file_list", files } });
    });

    await waitFor(() => expect(postMessage).toHaveBeenCalled());

    const downloadCall = postMessage.mock.calls.find(
      ([m]) => m.type === "DOWNLOAD_FILES"
    );
    expect(downloadCall).toBeTruthy();
    const batch = downloadCall[0].payload.downloadQueue;
    expect(batch).toHaveLength(ROUND_ROBIN_BATCH_COUNT);
  });

  it("size cap hit before count cap: 2 oversized files stop the batch at the size limit", async () => {
    const { postMessage } = installFakeServiceWorker();
    await enableBothWithEmptyUpload();

    const big = 300 * 1024 * 1024; // 300MB -> 2 exceed 520MB
    const files = makeFiles(4, big); // 4 available, well under 5-count
    const onMessageCallback = latestWsOnMessageCallback();
    await act(async () => {
      onMessageCallback({ type: "message", data: { type: "file_list", files } });
    });

    await waitFor(() => expect(postMessage).toHaveBeenCalled());
    const downloadCall = postMessage.mock.calls.find(
      ([m]) => m.type === "DOWNLOAD_FILES"
    );
    const batch = downloadCall[0].payload.downloadQueue;
    const total = batch.reduce((s, f) => s + f.fileSize, 0);
    // Only 1 file fits (300MB); 600MB > 520MB. Size cap hit before count cap.
    expect(batch).toHaveLength(1);
    expect(total).toBeLessThanOrEqual(MAX_BATCH_SIZE);
  });

  it("boundary: exactly 5 files that together fit under MAX_BATCH_SIZE are all included", async () => {
    const { postMessage } = installFakeServiceWorker();
    await enableBothWithEmptyUpload();

    // 5 files each ~100MB -> 500MB total <= 520MB, count == cap.
    const files = makeFiles(5, 100 * 1024 * 1024);
    const onMessageCallback = latestWsOnMessageCallback();
    await act(async () => {
      onMessageCallback({ type: "message", data: { type: "file_list", files } });
    });

    await waitFor(() => expect(postMessage).toHaveBeenCalled());
    const downloadCall = postMessage.mock.calls.find(
      ([m]) => m.type === "DOWNLOAD_FILES"
    );
    const batch = downloadCall[0].payload.downloadQueue;
    const total = batch.reduce((s, f) => s + f.fileSize, 0);
    expect(batch).toHaveLength(5);
    expect(total).toBeLessThanOrEqual(MAX_BATCH_SIZE);
  });
});
