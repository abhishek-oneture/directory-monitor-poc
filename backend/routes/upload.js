import express from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { API_CONFIG } from '../config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

// Store file metadata (for downloads)
const fileStore = new Map();

// Destination directory is sourced from the central config so it can be
// changed in one place (backend/config.js).
const DEFAULT_UPLOAD_DIR = API_CONFIG.DEFAULT_UPLOAD_DIR;

/**
 * POST /api/upload_to_destination
 * Upload a file to the destination directory
 */
router.post('/upload_to_destination', upload.single('file'), async (req, res) => {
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
    return fileStore;
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

/**
 * GET /api/files
 * List all uploaded files
 */
router.get('/files', (req, res) => {
  res.json(Array.from(fileStore.values()));
});

export default router;
export { fileStore };
