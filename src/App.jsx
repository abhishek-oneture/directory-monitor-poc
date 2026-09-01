import { useState, useEffect, useRef } from "react";
import { pickDirectory, writeBlobToDirectory } from "./filesystem";
import { startMonitoring } from "./monitor";
import { initDB, saveStateToIndexedDB, restoreStateFromIndexedDB } from "./db";
import { WebSocketManager } from "./websocket";
import { isBackgroundFetchSupported, startBackgroundFetch } from "./backgroundFetch";

function App() {
  const [folderName, setFolderName] =
    useState("");

  const [isMonitoring, setIsMonitoring] =
    useState(false);

  const [pendingFiles, setPendingFiles] =
    useState([]);

  const [isUploading, setIsUploading] =
    useState(false);

  const [isAutomaticUpload, setIsAutomaticUpload] =
    useState(false);

  const [stopMonitoringFn, setStopMonitoringFn] =
    useState(null);

  const [retryCount, setRetryCount] = useState(new Map());

  const [isAutomaticDownload, setIsAutomaticDownload] =
    useState(false);

  const [downloadQueue, setDownloadQueue] =
    useState([]);

  const [isDownloading, setIsDownloading] =
    useState(false);

  const [downloadRetryCount, setDownloadRetryCount] =
    useState(new Map());

  const [uploadedFilesPaths, setUploadedFilesPaths] =
    useState(new Set());

  const swRef = useRef(null);
  const wsManagerRef = useRef(null);
  const dbInitializedRef = useRef(false);
  const directoryHandleRef = useRef(null);

  // Initialize database and restore state on mount
  useEffect(() => {
    const initializeApp = async () => {
      try {
        // Initialize IndexedDB
        if (!dbInitializedRef.current) {
          await initDB();
          dbInitializedRef.current = true;
          console.log("Database initialized");
        }

        // Restore state from IndexedDB
        const savedState = await restoreStateFromIndexedDB();
        if (savedState) {
          console.log("Restoring state from IndexedDB:", savedState);
          setPendingFiles(savedState.pendingFiles || []);
          setDownloadQueue(savedState.downloadQueue || []);
          setRetryCount(savedState.retryCount || new Map());
          setDownloadRetryCount(
            savedState.downloadRetryCount || new Map()
          );
          setFolderName(savedState.folderName || "");
          setIsMonitoring(
            savedState.isMonitoring || false
          );
          setIsAutomaticUpload(
            savedState.isAutomaticUpload || false
          );
          setIsAutomaticDownload(
            savedState.isAutomaticDownload || false
          );
        }

        // Get Service Worker reference
        if ("serviceWorker" in navigator) {
          const registration =
            await navigator.serviceWorker.ready;
          swRef.current = registration;
          console.log("Service Worker ready");
        }
      } catch (error) {
        console.error("App initialization error:", error);
      }
    };

    initializeApp();

    return () => {
      // Cleanup
      if (wsManagerRef.current) {
        wsManagerRef.current.close();
      }
    };
  }, []);

  // Save state to IndexedDB whenever it changes
  useEffect(() => {
    if (dbInitializedRef.current) {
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
    }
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

  // Register Service Worker message listener with latest state
  useEffect(() => {
    const handleServiceWorkerMessage = (event) => {
      const message = event.data;

      if (message.type === "UPLOAD_SUCCESS") {
        console.log("SW: Upload success -", message.filePath);
        // Track this file as uploaded so monitoring won't re-add it
        setUploadedFilesPaths(prev => 
          new Set([...prev, message.filePath])
        );
        
        // Remove successfully uploaded file from pending queue
        setPendingFiles(prev => 
          prev.filter(f => f.path !== message.filePath)
        );
        console.log("Pending files after upload success:", pendingFiles.length - 1);
      } else if (message.type === "UPLOAD_BATCH_COMPLETE") {
        console.log("SW: Upload batch complete", message);
        setRetryCount(
          new Map(Object.entries(message.retryCount || {}))
        );
        
        // Remove only successfully uploaded files from pending queue
        const successfulPaths = new Set(message.successfulFilePaths || []);
        console.log("Successfully uploaded paths:", Array.from(successfulPaths));
        
        // Track these files as uploaded so monitoring won't re-add them
        setUploadedFilesPaths(prev => 
          new Set([...prev, ...successfulPaths])
        );
        
        setPendingFiles(prev => {
          const filtered = prev.filter(f => !successfulPaths.has(f.path));
          console.log("Pending files before:", prev.length, "After:", filtered.length);
          return filtered;
        });
      } else if (message.type === "DOWNLOAD_SUCCESS") {
        console.log("SW: Download success -", message.fileName);
      } else if (message.type === "DOWNLOAD_BATCH_COMPLETE") {
        console.log("SW: Download batch complete", message);
        setDownloadRetryCount(
          new Map(
            Object.entries(message.downloadRetryCount || {})
          )
        );
        
        // Write downloaded files to the selected directory
        if (message.downloadedFiles && directoryHandleRef.current) {
          message.downloadedFiles.forEach(async (file) => {
            try {
              await writeBlobToDirectory(
                directoryHandleRef.current,
                file.name,
                file.blob
              );
              console.log(`[App] Successfully saved downloaded file: ${file.name}`);
            } catch (error) {
              console.error(
                `[App] Error saving downloaded file ${file.name}:`,
                error
              );
            }
          });
        }
        
        // Remove successfully downloaded files from download queue
        const successfulFileNames = new Set(
          (message.downloadedFiles || []).map(f => f.name)
        );
        setDownloadQueue(prev => 
          prev.filter(file => !successfulFileNames.has(file.name))
        );
      } else if (
        message.type === "BACKGROUND_FETCH_COMPLETE"
      ) {
        console.log("Background fetch completed:", message.fetchId);
      } else if (message.type === "BACKGROUND_FETCH_FAILED") {
        console.error("Background fetch failed:", message.fetchId);
      }
    };

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener(
        "message",
        handleServiceWorkerMessage
      );

      return () => {
        navigator.serviceWorker.removeEventListener(
          "message",
          handleServiceWorkerMessage
        );
      };
    }
  }, []);

  const handleSelectFolder = async () => {
    try {
      const directoryHandle =
        await pickDirectory();

      // Store the directory handle for later use in downloads
      directoryHandleRef.current = directoryHandle;

      setFolderName(directoryHandle.name);
      setUploadedFilesPaths(new Set()); // Reset tracked uploads for new folder

      const stopFn =
        await startMonitoring(
          directoryHandle,
          ({ added }) => {
            // Filter out files that have already been uploaded
            const newFiles = added.filter(
              file => !uploadedFilesPaths.has(file.path)
            );

            if (newFiles.length === 0) {
              return; // Don't add any files if they're all already uploaded
            }

            setPendingFiles((previousFiles) => {
              const filesByPath = new Map(
                previousFiles.map((file) => [
                  file.path,
                  file,
                ])
              );

              for (const file of newFiles) {
                filesByPath.set(file.path, file);
              }

              return Array.from(filesByPath.values());
            });
          }
        );

      setStopMonitoringFn(() => stopFn);
      setIsMonitoring(true);
    } catch (error) {
      // console.error(error);
      console.error(error.message);
    }
  };

  const handleStopMonitoring = () => {
    if (stopMonitoringFn) {
      stopMonitoringFn();
    }

    setIsMonitoring(false);
    setIsAutomaticUpload(false);
    setIsAutomaticDownload(false);
  };

  // WebSocket connection effect for downloads (with reconnection logic)
  useEffect(() => {
    if (!isAutomaticDownload || !folderName) {
      // Close WebSocket if download is disabled
      if (wsManagerRef.current) {
        wsManagerRef.current.close();
        wsManagerRef.current = null;
      }
      return;
    }

    // Create WebSocket manager with reconnection
    const wsManager = new WebSocketManager("ws://localhost:3000", {
      maxAttempts: 5,
      baseDelay: 1000,
      maxDelay: 30000,
    });

    // Handle WebSocket messages
    wsManager.onMessage((event) => {
      if (event.type === "open") {
        console.log("WebSocket connected");
      } else if (event.type === "message") {
        try {
          const message = event.data;
          
          // Handle file_list message from server
          if (message.type === "file_list" && message.files) {
            console.log("[WS] Received file list:", message.files);
            setDownloadQueue((prev) => {
              // Filter out files that are already in the queue to avoid duplicates
              const existingNames = new Set(prev.map(f => f.name));
              const newFiles = message.files.filter(f => !existingNames.has(f.name));
              return [...prev, ...newFiles];
            });
          }
        } catch (error) {
          console.error("Failed to process WebSocket message:", error);
        }
      } else if (event.type === "error") {
        console.error("WebSocket error:", event.error);
      } else if (event.type === "maxReconnectAttemptsReached") {
        console.error("WebSocket: Max reconnection attempts reached");
        //disabled autodownload if max attempts reached
        setIsAutomaticDownload(false);
      }
    });

    wsManagerRef.current = wsManager;
    wsManager.connect();

    return () => {
      if (wsManagerRef.current) {
        wsManagerRef.current.close();
      }
    };
  }, [isAutomaticDownload, folderName]);

  // Auto-download effect (Phase 2 & 3: Service Worker + Background Fetch)
  useEffect(() => {
    const downloadFiles = async () => {
      if (downloadQueue.length === 0 || !swRef.current) {
        return;
      }

      setIsDownloading(true);

      // Check if Background Fetch is supported
      if (isBackgroundFetchSupported()) {
        try {
          console.log("Using Background Fetch API");
          
          // Prepare download requests for Background Fetch
          const requests = downloadQueue.map((file) => ({
            url: file.downloadLink,
            method: "GET",
            headers: {
              "Content-Disposition": `attachment; filename="${file.name}"`,
            },
          }));

          // Start background fetch
          await startBackgroundFetch(
            `download-${Date.now()}`,
            requests,
            {
              title: "Downloading Files",
              downloadTotal: downloadQueue.reduce(
                (sum, f) => sum + (f.fileSize || 0),
                0
              ),
            }
          );

          console.log("Background Fetch started");
          setDownloadQueue([]);
          setIsDownloading(false);
          return;
        } catch (error) {
          console.error(
            "Background Fetch failed, falling back to SW:",
            error
          );
        }
      }

      // Fallback: Use Service Worker for download
      console.log("Using Service Worker for downloads");
      
      if (swRef.current?.active) {
        swRef.current.active.postMessage({
          type: "DOWNLOAD_FILES",
          payload: {
            downloadQueue,
            downloadRetryCount: Object.fromEntries(
              downloadRetryCount
            ),
          },
        });
      }

      setIsDownloading(false);
    };

    if (
      isAutomaticDownload &&
      downloadQueue.length > 0 &&
      !isDownloading
    ) {
      downloadFiles();
    }
  }, [
    isAutomaticDownload,
    downloadQueue,
    isDownloading,
    downloadRetryCount,
  ]);

  // Auto-upload effect (Phase 2: Service Worker)
  useEffect(() => {
    const uploadFiles = async () => {
      if (pendingFiles.length === 0 || !swRef.current) {
        return;
      }

      setIsUploading(true);

      let filesToUpload = [];
      let totalSize = 0;
      const MAX_BATCH_SIZE = 520 * 1024 * 1024; // 520MB

      // Select files for this batch (up to 520MB)
      for (const file of pendingFiles) {
        const fileSize = file.size || 0;
        if (totalSize + fileSize <= MAX_BATCH_SIZE) {
          filesToUpload.push(file);
          totalSize += fileSize;
        }
      }

      // Send upload request to Service Worker
      if (swRef.current?.active) {
        swRef.current.active.postMessage({
          type: "UPLOAD_FILES",
          payload: {
            filesToUpload,
            retryCount: Object.fromEntries(retryCount),
          },
        });
      }

      setIsUploading(false);
    };

    if (isAutomaticUpload && pendingFiles.length > 0 && !isUploading) {
      uploadFiles();
    }
  }, [isAutomaticUpload, pendingFiles, isUploading, retryCount]);

  const handleBulkUpload = async () => {
    if (pendingFiles.length === 0) {
      return;
    }

    setIsUploading(true);

    let filesToUpload = [];
    let totalSize = 0;
    const MAX_BATCH_SIZE = 520 * 1024 * 1024; // 520MB

    // Select files for this batch (up to 520MB)
    for (const file of pendingFiles) {
      const fileSize = file.size || 0;
      if (totalSize + fileSize <= MAX_BATCH_SIZE) {
        filesToUpload.push(file);
        totalSize += fileSize;
      }
    }

    // Send upload request to Service Worker
    if (swRef.current?.active) {
      swRef.current.active.postMessage({
        type: "UPLOAD_FILES",
        payload: {
          filesToUpload,
          retryCount: Object.fromEntries(retryCount),
        },
      });
    } else {
      // Fallback: Show error if SW not ready
      alert("Service Worker not ready. Please try again.");
      setIsUploading(false);
      return;
    }

    setIsUploading(false);
  };

  const handleClearUploadQueue = async () => {
    if (pendingFiles.length === 0) {
      return;
    }

    if (
      !confirm(
        `Are you sure you want to clear ${pendingFiles.length} file(s) from the upload queue?`
      )
    ) {
      return;
    }

    // Track cleared files so they won't be re-added by monitoring
    setUploadedFilesPaths(prev =>
      new Set([...prev, ...pendingFiles.map(f => f.path)])
    );
    
    setPendingFiles([]);
    setRetryCount(new Map());
    console.log("Upload queue cleared");
  };

  const handleClearDownloadQueue = async () => {
    if (downloadQueue.length === 0) {
      return;
    }

    if (
      !confirm(
        `Are you sure you want to clear ${downloadQueue.length} file(s) from the download queue?`
      )
    ) {
      return;
    }

    setDownloadQueue([]);
    setDownloadRetryCount(new Map());
    console.log("Download queue cleared");
  };

  return (
    <div className="container">
      <h1>Folder Monitor POC</h1>

      {!isMonitoring ? (
        <button
          onClick={handleSelectFolder}
        >
          Select Folder
        </button>
      ) : (
        <button
          onClick={handleStopMonitoring}
        >
          Stop Monitoring
        </button>
      )}

      <button
        onClick={handleBulkUpload}
        disabled={
          !isMonitoring || pendingFiles.length === 0 || isUploading || isAutomaticUpload
        }
      >
        {isUploading
          ? "Uploading..."
          : `Batch Upload (${pendingFiles.length})`}
      </button>

      <button
        onClick={handleClearUploadQueue}
        disabled={pendingFiles.length === 0}
        className="clear-btn"
      >
        Clear Upload Queue
      </button>

      <button
        onClick={() => setIsAutomaticUpload(!isAutomaticUpload)}
        disabled={!isMonitoring}
      >
        {isAutomaticUpload
          ? "Disable Auto Upload"
          : "Enable Auto Upload"}
      </button>

      <button
        onClick={() => setIsAutomaticDownload(!isAutomaticDownload)}
        disabled={!isMonitoring}
      >
        {isAutomaticDownload
          ? "Disable Auto Download"
          : "Enable Auto Download"}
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
          <strong>Folder:</strong>{" "}
          {folderName}
          <br />
          <strong>Status:</strong>{" "}
          {isMonitoring
            ? "Monitoring"
            : "Stopped"}
        </div>
      )}

      <div className="changes">
        <h2>Download Queue</h2>

        {downloadQueue.length === 0 && (
          <p>No files waiting for download.</p>
        )}

        {downloadQueue.length > 0 && (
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
        <h2>Next Batch (newly added)</h2>

        {pendingFiles.length === 0 && (
          <p>No files waiting for upload.</p>
        )}

        {pendingFiles.length > 0 && (
          <div className="change-card">
            <ul>
              {pendingFiles.map((file) => (
                <li key={file.path}>{file.path}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

export default App;