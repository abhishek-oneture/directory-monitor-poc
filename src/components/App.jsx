import { useState, useEffect, useRef } from "react";
import {
  pickDirectory,
  writeBlobToDirectory,
  verifyDirectoryPermission,
  requestDirectoryPermission,
} from "../services/filesystem";
import { startMonitoring } from "../utils/monitor";
import {
  initDB,
  saveStateToIndexedDB,
  restoreStateFromIndexedDB,
  saveDirectoryHandle,
  getDirectoryHandle,
} from "../services/database";
import { WebSocketManager } from "../services/websocket";
import { isBackgroundFetchSupported, startBackgroundFetch } from "../utils/backgroundFetch";

const MAX_BATCH_SIZE = 520 * 1024 * 1024; // 520MB
const WEBSOCKET_URL = "ws://localhost:3000";
const WEBSOCKET_RECONNECT_OPTIONS = {
  maxAttempts: 3,
  baseDelay: 1000,
  maxDelay: 30000,
};

// ---- Small pure helpers (no React state involved) ----

/** Adds items to a Set immutably, returning a new Set. */
function addToSet(set, items) {
  return new Set([...set, ...items]);
}

/** Merges new items into an array keyed by `key`, replacing duplicates. */
function mergeByKey(existingItems, newItems, key) {
  const byKey = new Map(existingItems.map((item) => [item[key], item]));
  for (const item of newItems) {
    byKey.set(item[key], item);
  }
  return Array.from(byKey.values());
}

/** Selects items from a queue up to a total size budget (bytes). */
function selectBatchWithinSizeLimit(items, maxTotalSize, sizeKey = "size") {
  const batch = [];
  let totalSize = 0;

  for (const item of items) {
    const itemSize = item[sizeKey] || 0;
    if (totalSize + itemSize > maxTotalSize) break;
    batch.push(item);
    totalSize += itemSize;
  }

  return batch;
}

/**
 * Computes the "Next Batch" - the batch that would be sent if a new upload
 * started right now - from the pending files that are not already part of
 * the in-flight Current Batch, sorted by path for stable, deterministic display.
 */
function computeNextBatch(pendingFiles, currentBatch, maxTotalSize) {
  const currentPaths = new Set(currentBatch.map((f) => f.path));
  const waiting = pendingFiles.filter((f) => !currentPaths.has(f.path));
  const batch = selectBatchWithinSizeLimit(waiting, maxTotalSize, "size");
  return [...batch].sort((a, b) => a.path.localeCompare(b.path));
}

/** Computes the displayed upload percentage for a file's progress entry. */
function computeUploadPercent(bytesTransferred, totalBytes) {
  if (!totalBytes) return 100;
  return Math.round((bytesTransferred / totalBytes) * 100);
}

/** Sends a message to the active Service Worker, if available. */
function postToServiceWorker(swRegistration, type, payload) {
  if (!swRegistration?.active) return false;
  swRegistration.active.postMessage({ type, payload });
  return true;
}

/** Asks for confirmation, then runs `onConfirm` if the user agrees. */
function confirmThen(message, onConfirm) {
  if (window.confirm(message)) {
    onConfirm();
  }
}

function App() {
  const [folderName, setFolderName] = useState("");
  const [isMonitoring, setIsMonitoring] = useState(false);
  const [needsReconfirmation, setNeedsReconfirmation] = useState(false);
  const [stopMonitoringFn, setStopMonitoringFn] = useState(null);

  const [pendingFiles, setPendingFiles] = useState([]);
  const [isUploading, setIsUploading] = useState(false);
  const [isAutomaticUpload, setIsAutomaticUpload] = useState(false);
  const [retryCount, setRetryCount] = useState(new Map());
  const [uploadedFilesPaths, setUploadedFilesPaths] = useState(new Set());
  const [currentBatch, setCurrentBatch] = useState([]);
  const [uploadProgress, setUploadProgress] = useState(new Map());
  const [permanentlyFailedPaths, setPermanentlyFailedPaths] = useState(new Set());

  const [downloadQueue, setDownloadQueue] = useState([]);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isAutomaticDownload, setIsAutomaticDownload] = useState(false);
  const [downloadRetryCount, setDownloadRetryCount] = useState(new Map());

  const swRef = useRef(null);
  const wsManagerRef = useRef(null);
  const dbInitializedRef = useRef(false);
  const directoryHandleRef = useRef(null);
  const pendingHandleRef = useRef(null);
  const pendingFilesRef = useRef([]);
  const retryCountRef = useRef(new Map());
  const manualUploadRequestedRef = useRef(false);
  const currentBatchRef = useRef([]);

  // ---- Monitoring start-up helper (shared by mount-resume and select-folder) ----
  const beginMonitoring = async (dirHandle) => {
    directoryHandleRef.current = dirHandle;

    const stopMonitoring = await startMonitoring(dirHandle, (changes) => {
      setPendingFiles((prev) =>
        mergeByKey(prev, changes.added.map((f) => ({ ...f, size: f.file.size })), "path")
      );
    });

    setStopMonitoringFn(() => stopMonitoring);
    setIsMonitoring(true);
  };

  // ---- Persistence: initialize DB + restore state on mount ----
  useEffect(() => {
    const initializeApp = async () => {
      try {
        // Initialize database
        await initDB();
        dbInitializedRef.current = true;

        // Restore state from IndexedDB
        const savedState = await restoreStateFromIndexedDB();
        if (savedState) {
          setFolderName(savedState.folderName || "");
          setPendingFiles(savedState.pendingFiles || []);
          setDownloadQueue(savedState.downloadQueue || []);
          setRetryCount(savedState.retryCount || new Map());
          setDownloadRetryCount(savedState.downloadRetryCount || new Map());
          setIsAutomaticUpload(savedState.isAutomaticUpload || false);
          setIsAutomaticDownload(savedState.isAutomaticDownload || false);

          if (savedState.isMonitoring) {
            const restoredHandle = await getDirectoryHandle();
            if (restoredHandle) {
              const permission = await verifyDirectoryPermission(restoredHandle);
              if (permission === "granted") {
                await beginMonitoring(restoredHandle);
              } else {
                pendingHandleRef.current = restoredHandle;
                setNeedsReconfirmation(true);
              }
            } else {
              setNeedsReconfirmation(true);
            }
          }
        }
      } catch (error) {
        console.error("Failed to initialize app:", error);
      }
    };

    initializeApp();

    return () => {
      // Cleanup if needed
    };
  }, []);

  // ---- Service Worker initialization ----
  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      console.warn("Service Worker not supported in this browser");
      return;
    }

    const initializeServiceWorker = async () => {
      try {
        const registration = await navigator.serviceWorker.ready;
        swRef.current = registration;
        console.log("[App] Service Worker is ready:", registration);
      } catch (error) {
        console.error("[App] Failed to get Service Worker registration:", error);
      }
    };

    initializeServiceWorker();
  }, []);

  // ---- Persistence: save state to IndexedDB whenever it changes ----
  useEffect(() => {
    pendingFilesRef.current = pendingFiles;
  }, [pendingFiles]);

  useEffect(() => {
    retryCountRef.current = retryCount;
  }, [retryCount]);

  useEffect(() => {
    if (!dbInitializedRef.current) return;

    saveStateToIndexedDB({
      pendingFiles,
      downloadQueue,
      retryCount,
      downloadRetryCount,
      folderName,
      isMonitoring,
      isAutomaticUpload,
      isAutomaticDownload,
    }).catch((error) => {
      console.error("Failed to save state:", error);
    });
  }, [
    pendingFiles,
    downloadQueue,
    retryCount,
    downloadRetryCount,
    folderName,
    isMonitoring,
    isAutomaticUpload,
    isAutomaticDownload,
  ]);

  // ---- Service Worker message handling ----
  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      console.warn("[App] Service Worker not supported");
      return;
    }

    const handleUploadSuccess = (message) => {
      console.log("[SW Handler] Upload success -", message.filePath);
      setUploadedFilesPaths((prev) => addToSet(prev, [message.filePath]));
    };

    const handleUploadBatchComplete = (message) => {
      console.log("[SW Handler] Upload batch complete -", message);

      const permanentlyFailedFilePaths = (message.permanentlyFailedFiles || []).map(
        (f) => f.path
      );

      // Remove both successful and permanently-failed files from pendingFiles.
      // (Permanently-failed files must not linger in the queue or resurface
      // in the Next Batch.)
      const remainingFiles = pendingFilesRef.current.filter(
        (f) =>
          !message.successfulFilePaths.includes(f.path) &&
          !permanentlyFailedFilePaths.includes(f.path)
      );

      pendingFilesRef.current = remainingFiles;
      setPendingFiles(remainingFiles);

      if (permanentlyFailedFilePaths.length > 0) {
        setPermanentlyFailedPaths(
          (prev) => addToSet(prev, permanentlyFailedFilePaths)
        );
      }

      // The batch that was in flight is now resolved; clear it.
      currentBatchRef.current = [];
      setCurrentBatch([]);

      const nextRetryCount = new Map(Object.entries(message.retryCount || {}));
      retryCountRef.current = nextRetryCount;
      setRetryCount(nextRetryCount);
      setIsUploading(false);

      const shouldContinueUpload =
        manualUploadRequestedRef.current || isAutomaticUpload;

      if (shouldContinueUpload && remainingFiles.length > 0) {
        manualUploadRequestedRef.current = true;
        setIsUploading(true);
        uploadNextBatch();
      } else if (!remainingFiles.length) {
        manualUploadRequestedRef.current = false;
      }
    };

    const handleUploadProgress = (message) => {
      setUploadProgress((prev) => {
        const next = new Map(prev);
        next.set(message.filePath, {
          bytesTransferred: message.bytesTransferred,
          totalBytes: message.totalBytes,
        });
        return next;
      });
    };

    const handleDownloadBatchComplete = (message) => {
      console.log("[SW Handler] Download batch complete -", message);
      const downloadedNames = message.downloadedFiles.map((f) => f.name);
      setDownloadQueue((prev) =>
        prev.filter((f) => !downloadedNames.includes(f.name))
      );
      setDownloadRetryCount(
        new Map(Object.entries(message.downloadRetryCount || {}))
      );
      setIsDownloading(false);
    };

    const SW_MESSAGE_HANDLERS = {
      UPLOAD_SUCCESS: handleUploadSuccess,
      UPLOAD_BATCH_COMPLETE: handleUploadBatchComplete,
      UPLOAD_PROGRESS: handleUploadProgress,
      DOWNLOAD_SUCCESS: (message) => console.log("[SW Handler] Download success -", message.fileName),
      DOWNLOAD_BATCH_COMPLETE: handleDownloadBatchComplete,
      BACKGROUND_FETCH_COMPLETE: (message) =>
        console.log("[SW Handler] Background fetch completed:", message.fetchId),
      BACKGROUND_FETCH_FAILED: (message) =>
        console.error("[SW Handler] Background fetch failed:", message.fetchId),
    };

    const handleSWMessage = (event) => {
      console.log("[App] Received message from SW:", event.data.type, event.data);
      const { type } = event.data;
      const handler = SW_MESSAGE_HANDLERS[type];
      if (handler) {
        try {
          handler(event.data);
        } catch (error) {
          console.error("[App] Error handling SW message:", error);
        }
      } else {
        console.warn("[App] No handler for message type:", type);
      }
    };

    // Listen for messages from Service Worker
    navigator.serviceWorker.addEventListener("message", handleSWMessage);
    
    // Also listen on the controller if it exists
    if (navigator.serviceWorker.controller) {
      console.log("[App] Attaching listener to active controller");
    }

    return () => {
      navigator.serviceWorker.removeEventListener("message", handleSWMessage);
    };
  }, []);

  // ---- Folder selection & monitoring ----
  const handleSelectFolder = async () => {
    try {
      const dirHandle = await pickDirectory();
      setFolderName(dirHandle.name);

      await beginMonitoring(dirHandle);
      await saveDirectoryHandle(dirHandle);

      setNeedsReconfirmation(false);
      pendingHandleRef.current = null;
    } catch (error) {
      console.error("Error selecting folder:", error);
    }
  };

  const handleResumeMonitoring = async () => {
    const handle = pendingHandleRef.current;

    if (!handle) {
      await handleSelectFolder();
      return;
    }

    try {
      const permission = await requestDirectoryPermission(handle);
      if (permission === "granted") {
        await beginMonitoring(handle);
        setNeedsReconfirmation(false);
        pendingHandleRef.current = null;
      } else {
        setNeedsReconfirmation(true);
      }
    } catch (error) {
      console.error("Error resuming monitoring:", error);
      setNeedsReconfirmation(true);
    }
  };

  const handleStopMonitoring = () => {
    if (stopMonitoringFn) {
      stopMonitoringFn();
    }
    setIsMonitoring(false);
    setNeedsReconfirmation(false);
    pendingHandleRef.current = null;
  };

  // ---- WebSocket connection for downloads (with reconnection logic) ----
  useEffect(() => {
    if (!isAutomaticDownload || !folderName) return;

    const wsManager = new WebSocketManager(WEBSOCKET_URL, WEBSOCKET_RECONNECT_OPTIONS);

    wsManager.onMessage((message) => {
      if (message.type === "message" && message.data.type === "file_list") {
        const newFiles = message.data.files || [];
        setDownloadQueue((prev) => mergeByKey(prev, newFiles, "name"));
      }
    });

    wsManager.connect();
    wsManagerRef.current = wsManager;

    return () => {
      wsManager.close();
    };
  }, [isAutomaticDownload, folderName]);

  // ---- Downloading ----
  const downloadViaBackgroundFetch = async () => {
    if (!isBackgroundFetchSupported()) {
      console.log("Background Fetch not supported, falling back to Service Worker");
      return false;
    }

    try {
      const requests = downloadQueue.map((file) => new Request(file.downloadLink));
      await startBackgroundFetch("downloads-batch", requests, {
        title: "Downloading files",
      });
      return true;
    } catch (error) {
      console.error("Background Fetch failed:", error);
      return false;
    }
  };

  const downloadViaServiceWorker = () => {
    if (!swRef.current) return;
    postToServiceWorker(swRef.current, "DOWNLOAD_FILES", {
      downloadQueue,
      downloadRetryCount: Object.fromEntries(downloadRetryCount),
    });
  };

  // Auto-download effect (Background Fetch, falling back to Service Worker)
  useEffect(() => {
    if (!isAutomaticDownload || !downloadQueue.length || isDownloading) return;

    const performDownload = async () => {
      setIsDownloading(true);
      const bgFetchSucceeded = await downloadViaBackgroundFetch();
      if (!bgFetchSucceeded) {
        downloadViaServiceWorker();
      }
    };

    performDownload();
  }, [isAutomaticDownload, downloadQueue, isDownloading, downloadRetryCount]);

  // ---- Uploading ----

  /** Sends the next batch of pending files (within MAX_BATCH_SIZE) to the Service Worker. */
  const uploadNextBatch = () => {
    // Guard: never send a new batch while one is already in flight.
    if (currentBatchRef.current.length > 0) {
      return;
    }

    const currentPendingFiles = pendingFilesRef.current;
    const batch = selectBatchWithinSizeLimit(
      currentPendingFiles,
      MAX_BATCH_SIZE,
      "size"
    );

    if (batch.length === 0) {
      manualUploadRequestedRef.current = false;
      setIsUploading(false);
      return;
    }

    if (!swRef.current?.active) {
      console.error("[App] Service Worker not active, cannot upload");
      alert("Service Worker is not ready. Please refresh the page and try again.");
      manualUploadRequestedRef.current = false;
      setIsUploading(false);
      return;
    }

    // Classify this batch as the Current Batch, and seed each file's
    // progress entry at 0 bytes transferred (whether uploading for the
    // first time or being re-sent after a previous failure).
    currentBatchRef.current = batch;
    setCurrentBatch(batch);
    setUploadProgress((prev) => {
      const next = new Map(prev);
      for (const file of batch) {
        next.set(file.path, { bytesTransferred: 0, totalBytes: file.size });
      }
      return next;
    });

    const success = postToServiceWorker(swRef.current, "UPLOAD_FILES", {
      filesToUpload: batch,
      retryCount: Object.fromEntries(retryCountRef.current),
    });

    if (!success) {
      console.error("[App] Failed to post message to Service Worker");
      alert("Failed to communicate with Service Worker");
      currentBatchRef.current = [];
      setCurrentBatch([]);
      manualUploadRequestedRef.current = false;
      setIsUploading(false);
    }
  };

  // Auto-upload effect
  useEffect(() => {
    if (!isAutomaticUpload || !pendingFiles.length || isUploading) return;

    setIsUploading(true);
    uploadNextBatch();
  }, [isAutomaticUpload, pendingFiles, isUploading, retryCount]);

  const handleBulkUpload = async () => {
    if (!swRef.current?.active) {
      console.error("[App] Service Worker not ready");
      alert("Service Worker is not ready. Please refresh the page and try again.");
      return;
    }

    if (!pendingFilesRef.current.length) {
      return;
    }

    manualUploadRequestedRef.current = true;
    console.log("[App] Starting bulk upload with SW registration:", swRef.current);
    setIsUploading(true);
    uploadNextBatch();
  };

  // ---- Clearing queues ----
  const handleClearUploadQueue = () => {
    confirmThen("Clear all pending uploads?", () => {
      setPendingFiles([]);
      setRetryCount(new Map());
      setPermanentlyFailedPaths(new Set());
    });
  };

  const handleClearDownloadQueue = () => {
    confirmThen("Clear all pending downloads?", () => {
      setDownloadQueue([]);
      setDownloadRetryCount(new Map());
    });
  };

  const nextBatch = computeNextBatch(pendingFiles, currentBatch, MAX_BATCH_SIZE);

  return (
    <div className="container">
      <h1>Directory Monitor POC</h1>

      {isMonitoring ? (
        <button onClick={handleStopMonitoring}>Stop Monitoring</button>
      ) : needsReconfirmation ? (
        <button onClick={handleResumeMonitoring}>Resume Monitoring</button>
      ) : (
        <button onClick={handleSelectFolder}>Select Folder</button>
      )}

      <button
        onClick={handleBulkUpload}
        disabled={!isMonitoring || pendingFiles.length === 0 || isUploading || isAutomaticUpload}
      >
        {isUploading ? "Uploading..." : `Batch Upload (${pendingFiles.length})`}
      </button>

      <button
        onClick={handleClearUploadQueue}
        disabled={pendingFiles.length === 0}
        className="clear-btn"
      >
        Clear Upload Queue
      </button>

      <button onClick={() => setIsAutomaticUpload(!isAutomaticUpload)} disabled={!isMonitoring}>
        {isAutomaticUpload ? "Disable Auto Upload" : "Enable Auto Upload"}
      </button>

      <button onClick={() => setIsAutomaticDownload(!isAutomaticDownload)} disabled={!isMonitoring}>
        {isAutomaticDownload ? "Disable Auto Download" : "Enable Auto Download"}
      </button>

      <button
        onClick={handleClearDownloadQueue}
        disabled={downloadQueue.length === 0}
        className="clear-btn"
      >
        Clear Download Queue
      </button>

      {folderName && (
        <div className="status">
          <strong>Folder:</strong> {folderName}
          <br />
          <strong>Status:</strong>{" "}
          {isMonitoring
            ? "Monitoring"
            : needsReconfirmation
            ? "Needs Reconfirmation"
            : "Stopped"}
        </div>
      )}

      <div className="changes">
        <h2>Download Queue</h2>

        {downloadQueue.length === 0 ? (
          <p>No files waiting for download.</p>
        ) : (
          <div className="change-card">
            <ul>
              {downloadQueue.map((file, index) => (
                <li key={file.name || index}>
                  {file.name} ({(file.fileSize / 1024).toFixed(2)} KB)
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="changes">
        <h2>Upload Queue</h2>

        <div className="changes">
          <h3>Current Batch</h3>

          {currentBatch.length === 0 ? (
            <p>No files are currently uploading.</p>
          ) : (
            <div className="change-card">
              <ul>
                {currentBatch.map((file) => {
                  const progress =
                    uploadProgress.get(file.path) || {
                      bytesTransferred: 0,
                      totalBytes: file.size,
                    };
                  const percent = computeUploadPercent(
                    progress.bytesTransferred,
                    progress.totalBytes
                  );
                  return (
                    <li key={file.path}>
                      {file.path}
                      <progress
                        className="progress-bar"
                        value={percent}
                        max={100}
                        aria-label={`${percent}% uploaded`}
                      >
                        {percent}%
                      </progress>{" "}
                      {percent}%
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>

        <div className="changes">
          <h3>Next Batch</h3>

          {nextBatch.length === 0 ? (
            <p>No files are queued for the next batch.</p>
          ) : (
            <div className="change-card">
              <ul>
                {nextBatch.map((file) => (
                  <li key={file.path}>{file.path}</li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {permanentlyFailedPaths.size > 0 && (
          <div className="changes">
            <h3>Permanently Failed</h3>
            <div className="change-card">
              <ul>
                {Array.from(permanentlyFailedPaths).map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default App;
