import { useState, useEffect } from "react";
import { pickDirectory } from "./fileSystem";
import { startMonitoring } from "./monitor";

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

  const [wsConnection, setWsConnection] =
    useState(null);

  const [downloadRetryCount, setDownloadRetryCount] =
    useState(new Map());

  const handleSelectFolder = async () => {
    try {
      const directoryHandle =
        await pickDirectory();

      setFolderName(directoryHandle.name);

      const stopFn =
        await startMonitoring(
          directoryHandle,
          ({ added }) => {
            setPendingFiles((previousFiles) => {
              const filesByPath = new Map(
                previousFiles.map((file) => [
                  file.path,
                  file,
                ])
              );

              for (const file of added) {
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

  // WebSocket connection effect for downloads
  useEffect(() => {
    if (!isAutomaticDownload || !folderName) {
      // Close WebSocket if download is disabled
      if (wsConnection) {
        wsConnection.close();
        setWsConnection(null);
      }
      return;
    }

    // Connect to WebSocket
    const ws = new WebSocket("ws://localhost:8080"); // Update with your WebSocket URL

    ws.onopen = () => {
      console.log("WebSocket connected");
    };

    ws.onmessage = (event) => {
      try {
        const metadata = JSON.parse(event.data);
        // Assume metadata is an array of objects with: name, downloadLink, fileSize
        const metadataArray = Array.isArray(metadata)
          ? metadata
          : [metadata];

        setDownloadQueue((prev) => [...prev, ...metadataArray]);
      } catch (error) {
        console.error("Failed to parse WebSocket message:", error);
      }
    };

    ws.onerror = (error) => {
      console.error("WebSocket error:", error);
    };

    ws.onclose = () => {
      console.log("WebSocket disconnected");
    };

    setWsConnection(ws);

    return () => {
      ws.close();
    };
  }, [isAutomaticDownload, folderName]);

  // Auto-download effect
  useEffect(() => {
    const downloadFiles = async () => {
      if (downloadQueue.length === 0 || !stopMonitoringFn) {
        return;
      }

      setIsDownloading(true);

      let successCount = 0;
      let failedFiles = [];
      let permanentlyFailedFiles = [];
      const MAX_RETRIES = 5;
      const newDownloadRetryCount = new Map(
        downloadRetryCount
      );
      const downloadedFileObjects = [];

      // Download files sequentially
      for (const fileMetadata of downloadQueue) {
        const fileRetries =
          newDownloadRetryCount.get(fileMetadata.name) || 0;

        // Skip if max retries exceeded
        if (fileRetries >= MAX_RETRIES) {
          permanentlyFailedFiles.push(fileMetadata);
          newDownloadRetryCount.delete(fileMetadata.name);
          // Remove from queue
          setDownloadQueue((prev) =>
            prev.filter((f) => f.name !== fileMetadata.name)
          );
          continue;
        }

        try {
          // Simulate download - replace with actual download logic
          await new Promise((resolve) =>
            setTimeout(resolve, 1000)
          );

          // TODO: Replace with actual file download to folder
          // For now, create a mock file object
          const fileObj = {
            name: fileMetadata.name,
            path: fileMetadata.name,
            size: fileMetadata.fileSize,
            lastModified: Date.now(),
          };

          downloadedFileObjects.push(fileObj);
          successCount++;

          // Remove successfully downloaded file from queue
          setDownloadQueue((prev) =>
            prev.filter((f) => f.name !== fileMetadata.name)
          );

          // Clear retry count on success
          newDownloadRetryCount.delete(fileMetadata.name);

          // Add to pending files for upload
          setPendingFiles((prev) => [
            ...prev,
            fileObj,
          ]);
        } catch (error) {
          console.error(
            `Failed to download ${fileMetadata.name}:`,
            error
          );
          failedFiles.push(fileMetadata);

          // Increment retry count
          newDownloadRetryCount.set(
            fileMetadata.name,
            fileRetries + 1
          );
        }
      }

      setDownloadRetryCount(newDownloadRetryCount);

      if (successCount > 0) {
        console.warn(
          `${successCount} file(s) downloaded successfully.`
        );
      }

      if (failedFiles.length > 0) {
        console.warn(
          `${failedFiles.length} file(s) failed to download. Will retry next time.`
        );
      }

      if (permanentlyFailedFiles.length > 0) {
        console.warn(
          `${permanentlyFailedFiles.length} file(s) exceeded max retry limit (5) and were removed:\n${permanentlyFailedFiles.map((f) => f.name).join("\n")}`
        );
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
    stopMonitoringFn,
  ]);

  // Auto-upload effect
  useEffect(() => {
    const uploadFiles = async () => {
      if (pendingFiles.length === 0) {
        return;
      }

      setIsUploading(true);

      let successCount = 0;
      let failedFiles = [];
      let permanentlyFailedFiles = [];
      let filesToUpload = [];
      let totalSize = 0;
      const MAX_RETRIES = 5;
      const MAX_BATCH_SIZE = 520 * 1024 * 1024; // 520MB
      const newRetryCount = new Map(retryCount);

      // Select files for this batch (up to 520MB)
      for (const file of pendingFiles) {
        const fileSize = file.size || 0;
        if (totalSize + fileSize <= MAX_BATCH_SIZE) {
          filesToUpload.push(file);
          totalSize += fileSize;
        }
      }

      // Upload files sequentially
      for (const file of filesToUpload) {
        const fileRetries = newRetryCount.get(file.path) || 0;

        // Skip if max retries exceeded
        if (fileRetries >= MAX_RETRIES) {
          permanentlyFailedFiles.push(file);
          newRetryCount.delete(file.path);
          // Remove from pending
          setPendingFiles((prev) =>
            prev.filter((f) => f.path !== file.path)
          );
          continue;
        }

        try {
          await new Promise((resolve) =>
            setTimeout(resolve, 1000)
          );

          // Simulate upload - replace with actual API call
          successCount++;

          // Remove successfully uploaded file
          setPendingFiles((prev) =>
            prev.filter((f) => f.path !== file.path)
          );

          // Clear retry count on success
          newRetryCount.delete(file.path);
        } catch (error) {
          console.error(`Failed to upload ${file.path}:`, error);
          failedFiles.push(file);

          // Increment retry count
          newRetryCount.set(file.path, fileRetries + 1);
        }
      }

      setRetryCount(newRetryCount);

      if (successCount > 0) {
        console.log(`${successCount} file(s) uploaded successfully.`);
      }

      if (failedFiles.length > 0) {
        console.warn(
          `${failedFiles.length} file(s) failed to upload. Will retry next time.`
        );
      }

      if (permanentlyFailedFiles.length > 0) {
        console.warn(
          `${permanentlyFailedFiles.length} file(s) exceeded max retry limit (5) and were removed:\n${permanentlyFailedFiles.map((f) => f.path).join("\n")}`
        );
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

    let successCount = 0;
    let failedFiles = [];
    let permanentlyFailedFiles = [];
    let filesToUpload = [];
    let totalSize = 0;
    const MAX_RETRIES = 5;
    const MAX_BATCH_SIZE = 520 * 1024 * 1024; // 520MB
    const newRetryCount = new Map(retryCount);

    // Select files for this batch (up to 520MB)
    for (const file of pendingFiles) {
      const fileSize = file.size || 0;
      if (totalSize + fileSize <= MAX_BATCH_SIZE) {
        filesToUpload.push(file);
        totalSize += fileSize;
      }
    }

    // Upload files sequentially
    for (const file of filesToUpload) {
      const fileRetries = newRetryCount.get(file.path) || 0;

      // Skip if max retries exceeded
      if (fileRetries >= MAX_RETRIES) {
        permanentlyFailedFiles.push(file);
        newRetryCount.delete(file.path);
        // Remove from pending
        setPendingFiles((prev) =>
          prev.filter((f) => f.path !== file.path)
        );
        continue;
      }

      try {
        await new Promise((resolve) =>
          setTimeout(resolve, 1000)
        );

        // Simulate upload - replace with actual API call
        successCount++;

        // Remove successfully uploaded file
        setPendingFiles((prev) =>
          prev.filter((f) => f.path !== file.path)
        );

        // Clear retry count on success
        newRetryCount.delete(file.path);
      } catch (error) {
        console.error(`Failed to upload ${file.path}:`, error);
        failedFiles.push(file);

        // Increment retry count
        newRetryCount.set(file.path, fileRetries + 1);
      }
    }

    setRetryCount(newRetryCount);

    if (successCount > 0) {
      console.log(`${successCount} file(s) uploaded successfully.`);
    }

    if (failedFiles.length > 0) {
      console.warn(
        `${failedFiles.length} file(s) failed to upload. Will retry next time.`
      );
    }

    if (permanentlyFailedFiles.length > 0) {
      console.error(
        `${permanentlyFailedFiles.length} file(s) exceeded max retry limit (5) and were removed:\n${permanentlyFailedFiles.map((f) => f.path).join("\n")}`
      );
    }

    setIsUploading(false);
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
              {downloadQueue.map((file) => (
                <li key={file.name}>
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