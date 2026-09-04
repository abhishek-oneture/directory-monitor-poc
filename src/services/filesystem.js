export async function pickDirectory() {
  if (!window.showDirectoryPicker) {
    throw new Error(
      "File System Access API is not supported in this browser."
    );
  }

  return await window.showDirectoryPicker();
}

export async function getDirectorySnapshot(dirHandle) {
  const snapshot = new Map();

  await scanDirectory(dirHandle, "", snapshot);
  // console.log("Directory snapshot:", snapshot);
  return snapshot;
}

/**
 * Returns true for transient files that should never be treated as real
 * directory contents. The File System Access API writes via a temporary
 * ".crswap" swap file (created by createWritable() and renamed to the final
 * name on close()); if monitoring scans the folder mid-write, that swap file
 * would otherwise be picked up as a new file and queued for upload.
 */
function isTransientFile(name) {
  return name.endsWith(".crswap");
}

async function scanDirectory(dirHandle, currentPath, snapshot) {
  for await (const [name, handle] of dirHandle.entries()) {
    if (isTransientFile(name)) {
      continue;
    }

    const fullPath = currentPath
      ? `${currentPath}/${name}`
      : name;

    if (handle.kind === "file") {
      const file = await handle.getFile();

      snapshot.set(fullPath, {
        name,
        path: fullPath,
        file,
        size: file.size,
        lastModified: file.lastModified,
      });
    }

    if (handle.kind === "directory") {
      await scanDirectory(
        handle,
        fullPath,
        snapshot
      );
    }
  }
}

/**
 * Silently check whether read permission is still granted for a directory handle.
 * Safe to call on mount - does not require a user gesture.
 * @param {FileSystemDirectoryHandle} handle - The directory handle to check
 * @returns {Promise<"granted"|"prompt"|"denied">} The current permission state
 */
export async function verifyDirectoryPermission(handle) {
  return await handle.queryPermission({ mode: "read" });
}

/**
 * Request read permission for a directory handle.
 * Must only be invoked from a user gesture (e.g. a button click), never
 * from a mount effect, since browsers require an active gesture for this
 * call to succeed.
 * @param {FileSystemDirectoryHandle} handle - The directory handle to request permission for
 * @returns {Promise<"granted"|"prompt"|"denied">} The resulting permission state
 */
export async function requestDirectoryPermission(handle) {
  return await handle.requestPermission({ mode: "read" });
}

/**
 * Write a blob to the file system using File System Access API
 * @param {FileSystemDirectoryHandle} directoryHandle - The directory to write to
 * @param {string} fileName - Name of the file to write
 * @param {Blob} blob - The blob data to write
 */
export async function writeBlobToDirectory(directoryHandle, fileName, blob) {
  try {
    const fileHandle = await directoryHandle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    console.log(`[FS] Successfully wrote file: ${fileName}`);
  } catch (error) {
    console.error(`[FS] Error writing file ${fileName}:`, error);
    throw error;
  }
}
