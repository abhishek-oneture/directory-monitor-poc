import { useState } from "react";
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

  const [stopMonitoringFn, setStopMonitoringFn] =
    useState(null);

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
  };

  const handleBulkUpload = async () => {
    if (pendingFiles.length === 0) {
      return;
    }

    setIsUploading(true);

    try {
      await new Promise((resolve) =>
        setTimeout(resolve, 1000)
      );

      alert(
        `${pendingFiles.length} file(s) uploaded successfully.`
      );

      setPendingFiles([]);
    } catch (error) {
      console.error(error);
      alert(error.message);
    } finally {
      setIsUploading(false);
    }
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
          pendingFiles.length === 0 || isUploading
        }
      >
        {isUploading
          ? "Uploading..."
          : `Batch Upload (${pendingFiles.length})`}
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