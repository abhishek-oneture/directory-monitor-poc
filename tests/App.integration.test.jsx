import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as database from "../src/services/database.js";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";

// ---------------------------------------------------------------------------
// Task 7: Integration tests for full monitor/refresh flows
//
// These tests exercise the FIXED code end-to-end: select a folder, detect a
// live change, then simulate a page refresh by unmounting and mounting a
// fresh App instance (re-configuring the database/filesystem mocks between
// renders to represent whatever IndexedDB would have persisted from the
// prior instance), and assert the app behaves correctly across the reload
// boundary per design.md Property 1 (no false "Monitoring") and Property 2
// (unaffected first-selection flow when the bug condition doesn't hold).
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
  };
});

vi.mock("../src/services/filesystem.js", async () => {
  const actual = await vi.importActual("../src/services/filesystem.js");
  return {
    ...actual,
    pickDirectory: vi.fn(),
    verifyDirectoryPermission: vi.fn(),
  };
});

vi.mock("../src/utils/monitor.js", async () => {
  const actual = await vi.importActual("../src/utils/monitor.js");
  return {
    ...actual,
    startMonitoring: vi.fn().mockResolvedValue(vi.fn()),
  };
});

/** Creates a fake FileSystemDirectoryHandle whose queryPermission/requestPermission
 * can be controlled independently, to model permission changing between sessions. */
function makeFakeDirectoryHandle({
  name = "test-folder",
  queryPermissionResult = "granted",
  requestPermissionResult = "granted",
} = {}) {
  return {
    name,
    kind: "directory",
    queryPermission: vi.fn().mockResolvedValue(queryPermissionResult),
    requestPermission: vi.fn().mockResolvedValue(requestPermissionResult),
    entries: async function* () {},
  };
}

/** Persisted app-state blob shape returned by restoreStateFromIndexedDB. */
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

function fakeFileChange(path) {
  return {
    added: [{ path, name: path, file: { size: 42 } }],
    modified: [],
    deleted: [],
  };
}

function getStatusBlock() {
  return screen.getByText(/Status:/).closest(".status");
}

/** Grabs the onChanges callback passed to the most recent startMonitoring call. */
function latestOnChangesCallback() {
  const calls = monitor.startMonitoring.mock.calls;
  return calls[calls.length - 1][1];
}

beforeEach(() => {
  vi.clearAllMocks();
  // Base defaults so any test that doesn't explicitly configure a mock
  // still gets a well-formed resolved value rather than `undefined`.
  monitor.startMonitoring.mockResolvedValue(vi.fn());
  database.saveStateToIndexedDB.mockResolvedValue(undefined);
  database.saveDirectoryHandle.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("Integration: full monitor/refresh flows", () => {
  it(
    "select folder -> detect a change -> refresh with permission still granted -> " +
      "monitoring resumes automatically and a subsequent change is still detected",
    async () => {
      // --- Session 1: fresh load, no persisted state ---
      database.restoreStateFromIndexedDB.mockResolvedValue(null);
      const handle = makeFakeDirectoryHandle({ name: "picked-folder", queryPermissionResult: "granted" });
      filesystem.pickDirectory.mockResolvedValue(handle);

      const { unmount } = render(<App />);

      fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));

      await waitFor(() => {
        expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Monitoring");
      });

      // Detect a live change before any refresh happens.
      await act(async () => {
        latestOnChangesCallback()(fakeFileChange("first-file.txt"));
      });
      expect(screen.getByText("first-file.txt")).toBeInTheDocument();

      // --- Simulate a page refresh: unmount, then mount a fresh App ---
      // instance with the mocks reconfigured as if IndexedDB had persisted
      // isMonitoring: true plus the directory handle from session 1.
      unmount();
      vi.clearAllMocks();
      monitor.startMonitoring.mockResolvedValue(vi.fn());
      database.saveStateToIndexedDB.mockResolvedValue(undefined);
      database.saveDirectoryHandle.mockResolvedValue(undefined);

      database.restoreStateFromIndexedDB.mockResolvedValue(
        makePersistedState({ folderName: "picked-folder", isMonitoring: true })
      );
      database.getDirectoryHandle.mockResolvedValue(handle);
      filesystem.verifyDirectoryPermission.mockResolvedValue("granted");

      render(<App />);

      // Monitoring must resume automatically, with no user action required.
      await waitFor(() => {
        expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
      });
      expect(monitor.startMonitoring.mock.calls[0][0]).toBe(handle);

      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Monitoring");
      });
      expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();

      // The pending-files queue from before the refresh was not persisted
      // in this scenario's mocked state, so the newly-restored session
      // starts clean; what matters is that live detection keeps working.
      await act(async () => {
        latestOnChangesCallback()(fakeFileChange("second-file.txt"));
      });
      expect(screen.getByText("second-file.txt")).toBeInTheDocument();
    }
  );

  it(
    "select folder -> refresh with permission reverted to prompt -> Needs Reconfirmation " +
      "shown with controls disabled -> Resume Monitoring restores real detection",
    async () => {
      // --- Session 1: fresh load, select a folder ---
      database.restoreStateFromIndexedDB.mockResolvedValue(null);
      const handle = makeFakeDirectoryHandle({
        name: "picked-folder",
        queryPermissionResult: "prompt",
        requestPermissionResult: "granted",
      });
      filesystem.pickDirectory.mockResolvedValue(handle);

      const { unmount } = render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));

      await waitFor(() => {
        expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Monitoring");
      });

      // --- Simulate a refresh where the browser reverted permission to "prompt" ---
      unmount();
      vi.clearAllMocks();
      monitor.startMonitoring.mockResolvedValue(vi.fn());
      database.saveStateToIndexedDB.mockResolvedValue(undefined);
      database.saveDirectoryHandle.mockResolvedValue(undefined);

      database.restoreStateFromIndexedDB.mockResolvedValue(
        makePersistedState({ folderName: "picked-folder", isMonitoring: true })
      );
      database.getDirectoryHandle.mockResolvedValue(handle);
      filesystem.verifyDirectoryPermission.mockResolvedValue("prompt");

      render(<App />);

      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Needs Reconfirmation");
      });
      // No real monitoring loop should have been (re)started.
      expect(monitor.startMonitoring).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: /Stop Monitoring/i })).not.toBeInTheDocument();
      const resumeButton = screen.getByRole("button", { name: /Resume Monitoring/i });
      expect(resumeButton).toBeInTheDocument();

      // Upload/download controls must stay disabled while unconfirmed.
      expect(screen.getByRole("button", { name: /Batch Upload/i })).toBeDisabled();
      expect(screen.getByRole("button", { name: /Enable Auto Upload/i })).toBeDisabled();
      expect(screen.getByRole("button", { name: /Enable Auto Download/i })).toBeDisabled();

      // --- User explicitly resumes monitoring ---
      fireEvent.click(resumeButton);

      await waitFor(() => {
        expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
      });
      expect(monitor.startMonitoring.mock.calls[0][0]).toBe(handle);

      await waitFor(() => {
        expect(getStatusBlock().textContent).toContain("Monitoring");
      });
      expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Enable Auto Upload/i })).not.toBeDisabled();

      // Detection works again after resuming.
      await act(async () => {
        latestOnChangesCallback()(fakeFileChange("resumed-file.txt"));
      });
      expect(screen.getByText("resumed-file.txt")).toBeInTheDocument();
    }
  );

  it("fresh app load with no persisted state shows Select Folder with no reconfirmation UI, and first-selection flow works normally", async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const handle = makeFakeDirectoryHandle({ name: "brand-new-folder" });
    filesystem.pickDirectory.mockResolvedValue(handle);

    render(<App />);

    await waitFor(() => {
      expect(database.restoreStateFromIndexedDB).toHaveBeenCalled();
    });

    // No folderName was persisted, so the status block doesn't render at
    // all; only "Select Folder" is available, with no reconfirmation
    // affordance anywhere.
    expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Stop Monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Needs Reconfirmation/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Status:/)).not.toBeInTheDocument();
    expect(monitor.startMonitoring).not.toHaveBeenCalled();

    // Normal first-selection flow is unaffected by this fix.
    fireEvent.click(screen.getByRole("button", { name: /Select Folder/i }));

    await waitFor(() => {
      expect(filesystem.pickDirectory).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
    });
    expect(monitor.startMonitoring.mock.calls[0][0]).toBe(handle);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Monitoring");
    });
    expect(getStatusBlock().textContent).toContain("brand-new-folder");
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
  });
});
