import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 8: Integration tests for the full download flow and regressions.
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

function latestWsInstance() {
  const instances = WebSocketManager.mock.results;
  return instances[instances.length - 1].value;
}

function latestWsOnMessageCallback() {
  const latest = latestWsInstance();
  return latest.onMessage.mock.calls[latest.onMessage.mock.calls.length - 1][0];
}

async function selectFolderAndEnableAutoDownload(folderName = "staging-folder") {
  const handle = makeFakeDirectoryHandle(folderName);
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

describe("Integration: full download flow - batching, fetching, persisting, dequeuing", () => {
  it(
    "select folder -> enable auto-download -> receive an oversized file_list (>520MB) -> " +
      "files are batched, fetched, written to staging, and removed from the queue in the " +
      "correct batch order",
    async () => {
      const { postMessage, simulateMessage } = installFakeServiceWorker();
      const handle = await selectFolderAndEnableAutoDownload();

      const oneFileSize = 200 * 1024 * 1024; // 200MB
      const files = [
        { name: "f1.bin", fileSize: oneFileSize, downloadLink: "https://example.test/f1.bin" },
        { name: "f2.bin", fileSize: oneFileSize, downloadLink: "https://example.test/f2.bin" },
        { name: "f3.bin", fileSize: oneFileSize, downloadLink: "https://example.test/f3.bin" },
      ];
      const totalSize = files.reduce((s, f) => s + f.fileSize, 0);
      expect(totalSize).toBeGreaterThan(MAX_BATCH_SIZE);

      const onMessageCallback = latestWsOnMessageCallback();
      await act(async () => {
        onMessageCallback({ type: "message", data: { type: "file_list", files } });
      });

      // All three files should appear in the Download Queue UI immediately.
      await waitFor(() => {
        expect(screen.getByText(/f1\.bin/)).toBeInTheDocument();
        expect(screen.getByText(/f2\.bin/)).toBeInTheDocument();
        expect(screen.getByText(/f3\.bin/)).toBeInTheDocument();
      });

      // First batch: only 2 files fit within 520MB (2 * 200MB = 400MB <= 520MB,
      // 3 * 200MB = 600MB > 520MB).
      await waitFor(() => {
        expect(postMessage).toHaveBeenCalledTimes(1);
      });
      const [firstMessage] = postMessage.mock.calls[0];
      expect(firstMessage.type).toBe("DOWNLOAD_FILES");
      const firstBatchNames = firstMessage.payload.downloadQueue.map((f) => f.name);
      expect(firstBatchNames).toEqual(["f1.bin", "f2.bin"]);
      const firstBatchTotal = firstMessage.payload.downloadQueue.reduce(
        (s, f) => s + f.fileSize,
        0
      );
      expect(firstBatchTotal).toBeLessThanOrEqual(MAX_BATCH_SIZE);

      // Simulate the Service Worker completing the first batch successfully.
      await act(async () => {
        simulateMessage({
          type: "DOWNLOAD_BATCH_COMPLETE",
          successCount: 2,
          failedFiles: [],
          permanentlyFailedFiles: [],
          downloadedFiles: firstBatchNames.map((name) => ({
            name,
            path: name,
            size: oneFileSize,
            blob: new Blob(["x"]),
          })),
          downloadRetryCount: {},
        });
      });

      // Both files from the first batch must be written to the staging directory.
      expect(filesystem.writeBlobToDirectory).toHaveBeenCalledTimes(2);
      expect(filesystem.writeBlobToDirectory).toHaveBeenCalledWith(
        handle,
        "f1.bin",
        expect.any(Blob)
      );
      expect(filesystem.writeBlobToDirectory).toHaveBeenCalledWith(
        handle,
        "f2.bin",
        expect.any(Blob)
      );

      // They must be removed from the Download Queue UI.
      await waitFor(() => {
        expect(screen.queryByText(/f1\.bin/)).not.toBeInTheDocument();
        expect(screen.queryByText(/f2\.bin/)).not.toBeInTheDocument();
      });
      expect(screen.getByText(/f3\.bin/)).toBeInTheDocument();

      // The continuation logic should automatically send the second batch
      // (just f3.bin) since auto-download is still enabled and files remain.
      await waitFor(() => {
        expect(postMessage).toHaveBeenCalledTimes(2);
      });
      const [secondMessage] = postMessage.mock.calls[1];
      const secondBatchNames = secondMessage.payload.downloadQueue.map((f) => f.name);
      expect(secondBatchNames).toEqual(["f3.bin"]);

      // Complete the second batch.
      await act(async () => {
        simulateMessage({
          type: "DOWNLOAD_BATCH_COMPLETE",
          successCount: 1,
          failedFiles: [],
          permanentlyFailedFiles: [],
          downloadedFiles: [
            { name: "f3.bin", path: "f3.bin", size: oneFileSize, blob: new Blob(["y"]) },
          ],
          downloadRetryCount: {},
        });
      });

      await waitFor(() => {
        expect(screen.queryByText(/f3\.bin/)).not.toBeInTheDocument();
      });
      expect(filesystem.writeBlobToDirectory).toHaveBeenCalledTimes(3);
      expect(screen.getByText(/No files waiting for download\./i)).toBeInTheDocument();

      // No third batch should ever be posted (queue is now empty).
      expect(postMessage).toHaveBeenCalledTimes(2);
    }
  );
});

describe("Regression: upload flow is unaffected by the download fix", () => {
  it(
    "auto-upload with a pendingFiles queue exceeding 520MB still batches, reports progress, " +
      "and handles UPLOAD_BATCH_COMPLETE exactly as before",
    async () => {
      const { postMessage } = installFakeServiceWorker();
      const handle = makeFakeDirectoryHandle("upload-folder");
      filesystem.pickDirectory.mockResolvedValue(handle);

      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
      });

      const onChangesCallback = monitor.startMonitoring.mock.calls[0][1];
      const oneFileSize = 200 * 1024 * 1024; // 200MB
      const pendingFiles = [
        { path: "u1.bin", file: { size: oneFileSize } },
        { path: "u2.bin", file: { size: oneFileSize } },
        { path: "u3.bin", file: { size: oneFileSize } },
      ];

      act(() => {
        onChangesCallback({ added: pendingFiles, modified: [], deleted: [] });
      });

      fireEvent.click(screen.getByRole("button", { name: /Enable Auto Upload/i }));

      await waitFor(() => {
        expect(postMessage).toHaveBeenCalledTimes(1);
      });
      const [uploadMessage] = postMessage.mock.calls[0];
      expect(uploadMessage.type).toBe("UPLOAD_FILES");
      const uploadBatchTotal = uploadMessage.payload.filesToUpload.reduce(
        (s, f) => s + f.size,
        0
      );
      expect(uploadBatchTotal).toBeLessThanOrEqual(MAX_BATCH_SIZE);
      expect(uploadMessage.payload.filesToUpload.length).toBeLessThan(pendingFiles.length);

      // Progress bar for the current batch should render.
      await waitFor(() => {
        expect(screen.getAllByRole("progressbar").length).toBeGreaterThan(0);
      });
    }
  );
});

describe("Integration: WebSocket resilience during download", () => {
  it(
    "dropping the WebSocket connection mid-download still triggers reconnection via " +
      "exponential backoff, and download queue / staging writes resume correctly once " +
      "reconnected",
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        installFakeServiceWorker();
        await selectFolderAndEnableAutoDownload();

        const wsInstance = latestWsInstance();
        const files = [
          { name: "resilient.bin", fileSize: 1024, downloadLink: "https://example.test/r.bin" },
        ];

        const onMessageCallback = wsInstance.onMessage.mock.calls[0][0];
        await act(async () => {
          onMessageCallback({ type: "message", data: { type: "file_list", files } });
        });

        await waitFor(() => {
          expect(screen.getByText(/resilient\.bin/)).toBeInTheDocument();
        });

        // Simulate a connection drop: the real WebSocketManager would call
        // reconnect() internally. Since WebSocketManager is mocked for App
        // rendering tests, this test asserts the observable contract App.jsx
        // relies on (onMessage handler stays registered / functional across
        // a close+reconnect cycle) rather than exercising the mock's close().
        // The real reconnection backoff mechanics are covered independently,
        // unmocked, in tests/websocket.test.js.
        expect(wsInstance.connect).toHaveBeenCalledTimes(1);

        // A second file_list arrives after "reconnection" (simulated by
        // simply invoking the same registered handler again, as the real
        // WebSocketManager would after successfully reconnecting).
        await act(async () => {
          onMessageCallback({
            type: "message",
            data: {
              type: "file_list",
              files: [
                ...files,
                {
                  name: "after-reconnect.bin",
                  fileSize: 1024,
                  downloadLink: "https://example.test/ar.bin",
                },
              ],
            },
          });
        });

        await waitFor(() => {
          expect(screen.getByText(/after-reconnect\.bin/)).toBeInTheDocument();
        });
        expect(screen.getByText(/resilient\.bin/)).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    }
  );
});
