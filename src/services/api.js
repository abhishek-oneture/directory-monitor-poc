// Configuration for API endpoints and helper functions

export const API_CONFIG = {
  // Upload endpoint - receives FormData with file
  UPLOAD_ENDPOINT: "http://localhost:3000/api/upload_to_destination",
  
  // Download endpoint - receives download request
  DOWNLOAD_ENDPOINT: "http://localhost:3000/api/download_to_staging",
  
  // Health check endpoint
  HEALTH_CHECK_ENDPOINT: "http://localhost:3000/api/health",
  
  // Timeout for API requests (ms)
  REQUEST_TIMEOUT: 30000,
  
  // Retry configuration
  MAX_RETRIES: 5,
  RETRY_DELAY: 1000, // ms
};

/**
 * Upload a single file to the server
 * @param {File} file - The file object to upload
 * @param {string} filePath - The file path for tracking
 * @returns {Promise<{success: boolean, message: string, fileId?: string}>}
 */
export async function uploadFile(file, filePath) {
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
 * @param {Object} fileMetadata - Metadata with downloadLink, name, fileSize
 * @returns {Promise<Blob>}
 */
export async function downloadFile(fileMetadata) {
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

/**
 * Check if API server is healthy
 * @returns {Promise<boolean>}
 */
export async function checkApiHealth() {
  try {
    const response = await fetch(API_CONFIG.HEALTH_CHECK_ENDPOINT, {
      method: "GET",
      timeout: 5000,
    });

    return response.ok;
  } catch (error) {
    console.error("Health check failed:", error);
    return false;
  }
}
