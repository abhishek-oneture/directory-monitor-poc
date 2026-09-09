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
import { useTheme } from "../contexts/theme-context.js";

const MAX_BATCH_SIZE = 520 * 1024 * 1024; // 520MB
const ROUND_ROBIN_BATCH_COUNT = 5;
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
function selectBatchWithinSizeLimit(items, maxTotalSize, sizeKey = "size", maxCount = Infinity) {
  const batch = [];
  let totalSize = 0;

  for (const item of items) {
    if (batch.length >= maxCount) break;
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
  const { isDark, toggleTheme } = useTheme();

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
  // Uploads that exhausted all retries. Keyed by path; value is the full file
  // object so it can be re-queued via "Add to Next Queue".
  const [failedUploads, setFailedUploads] = useState(new Map());
  const [selectedFailedUploads, setSelectedFailedUploads] = useState(new Set());

  const [downloadQueue, setDownloadQueue] = useState([]);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isAutomaticDownload, setIsAutomaticDownload] = useState(false);
  const [downloadRetryCount, setDownloadRetryCount] = useState(new Map());
  const [currentDownloadBatch, setCurrentDownloadBatch] = useState([]);
  // Downloads that exhausted all retries. Keyed by name; value is the full
  // file metadata so it can be re-queued via "Add to Next Queue".
  const [failedDownloads, setFailedDownloads] = useState(new Map());
  const [selectedFailedDownloads, setSelectedFailedDownloads] = useState(new Set());

  const swRef = useRef(null);
  const wsManagerRef = useRef(null);
  const dbInitializedRef = useRef(false);
  const directoryHandleRef = useRef(null);
  const pendingHandleRef = useRef(null);
  const pendingFilesRef = useRef([]);
  const retryCountRef = useRef(new Map());
  const manualUploadRequestedRef = useRef(false);
  const currentBatchRef = useRef([]);
  const downloadQueueRef = useRef([]);
  const downloadRetryCountRef = useRef(new Map());
  const currentDownloadBatchRef = useRef([]);
  const isAutomaticDownloadRef = useRef(false);
  const isAutomaticUploadRef = useRef(false);
  const inFlightRef = useRef(null);
  const nextTurnRef = useRef("download");
  const runNextTurnRef = useRef(null);

  // ---- Monitoring start-up helper (shared by mount-resume and select-folder) ----
  const beginMonitoring = async (dirHandle) => {
    directoryHandleRef.current = dirHandle;

    const stopMonitoring = await startMonitoring(dirHandle, (changes) => {
      // Merge BOTH added and modified files. A file first seen mid-write can
      // be added at 0 bytes (stale File snapshot); when the write finishes,
      // the monitor reports it as `modified` with a fresh File/size. We must
      // merge those too, otherwise the entry keeps its stale 0-byte size
      // forever and the 0-byte upload filter skips it on every turn (the
      // file would sit in the queue and never upload).
      const changedFiles = [...changes.added, ...changes.modified].map((f) => ({
        ...f,
        size: f.file.size,
      }));
      if (changedFiles.length === 0) return;
      setPendingFiles((prev) => mergeByKey(prev, changedFiles, "path"));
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
    downloadQueueRef.current = downloadQueue;
  }, [downloadQueue]);

  useEffect(() => {
    downloadRetryCountRef.current = downloadRetryCount;
  }, [downloadRetryCount]);

  useEffect(() => {
    isAutomaticDownloadRef.current = isAutomaticDownload;
  }, [isAutomaticDownload]);

  useEffect(() => {
    isAutomaticUploadRef.current = isAutomaticUpload;
  }, [isAutomaticUpload]);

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

      const permanentlyFailedFiles = message.permanentlyFailedFiles || [];
      if (permanentlyFailedFiles.length > 0) {
        setFailedUploads((prev) => {
          const next = new Map(prev);
          for (const file of permanentlyFailedFiles) {
            next.set(file.path, file);
          }
          return next;
        });
      }

      // The batch that was in flight is now resolved; clear it.
      currentBatchRef.current = [];
      setCurrentBatch([]);

      const nextRetryCount = new Map(Object.entries(message.retryCount || {}));
      retryCountRef.current = nextRetryCount;
      setRetryCount(nextRetryCount);
      setIsUploading(false);

      const bothEnabled =
        isAutomaticDownloadRef.current && isAutomaticUploadRef.current;

      if (bothEnabled) {
        // Round-robin: hand control to the next download turn.
        advanceRoundRobin("upload");
        return;
      }

      // ---- existing single-mode continuation (UNCHANGED) ----
      inFlightRef.current = null;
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

    const handleDownloadBatchComplete = async (message) => {
      console.log("[SW Handler] Download batch complete -", message);

      // Persist each successfully-downloaded blob to the user-selected
      // staging directory before removing it from the queue.
      const directoryHandle = directoryHandleRef.current;
      if (!directoryHandle) {
        console.error(
          "[App] No staging directory handle available - cannot write downloaded files to disk"
        );
      } else {
        for (const file of message.downloadedFiles) {
          if (!file.blob) {
            console.error(
              `[App] Downloaded file ${file.name} has no blob - skipping write to disk`
            );
            continue;
          }
          try {
            await writeBlobToDirectory(directoryHandle, file.name, file.blob);
          } catch (error) {
            console.error(`[App] Failed to write downloaded file ${file.name} to disk:`, error);
          }
        }
      }

      const downloadedNames = message.downloadedFiles.map((f) => f.name);
      const permanentlyFailedDownloads = message.permanentlyFailedFiles || [];
      const permanentlyFailedNames = permanentlyFailedDownloads.map((f) => f.name);

      // Remove both successful and permanently-failed downloads from the
      // queue. Permanently-failed downloads must not linger and keep retrying.
      const remainingDownloads = downloadQueueRef.current.filter(
        (f) =>
          !downloadedNames.includes(f.name) &&
          !permanentlyFailedNames.includes(f.name)
      );

      downloadQueueRef.current = remainingDownloads;
      setDownloadQueue(remainingDownloads);

      if (permanentlyFailedDownloads.length > 0) {
        setFailedDownloads((prev) => {
          const next = new Map(prev);
          for (const file of permanentlyFailedDownloads) {
            next.set(file.name, file);
          }
          return next;
        });
      }

      const nextDownloadRetryCount = new Map(
        Object.entries(message.downloadRetryCount || {})
      );
      downloadRetryCountRef.current = nextDownloadRetryCount;
      setDownloadRetryCount(nextDownloadRetryCount);

      // The batch that was in flight is now resolved; clear it.
      currentDownloadBatchRef.current = [];
      setCurrentDownloadBatch([]);

      const bothEnabled =
        isAutomaticDownloadRef.current && isAutomaticUploadRef.current;

      if (bothEnabled) {
        // Round-robin: hand control to the upload turn.
        advanceRoundRobin("download");
        return;
      }

      // ---- existing single-mode continuation (UNCHANGED) ----
      inFlightRef.current = null;
      if (remainingDownloads.length > 0 && isAutomaticDownloadRef.current) {
        downloadNextBatch();
      } else {
        setIsDownloading(false);
      }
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
  //
  // NOTE: Downloads must flow through the Service Worker path, NOT the
  // Background Fetch API. Background Fetch hands the download off to the
  // browser's own download manager, which saves files into the browser's
  // download folder and CANNOT write into the user-selected staging
  // directory (a FileSystemDirectoryHandle). It also never relays the
  // fetched blob back to the app, so writeBlobToDirectory would never run
  // and the queue would never drain. The Service Worker path fetches each
  // blob and posts it back via DOWNLOAD_BATCH_COMPLETE, where the app then
  // persists it to the staging folder. See the source -> staging flow in
  // the download-link-file-not-found-fix spec.
  const downloadViaServiceWorker = (batch) => {
    if (!swRef.current?.active) {
      console.error("[App] Service Worker not active, cannot download");
      return false;
    }
    return postToServiceWorker(swRef.current, "DOWNLOAD_FILES", {
      downloadQueue: batch,
      downloadRetryCount: Object.fromEntries(downloadRetryCountRef.current),
    });
  };

  /** Sends the next size-bounded batch (within MAX_BATCH_SIZE) of downloadQueue items to the Service Worker / Background Fetch. */
  const downloadNextBatch = ({ maxCount = Infinity } = {}) => {
    // Guard: never send a new batch while one is already in flight.
    if (currentDownloadBatchRef.current.length > 0) {
      return;
    }

    const batch = selectBatchWithinSizeLimit(
      downloadQueueRef.current,
      MAX_BATCH_SIZE,
      "fileSize",
      maxCount
    );

    if (batch.length === 0) {
      setIsDownloading(false);
      return;
    }

    const sent = downloadViaServiceWorker(batch);

    if (!sent) {
      // Service Worker wasn't ready; leave the queue intact and reset so a
      // later change (or the SW becoming ready) can retry this same batch.
      currentDownloadBatchRef.current = [];
      setCurrentDownloadBatch([]);
      setIsDownloading(false);
      return;
    }

    currentDownloadBatchRef.current = batch;
    setCurrentDownloadBatch(batch);
  };

  // Auto-download effect (routes through the Service Worker so blobs can be
  // persisted into the staging folder).
  useEffect(() => {
    if (isAutomaticDownload && isAutomaticUpload) return; // scheduler owns the loop
    if (!isAutomaticDownload || !downloadQueue.length || isDownloading) return;

    setIsDownloading(true);
    downloadNextBatch();
  }, [isAutomaticDownload, isAutomaticUpload, downloadQueue, isDownloading, downloadRetryCount]);

  // ---- Uploading ----

  /** Sends the next batch of pending files (within MAX_BATCH_SIZE) to the Service Worker. */
  const uploadNextBatch = ({ maxCount = Infinity } = {}) => {
    // Guard: never send a new batch while one is already in flight.
    if (currentBatchRef.current.length > 0) {
      return;
    }

    // Requirement 5: evaluate LIVE size at batch-build time; skip 0-byte
    // files (still being written) but keep them in pendingFiles for later
    // turns. We filter only a local candidate array here; we never mutate
    // pendingFilesRef.current or call setPendingFiles.
    const eligible = pendingFilesRef.current.filter(
      (f) => (f.file?.size ?? f.size) > 0
    );
    const batch = selectBatchWithinSizeLimit(
      eligible,
      MAX_BATCH_SIZE,
      "size",
      maxCount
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
    if (isAutomaticDownload && isAutomaticUpload) return; // scheduler owns the loop
    if (!isAutomaticUpload || !pendingFiles.length || isUploading) return;

    setIsUploading(true);
    uploadNextBatch();
  }, [isAutomaticDownload, isAutomaticUpload, pendingFiles, isUploading, retryCount]);

  // ---- Round-robin coordination (only active when BOTH modes enabled) ----

  const hasDownloadWork = () => downloadQueueRef.current.length > 0;

  const hasUploadWork = () =>
    pendingFilesRef.current.some((f) => (f.file?.size ?? f.size) > 0);

  const runNextTurn = (isEmptyTurnRetry = false) => {
    const bothEnabled =
      isAutomaticDownloadRef.current && isAutomaticUploadRef.current;
    if (!bothEnabled) return; // only drives the loop in both-enabled mode

    if (inFlightRef.current !== null) return; // mutual exclusion (Req 4)

    const downloadWork = hasDownloadWork();
    const uploadWork = hasUploadWork();

    if (!downloadWork && !uploadWork) {
      // Both idle: stop cleanly. New work re-enters via the driving effect
      // (it re-fires when pendingFiles / downloadQueue change). Clear the
      // lock defensively so a later resume can never find it stuck non-null.
      inFlightRef.current = null;
      setIsDownloading(false);
      setIsUploading(false);
      return;
    }

    // Pick whose turn it is; flip if that side has no work (Req 6.1/6.2).
    let side = nextTurnRef.current;
    if (side === "download" && !downloadWork) side = "upload";
    else if (side === "upload" && !uploadWork) side = "download";

    if (side === "download") {
      inFlightRef.current = "download"; // acquire lock (Req 4.5)
      setIsDownloading(true);
      downloadNextBatch({ maxCount: ROUND_ROBIN_BATCH_COUNT });
      // Empty-turn-at-dispatch safeguard: if no batch was armed (race: work
      // drained, or dispatch could not proceed), release the lock, flip, and
      // retry the other side once. The `isEmptyTurnRetry` flag bounds this to
      // a single flip so it can never ping-pong (Req 6.4, edge cases 3/8).
      if (currentDownloadBatchRef.current.length === 0) {
        inFlightRef.current = null;
        nextTurnRef.current = "upload";
        if (!isEmptyTurnRetry) runNextTurn(true);
      }
    } else {
      inFlightRef.current = "upload"; // acquire lock
      setIsUploading(true);
      uploadNextBatch({ maxCount: ROUND_ROBIN_BATCH_COUNT });
      if (currentBatchRef.current.length === 0) {
        inFlightRef.current = null;
        nextTurnRef.current = "download";
        if (!isEmptyTurnRetry) runNextTurn(true);
      }
    }
  };

  const advanceRoundRobin = (completedSide) => {
    inFlightRef.current = null; // release lock (Req 4.5)
    nextTurnRef.current = completedSide === "download" ? "upload" : "download";
    runNextTurnRef.current?.();
  };

  // Keep runNextTurnRef pointing at the latest scheduler so the []-deps
  // completion handlers reach the current closure without a render-time ref
  // write. Runs after every render (no dependency array).
  useEffect(() => {
    runNextTurnRef.current = runNextTurn;
  });

  // Coordinated driving effect: seeds/resumes the loop when both modes are
  // enabled and re-fires as either queue changes. Guards inside runNextTurn
  // prevent overlap and busy-looping.
  useEffect(() => {
    if (!(isAutomaticDownload && isAutomaticUpload)) return;
    runNextTurn();
  }, [isAutomaticDownload, isAutomaticUpload, pendingFiles, downloadQueue]);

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
      setFailedUploads(new Map());
      setSelectedFailedUploads(new Set());
    });
  };

  const handleClearDownloadQueue = () => {
    confirmThen("Clear all pending downloads?", () => {
      setDownloadQueue([]);
      setDownloadRetryCount(new Map());
      setFailedDownloads(new Map());
      setSelectedFailedDownloads(new Set());
    });
  };

  // ---- Failed-item selection + re-queue handlers ----

  /** Toggles a single failed-upload path in the multi-select set. */
  const toggleFailedUploadSelection = (path) => {
    setSelectedFailedUploads((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  /** Selects or clears all failed uploads at once. */
  const toggleSelectAllFailedUploads = () => {
    setSelectedFailedUploads((prev) =>
      prev.size === failedUploads.size ? new Set() : new Set(failedUploads.keys())
    );
  };

  /**
   * Moves the given failed uploads back into the pending-files queue and
   * resets their retry count so they get a fresh set of attempts.
   */
  const requeueFailedUploads = (paths) => {
    if (paths.length === 0) return;

    const filesToRequeue = paths
      .map((path) => failedUploads.get(path))
      .filter(Boolean);
    if (filesToRequeue.length === 0) return;

    setPendingFiles((prev) => mergeByKey(prev, filesToRequeue, "path"));

    setRetryCount((prev) => {
      const next = new Map(prev);
      for (const path of paths) next.delete(path);
      retryCountRef.current = next;
      return next;
    });

    setFailedUploads((prev) => {
      const next = new Map(prev);
      for (const path of paths) next.delete(path);
      return next;
    });

    setSelectedFailedUploads((prev) => {
      const next = new Set(prev);
      for (const path of paths) next.delete(path);
      return next;
    });
  };

  /** Toggles a single failed-download name in the multi-select set. */
  const toggleFailedDownloadSelection = (name) => {
    setSelectedFailedDownloads((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  /** Selects or clears all failed downloads at once. */
  const toggleSelectAllFailedDownloads = () => {
    setSelectedFailedDownloads((prev) =>
      prev.size === failedDownloads.size
        ? new Set()
        : new Set(failedDownloads.keys())
    );
  };

  /**
   * Moves the given failed downloads back into the download queue and resets
   * their retry count so they get a fresh set of attempts.
   */
  const requeueFailedDownloads = (names) => {
    if (names.length === 0) return;

    const filesToRequeue = names
      .map((name) => failedDownloads.get(name))
      .filter(Boolean);
    if (filesToRequeue.length === 0) return;

    setDownloadQueue((prev) => mergeByKey(prev, filesToRequeue, "name"));

    setDownloadRetryCount((prev) => {
      const next = new Map(prev);
      for (const name of names) next.delete(name);
      downloadRetryCountRef.current = next;
      return next;
    });

    setFailedDownloads((prev) => {
      const next = new Map(prev);
      for (const name of names) next.delete(name);
      return next;
    });

    setSelectedFailedDownloads((prev) => {
      const next = new Set(prev);
      for (const name of names) next.delete(name);
      return next;
    });
  };

  const nextBatch = computeNextBatch(pendingFiles, currentBatch, MAX_BATCH_SIZE);

  const statusLabel = isMonitoring
    ? "Monitoring"
    : needsReconfirmation
    ? "Needs Reconfirmation"
    : "Stopped";
  const statusKey = isMonitoring
    ? "active"
    : needsReconfirmation
    ? "warning"
    : "idle";

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-header__title">
          <span className="app-logo" aria-hidden="true">◈</span>
          <div>
            <h1>Directory Monitor POC</h1>
            <p className="app-header__subtitle">Real-time file sync</p>
          </div>
        </div>
        <div className="app-header__right">
          {folderName && (
            <div className="status-pill" data-status={statusKey}>
              <span className="status-pill__dot" aria-hidden="true" />
              <span className="status-pill__text">
                {statusLabel}
                <span className="status-pill__folder">· {folderName}</span>
              </span>
            </div>
          )}
          <button
            className="theme-toggle"
            onClick={toggleTheme}
            aria-pressed={isDark}
            aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
            title={isDark ? "Switch to light mode" : "Switch to dark mode"}
          >
            <span className="theme-toggle__icon" aria-hidden="true">
              {isDark ? "☀" : "☾"}
            </span>
            <span className="theme-toggle__label">{isDark ? "Light" : "Dark"}</span>
          </button>
        </div>
      </header>

      <section className="toolbar" aria-label="Actions">
        <div className="toolbar__group">
          {isMonitoring ? (
            <button className="btn btn--danger" onClick={handleStopMonitoring}>
              Stop Monitoring
            </button>
          ) : needsReconfirmation ? (
            <button className="btn btn--primary" onClick={handleResumeMonitoring}>
              Resume Monitoring
            </button>
          ) : (
            <button className="btn btn--primary" onClick={handleSelectFolder}>
              Select Folder
            </button>
          )}
        </div>

        <div className="toolbar__divider" aria-hidden="true" />

        <div className="toolbar__group">
          <button
            className="btn btn--primary"
            onClick={handleBulkUpload}
            disabled={!isMonitoring || pendingFiles.length === 0 || isUploading || isAutomaticUpload}
          >
            {isUploading ? "Uploading…" : `Batch Upload (${pendingFiles.length})`}
          </button>
          <button
            className={`btn ${isAutomaticUpload ? "btn--toggle-on" : "btn--ghost"}`}
            onClick={() => setIsAutomaticUpload(!isAutomaticUpload)}
            disabled={!isMonitoring}
            aria-pressed={isAutomaticUpload}
          >
            {isAutomaticUpload ? "Auto Upload: On" : "Auto Upload: Off"}
          </button>
          <button
            className={`btn ${isAutomaticDownload ? "btn--toggle-on" : "btn--ghost"}`}
            onClick={() => setIsAutomaticDownload(!isAutomaticDownload)}
            disabled={!isMonitoring}
            aria-pressed={isAutomaticDownload}
          >
            {isAutomaticDownload ? "Auto Download: On" : "Auto Download: Off"}
          </button>
        </div>
      </section>

      <div className="queues-row">
        <section className="panel panel--download">
          <header className="panel__header">
            <h2 className="panel__title">Download Queue</h2>
            <div className="panel__header-actions">
              <span className="badge">{downloadQueue.length}</span>
              <button
                className="btn btn--sm btn--ghost-danger"
                onClick={handleClearDownloadQueue}
                disabled={downloadQueue.length === 0}
              >
                Clear
              </button>
            </div>
          </header>

          <div className="panel__body">
            {downloadQueue.length === 0 ? (
              <div className="empty-state">No files waiting for download.</div>
            ) : (
              <ul className="file-list">
                {downloadQueue.map((file, index) => (
                  <li className="file-row" key={file.name || index}>
                    <span className="file-row__name" title={file.name}>
                      {file.name}
                    </span>
                    <span className="file-row__meta">
                      {(file.fileSize / 1024).toFixed(2)} KB
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <section className="panel panel--upload">
          <header className="panel__header">
            <h2 className="panel__title">Upload Queue</h2>
            <div className="panel__header-actions">
              <span className="badge">{pendingFiles.length}</span>
              <button
                className="btn btn--sm btn--ghost-danger"
                onClick={handleClearUploadQueue}
                disabled={pendingFiles.length === 0}
              >
                Clear
              </button>
            </div>
          </header>

          <div className="panel__body">
            <div className="subsection">
              <h3 className="subsection__title">
                Current Batch
                {currentBatch.length > 0 && (
                  <span className="badge badge--soft">{currentBatch.length}</span>
                )}
              </h3>
              {currentBatch.length === 0 ? (
                <div className="empty-state">No files are currently uploading.</div>
              ) : (
                <ul className="file-list">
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
                      <li className="file-row file-row--progress" key={file.path}>
                        <span className="file-row__name" title={file.path}>
                          {file.path}
                        </span>
                        <div className="file-row__progress">
                          <progress
                            className="progress-bar"
                            value={percent}
                            max={100}
                            aria-label={`${percent}% uploaded`}
                          >
                            {percent}%
                          </progress>
                          <span className="file-row__percent">{percent}%</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="subsection">
              <h3 className="subsection__title">
                Next in Queue
                {nextBatch.length > 0 && (
                  <span className="badge badge--soft">{nextBatch.length}</span>
                )}
              </h3>
              {nextBatch.length === 0 ? (
                <div className="empty-state">No files are queued for the next batch.</div>
              ) : (
                <ul className="file-list">
                  {nextBatch.map((file) => (
                    <li className="file-row" key={file.path}>
                      <span className="file-row__name" title={file.path}>
                        {file.path}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

          </div>
        </section>
      </div>

      <div className="queues-row">
        <section className="panel panel--failed">
          <header className="panel__header">
            <h2 className="panel__title panel__title--danger">Failed Downloads</h2>
            <div className="panel__header-actions">
              <span className="badge badge--danger">{failedDownloads.size}</span>
              <label className="failed-select-all">
                <input
                  type="checkbox"
                  checked={
                    selectedFailedDownloads.size === failedDownloads.size &&
                    failedDownloads.size > 0
                  }
                  onChange={toggleSelectAllFailedDownloads}
                  disabled={failedDownloads.size === 0}
                />
                Select all
              </label>
              <button
                className="btn btn--sm btn--primary"
                onClick={() =>
                  requeueFailedDownloads(Array.from(selectedFailedDownloads))
                }
                disabled={selectedFailedDownloads.size === 0}
              >
                Add to Next Queue ({selectedFailedDownloads.size})
              </button>
            </div>
          </header>

          <div className="panel__body">
            {failedDownloads.size === 0 ? (
              <div className="empty-state">No failed downloads.</div>
            ) : (
              <ul className="file-list">
                {Array.from(failedDownloads.values()).map((file) => (
                  <li className="file-row file-row--failed" key={file.name}>
                    <label className="file-row__check">
                      <input
                        type="checkbox"
                        checked={selectedFailedDownloads.has(file.name)}
                        onChange={() => toggleFailedDownloadSelection(file.name)}
                      />
                    </label>
                    <span className="file-row__name" title={file.name}>
                      {file.name}
                    </span>
                    <button
                      className="btn btn--xs btn--ghost"
                      onClick={() => requeueFailedDownloads([file.name])}
                    >
                      Add to Next Queue
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <section className="panel panel--failed">
          <header className="panel__header">
            <h2 className="panel__title panel__title--danger">Failed Uploads</h2>
            <div className="panel__header-actions">
              <span className="badge badge--danger">{failedUploads.size}</span>
              <label className="failed-select-all">
                <input
                  type="checkbox"
                  checked={
                    selectedFailedUploads.size === failedUploads.size &&
                    failedUploads.size > 0
                  }
                  onChange={toggleSelectAllFailedUploads}
                  disabled={failedUploads.size === 0}
                />
                Select all
              </label>
              <button
                className="btn btn--sm btn--primary"
                onClick={() =>
                  requeueFailedUploads(Array.from(selectedFailedUploads))
                }
                disabled={selectedFailedUploads.size === 0}
              >
                Add to Next Queue ({selectedFailedUploads.size})
              </button>
            </div>
          </header>

          <div className="panel__body">
            {failedUploads.size === 0 ? (
              <div className="empty-state">No failed uploads.</div>
            ) : (
              <ul className="file-list">
                {Array.from(failedUploads.values()).map((file) => (
                  <li className="file-row file-row--failed" key={file.path}>
                    <label className="file-row__check">
                      <input
                        type="checkbox"
                        checked={selectedFailedUploads.has(file.path)}
                        onChange={() => toggleFailedUploadSelection(file.path)}
                      />
                    </label>
                    <span className="file-row__name" title={file.path}>
                      {file.path}
                    </span>
                    <button
                      className="btn btn--xs btn--ghost"
                      onClick={() => requeueFailedUploads([file.path])}
                    >
                      Add to Next Queue
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export default App;
