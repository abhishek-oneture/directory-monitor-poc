import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as database from "../src/services/database.js";
import * as filesystem from "../src/services/filesystem.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 6: Unit tests for the fixed download batching helpers and
// handleDownloadBatchComplete's persistence step.
// ---------------------------------------------------------------------------

const MAX_BATCH_SIZE = 520 * 1024 * 1024;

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

function latestWsOnMessageCallback() {
  const instances = WebSocketManager.mock.results;
  const latest = instances[instances.length - 1].value;
  return latest.onMessage.mock.calls[latest.onMessage.mock.calls.length - 1][0];
}

describe("Unit: handleDownloadBatchComplete persistence", () => {
  it("calls writeBlobToDirectory once per file in message.downloadedFiles with (directoryHandleRef.current, file.name, file.blob)", async () => {
    const { simulateMessage } = installFakeServiceWorker();
    const handle = await selectFolderAndEnableAutoDownload();

    const blobA = new Blob(["a"]);
    const blobB = new Blob(["b"]);

    await act(async () => {
      simulateMessage({
        type: "DOWNLOAD_BATCH_COMPLETE",
        successCount: 2,
        failedFiles: [],
        permanentlyFailedFiles: [],
        downloadedFiles: [
          { name: "a.txt", path: "a.txt", size: 1, blob: blobA },
          { name: "b.txt", path: "b.txt", size: 1, blob: blobB },
        ],
        downloadRetryCount: {},
      });
    });

    expect(filesystem.writeBlobToDirectory).toHaveBeenCalledTimes(2);
    expect(filesystem.writeBlobToDirectory).toHaveBeenNthCalledWith(1, handle, "a.txt", blobA);
    expect(filesystem.writeBlobToDirectory).toHaveBeenNthCalledWith(2, handle, "b.txt", blobB);
  });

  it("logs an error (does not throw) when directoryHandleRef.current is null", async () => {
    // Render without selecting a folder, so directoryHandleRef.current stays null.
    const { simulateMessage } = installFakeServiceWorker();
    database.restoreStateFromIndexedDB.mockResolvedValue(null);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
    });

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await act(async () => {
      simulateMessage({
        type: "DOWNLOAD_BATCH_COMPLETE",
        successCount: 1,
        failedFiles: [],
        permanentlyFailedFiles: [],
        downloadedFiles: [{ name: "c.txt", path: "c.txt", size: 1, blob: new Blob(["c"]) }],
        downloadRetryCount: {},
      });
    });

    expect(filesystem.writeBlobToDirectory).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining("No staging directory handle available")
    );

    consoleErrorSpy.mockRestore();
  });
});

describe("Unit: downloadNextBatch batching behavior", () => {
  it("selects a batch within MAX_BATCH_SIZE using fileSize as the size key", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolderAndEnableAutoDownload();

    const oneFileSize = 300 * 1024 * 1024; // 300MB
    const files = [
      { name: "f1.bin", fileSize: oneFileSize, downloadLink: "https://example.test/f1.bin" },
      { name: "f2.bin", fileSize: oneFileSize, downloadLink: "https://example.test/f2.bin" },
      { name: "f3.bin", fileSize: oneFileSize, downloadLink: "https://example.test/f3.bin" },
    ];

    const onMessageCallback = latestWsOnMessageCallback();
    await act(async () => {
      onMessageCallback({ type: "message", data: { type: "file_list", files } });
    });

    await waitFor(() => {
      expect(postMessage).toHaveBeenCalled();
    });

    const [message] = postMessage.mock.calls[0];
    const batch = message.payload.downloadQueue;
    const batchTotal = batch.reduce((sum, f) => sum + f.fileSize, 0);

    // Only f1 fits (300MB); f1 + f2 = 600MB > 520MB limit.
    expect(batch).toHaveLength(1);
    expect(batchTotal).toBeLessThanOrEqual(MAX_BATCH_SIZE);
  });

  it("never posts a second batch while a download batch is already in flight", async () => {
    const { postMessage } = installFakeServiceWorker();
    await selectFolderAndEnableAutoDownload();

    const files = [
      { name: "f1.bin", fileSize: 10, downloadLink: "https://example.test/f1.bin" },
    ];

    const onMessageCallback = latestWsOnMessageCallback();
    await act(async () => {
      onMessageCallback({ type: "message", data: { type: "file_list", files } });
    });

    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledTimes(1);
    });

    // Adding more files to the queue while the first batch is still in
    // flight (no DOWNLOAD_BATCH_COMPLETE has arrived yet) must not trigger
    // a second post.
    await act(async () => {
      onMessageCallback({
        type: "message",
        data: {
          type: "file_list",
          files: [
            ...files,
            { name: "f2.bin", fileSize: 10, downloadLink: "https://example.test/f2.bin" },
          ],
        },
      });
    });

    expect(postMessage).toHaveBeenCalledTimes(1);
  });
});
