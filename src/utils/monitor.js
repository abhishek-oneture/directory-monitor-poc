import { getDirectorySnapshot } from "../services/filesystem.js";

export function compareSnapshots(
  previousSnapshot,
  currentSnapshot
) {
  const added = [];
  const modified = [];
  const deleted = [];

  for (const [path, currentFile] of currentSnapshot) {
    const previousFile =
      previousSnapshot.get(path);

    if (!previousFile) {
      added.push(currentFile);
      continue;
    }

    const changed =
      previousFile.size !== currentFile.size ||
      previousFile.lastModified !==
        currentFile.lastModified;

    if (changed) {
      modified.push(currentFile);
    }
  }

  for (const [path, previousFile] of previousSnapshot) {
    if (!currentSnapshot.has(path)) {
      deleted.push(previousFile);
    }
  }

  return {
    added,
    modified,
    deleted,
  };
}

export async function startMonitoring(
  directoryHandle,
  onChanges,
  intervalMs = 3000
) {
  let previousSnapshot =
    await getDirectorySnapshot(directoryHandle);

  const intervalId = setInterval(
    async () => {
      try {
        const currentSnapshot =
          await getDirectorySnapshot(
            directoryHandle
          );

        const changes = compareSnapshots(
          previousSnapshot,
          currentSnapshot
        );

        const hasChanges =
          changes.added.length > 0 ||
          changes.modified.length > 0 ||
          changes.deleted.length > 0;

        if (hasChanges) {
          console.log('previousSnapshot:', previousSnapshot);
          console.log('currentSnapshot:', currentSnapshot);
          console.log("Detected changes:", changes);
          onChanges(changes);
        }

        previousSnapshot = currentSnapshot;
      } catch (error) {
        console.error(
          "Monitoring error:",
          error
        );
      }
    },
    intervalMs
  );

  return () => clearInterval(intervalId);
}
