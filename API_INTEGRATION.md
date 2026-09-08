# API Integration Guide

This document describes the actual API contracts used by the current version of the project. It reflects the current backend implementation in [backend/server.js](backend/server.js), [backend/routes/upload.js](backend/routes/upload.js), [backend/routes/download.js](backend/routes/download.js), and the browser-side upload/download logic in the Service Worker at [public/sw.js](public/sw.js).

---

## Overview

The app currently uses a local Express backend on port 3000 and a browser frontend served by Vite on port 5173.

The core flow is:

- frontend watches a source folder in the browser
- pending files are queued in React state
- the Service Worker sends upload requests in the background
- backend writes files into the destination folder
- backend exposes available files through download routes
- the browser listens to a WebSocket for the file list from the destination

---

## Configuration

The current backend config is stored in [backend/config.js](backend/config.js), not in a frontend `src/config.js` file.

```js
export const API_CONFIG = {
  PORT: process.env.PORT || 3000,
  DEFAULT_UPLOAD_DIR: "C:\\React Apps\\test_destination",
  DEFAULT_DOWNLOAD_SOURCE_DIR: "C:\\React Apps\\test_destination",
  CORS_OPTIONS: {
    origin: "http://localhost:5173",
    methods: ["GET", "POST"],
    credentials: true,
  },
};
```

The frontend does not maintain a separate API config module. The browser talks to the backend directly from the Service Worker at [public/sw.js](public/sw.js), which posts uploads to `http://localhost:3000/api/upload_to_destination` and fetches downloads from the `downloadLink` URLs supplied by the backend file list. Endpoint URLs and retry behavior live in the Service Worker and in [src/components/App.jsx](src/components/App.jsx).

---

## Backend endpoints

### Health check

#### `GET /api/health`

Returns the server status.

Response:

```json
{
  "status": "ok"
}
```

Implemented in [backend/routes/health.js](backend/routes/health.js).

---

### Upload files to destination

#### `POST /api/upload_to_destination`

This endpoint accepts a single uploaded file in multipart form data and writes it to the configured destination folder.

Request fields:

- `file` — the uploaded file blob
- `filePath` — the original path from the browser
- `fileName` — file name
- `fileSize` — file size in bytes
- `lastModified` — timestamp

Implemented in [backend/routes/upload.js](backend/routes/upload.js).

Behavior:

- resolves a destination path
- creates the target directory if it does not exist
- writes the file to disk with `fs.writeFileSync()`
- stores metadata in an in-memory `Map` for later file listing
- returns a JSON response with `success`, `message`, and `fileId`

Success response:

```json
{
  "success": true,
  "message": "File uploaded successfully",
  "fileId": "<uuid>"
}
```

Error response:

```json
{
  "success": false,
  "message": "<error details>"
}
```

---

### List uploaded metadata

#### `GET /api/files`

Returns metadata for files currently stored in the in-memory store.

Example response:

```json
[
  {
    "fileId": "uuid",
    "originalName": "example.txt",
    "storagePath": "C:\\React Apps\\test_destination\\example.txt",
    "filePath": "folder/example.txt",
    "fileSize": 1234,
    "lastModified": 1720000000000,
    "uploadedAt": "2026-09-02T00:00:00.000Z"
  }
]
```

---

### List files available for download

#### `GET /api/download_to_staging-files`

This reads the destination directory and returns a list of file metadata, including download links.

Example response:

```json
[
  {
    "name": "example.txt",
    "fileSize": 1234,
    "lastModified": 1720000000000,
    "downloadLink": "http://localhost:3000/api/download_to_staging-from-disk/example.txt"
  }
]
```

This route is implemented in [backend/routes/download.js](backend/routes/download.js).

---

### Download a file from disk

#### `GET /api/download_to_staging-from-disk/:fileName`

Streams a file from the destination folder to the client.

Response headers include:

- `Content-Type: application/octet-stream`
- `Content-Disposition: attachment; filename="..."`
- `Content-Length: ...`

This route also blocks directory traversal attempts by validating the resolved path stays within the configured directory.

---

## WebSocket contract

The backend starts a WebSocket server on `ws://localhost:3000` in [backend/server.js](backend/server.js).

When a client connects, the server immediately sends:

```json
{
  "type": "file_list",
  "files": [
    {
      "name": "example.txt",
      "fileSize": 1234,
      "downloadLink": "http://localhost:3000/api/download_to_staging-from-disk/example.txt"
    }
  ]
}
```

The frontend receives this in [src/services/websocket.js](src/services/websocket.js). Its `onmessage` handler parses JSON and forwards it as:

```js
{
  type: "message",
  data: {
    type: "file_list",
    files: [...] 
  }
}
```

This is how the app learns which files are currently available for download.

---

## Frontend upload flow

Uploads run inside the Service Worker at [public/sw.js](public/sw.js). The React app posts an `UPLOAD_FILES` message with the batch and retry metadata, and the Service Worker uploads each file with `fetch()`:

```js
const formData = new FormData();
formData.append("file", file);
formData.append("filePath", filePath);
formData.append("fileName", file.name);
formData.append("fileSize", file.size);
formData.append("lastModified", file.lastModified);

const response = await fetch("http://localhost:3000/api/upload_to_destination", {
  method: "POST",
  body: formData,
});
```

Running the upload in the Service Worker keeps the transfer off the main UI thread.

---

## Frontend Service Worker messages

The browser app sends commands to the active Service Worker, and the Service Worker replies with messages back to the UI. The app listens for message events in [src/components/App.jsx](src/components/App.jsx).

Examples of message types:

- `UPLOAD_SUCCESS`
- `UPLOAD_FAILED`
- `UPLOAD_BATCH_COMPLETE`
- `DOWNLOAD_SUCCESS`
- `DOWNLOAD_FAILED`
- `DOWNLOAD_BATCH_COMPLETE`
- `STATE_SYNCED`

The app uses these messages to update the queue and switch the upload/download state.

---

## CORS

The backend enables CORS for the Vite frontend origin:

```js
origin: "http://localhost:5173"
```

This is consistent with the current app setup and is required for the browser frontend to reach the Express API.

---

## Error handling

The app currently handles the following failure cases:

- request timeout via `AbortController`
- HTTP error responses from the backend
- retry logic for upload/download attempts up to `MAX_RETRIES`
- WebSocket reconnect retries with exponential backoff
- file-system path safety checks for download access

---

## Notes

- This project is a prototype, not a production-grade file sync platform.
- The backend currently uses an in-memory `Map` for uploaded metadata, so file metadata is not persistently stored across backend restarts.
- The destination directory is currently configured as a local folder on disk and is not yet abstracted behind a database or cloud storage layer.
- The Service Worker must be served from the public root as `/sw.js` for browser registration to work.

---

## Quick validation checklist

Use this checklist when verifying integration:

1. Backend running on `http://localhost:3000`
2. Frontend running on `http://localhost:5173`
3. `GET /api/health` returns `{ "status": "ok" }`
4. Upload flow writes file into the configured destination folder
5. WebSocket emits file list data after destination changes
6. Download route returns the file bytes correctly
7. Service Worker message handlers update the UI queue state

This guide should be treated as the current contract for the project as implemented today.
