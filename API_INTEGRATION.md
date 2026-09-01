# API Integration Guide

This document outlines the API endpoints required for the directory-monitor-poc to function properly.

## Configuration

API endpoints are configured in `src/config.js`. Update these values to match your backend:

```javascript
export const API_CONFIG = {
  UPLOAD_ENDPOINT: "http://localhost:3000/api/upload",
  DOWNLOAD_ENDPOINT: "http://localhost:3000/api/download",
  HEALTH_CHECK_ENDPOINT: "http://localhost:3000/api/health",
  REQUEST_TIMEOUT: 30000,
  MAX_RETRIES: 5,
};
```

---

## Upload Endpoint

### `POST /api/upload`

Receives files from the application and stores them.

#### Request

- **Method**: `POST`
- **Content-Type**: `multipart/form-data`
- **Timeout**: 30 seconds (configurable)

#### Form Data Fields

| Field | Type | Description |
|-------|------|-------------|
| `file` | File | The actual file blob/object |
| `filePath` | string | The original file path (e.g., `folder/subfolder/file.txt`) |
| `fileName` | string | The file name (e.g., `file.txt`) |
| `fileSize` | number | File size in bytes |
| `lastModified` | number | Timestamp of last modification (Unix ms) |

#### Response

**Success (200 OK)**
```json
{
  "success": true,
  "message": "File uploaded successfully",
  "fileId": "unique-file-id-123"
}
```

**Error (4xx/5xx)**
```json
{
  "success": false,
  "message": "Error description"
}
```

#### Example (Node.js Express)

```javascript
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    const { filePath, fileName, fileSize, lastModified } = req.body;
    const file = req.file;

    // Process upload
    console.log(`Uploading: ${filePath}`);
    console.log(`Size: ${fileSize} bytes`);
    
    // Save file, store metadata, etc.
    
    res.json({
      success: true,
      message: "File uploaded successfully",
      fileId: generateUniqueId()
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});
```

---

## Download Endpoint

### `GET /api/download/:fileId`

Or the app provides a `downloadLink` in WebSocket metadata with full URL.

#### Request

- **Method**: `GET`
- **Timeout**: 30 seconds (configurable)

#### Response

- **Content-Type**: `application/octet-stream` (or appropriate MIME type)
- **Body**: File binary data (blob)
- **Status**: 200 on success, 4xx/5xx on error

#### Example (Node.js Express)

```javascript
app.get('/api/download/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;

    // Retrieve file from storage
    const fileData = await getFileFromStorage(fileId);
    
    if (!fileData) {
      return res.status(404).json({ 
        error: 'File not found' 
      });
    }

    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${fileData.fileName}"`,
      'Content-Length': fileData.size
    });

    res.send(fileData.buffer);
  } catch (error) {
    res.status(500).json({ 
      error: error.message 
    });
  }
});
```

---

## WebSocket Metadata Format

The app connects to `ws://localhost:8080` (configurable in App.jsx) to receive file metadata for downloads.

### Message Format

The WebSocket should send file metadata as JSON:

**Single File**
```json
{
  "name": "document.pdf",
  "downloadLink": "http://localhost:3000/api/download/file-123",
  "fileSize": 2097152
}
```

**Multiple Files (Array)**
```json
[
  {
    "name": "file1.txt",
    "downloadLink": "http://localhost:3000/api/download/file-1",
    "fileSize": 1024
  },
  {
    "name": "file2.pdf",
    "downloadLink": "http://localhost:3000/api/download/file-2",
    "fileSize": 2048
  }
]
```

#### Fields

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | File name |
| `downloadLink` | string | Full URL to download the file |
| `fileSize` | number | File size in bytes |

---

## Health Check Endpoint (Optional)

### `GET /api/health`

Used to verify the backend is running.

#### Response

**Success (200 OK)**
```json
{
  "status": "ok"
}
```

---

## Error Handling

The app handles these error scenarios:

1. **Timeout** - If request exceeds 30 seconds, it's aborted
2. **Network Error** - Retries up to 5 times with backoff
3. **HTTP Error** - Non-2xx status codes trigger retry logic
4. **Malformed Response** - Falls back gracefully

---

## CORS Requirements

Ensure your backend allows CORS requests from the app domain:

```javascript
app.use(cors({
  origin: "http://localhost:5173", // Adjust to your app URL
  methods: ["GET", "POST"],
  credentials: true
}));
```

---

## Testing the Integration

1. Update `src/config.js` with your backend URLs
2. Start your backend server
3. Run the app: `npm run dev`
4. Select a folder to monitor
5. Check browser console for logs
6. Upload/download operations should now use real API calls

---

## Debugging

Enable logging in the Service Worker by checking the browser's:
- **Application** tab → Service Workers
- **Console** tab for "[SW]" prefixed logs
- **Network** tab to see actual API requests
