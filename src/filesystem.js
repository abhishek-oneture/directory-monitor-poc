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