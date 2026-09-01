// server.js

import express from "express";
import multer from "multer";
import cors from "cors";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";
import { createServer } from "http";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer });
const PORT = process.env.PORT || 3000;

// DEFAULT C:\test_destination
const DEFAULT_UPLOAD_DIR = "C:\\test_destination";

// Default Downloads directory for auto-download
const DEFAULT_DOWNLOAD_SOURCE_DIR = "C:\\Users\\Abhishek Gurav\\Downloads\\test_source";

// --------------------
// Middleware
// --------------------
app.use(
  cors({
    origin: "http://localhost:5173",
    methods: ["GET", "POST"],
    credentials: true,
  })
);

app.use(express.json());

// Store file metadata (for downloads)
const fileStore = new Map();

// Multer for parsing multipart form data
const upload = multer({ storage: multer.memoryStorage() });

// --------------------
// Health Check
// --------------------
app.get("/api/health", (req, res) => {
  res.status(200).json({
    status: "ok",
  });
});

// --------------------
// Upload File
// --------------------
app.post("/api/upload", upload.single("file"), async (req, res) => {
  try {
    const { filePath, fileName, fileSize, lastModified } = req.body;
    const file = req.file;

    if (!file) {
      return res.status(400).json({
        success: false,
        message: "No file received",
      });
    }

    // Save file to the destination directory using the provided filePath or default
    // Only use filePath if it's an absolute path; otherwise use DEFAULT_UPLOAD_DIR
    let destinationPath;
    
    if (filePath && path.isAbsolute(filePath)) {
      destinationPath = filePath;
    } else {
      // Use filename from the provided filePath (just the basename) or fallback to original filename
      const filename = filePath ? path.basename(filePath) : (fileName || file.originalname);
      destinationPath = path.join(DEFAULT_UPLOAD_DIR, filename);
    }
    
    const absolutePath = path.resolve(destinationPath);
    const directory = path.dirname(absolutePath);

    // Ensure directory exists
    if (!fs.existsSync(directory)) {
      fs.mkdirSync(directory, { recursive: true });
    }

    // Write file to disk
    fs.writeFileSync(absolutePath, file.buffer);

    const fileId = crypto.randomUUID();

    fileStore.set(fileId, {
      fileId,
      originalName: fileName || file.originalname,
      storagePath: absolutePath,
      filePath,
      fileSize: Number(fileSize || file.size),
      lastModified,
      uploadedAt: new Date().toISOString(),
    });

    console.log("Uploading:", filePath);
    console.log("Size:", fileSize);
    console.log("Saved to:", absolutePath);

    res.status(200).json({
      success: true,
      message: "File uploaded successfully",
      fileId,
    });

    // Broadcast to all connected clients whenever a file is uploaded
    broadcastFileMetadata();
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// --------------------
// Download File
// --------------------
app.get("/api/download/:fileId", async (req, res) => {
  try {
    const { fileId } = req.params;

    const fileData = fileStore.get(fileId);

    if (!fileData) {
      return res.status(404).json({
        success: false,
        message: "File not found",
      });
    }

    const stat = fs.statSync(fileData.storagePath);

    res.set({
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${fileData.originalName}"`,
      "Content-Length": stat.size,
    });

    return res.sendFile(path.resolve(fileData.storagePath));
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// --------------------
// List Uploaded Files (Optional)
// --------------------
app.get("/api/files", (req, res) => {
  res.json(Array.from(fileStore.values()));
});

// --------------------
// List Files from Downloads Directory (for auto-download)
// --------------------
app.get("/api/download-files", (req, res) => {
  try {
    if (!fs.existsSync(DEFAULT_DOWNLOAD_SOURCE_DIR)) {
      return res.json([]);
    }

    const files = fs.readdirSync(DEFAULT_DOWNLOAD_SOURCE_DIR, { withFileTypes: true });
    const fileList = files
      .filter(file => file.isFile())
      .map(file => {
        const filePath = path.join(DEFAULT_DOWNLOAD_SOURCE_DIR, file.name);
        const stat = fs.statSync(filePath);
        
        return {
          name: file.name,
          fileSize: stat.size,
          lastModified: stat.mtime.getTime(),
          downloadLink: `http://localhost:3000/api/download-from-disk/${encodeURIComponent(file.name)}`,
        };
      });

    res.json(fileList);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// --------------------
// Download File from Disk (Downloads directory)
// --------------------
app.get("/api/download-from-disk/:fileName", async (req, res) => {
  try {
    const { fileName } = req.params;
    const decodedFileName = decodeURIComponent(fileName);
    
    // Prevent directory traversal attacks
    const safePath = path.join(DEFAULT_DOWNLOAD_SOURCE_DIR, decodedFileName);
    const resolvedPath = path.resolve(safePath);
    
    if (!resolvedPath.startsWith(path.resolve(DEFAULT_DOWNLOAD_SOURCE_DIR))) {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      });
    }

    if (!fs.existsSync(resolvedPath)) {
      return res.status(404).json({
        success: false,
        message: "File not found",
      });
    }

    const stat = fs.statSync(resolvedPath);

    res.set({
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${decodedFileName}"`,
      "Content-Length": stat.size,
    });

    return res.sendFile(resolvedPath);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// --------------------
// Start Server
// --------------------
httpServer.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`WebSocket server running on ws://localhost:${PORT}`);
});

// Track connected WebSocket clients
const wsClients = new Set();

// Get files from Downloads directory
function getDownloadFilesFromDisk() {
  try {
    if (!fs.existsSync(DEFAULT_DOWNLOAD_SOURCE_DIR)) {
      return [];
    }

    const files = fs.readdirSync(DEFAULT_DOWNLOAD_SOURCE_DIR, { withFileTypes: true });
    return files
      .filter(file => file.isFile())
      .map(file => {
        const filePath = path.join(DEFAULT_DOWNLOAD_SOURCE_DIR, file.name);
        const stat = fs.statSync(filePath);
        
        return {
          name: file.name,
          fileSize: stat.size,
          downloadLink: `http://localhost:3000/api/download-from-disk/${encodeURIComponent(file.name)}`,
        };
      });
  } catch (error) {
    console.error("[WS] Error reading Downloads directory:", error);
    return [];
  }
}

// When a client connects
wss.on("connection", (ws) => {
  console.log("[WS] Client connected");
  wsClients.add(ws);

  // Send current file list from Downloads directory to newly connected client
  const fileList = getDownloadFilesFromDisk();

  ws.send(JSON.stringify({ type: "file_list", files: fileList }));

  ws.on("close", () => {
    wsClients.delete(ws);
  });
});

// Broadcast to all connected clients whenever a file is uploaded
function broadcastFileMetadata() {
  const fileList = getDownloadFilesFromDisk();

  wsClients.forEach((ws) => {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: "file_list", files: fileList }));
    }
  });
}

// Call broadcastFileMetadata() in your /api/upload endpoint after saving the file