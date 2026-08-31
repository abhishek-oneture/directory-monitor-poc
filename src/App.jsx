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
      console.error(error);
      alert(error.message);
    }
  };

  const handleStopMonitoring = () => {
    if (stopMonitoringFn) {
      stopMonitoringFn();
    }

    setIsMonitoring(false);
    setIsAutomaticUpload(false);
  };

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
      const MAX_RETRIES = 5;
      const newRetryCount = new Map(retryCount);

      // Upload files sequentially
      for (const file of pendingFiles) {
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
        alert(`${successCount} file(s) uploaded successfully.`);
      }

      if (failedFiles.length > 0) {
        alert(
          `${failedFiles.length} file(s) failed to upload. Will retry next time.`
        );
      }

      if (permanentlyFailedFiles.length > 0) {
        alert(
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
    const MAX_RETRIES = 5;
    const newRetryCount = new Map(retryCount);

    // Upload files sequentially
    for (const file of pendingFiles) {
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
      alert(`${successCount} file(s) uploaded successfully.`);
    }

    if (failedFiles.length > 0) {
      alert(
        `${failedFiles.length} file(s) failed to upload. Will retry next time.`
      );
    }

    if (permanentlyFailedFiles.length > 0) {
      alert(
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