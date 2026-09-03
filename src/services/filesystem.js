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

async function scanDirectory(dirHandle, currentPath, snapshot) {
  for await (const [name, handle] of dirHandle.entries()) {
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
