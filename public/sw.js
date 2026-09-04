// Service Worker for handling uploads/downloads in background
// Import configuration and API utilities
// Note: Use importScripts for external dependencies in Service Worker

const CACHE_NAME = "directory-monitor-v1";

const API_CONFIG = {
  UPLOAD_ENDPOINT: "http://localhost:3000/api/upload_to_destination",
  DOWNLOAD_ENDPOINT: "http://localhost:3000/api/download_to_staging",
  REQUEST_TIMEOUT: 30000,
  MAX_RETRIES: 3,
};

/**
 * Upload a single file to the server.
 *
 * NOTE: XMLHttpRequest is not available in the Service Worker global
 * scope (it is a Web Worker API, explicitly excluded from Service
 * Workers), so fetch() is used here. fetch() does not expose byte-level
 * upload progress, so only a start (0%) and completion (100%) tick can
 * be reported via onProgress - there is no intermediate progress signal.
 */
async function uploadFile(file, filePath, onProgress) {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("filePath", filePath);
  formData.append("fileName", file.name);
  formData.append("fileSize", file.size);
  formData.append("lastModified", file.lastModified);

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    API_CONFIG.REQUEST_TIMEOUT
  );

  try {
    const response = await fetch(API_CONFIG.UPLOAD_ENDPOINT, {
      method: "POST",
      body: formData,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(
        errorData.message || `Upload failed with status ${response.status}`
      );
    }

    const result = await response.json();

    if (onProgress) onProgress(file.size, file.size);

    return {
      success: true,
      message: "File uploaded successfully",
      fileId: result.fileId,
    };
  } catch (error) {
    clearTimeout(timeoutId);

    if (error.name === "AbortError") {
      throw new Error("Upload timeout - request took too long");
    }

    throw error;
  }
}

/**
 * Download a file from the server
 */
async function downloadFile(fileMetadata) {
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    API_CONFIG.REQUEST_TIMEOUT
  );

  try {
    const response = await fetch(fileMetadata.downloadLink, {
      method: "GET",
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new Error(
        `Download failed with status ${response.status}`
      );
    }

    const blob = await response.blob();
    return blob;
  } catch (error) {
    clearTimeout(timeoutId);

    if (error.name === "AbortError") {
      throw new Error("Download timeout - request took too long");
    }

    throw error;
  }
}

self.addEventListener("install", (event) => {
  console.log("[SW] Installing Service Worker");
  self.skipWaiting(); // Tell old SW to step aside
});

self.addEventListener("activate", (event) => {
  console.log("[SW] Activating Service Worker");
  event.waitUntil(
    Promise.all([
      // Clean up old caches
      caches.keys().then((cacheNames) => {
        return Promise.all(
          cacheNames.map((cacheName) => {
            if (cacheName !== CACHE_NAME) {
              console.log("[SW] Deleting old cache:", cacheName);
              return caches.delete(cacheName);
            }
          })
        );
      }),
      // Claim all clients immediately
      self.clients.claim().then(() => {
        console.log("[SW] Claimed all clients - now active!");
      }),
    ])
  );
});

self.addEventListener("message", (event) => {
  const { type, payload } = event.data;

  // Wrap the async work in event.waitUntil so the browser keeps this
  // Service Worker alive until the upload/download actually finishes.
  // Without this, the SW can be terminated while a fetch is still in
  // flight, leaving the request stuck in "pending" forever and the batch
  // never completing (no *_BATCH_COMPLETE message is ever sent).
  if (type === "UPLOAD_FILES") {
    event.waitUntil(handleUpload(event, payload));
  } else if (type === "DOWNLOAD_FILES") {
    event.waitUntil(handleDownload(event, payload));
  } else if (type === "SYNC_STATE") {
    event.waitUntil(handleStateSync(event, payload));
  }
});

/**
 * Handle file uploads in the background
 */
async function handleUpload(event, payload) {
  const { filesToUpload, retryCount } = payload;
  const MAX_RETRIES = API_CONFIG.MAX_RETRIES;

  console.log(`[SW] Starting upload for ${filesToUpload.length} files`);

  let successCount = 0;
  let successfulFilePaths = [];
  let failedFiles = [];
  let permanentlyFailedFiles = [];
  const newRetryCount = new Map(
    Object.entries(retryCount || {})
  );

  for (const file of filesToUpload) {
    const fileRetries = newRetryCount.get(file.path) || 0;

    if (fileRetries >= MAX_RETRIES) {
      permanentlyFailedFiles.push(file);
      newRetryCount.delete(file.path);
      continue;
    }

    try {
      console.log(
        `[SW] Uploading file: ${file.path} (attempt ${fileRetries + 1}/${MAX_RETRIES})`
      );

      const totalBytes = file.file.size;

      // Report the start of this file's upload at 0 bytes transferred.
      await notifyClients({
        type: "UPLOAD_PROGRESS",
        filePath: file.path,
        bytesTransferred: 0,
        totalBytes,
      });

      // Use actual API call to upload file, relaying start/completion progress.
      await uploadFile(file.file, file.path, (bytesTransferred, reportedTotal) => {
        notifyClients({
          type: "UPLOAD_PROGRESS",
          filePath: file.path,
          bytesTransferred,
          totalBytes: reportedTotal || totalBytes,
        });
      });

      successCount++;
      successfulFilePaths.push(file.path);
      newRetryCount.delete(file.path);

      // Notify client of successful upload
      await notifyClients({
        type: "UPLOAD_SUCCESS",
        filePath: file.path,
      });

      console.log(`[SW] Successfully uploaded: ${file.path}`);
    } catch (error) {
      console.error(
        `[SW] Failed to upload ${file.path} (attempt ${fileRetries + 1}):`,
        error.message
      );
      failedFiles.push(file);
      newRetryCount.set(file.path, fileRetries + 1);

      await notifyClients({
        type: "UPLOAD_FAILED",
        filePath: file.path,
        error: error.message,
      });
    }
  }

  console.log(`[SW] Upload batch complete: ${successCount} success, ${failedFiles.length} failed, ${permanentlyFailedFiles.length} permanent failures`);
  
  await notifyClients({
    type: "UPLOAD_BATCH_COMPLETE",
    successCount,
    successfulFilePaths,
    failedFiles,
    permanentlyFailedFiles,
    retryCount: Object.fromEntries(newRetryCount),
  });
}

/**
 * Handle file downloads in the background
 */
async function handleDownload(event, payload) {
  const { downloadQueue, downloadRetryCount } = payload;
  const MAX_RETRIES = API_CONFIG.MAX_RETRIES;

  let successCount = 0;
  let failedFiles = [];
  let permanentlyFailedFiles = [];
  const newDownloadRetryCount = new Map(
    Object.entries(downloadRetryCount || {})
  );
  const downloadedFiles = [];

  for (const fileMetadata of downloadQueue) {
    const fileRetries =
      newDownloadRetryCount.get(fileMetadata.name) || 0;

    if (fileRetries >= MAX_RETRIES) {
      permanentlyFailedFiles.push(fileMetadata);
      newDownloadRetryCount.delete(fileMetadata.name);
      continue;
    }

    try {
      console.log(
        `[SW] Downloading file: ${fileMetadata.name} (attempt ${fileRetries + 1}/${MAX_RETRIES})`
      );

      // Use actual API call to download file
      const blob = await downloadFile(fileMetadata);

      const fileObj = {
        name: fileMetadata.name,
        path: fileMetadata.name,
        size: fileMetadata.fileSize,
        lastModified: Date.now(),
        blob, // Store blob for later use
      };

      downloadedFiles.push(fileObj);
      successCount++;
      newDownloadRetryCount.delete(fileMetadata.name);

      await notifyClients({
        type: "DOWNLOAD_SUCCESS",
        fileName: fileMetadata.name,
      });

      console.log(`[SW] Successfully downloaded: ${fileMetadata.name}`);
    } catch (error) {
      console.error(
        `[SW] Failed to download ${fileMetadata.name} (attempt ${fileRetries + 1}):`,
        error.message
      );
      failedFiles.push(fileMetadata);
      newDownloadRetryCount.set(
        fileMetadata.name,
        fileRetries + 1
      );

      await notifyClients({
        type: "DOWNLOAD_FAILED",
        fileName: fileMetadata.name,
        error: error.message,
      });
    }
  }

  await notifyClients({
    type: "DOWNLOAD_BATCH_COMPLETE",
    successCount,
    failedFiles,
    permanentlyFailedFiles,
    downloadedFiles,
    downloadRetryCount: Object.fromEntries(
      newDownloadRetryCount
    ),
  });
}

/**
 * Handle state synchronization
 */
async function handleStateSync(event, payload) {
  console.log("[SW] State sync requested", payload);
  await notifyClients({
    type: "STATE_SYNCED",
    state: payload,
  });
}

/**
 * Notify all clients of updates
 */
function notifyClients(message) {
  console.log("[SW] Notifying clients with message:", message.type);
  return self.clients.matchAll().then((clients) => {
    console.log(`[SW] Found ${clients.length} client(s)`);
    clients.forEach((client) => {
      console.log(`[SW] Sending message to client:`, message.type);
      client.postMessage(message);
    });
  }).catch((error) => {
    console.error("[SW] Error notifying clients:", error);
  });
}
