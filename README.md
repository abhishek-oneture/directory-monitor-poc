# Directory Monitor POC

This project is a browser-based file synchronization prototype built with React, Vite, a Node.js Express backend, WebSockets, and a background Service Worker. The app watches a selected source directory, captures file changes, stages work in the browser, and then pushes files into a destination directory through the backend.

The goal is to model a simple file movement pipeline:

Source directory -> staging queue -> upload pipeline -> destination directory

It also supports the reverse path for downloads:

Destination directory -> backend file listing -> staging download queue -> browser download

---

## High-level architecture

The project is intentionally split into four concerns:

- Frontend UI and state management in `src/`
- Backend API and file handling in `backend/`
- Browser background processing in the Service Worker at `public/sw.js`
- File-system and monitoring logic using the browser File System Access API

### Frontend

The React app is the orchestration layer. It is responsible for:

- letting the user choose a source folder
- monitoring that folder for changed files
- storing app state in IndexedDB
- batching pending files for upload
- tracking upload and download queues
- receiving status updates from the Service Worker
- interacting with the WebSocket feed from the backend

### Backend

The Express server exposes a small API for:

- health checks
- file uploads to the destination
- file listing and download access

The server also starts a WebSocket server to broadcast lists of downloadable files from the destination folder.

### Service Worker

The Service Worker runs outside the main React thread. It is used for background processing so the UI does not block while upload or download work is happening. It listens for commands from the app, performs file operations in the background, and sends progress or completion messages back to the UI.

---

## Folder structure

```text
directory-monitor-poc/
├── backend/
│   ├── config.js
│   ├── server.js
│   └── routes/
│       ├── download.js
│       ├── health.js
│       └── upload.js
├── public/
│   └── sw.js
├── src/
│   ├── components/
│   │   └── App.jsx
│   ├── services/
│   │   ├── database.js
│   │   ├── filesystem.js
│   │   ├── websocket.js
│   │   └── api.js
│   ├── utils/
│   │   ├── backgroundFetch.js
│   │   └── monitor.js
│   ├── index.css
│   ├── main.jsx
│   └── ...
├── package.json
├── vite.config.js
├── index.html
├── API_INTEGRATION.md
└── README.md
```

---

## Runtime data flow

### 1) Source monitoring

The app asks the browser for a directory handle using the File System Access API via `pickDirectory()`.

Once the user selects a folder, the app starts a polling monitor in `src/utils/monitor.js`.

That monitor:

- takes a snapshot of the selected folder
- compares the new snapshot to the previous one
- identifies added, modified, or deleted files
- calls the UI callback with the detected changes

The core comparison logic is:

- compare by path
- compare file size and last modified timestamp
- emit changed entries as a list of pending files

This is the source-side pipeline: selected directory -> file snapshot -> diff -> pending queue.

### 2) Staging in the UI

When changes are detected, the app merges them into a React state list called `pendingFiles`.

This is the “staging” layer in the browser. Files are not immediately uploaded one by one; they are queued first and can be:

- reviewed in the UI
- batched by size thresholds
- retried on failure
- persisted to IndexedDB so the app can recover on reload

The app also maintains retry metadata and upload state so a failed batch can be retried without losing the queue.

### 3) Upload batch handoff to the Service Worker

When the user starts the upload flow, the app posts a message to the active Service Worker:

```js
swRegistration.active.postMessage({
  type: "UPLOAD_FILES",
  payload: {
    filesToUpload,
    retryCount,
  },
});
```

The Service Worker then performs the upload work in the background. This matters because file uploads can take time and should not block the main UI thread.

The Service Worker handles:

- file validation
- retry tracking
- per-file upload attempts
- batch success/failure reporting
- notifications back to the React app

### 4) Backend upload endpoint

The backend route in `backend/routes/upload.js` receives the uploaded file and writes it to the configured destination directory.

The logic does this:

- reads the incoming file from the multipart request
- resolves the final destination path
- creates the target directory if needed
- writes the file to disk
- stores metadata for later file listing and download operations

The default destination is configured in `backend/config.js`, and in this prototype it points to the local `test_destination` folder.

This is the upload edge of the pipeline:

browser staging queue -> Service Worker -> Express upload route -> filesystem destination

### 5) Success/failure messaging back to the frontend

Once the Service Worker finishes each file and the batch, it sends messages such as:

- `UPLOAD_SUCCESS`
- `UPLOAD_FAILED`
- `UPLOAD_BATCH_COMPLETE`

The React app listens for those events and updates UI state:

- remove successfully uploaded files from the queue
- stop the upload spinner
- persist updated queue state
- reset retry counters when a file succeeds

This keeps the UI in sync with the real backend result without forcing the user to poll manually.

---

## Download flow

The reverse flow is also implemented.

### 1) Destination directory as source of downloadable files

The backend reads the destination directory and builds a list of files. It then exposes those files through endpoints such as:

- `GET /api/download_to_staging-files`
- `GET /api/download_to_staging-from-disk/:fileName`

The backend also broadcasts the current file list to WebSocket clients.

### 2) WebSocket updates

The frontend connects to the WebSocket server in `src/services/websocket.js`.

When the backend sends a `file_list` event, the app merges that payload into `downloadQueue`.

This acts as the staging layer for downloads: destination files become queue items in the browser before they are downloaded or retrieved.

### 3) Background download handling

The app can download files using either:

- Background Fetch API when supported
- a fallback Service Worker-driven download flow

The download logic is intentionally decoupled from UI rendering so users can continue working while file retrieval continues in the background.

---

## State persistence and recovery

The app persists its queue and configuration in IndexedDB through `src/services/database.js`.

This includes:

- pending upload files
- current download queue
- retry counts
- monitoring state
- folder metadata

This means the app can recover from refreshes without immediately dropping in-progress work.

---

## Why the architecture is split this way

This design keeps responsibilities clean:

- React manages UX and UI state
- the File System Access API handles source directory observation
- the Service Worker owns background jobs and keeps uploads from freezing the UI
- Express owns the backend protocol and file persistence to disk
- WebSockets keep the browser synchronized with what is actually in the destination folder

This is the core idea behind the project: the browser tracks changes from an external source, stages them locally, and then moves them through a reliable backend pipeline into a target directory.

---

## Typical workflow

A normal user flow looks like this:

1. Open the app.
2. Select a source folder to monitor.
3. New or modified files are detected.
4. Those files appear in the pending upload queue.
5. The app sends the batch to the Service Worker.
6. The Service Worker uploads each file through the backend.
7. The backend writes those files into the destination directory.
8. The frontend receives success events and clears the queue.
9. A later WebSocket update can expose those files as downloadable from the destination side.

---

## Running the project

Start the backend:

```bash
npm run server
```

Start the frontend:

```bash
npm run dev
```

The UI runs on the Vite frontend and the backend API runs on the Express server, which exposes the upload/download endpoints and WebSocket feed.

---

## Notes

- The project is intentionally a prototype and demonstrates architecture more than production hardening.
- Directory paths are configured in `backend/config.js` and are meant to be adjusted for your local environment.
- The Service Worker must live in the public root so the browser can register it from `/sw.js`.

This project is best understood as a mini file pipeline system: monitor a source, stage work, move data through a background worker, persist it at a destination, and synchronize the browser with the resulting file state.
