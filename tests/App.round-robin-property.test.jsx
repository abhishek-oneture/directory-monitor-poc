import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import fc from "fast-check";
import App from "../src/components/App.jsx";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 12: Property-based tests (fast-check) for the round-robin loop.
//   - Batch size invariant: every round-robin batch is <= 5 files and
//     <= MAX_BATCH_SIZE total bytes.
//   - Conservation invariant: every non-zero-byte file is dispatched exactly
//     once (no drops / duplicates) across an alternating run.
//   - Exclusion invariant: no step ever has both operations in flight.
//   - Progress invariant: while either side has eligible work, the loop keeps
//     producing turns (no permanent stall).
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

/**
 * Drives the coordinated loop by resolving each dispatched batch in order,
 * collecting per-turn diagnostics for property assertions.
 */
async function driveLoop({ postMessage, simulateMessage }, maxTurns) {
  const turns = []; // { side, count, totalSize, names }
  let processed = 0;
  let overlap = false;

  for (let step = 0; step < maxTurns; step++) {
    let waited = 0;
    while (postMessage.mock.calls.length <= processed && waited < 20) {
      await new Promise((r) => setTimeout(r, 10));
      waited++;
    }
    if (postMessage.mock.calls.length <= processed) break; // idled

    // Exclusion invariant: never more than one unprocessed (in-flight)
    // dispatch outstanding when we pick up the next one.
    if (postMessage.mock.calls.length - processed > 1) overlap = true;

    const [msg] = postMessage.mock.calls[processed];
    processed++;

    if (msg.type === "DOWNLOAD_FILES") {
      const items = msg.payload.downloadQueue;
      const names = items.map((f) => f.name);
      turns.push({
        side: "download",
        count: items.length,
        totalSize: items.reduce((s, f) => s + (f.fileSize || 0), 0),
        names,
      });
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
      const items = msg.payload.filesToUpload;
      const names = items.map((f) => f.path);
      turns.push({
        side: "upload",
        count: items.length,
        totalSize: items.reduce((s, f) => s + (f.size || 0), 0),
        names,
      });
      await act(async () => {
        simulateMessage({
          type: "UPLOAD_BATCH_COMPLETE",
          successfulFilePaths: names,
          permanentlyFailedFiles: [],
          retryCount: {},
        });
      });
    }
  }

  return { turns, overlap };
}

const smallSize = () => fc.integer({ min: 1, max: 20 * 1024 * 1024 }); // <= 20MB

const downloadArb = fc
  .array(smallSize(), { minLength: 0, maxLength: 10 })
  .map((sizes) =>
    sizes.map((fileSize, i) => ({
      name: `d${i}.bin`,
      fileSize,
      downloadLink: `https://example.test/d${i}.bin`,
    }))
  );

const uploadArb = fc
  .array(smallSize(), { minLength: 0, maxLength: 10 })
  .map((sizes) => sizes.map((size, i) => ({ path: `u${i}.txt`, liveSize: size })));

describe("Property: round-robin invariants across randomized runs", () => {
  it("batch-size, exclusion, conservation and progress invariants hold", async () => {
    await fc.assert(
      fc.asyncProperty(downloadArb, uploadArb, async (downloads, uploads) => {
        vi.clearAllMocks();
        monitor.startMonitoring.mockResolvedValue(vi.fn());
        const sw = installFakeServiceWorker();
        try {
          await selectFolder();
          await enableBoth();

          // Seed downloads first (download turn is first), then uploads.
          if (downloads.length > 0) {
            await act(async () => {
              latestWsOnMessageCallback()({
                type: "message",
                data: { type: "file_list", files: downloads },
              });
            });
          }
          if (uploads.length > 0) {
            await act(async () => {
              latestOnChangesCallback()({
                added: uploads.map((u) => ({
                  path: u.path,
                  name: u.path,
                  file: { size: u.liveSize },
                })),
                modified: [],
                deleted: [],
              });
            });
          }

          const { turns, overlap } = await driveLoop(sw, 40);

          // Exclusion: never both in flight.
          expect(overlap).toBe(false);

          // Batch-size invariant per turn.
          for (const t of turns) {
            expect(t.count).toBeLessThanOrEqual(ROUND_ROBIN_BATCH_COUNT);
            expect(t.totalSize).toBeLessThanOrEqual(MAX_BATCH_SIZE);
          }

          // Conservation: every download name dispatched exactly once; every
          // upload path (all non-zero here) dispatched exactly once.
          const dlNames = turns.filter((t) => t.side === "download").flatMap((t) => t.names);
          const upNames = turns.filter((t) => t.side === "upload").flatMap((t) => t.names);
          expect(dlNames.length).toBe(new Set(dlNames).size);
          expect(upNames.length).toBe(new Set(upNames).size);
          expect(new Set(dlNames)).toEqual(new Set(downloads.map((d) => d.name)));
          expect(new Set(upNames)).toEqual(new Set(uploads.map((u) => u.path)));

          // Progress: if there was any work, at least one turn was produced.
          if (downloads.length > 0 || uploads.length > 0) {
            expect(turns.length).toBeGreaterThan(0);
          }
        } finally {
          cleanup();
        }
      }),
      { numRuns: 6 }
    );
  }, 30000);
});
