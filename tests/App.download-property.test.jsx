import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import fc from "fast-check";
import App from "../src/components/App.jsx";
import * as filesystem from "../src/services/filesystem.js";
import downloadRouter from "../backend/routes/download.js";
import { API_CONFIG } from "../backend/config.js";
import express from "express";
import fs from "fs";
import path from "path";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 7: Property-based tests for batching and persistence invariants
// (design.md's Property 2 and Property 3, plus the route's directory
// resolution invariant).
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

// ---------------------------------------------------------------------------
// Property: the first batch posted to the Service Worker never exceeds
// MAX_BATCH_SIZE, for arbitrary sets of downloadQueue items.
// ---------------------------------------------------------------------------
describe("Property: download batching never exceeds MAX_BATCH_SIZE", () => {
  const downloadItemArb = fc
    .array(
      fc.record({
        name: fc.string({ minLength: 1, maxLength: 10 }),
        fileSize: fc.integer({ min: 0, max: 300 * 1024 * 1024 }),
      }),
      { minLength: 1, maxLength: 8 }
    )
    .map((items) => {
      const seen = new Set();
      return items
        .filter((f) => {
          if (seen.has(f.name)) return false;
          seen.add(f.name);
          return true;
        })
        .map((f, i) => ({
          name: `${f.name}-${i}`,
          fileSize: f.fileSize,
          downloadLink: `https://example.test/${f.name}-${i}`,
        }));
    });

  it("property: the posted batch total size never exceeds MAX_BATCH_SIZE, and a queue within the limit is sent whole", async () => {
    await fc.assert(
      fc.asyncProperty(downloadItemArb, async (files) => {
        vi.clearAllMocks();
        try {
          const { postMessage } = installFakeServiceWorker();
          await selectFolderAndEnableAutoDownload();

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
          const fullTotal = files.reduce((sum, f) => sum + f.fileSize, 0);

          expect(batchTotal).toBeLessThanOrEqual(MAX_BATCH_SIZE);
          if (fullTotal <= MAX_BATCH_SIZE) {
            expect(batch).toHaveLength(files.length);
          } else {
            expect(batch.length).toBeLessThan(files.length);
          }
        } finally {
          cleanup();
        }
      }),
      { numRuns: 15 }
    );
  });
});

// ---------------------------------------------------------------------------
// Property: repeated batching over the full queue eventually covers every
// item exactly once with no duplicates and no omissions. This is verified
// through the full auto-download continuation flow: simulate each posted
// batch "completing" (via DOWNLOAD_BATCH_COMPLETE) and assert the union of
// all batches posted equals the original file set with no repeats.
// ---------------------------------------------------------------------------
describe("Property: sequential batching covers every queued item exactly once", () => {
  const downloadItemArb = fc
    .array(
      fc.record({
        name: fc.string({ minLength: 1, maxLength: 10 }),
        fileSize: fc.integer({ min: 0, max: 300 * 1024 * 1024 }),
      }),
      { minLength: 1, maxLength: 8 }
    )
    .map((items) => {
      const seen = new Set();
      return items
        .filter((f) => {
          if (seen.has(f.name)) return false;
          seen.add(f.name);
          return true;
        })
        .map((f, i) => ({
          name: `${f.name}-${i}`,
          fileSize: f.fileSize,
          downloadLink: `https://example.test/${f.name}-${i}`,
        }));
    });

  it("property: every file is posted in exactly one batch across the full auto-download run", async () => {
    await fc.assert(
      fc.asyncProperty(downloadItemArb, async (files) => {
        vi.clearAllMocks();
        try {
          const { postMessage, simulateMessage } = installFakeServiceWorker();
          await selectFolderAndEnableAutoDownload();

          const onMessageCallback = latestWsOnMessageCallback();
          await act(async () => {
            onMessageCallback({ type: "message", data: { type: "file_list", files } });
          });

          await waitFor(() => {
            expect(postMessage).toHaveBeenCalled();
          });

          const postedNamesPerBatch = [];
          let safetyCounter = 0;

          // Drain all batches by simulating each one completing successfully.
          while (
            postedNamesPerBatch.length < postMessage.mock.calls.length ||
            safetyCounter < files.length + 2
          ) {
            const callIndex = postedNamesPerBatch.length;
            if (callIndex >= postMessage.mock.calls.length) {
              // No more posted batches yet - nothing left to drain.
              break;
            }
            const [message] = postMessage.mock.calls[callIndex];
            const batchNames = message.payload.downloadQueue.map((f) => f.name);
            postedNamesPerBatch.push(batchNames);

            await act(async () => {
              simulateMessage({
                type: "DOWNLOAD_BATCH_COMPLETE",
                successCount: batchNames.length,
                failedFiles: [],
                permanentlyFailedFiles: [],
                downloadedFiles: batchNames.map((name) => ({
                  name,
                  path: name,
                  size: 0,
                  blob: new Blob(["x"]),
                })),
                downloadRetryCount: {},
              });
            });

            safetyCounter++;
          }

          const allPostedNames = postedNamesPerBatch.flat();
          const uniquePostedNames = new Set(allPostedNames);

          // No duplicates across batches.
          expect(allPostedNames.length).toBe(uniquePostedNames.size);
          // Every original file is covered exactly once.
          expect(uniquePostedNames).toEqual(new Set(files.map((f) => f.name)));
        } finally {
          cleanup();
        }
      }),
      { numRuns: 10 }
    );
  });
});

// ---------------------------------------------------------------------------
// Property: writeBlobToDirectory is called exactly once for every file
// that resolved with a blob, and never for files that failed / lacked one.
// ---------------------------------------------------------------------------
describe("Property: writeBlobToDirectory called exactly once per successfully-blobbed file", () => {
  const resultArb = fc.array(
    fc.record({
      name: fc.string({ minLength: 1, maxLength: 10 }),
      hasBlob: fc.boolean(),
    }),
    { minLength: 0, maxLength: 8 }
  );

  it("property: writeBlobToDirectory calls match exactly the set of downloadedFiles entries with a blob", async () => {
    await fc.assert(
      fc.asyncProperty(resultArb, async (entries) => {
        vi.clearAllMocks();
        try {
        const { simulateMessage } = installFakeServiceWorker();
        await selectFolderAndEnableAutoDownload();

        const seen = new Set();
        const uniqueEntries = entries
          .filter((e) => {
            if (seen.has(e.name)) return false;
            seen.add(e.name);
            return true;
          })
          .map((e, i) => ({ ...e, name: `${e.name}-${i}` }));

        const downloadedFiles = uniqueEntries.map((e) => ({
          name: e.name,
          path: e.name,
          size: 1,
          blob: e.hasBlob ? new Blob(["x"]) : undefined,
        }));

        await act(async () => {
          simulateMessage({
            type: "DOWNLOAD_BATCH_COMPLETE",
            successCount: downloadedFiles.filter((f) => f.blob).length,
            failedFiles: [],
            permanentlyFailedFiles: [],
            downloadedFiles,
            downloadRetryCount: {},
          });
        });

        const expectedNames = new Set(
          downloadedFiles.filter((f) => f.blob).map((f) => f.name)
        );
        const actualCalledNames = new Set(
          filesystem.writeBlobToDirectory.mock.calls.map((call) => call[1])
        );

        expect(actualCalledNames).toEqual(expectedNames);
        } finally {
          cleanup();
        }
      }),
      { numRuns: 15 }
    );
  });
});

// ---------------------------------------------------------------------------
// Property: the download route's directory resolution always matches
// API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR, for arbitrary valid file names
// (including ones needing URL-encoding).
// ---------------------------------------------------------------------------
describe("Property: download route directory resolution always matches API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR", () => {
  const SOURCE_DIR = API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR;
  let server;
  let baseUrl;

  // Use a safe alphabet (alphanumerics plus a few filename-safe symbols)
  // rather than arbitrary strings - arbitrary Unicode can produce raw "%"
  // sequences that aren't valid percent-encoding when decoded, which is an
  // unrelated pre-existing quirk of decodeURIComponent, not something this
  // property (directory resolution) is testing.
  const fileNameArb = fc
    .array(
      fc.constantFrom(
        ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -_.()[]".split("")
      ),
      { minLength: 1, maxLength: 15 }
    )
    .map((chars) => chars.join("").trim())
    .filter((s) => s.length > 0 && s !== "." && s !== "..");

  beforeAll(async () => {
    const app = express();
    app.use("/api", downloadRouter);
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://localhost:${server.address().port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("property: for arbitrary valid file names (URL-encoded), a file placed in SOURCE_DIR is always served from there with matching contents", async () => {
    await fc.assert(
      fc.asyncProperty(fileNameArb, fc.string({ maxLength: 50 }), async (rawName, contents) => {
        const fileName = `prop-${rawName}.bin`;
        const filePath = path.join(SOURCE_DIR, fileName);

        try {
          fs.writeFileSync(filePath, contents);

          const response = await fetch(
            `${baseUrl}/api/download_to_staging-from-disk/${encodeURIComponent(fileName)}`
          );
          expect(response.status).toBe(200);
          const text = await response.text();
          expect(text).toBe(contents);
        } finally {
          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }
        }
      }),
      { numRuns: 15 }
    );
  });
});
