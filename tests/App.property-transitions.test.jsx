import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";
import fc from "fast-check";
import App from "../src/components/App.jsx";
import * as database from "../src/services/database.js";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";

// ---------------------------------------------------------------------------
// Task 6: Additional property-based tests for status transitions.
//
// This file broadens the scoped Task 2/3 tests (tests/App.test.jsx) into
// fully randomized property-based coverage now that the fix (Task 4) is in
// place. It validates:
//   - Property 1: for random combinations of
//     { persistedIsMonitoring, handlePresent, permissionState }, the
//     displayed status and whether the polling loop actually started never
//     produce a false "Monitoring".
//   - Property 2: for random non-monitoring persisted app states, restored
//     React state matches the persisted values exactly and no
//     reconfirmation UI appears.
//   - Random sequences of select/stop/resume actions never land on
//     "Monitoring" without a real, permission-verified startMonitoring call
//     backing it (a stand-in for directoryHandleRef.current being set and
//     permission-verified, since the ref itself is not exposed to tests).
//
// _Requirements: 2.4, 3.1, 3.2, 3.3, 3.4_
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
    restoreStateFromIndexedDB: vi.fn(),
    getDirectoryHandle: vi.fn(),
    saveDirectoryHandle: vi.fn().mockResolvedValue(undefined),
    clearDirectoryHandle: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../src/services/filesystem.js", async () => {
  const actual = await vi.importActual("../src/services/filesystem.js");
  return {
    ...actual,
    pickDirectory: vi.fn(),
    verifyDirectoryPermission: vi.fn(),
    requestDirectoryPermission: vi.fn(),
  };
});

vi.mock("../src/utils/monitor.js", async () => {
  const actual = await vi.importActual("../src/utils/monitor.js");
  return {
    ...actual,
    startMonitoring: vi.fn().mockResolvedValue(vi.fn()),
  };
});

function makeFakeDirectoryHandle(permissionState = "granted", name = "test-folder") {
  return {
    name,
    kind: "directory",
    queryPermission: vi.fn().mockResolvedValue(permissionState),
    requestPermission: vi.fn().mockResolvedValue(permissionState),
    entries: async function* () {},
  };
}

function makePersistedState(overrides = {}) {
  return {
    folderName: "test-folder",
    pendingFiles: [],
    downloadQueue: [],
    retryCount: new Map(),
    downloadRetryCount: new Map(),
    isMonitoring: false,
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
// Property 1 (randomized): { persistedIsMonitoring, handlePresent, permissionState }
// ---------------------------------------------------------------------------
describe("Property 1 (randomized): status transitions never falsely claim Monitoring", () => {
  const permissionArb = fc.constantFrom("granted", "prompt", "denied");

  const inputArb = fc.record({
    persistedIsMonitoring: fc.boolean(),
    handlePresent: fc.boolean(),
    permissionState: permissionArb,
  });

  /** Mirrors design.md's Property 1 / isBugCondition to compute the expected outcome. */
  function computeExpected({ persistedIsMonitoring, handlePresent, permissionState }) {
    if (!persistedIsMonitoring) {
      return { status: "stopped", pollingLoopActive: false };
    }
    if (handlePresent && permissionState === "granted") {
      return { status: "monitoring", pollingLoopActive: true };
    }
    return { status: "reconfirm", pollingLoopActive: false };
  }

  it("property: displayed status and pollingLoopActive always match the expected non-bug outcome", async () => {
    await fc.assert(
      fc.asyncProperty(inputArb, async (input) => {
        vi.clearAllMocks();

        database.restoreStateFromIndexedDB.mockResolvedValue(
          makePersistedState({ isMonitoring: input.persistedIsMonitoring })
        );
        database.getDirectoryHandle.mockResolvedValue(
          input.handlePresent ? makeFakeDirectoryHandle(input.permissionState) : null
        );
        filesystem.verifyDirectoryPermission.mockResolvedValue(input.permissionState);

        const expected = computeExpected(input);

        render(<App />);

        if (expected.status === "monitoring") {
          await waitFor(() => {
            expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
          });
        } else if (expected.status === "reconfirm") {
          await waitFor(() => {
            expect(screen.getByRole("button", { name: /Resume Monitoring/i })).toBeInTheDocument();
          });
        } else {
          await waitFor(() => {
            expect(database.restoreStateFromIndexedDB).toHaveBeenCalledTimes(1);
            expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
          });
        }

        // pollingLoopActive proxy: startMonitoring is only ever invoked from
        // beginMonitoring, which is the sole place directoryHandleRef.current
        // is assigned before a permission-verified resume/select.
        const pollingLoopActive = monitor.startMonitoring.mock.calls.length > 0;
        expect(pollingLoopActive).toBe(expected.pollingLoopActive);

        const rendersMonitoring = Boolean(
          screen.queryByRole("button", { name: /Stop Monitoring/i })
        );

        // Core invariant (Property 1): never claim "Monitoring" without a
        // real, running, permission-verified polling loop backing it.
        expect(rendersMonitoring && !pollingLoopActive).toBe(false);
        expect(rendersMonitoring).toBe(expected.status === "monitoring");

        cleanup();
      }),
      { numRuns: 30 }
    );
  });
});

// ---------------------------------------------------------------------------
// Property 2 (randomized): non-monitoring persisted app states restore
// identically and never show reconfirmation UI.
// ---------------------------------------------------------------------------
describe("Property 2 (randomized): non-monitoring persisted states restore exactly, no reconfirmation UI", () => {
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

  it("property: restored DOM (folder name, queue counts, auto-toggle labels, status) matches persisted values, no Resume Monitoring button, no handle lookup performed", async () => {
    await fc.assert(
      fc.asyncProperty(persistedNonMonitoringStateArb, async (persisted) => {
        vi.clearAllMocks();
        const state = { ...persisted, isMonitoring: false };
        database.restoreStateFromIndexedDB.mockResolvedValue(state);

        render(<App />);

        await waitFor(() => {
          expect(screen.getByText(/Folder:/)).toBeInTheDocument();
        });

        const statusBlock = screen.getByText(/Status:/).closest(".status");
        expect(statusBlock.textContent).toContain("Stopped");
        expect(statusBlock.textContent).toContain(state.folderName);

        expect(
          screen.getByRole("button", { name: `Batch Upload (${state.pendingFiles.length})` }) ||
            screen.getByText(new RegExp(`Batch Upload \\(${state.pendingFiles.length}\\)`))
        ).toBeTruthy();

        expect(
          screen.getByText(
            state.isAutomaticUpload ? "Disable Auto Upload" : "Enable Auto Upload"
          )
        ).toBeInTheDocument();
        expect(
          screen.getByText(
            state.isAutomaticDownload ? "Disable Auto Download" : "Enable Auto Download"
          )
        ).toBeInTheDocument();

        // Since isMonitoring was never persisted true, the mount effect
        // never even attempts to look up a handle - the reconfirmation
        // path (and its handle lookup) is completely inert for this input.
        expect(database.getDirectoryHandle).not.toHaveBeenCalled();
        expect(filesystem.verifyDirectoryPermission).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).toBeNull();
        expect(screen.queryByRole("button", { name: /Stop Monitoring/i })).toBeNull();
        expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();

        cleanup();
      }),
      { numRuns: 20 }
    );
  });
});

// ---------------------------------------------------------------------------
// Property 3 (randomized): sequences of select/stop/resume actions never
// land on "Monitoring" without a permission-verified startMonitoring call
// backing directoryHandleRef.current.
// ---------------------------------------------------------------------------
describe("Property 3 (randomized): action sequences never falsely transition to Monitoring", () => {
  const startingPointArb = fc.constantFrom("fresh", "needsReconfirmation", "monitoring");

  const stepArb = fc.record({
    kind: fc.constantFrom("primary", "stop"),
    permission: fc.constantFrom("granted", "denied"),
  });

  const sequenceArb = fc.array(stepArb, { minLength: 1, maxLength: 6 });

  /** Renders App at one of three possible starting points. */
  async function renderAtStartingPoint(startingPoint) {
    if (startingPoint === "fresh") {
      database.restoreStateFromIndexedDB.mockResolvedValue(null);
      render(<App />);
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
      });
      return;
    }

    if (startingPoint === "needsReconfirmation") {
      database.restoreStateFromIndexedDB.mockResolvedValue(
        makePersistedState({ isMonitoring: true })
      );
      database.getDirectoryHandle.mockResolvedValue(makeFakeDirectoryHandle("prompt"));
      filesystem.verifyDirectoryPermission.mockResolvedValue("prompt");
      render(<App />);
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /Resume Monitoring/i })).toBeInTheDocument();
      });
      return;
    }

    // startingPoint === "monitoring"
    database.restoreStateFromIndexedDB.mockResolvedValue(
      makePersistedState({ isMonitoring: true })
    );
    database.getDirectoryHandle.mockResolvedValue(makeFakeDirectoryHandle("granted"));
    filesystem.verifyDirectoryPermission.mockResolvedValue("granted");
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
    });
  }

  it("property: after every action in a random sequence, Monitoring is only shown when a permission-verified start actually occurred since the last stop", async () => {
    await fc.assert(
      fc.asyncProperty(startingPointArb, sequenceArb, async (startingPoint, sequence) => {
        vi.clearAllMocks();
        // Re-establish default resolved values cleared above.
        filesystem.pickDirectory.mockReset();
        filesystem.requestDirectoryPermission.mockReset();
        monitor.startMonitoring.mockReset().mockResolvedValue(vi.fn());

        await renderAtStartingPoint(startingPoint);

        // Marker: number of startMonitoring calls recorded at the moment of
        // the most recent successful stop (or 0 if none yet).
        let startCountAtLastStop = 0;

        for (const step of sequence) {
          const stopButton = screen.queryByRole("button", { name: /Stop Monitoring/i });
          const selectButton = screen.queryByRole("button", { name: /Select Folder/i });
          const resumeButton = screen.queryByRole("button", { name: /Resume Monitoring/i });

          if (step.kind === "stop") {
            if (stopButton) {
              fireEvent.click(stopButton);
              await waitFor(() => {
                expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
              });
              startCountAtLastStop = monitor.startMonitoring.mock.calls.length;
            }
            // If Stop Monitoring isn't currently rendered, this is a no-op.
          } else if (step.kind === "primary") {
            if (selectButton) {
              if (step.permission === "granted") {
                const handle = makeFakeDirectoryHandle("granted", "picked-folder");
                filesystem.pickDirectory.mockResolvedValueOnce(handle);
                fireEvent.click(selectButton);
                await waitFor(() => {
                  expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
                });
              } else {
                filesystem.pickDirectory.mockRejectedValueOnce(new Error("user cancelled"));
                const priorCalls = filesystem.pickDirectory.mock.calls.length;
                fireEvent.click(selectButton);
                await waitFor(() => {
                  expect(filesystem.pickDirectory.mock.calls.length).toBeGreaterThan(priorCalls);
                });
              }
            } else if (resumeButton) {
              filesystem.requestDirectoryPermission.mockResolvedValueOnce(step.permission);
              fireEvent.click(resumeButton);
              if (step.permission === "granted") {
                await waitFor(() => {
                  expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
                });
              } else {
                await waitFor(() => {
                  expect(filesystem.requestDirectoryPermission).toHaveBeenCalled();
                });
              }
            }
            // If neither Select Folder nor Resume Monitoring is rendered
            // (i.e. currently Monitoring), this is a no-op.
          }

          // Core invariant: Monitoring is rendered only if a real,
          // permission-verified startMonitoring call happened since the
          // last stop (the observable stand-in for directoryHandleRef being
          // set and permission-verified).
          const rendersMonitoring = Boolean(
            screen.queryByRole("button", { name: /Stop Monitoring/i })
          );
          if (rendersMonitoring) {
            expect(monitor.startMonitoring.mock.calls.length).toBeGreaterThan(
              startCountAtLastStop
            );
          }
        }

        cleanup();
      }),
      { numRuns: 20 }
    );
  });
});
