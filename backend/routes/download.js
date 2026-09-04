import express from 'express';
import fs from 'fs';
import path from 'path';
import { API_CONFIG } from '../config.js';

const router = express.Router();

// Downloads directory for auto-download - shared with server.js's
// getDownloadFilesFromDisk so the route serves from the same directory the
// file list was built from.
const DEFAULT_DOWNLOAD_SOURCE_DIR = API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR;

/**
 * GET /api/download_to_staging/:fileId
 * Download a file by fileId
 */
router.get('/download_to_staging/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;

    // This would need access to fileStore from upload route
    // For now, this is a placeholder - will be enhanced when integrated with server.js
    return res.status(404).json({
      success: false,
      message: "File not found",
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

/**
 * GET /api/download_to_staging-files
 * List files from Downloads directory
 */
router.get('/download_to_staging-files', (req, res) => {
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
          downloadLink: `http://localhost:3000/api/download_to_staging-from-disk/${encodeURIComponent(file.name)}`,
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

/**
 * GET /api/download_to_staging-from-disk/:fileName
 * Download file from disk
 */
router.get('/download_to_staging-from-disk/:fileName', async (req, res) => {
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

export default router;
