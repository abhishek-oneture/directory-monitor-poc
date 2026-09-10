import {
  getDirectorySnapshot,
  computeContentHash,
} from "../services/filesystem.js";

/**
 * Cheap, synchronous, pure metadata diff between two snapshots.
 *
 * A change in `size` is a definitive modification, so it is reported
 * immediately. A file present in both snapshots with an UNCHANGED size is
 * "ambiguous": it may be untouched, or it may be an in-place edit that kept
 * the same byte length. Those go into `ambiguous` for the caller to resolve
 * with a content-hash check (the expensive step), so we only ever hash files
 * whose size did not change rather than hashing everything on every tick.
 *
 * @returns {{ added: object[], modified: object[], deleted: object[], ambiguous: Array<{ previousFile: object, currentFile: object }> }}
 */
export function compareSnapshots(previousSnapshot, currentSnapshot) {
  const added = [];
  const modified = [];
  const deleted = [];
  const ambiguous = [];

  for (const [path, currentFile] of currentSnapshot) {
    const previousFile = previousSnapshot.get(path);

    if (!previousFile) {
      added.push(currentFile);
      continue;
    }

    if (previousFile.size !== currentFile.size) {
      // Size changed: definitively modified, no hashing needed.
      modified.push(currentFile);
      continue;
    }

    // Same size. Defer to a content-hash check to catch same-size in-place
    // edits (which may or may not bump lastModified reliably).
    ambiguous.push({ previousFile, currentFile });
  }

  for (const [path, previousFile] of previousSnapshot) {
    if (!currentSnapshot.has(path)) {
      deleted.push(previousFile);
    }
  }

  return { added, modified, deleted, ambiguous };
}

/**
 * Resolves the `ambiguous` (same-size) entries from compareSnapshots by
 * comparing content hashes, and appends any genuinely-changed files to
 * `modified`. Hashing is the expensive part, so this only runs for same-size
 * files, and it reuses cached hashes so an unchanged file is hashed at most
 * once (not on every poll).
 *
 * `hashCache` maps `path -> { size, lastModified, hash }`. A cached hash is
 * reused only when the file's size AND lastModified both match the cache,
 * guaranteeing we never trust a stale hash for a file that changed.
 *
 * @param {Array<{ previousFile: object, currentFile: object }>} ambiguous
 * @param {object[]} modified - mutated in place: changed files are pushed here
 * @param {Map<string, { size: number, lastModified: number, hash: string|null }>} hashCache
 */
export async function resolveAmbiguousByHash(ambiguous, modified, hashCache) {
  for (const { previousFile, currentFile } of ambiguous) {
    const [previousHash, currentHash] = await Promise.all([
      hashFileCached(previousFile, hashCache),
      hashFileCached(currentFile, hashCache),
    ]);

    // If either hash is unavailable (no crypto / non-File input), fall back to
    // the cheap lastModified signal so behavior degrades gracefully.
    if (previousHash == null || currentHash == null) {
      if (previousFile.lastModified !== currentFile.lastModified) {
        modified.push(currentFile);
      }
      continue;
    }

    if (previousHash !== currentHash) {
      modified.push(currentFile);
    }
  }
}

/**
 * Returns a file's content hash, reusing a cached value when the file's
 * size + lastModified are unchanged since it was last hashed. This is what
 * keeps steady-state polling cheap: an untouched file is hashed once, then
 * served from cache on every subsequent tick.
 */
async function hashFileCached(entry, hashCache) {
  const cached = hashCache.get(entry.path);
  if (
    cached &&
    cached.size === entry.size &&
    cached.lastModified === entry.lastModified &&
    cached.hash != null
  ) {
    return cached.hash;
  }

  const hash = await computeContentHash(entry.file);
  hashCache.set(entry.path, {
    size: entry.size,
    lastModified: entry.lastModified,
    hash,
  });
  return hash;
}

export async function startMonitoring(
  directoryHandle,
  onChanges,
  intervalMs = 2000
) {
  let previousSnapshot = await getDirectorySnapshot(directoryHandle);

  // Persists across ticks so unchanged files are hashed at most once.
  const hashCache = new Map();

  const intervalId = setInterval(async () => {
    try {
      const currentSnapshot = await getDirectorySnapshot(directoryHandle);

      const changes = compareSnapshots(previousSnapshot, currentSnapshot);
      // Only same-size files get hashed here (the expensive step).
      await resolveAmbiguousByHash(
        changes.ambiguous,
        changes.modified,
        hashCache
      );

      const hasChanges =
        changes.added.length > 0 ||
        changes.modified.length > 0 ||
        changes.deleted.length > 0;

      if (hasChanges) {
        onChanges({
          added: changes.added,
          modified: changes.modified,
          deleted: changes.deleted,
        });
      }

      // Drop cache entries for files that no longer exist, so the cache can't
      // grow unbounded as files come and go.
      for (const path of hashCache.keys()) {
        if (!currentSnapshot.has(path)) {
          hashCache.delete(path);
        }
      }

      previousSnapshot = currentSnapshot;
    } catch (error) {
      console.error("Monitoring error:", error);
    }
  }, intervalMs);

  return () => clearInterval(intervalId);
}
