import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";
import App from "../src/components/App.jsx";
import * as database from "../src/services/database.js";
import * as filesystem from "../src/services/filesystem.js";
import * as monitor from "../src/utils/monitor.js";

// ---------------------------------------------------------------------------
// Mocks - same conventions as tests/App.test.jsx.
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

function makeFakeDirectoryHandle(name = "test-folder") {
  return {
    name,
    kind: "directory",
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

function getStatusBlock() {
  return screen.getByText(/Status:/).closest(".status");
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// Mount effect - three branches
// ---------------------------------------------------------------------------
describe("mount effect branches", () => {
  it("granted handle: auto-resumes monitoring and renders Monitoring status", async () => {
    const fakeHandle = makeFakeDirectoryHandle("resumed-folder");
    database.restoreStateFromIndexedDB.mockResolvedValue(
      makePersistedState({ folderName: "resumed-folder", isMonitoring: true })
    );
    database.getDirectoryHandle.mockResolvedValue(fakeHandle);
    filesystem.verifyDirectoryPermission.mockResolvedValue("granted");

    render(<App />);

    await waitFor(() => {
      expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
    });
    expect(monitor.startMonitoring.mock.calls[0][0]).toBe(fakeHandle);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Monitoring");
    });
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Select Folder/i })).not.toBeInTheDocument();
  });

  it("unauthorized handle (permission prompt/denied): renders Needs Reconfirmation, does not start monitoring", async () => {
    const fakeHandle = makeFakeDirectoryHandle("unauthorized-folder");
    database.restoreStateFromIndexedDB.mockResolvedValue(
      makePersistedState({ folderName: "unauthorized-folder", isMonitoring: true })
    );
    database.getDirectoryHandle.mockResolvedValue(fakeHandle);
    filesystem.verifyDirectoryPermission.mockResolvedValue("prompt");

    render(<App />);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Needs Reconfirmation");
    });
    expect(monitor.startMonitoring).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Resume Monitoring/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Stop Monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Select Folder/i })).not.toBeInTheDocument();
  });

  it("missing handle (getDirectoryHandle resolves null): renders Needs Reconfirmation, does not start monitoring", async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(
      makePersistedState({ folderName: "missing-handle-folder", isMonitoring: true })
    );
    database.getDirectoryHandle.mockResolvedValue(null);

    render(<App />);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Needs Reconfirmation");
    });
    expect(monitor.startMonitoring).not.toHaveBeenCalled();
    expect(filesystem.verifyDirectoryPermission).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Resume Monitoring/i })).toBeInTheDocument();
  });

  it('isMonitoring persisted false: renders plain "Stopped" with no reconfirmation UI', async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(
      makePersistedState({ folderName: "stopped-folder", isMonitoring: false })
    );

    render(<App />);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Stopped");
    });
    expect(monitor.startMonitoring).not.toHaveBeenCalled();
    expect(database.getDirectoryHandle).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// handleResumeMonitoring
// ---------------------------------------------------------------------------
describe("handleResumeMonitoring", () => {
  it("existing handle, permission granted on retry: resumes monitoring and clears Needs Reconfirmation", async () => {
    const fakeHandle = makeFakeDirectoryHandle("pending-folder");
    database.restoreStateFromIndexedDB.mockResolvedValue(
      makePersistedState({ folderName: "pending-folder", isMonitoring: true })
    );
    database.getDirectoryHandle.mockResolvedValue(fakeHandle);
    filesystem.verifyDirectoryPermission.mockResolvedValue("prompt");
    filesystem.requestDirectoryPermission.mockResolvedValue("granted");

    render(<App />);

    const resumeButton = await screen.findByRole("button", { name: /Resume Monitoring/i });
    fireEvent.click(resumeButton);

    await waitFor(() => {
      expect(filesystem.requestDirectoryPermission).toHaveBeenCalledWith(fakeHandle);
    });
    await waitFor(() => {
      expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
    });
    expect(monitor.startMonitoring.mock.calls[0][0]).toBe(fakeHandle);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Monitoring");
    });
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();
  });

  it("no handle: falls back to the folder picker (pickDirectory) instead of requesting permission", async () => {
    const pickedHandle = makeFakeDirectoryHandle("picked-fallback-folder");
    database.restoreStateFromIndexedDB.mockResolvedValue(
      makePersistedState({ folderName: "missing-handle-folder", isMonitoring: true })
    );
    database.getDirectoryHandle.mockResolvedValue(null);
    filesystem.pickDirectory.mockResolvedValue(pickedHandle);

    render(<App />);

    const resumeButton = await screen.findByRole("button", { name: /Resume Monitoring/i });
    fireEvent.click(resumeButton);

    await waitFor(() => {
      expect(filesystem.pickDirectory).toHaveBeenCalledTimes(1);
    });
    expect(filesystem.requestDirectoryPermission).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
    });
    expect(monitor.startMonitoring.mock.calls[0][0]).toBe(pickedHandle);
    expect(database.saveDirectoryHandle).toHaveBeenCalledWith(pickedHandle);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Monitoring");
    });
    expect(getStatusBlock().textContent).toContain("picked-fallback-folder");
  });

  it("existing handle, permission denied on retry: stays in Needs Reconfirmation", async () => {
    const fakeHandle = makeFakeDirectoryHandle("still-pending-folder");
    database.restoreStateFromIndexedDB.mockResolvedValue(
      makePersistedState({ folderName: "still-pending-folder", isMonitoring: true })
    );
    database.getDirectoryHandle.mockResolvedValue(fakeHandle);
    filesystem.verifyDirectoryPermission.mockResolvedValue("prompt");
    filesystem.requestDirectoryPermission.mockResolvedValue("denied");

    render(<App />);

    const resumeButton = await screen.findByRole("button", { name: /Resume Monitoring/i });
    fireEvent.click(resumeButton);

    await waitFor(() => {
      expect(filesystem.requestDirectoryPermission).toHaveBeenCalledWith(fakeHandle);
    });
    expect(monitor.startMonitoring).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Needs Reconfirmation");
    });
    expect(screen.getByRole("button", { name: /Resume Monitoring/i })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Button click behavior: Select Folder, Stop Monitoring, Resume Monitoring
// ---------------------------------------------------------------------------
describe("button click behavior", () => {
  it('clicking "Select Folder" calls pickDirectory, saveDirectoryHandle, and startMonitoring, then renders Monitoring', async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const fakeHandle = makeFakeDirectoryHandle("clicked-folder");
    filesystem.pickDirectory.mockResolvedValue(fakeHandle);
    const stopFn = vi.fn();
    monitor.startMonitoring.mockResolvedValueOnce(stopFn);

    render(<App />);

    const selectFolderButton = await screen.findByRole("button", { name: /Select Folder/i });
    fireEvent.click(selectFolderButton);

    await waitFor(() => {
      expect(filesystem.pickDirectory).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(monitor.startMonitoring).toHaveBeenCalledTimes(1);
    });
    expect(monitor.startMonitoring.mock.calls[0][0]).toBe(fakeHandle);
    expect(database.saveDirectoryHandle).toHaveBeenCalledWith(fakeHandle);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Monitoring");
    });
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
  });

  it('clicking "Stop Monitoring" calls the stored stop function and returns to Select Folder / Stopped', async () => {
    database.restoreStateFromIndexedDB.mockResolvedValue(null);
    const fakeHandle = makeFakeDirectoryHandle("to-be-stopped-folder");
    filesystem.pickDirectory.mockResolvedValue(fakeHandle);
    const stopFn = vi.fn();
    monitor.startMonitoring.mockResolvedValueOnce(stopFn);

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: /Select Folder/i }));

    const stopButton = await screen.findByRole("button", { name: /Stop Monitoring/i });
    fireEvent.click(stopButton);

    expect(stopFn).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Select Folder/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /Stop Monitoring/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resume Monitoring/i })).not.toBeInTheDocument();
    expect(getStatusBlock().textContent).toContain("Stopped");
  });

  it('clicking "Resume Monitoring" (granted-on-retry path) transitions from Needs Reconfirmation to Monitoring', async () => {
    const fakeHandle = makeFakeDirectoryHandle("resume-click-folder");
    database.restoreStateFromIndexedDB.mockResolvedValue(
      makePersistedState({ folderName: "resume-click-folder", isMonitoring: true })
    );
    database.getDirectoryHandle.mockResolvedValue(fakeHandle);
    filesystem.verifyDirectoryPermission.mockResolvedValue("denied");
    filesystem.requestDirectoryPermission.mockResolvedValue("granted");

    render(<App />);

    const resumeButton = await screen.findByRole("button", { name: /Resume Monitoring/i });
    expect(getStatusBlock().textContent).toContain("Needs Reconfirmation");

    fireEvent.click(resumeButton);

    await waitFor(() => {
      expect(getStatusBlock().textContent).toContain("Monitoring");
    });
    expect(screen.getByRole("button", { name: /Stop Monitoring/i })).toBeInTheDocument();
  });
});
