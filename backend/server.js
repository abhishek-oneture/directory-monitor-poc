// server.js

import express from "express";
import multer from "multer";
import cors from "cors";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// DEFAULT C:\test_destination
const DEFAULT_UPLOAD_DIR = "C:\\test_destination";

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
// Start Server
// --------------------
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});