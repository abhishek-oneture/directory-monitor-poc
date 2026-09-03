// Background Fetch API utility for large downloads

/**
 * Check if Background Fetch API is supported
 */
export function isBackgroundFetchSupported() {
  return (
    "serviceWorker" in navigator &&
    "BackgroundFetchManager" in window
  );
}

/**
 * Start a background fetch
 * @param {string} id - Unique identifier for this fetch
 * @param {Array} requests - Array of download requests
 * @param {Object} options - Configuration options
 */
export async function startBackgroundFetch(
  id,
  requests,
  options = {}
) {
  if (!isBackgroundFetchSupported()) {
    throw new Error(
      "Background Fetch API is not supported in this browser"
    );
  }

  const registration = await navigator.serviceWorker.ready;

  try {
    const backgroundFetch = await registration.backgroundFetch.fetch(
      id,
      requests,
      {
        title: options.title || "File Downloads",
        icons: options.icons || [],
        downloadTotal:
          options.downloadTotal ||
          calculateTotalSize(requests),
      }
    );

    console.log(
      "[BGFetch] Background fetch started:",
      id
    );
    return backgroundFetch;
  } catch (error) {
    console.error("[BGFetch] Error starting fetch:", error);
    throw error;
  }
}

/**
 * Get background fetch by ID
 */
export async function getBackgroundFetch(id) {
  if (!isBackgroundFetchSupported()) {
    return null;
  }

  const registration = await navigator.serviceWorker.ready;
  const backgroundFetch = await registration.backgroundFetch.get(id);

  return backgroundFetch;
}

/**
 * Get all background fetches
 */
export async function getAllBackgroundFetches() {
  if (!isBackgroundFetchSupported()) {
    return [];
  }

  const registration = await navigator.serviceWorker.ready;
  const ids = await registration.backgroundFetch.getIds();
  const fetches = [];

  for (const id of ids) {
    const fetch = await registration.backgroundFetch.get(id);
    if (fetch) {
      fetches.push({
        id,
        ...fetch,
      });
    }
  }

  return fetches;
}

/**
 * Abort background fetch
 */
export async function abortBackgroundFetch(id) {
  if (!isBackgroundFetchSupported()) {
    return;
  }

  const registration = await navigator.serviceWorker.ready;
  const backgroundFetch = await registration.backgroundFetch.get(id);

  if (backgroundFetch) {
    await backgroundFetch.abort();
    console.log("[BGFetch] Background fetch aborted:", id);
  }
}

/**
 * Calculate total size from requests
 */
function calculateTotalSize(requests) {
  return requests.reduce((total, req) => {
    const size = parseInt(
      req.headers?.get?.("content-length") || 0,
      10
    );
    return total + size;
  }, 0);
}

/**
 * Setup background fetch event listeners in service worker
 * Call this from Service Worker
 */
export function setupBackgroundFetchListeners() {
  self.addEventListener("backgroundfetchsuccess", (event) => {
    console.log("[BGFetch] Success:", event.registration.id);

    event.respondWith(
      (async () => {
        const records = await event.registration.matchAll();
        console.log(
          "[BGFetch] Downloaded files:",
          records.length
        );

        // Notify clients
        self.clients.matchAll().then((clients) => {
          clients.forEach((client) => {
            client.postMessage({
              type: "BACKGROUND_FETCH_COMPLETE",
              fetchId: event.registration.id,
              records,
            });
          });
        });
      })()
    );
  });

  self.addEventListener("backgroundfetchfail", (event) => {
    console.error("[BGFetch] Failed:", event.registration.id);

    event.respondWith(
      (async () => {
        // Notify clients of failure
        self.clients.matchAll().then((clients) => {
          clients.forEach((client) => {
            client.postMessage({
              type: "BACKGROUND_FETCH_FAILED",
              fetchId: event.registration.id,
              error: "Background fetch failed",
            });
          });
        });
      })()
    );
  });

  self.addEventListener("backgroundfetchabort", (event) => {
    console.log("[BGFetch] Aborted:", event.registration.id);

    // Notify clients
    self.clients.matchAll().then((clients) => {
      clients.forEach((client) => {
        client.postMessage({
          type: "BACKGROUND_FETCH_ABORTED",
          fetchId: event.registration.id,
        });
      });
    });
  });
}
