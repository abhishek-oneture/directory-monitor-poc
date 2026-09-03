import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";
import fc from "fast-check";
import App from "../src/components/App.jsx";
import * as database from "../src/services/database.js";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";

// websocket.js: the app only opens a WebSocket when isAutomaticDownload is
// true (and a folderName is set). The preservation property test below
// generates arbitrary isAutomaticDownload values, so WebSocketManager is
// mocked to avoid opening real network connections / hitting jsdom's
// incomplete WebSocket implementation.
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

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------
// database.js: initDB / saveStateToIndexedDB are stubbed so the mount and
// persistence effects don't hit a real IndexedDB. restoreStateFromIndexedDB
// is controlled per-test to simulate a prior session where isMonitoring was
// persisted as `true`. getDirectoryHandle does NOT exist yet on unfixed
// code (it's added in Task 4.1) - it's declared here as a forward-looking
// mock so this same test file can be re-run unchanged once Task 4 lands
// (see Task 4.4). On unfixed code App.jsx never imports/calls it, so it is
// simply inert.
vi.mock("../src/services/database.js", async () => {
  const actual = await vi.importActual("../src/services/database.js");
  return {
    ...actual,
    initDB: vi.fn().mockResolvedValue(undefined),
    saveStateToIndexedDB: vi.fn().mockResolvedValue(undefined),
    restoreStateFromIndexedDB: vi.fn(),
    getDirectoryHandle: vi.fn(),
  };
});

// filesystem.js: pickDirectory is stubbed to avoid invoking the real File
// System Access API. verifyDirectoryPermission does NOT exist yet on
// unfixed code (added in Task 4.2) - same forward-looking-mock rationale as
// getDirectoryHandle above.
vi.mock("../src/services/filesystem.js", async () => {
  const actual = await vi.importActual("../src/services/filesystem.js");
  return {
    ...actual,
    pickDirectory: vi.fn(),
    verifyDirectoryPermission: vi.fn(),
  };
});

// utils/monitor.js: startMonitoring is mocked so we can assert whether the
// polling loop was ever actually (re)started.
vi.mock("../src/utils/monitor.js", async () => {
  const actual = await vi.importActual("../src/utils/monitor.js");
  return {
    ...actual,
    startMonitoring: vi.fn().mockResolvedValue(vi.fn()),
  };
});

function makeFakeDirectoryHandle(permissionState = "granted") {
  return {
    name: "test-folder",
    kind: "directory",
    queryPermission: vi.fn().mockResolvedValue(permissionState),
    requestPermission: vi.fn().mockResolvedValue(permissionState),
    entries: async function* () {},
  };
}

/** Persisted app-state blob shape returned by restoreStateFromIndexedDB. */
function makePersistedMonitoringState(overrides = {}) {
  return {
    folderName: "test-folder",
    pendingFiles: [],
    downloadQueue: [],
    retryCount: new Map(),
    downloadRetryCount: new Map(),
    isMonitoring: true,
    isAutomaticUpload: false,
    isAutomaticDownload: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// Property 1: Bug Condition - False "Monitoring" Status After Refresh
//
// isBugCondition(input) (design.md) holds whenever persisted isMonitoring is
// true AND (no restored handle OR permission != "granted"). For every case
// below, the fixed app must never claim "Monitoring" without a real,
// permission-verified, running polling loop, and must offer a way back to
// real detection other than "Stop Monitoring" + re-select.
//
// On UNFIXED code, restoreStateFromIndexedDB's isMonitoring flag is copied
// straight into React state with no handle/permission check at all, so
// these assertions are expected to FAIL. That failure is the desired
// outcome of this task - it proves the bug exists.
// ---------------------------------------------------------------------------
describe("Property 1: Bug Condition - false Monitoring status after refresh", () => {
  const cases = [
    {
      label: 'Case A: no persisted directory handle (getDirectoryHandle -> null)',
      expectsAutoResume: false,
      setup: () => {
        database.getDirectoryHandle.mockResolvedValue(null);
      },
    },
    {
      label: 'Case B: persisted handle exists, queryPermission -> "prompt"',
      expectsAutoResume: false,
      setup: () => {
        database.getDirectoryHandle.mockResolvedValue(makeFakeDirectoryHandle("prompt"));
        filesystem.verifyDirectoryPermission.mockResolvedValue("prompt");
      },
    },
    {
      label: 'Case C: persisted handle exists, queryPermission -> "denied"',
      expectsAutoResume: false,
      setup: () => {
        database.getDirectoryHandle.mockResolvedValue(makeFakeDirectoryHandle("denied"));
        filesystem.verifyDirectoryPermission.mockResolvedValue("denied");
      },
    },
    {
      label:
        'Case D: persisted handle exists, queryPermission -> "granted" (on fixed code this auto-resumes real monitoring)',
      // Case D is the one scenario where a real, permission-verified handle
      // is restored - per design.md Property 1, this SHALL automatically
      // resume active monitoring rather than requiring reconfirmation.
      expectsAutoResume: true,
      setup: () => {
        database.getDirectoryHandle.mockResolvedValue(makeFakeDirectoryHandle("granted"));
        filesystem.verifyDirectoryPermission.mockResolvedValue("granted");
      },
    },
  ];

  for (const { label, setup, expectsAutoResume } of cases) {
    it(`${label} - status must not falsely claim Monitoring, and a non-stop way back to real detection must exist`, async () => {
      database.restoreStateFromIndexedDB.mockResolvedValue(makePersistedMonitoringState());
      setup();

      render(<App />);

      // Wait for the mount effect's async restore to finish and the folder
      // status block to render.
      await waitFor(() => {
        expect(screen.getByText(/Folder:/)).toBeInTheDocument();
      });

      const statusBlock = screen.getByText(/Status:/).closest(".status");
      const rendersMonitoring = statusBlock.textContent.includes("Monitoring");
      const startMonitoringCalled = monitor.startMonitoring.mock.calls.length > 0;

      // Property: if the UI claims "Monitoring", a real polling loop must
      // actually have been (re)started. directoryHandleRef is only ever set
      // by handleSelectFolder immediately before calling startMonitoring, so
      // "startMonitoring was never called" is an accurate proxy for
      // "directoryHandleRef.current stayed null" on this codebase.
      //
      // EXPECTED on unfixed code: FAILS. Status renders "Monitoring" while
      // startMonitoring was never called (directoryHandleRef.current stays
      // null) - this is exactly isBugCondition(input) from design.md.
      expect(rendersMonitoring && !startMonitoringCalled).toBe(false);

      if (expectsAutoResume) {
        // Case D per design.md: a real, permission-verified handle was
        // restored, so the fix SHALL automatically resume monitoring rather
        // than showing a reconfirmation affordance. "Only Stop Monitoring
        // renders" is the CORRECT behavior here, since monitoring is
        // genuinely active - so instead we assert the resume was real.
        await waitFor(() => {
          expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
        });
        expect(statusBlock.textContent).toContain("Monitoring");
        expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
      } else {
        // Requirement 1.2: for cases A-C (no usable handle), there must be
        // a way back to real detection other than "Stop Monitoring" +
        // re-select, e.g. a "Resume Monitoring" button, or falling back to
        // "Select Folder" outright.
        //
        // EXPECTED on unfixed code: FAILS. Only "Stop Monitoring" renders.
        const resumeButton = screen.queryByRole("button", { name: /Resume Monitoring/i });
        const selectFolderButton = screen.queryByRole("button", { name: /Select Folder/i });
        expect(Boolean(resumeButton || selectFolderButton)).toBe(true);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Property 2: Preservation - Unaffected First-Selection, Stop, and
// Detection Behavior
//
// These tests observe behavior on UNFIXED code for scenarios where the bug
// condition does NOT hold (no prior persisted monitoring state / in-session
// interactions only). They must PASS on unfixed code - this establishes the
// baseline behavior the fix (Task 4) must not regress.
//
// compareSnapshots-based detection preservation is covered separately in
// tests/monitor.test.js, since compareSnapshots has no dependency on App.jsx
// or the mount-restoration path at all.
// ---------------------------------------------------------------------------
describe("Property 2: Preservation - first selection, manual stop, and state restoration", () => {
  it("handleSelectFolder: clicking Select Folder calls pickDirectory then startMonitoring, and renders Monitoring / Stop Monitoring", async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const fakeHandle = makeFakeDirectoryHandle("granted");
    fakeHandle.name = "picked-folder";
    filesystem.pickDirectory.mockResolvedValue(fakeHandle);
    const stopFn = vi.fn();
    monitor.startMonitoring.mockResolvedValueOnce(stopFn);

    render(<App />);

    // No prior persisted state -> "Select Folder" renders immediately.
    const selectFolderButton = screen.getByRole("button", { name: /Select Folder/i });
    expect(selectFolderButton).toBeInTheDocument();

    fireEvent.click(selectFolderButton);

    await waitFor(() => {
      expect(filesystem.pickDirectory).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
    });
    expect(monitor.startMonitoring.mock.calls[0][0]).toBe(fakeHandle);
    expect(typeof monitor.startMonitoring.mock.calls[0][1]).toBe("function");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /^Select Folder$/i })).not.toBeInTheDocument();

    const statusBlock = screen.getByText(/Status:/).closest(".status");
    expect(statusBlock.textContent).toContain("Monitoring");
    expect(statusBlock.textContent).toContain("picked-folder");
  });

  it("handleStopMonitoring: clicking Stop Monitoring calls the stored stop function and renders Stopped / Select Folder", async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const fakeHandle = makeFakeDirectoryHandle("granted");
    filesystem.pickDirectory.mockResolvedValue(fakeHandle);
    const stopFn = vi.fn();
    monitor.startMonitoring.mockResolvedValueOnce(stopFn);

    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: /Select Folder/i }));

    const stopButton = await screen.findByRole("button", { name: /Stop Monitoring/i });
    fireEvent.click(stopButton);

    expect(stopFn).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /Stop Monitoring/i })).not.toBeInTheDocument();

    const statusBlock = screen.getByText(/Status:/).closest(".status");
    expect(statusBlock.textContent).toContain("Stopped");
  });

  // Arbitrary generators for a persisted, non-monitoring app-state blob as
  // returned by restoreStateFromIndexedDB. isMonitoring is fixed to `false`
  // by the test itself (rather than generated) since this property is
  // scoped to NOT isBugCondition(input) via the persistedIsMonitoring=false
  // branch (design.md Property 2 / Requirement 3.4).
  const pendingFileArb = fc
    .string({ minLength: 1, maxLength: 20 })
    .map((path) => ({ path, size: 0 }));

  const downloadFileArb = fc
    .string({ minLength: 1, maxLength: 20 })
    .map((name) => ({ name, fileSize: 0, downloadLink: "https://example.test/f" }));

  const retryMapArb = fc
    .array(fc.tuple(fc.string({ minLength: 1, maxLength: 10 }), fc.nat({ max: 5 })), {
      maxLength: 5,
    })
    .map((entries) => new Map(entries));

  const persistedNonMonitoringStateArb = fc.record({
    folderName: fc.string({ minLength: 1, maxLength: 15 }),
    pendingFiles: fc.uniqueArray(pendingFileArb, { maxLength: 5, selector: (f) => f.path }),
    downloadQueue: fc.uniqueArray(downloadFileArb, { maxLength: 5, selector: (f) => f.name }),
    retryCount: retryMapArb,
    downloadRetryCount: retryMapArb,
    isAutomaticUpload: fc.boolean(),
    isAutomaticDownload: fc.boolean(),
  });

  it("property: for all non-monitoring persisted states, restored state matches the persisted values exactly and no reconfirmation UI appears", async () => {
    await fc.assert(
      fc.asyncProperty(persistedNonMonitoringStateArb, async (persisted) => {
        vi.clearAllMocks();
        const state = { ...persisted, isMonitoring: false };
        database.restoreStateFromIndexedDB.mockResolvedValue(state);

        render(<App />);

        // Wait for the mount-restoration effect to flow through into the
        // persistence effect, which re-saves state whenever any of its
        // dependencies (folderName, pendingFiles, downloadQueue, retryCount,
        // downloadRetryCount, isAutomaticUpload, isAutomaticDownload,
        // isMonitoring) change - i.e. once restoration has applied.
        await waitFor(() => {
          expect(database.saveStateToIndexedDB).toHaveBeenCalled();
        });

        const savedArgs =
          database.saveStateToIndexedDB.mock.calls[
            database.saveStateToIndexedDB.mock.calls.length - 1
          ][0];

        expect(savedArgs.folderName).toBe(state.folderName);
        expect(savedArgs.pendingFiles).toEqual(state.pendingFiles);
        expect(savedArgs.downloadQueue).toEqual(state.downloadQueue);
        expect(savedArgs.retryCount).toEqual(state.retryCount);
        expect(savedArgs.downloadRetryCount).toEqual(state.downloadRetryCount);
        expect(savedArgs.isAutomaticUpload).toBe(state.isAutomaticUpload);
        expect(savedArgs.isAutomaticDownload).toBe(state.isAutomaticDownload);
        expect(savedArgs.isMonitoring).toBe(false);

        // No reconfirmation UI should appear when the persisted state was
        // never monitoring in the first place.
        expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).toBeNull();
        expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /Stop Monitoring/i })).toBeNull();

        const statusBlock = screen.getByText(/Status:/).closest(".status");
        expect(statusBlock.textContent).toContain("Stopped");
        expect(statusBlock.textContent).toContain(state.folderName);

        cleanup();
      }),
      { numRuns: 15 }
    );
  });
});
