// server.js
// Main server entry point with modularized routes

import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";
import { createServer } from "http";

// Import route modules
import healthRoutes from "./routes/health.js";
import uploadRoutes from "./routes/upload.js";
import downloadRoutes from "./routes/download.js";
import { API_CONFIG } from "./config.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer });
const PORT = API_CONFIG.PORT;

const DEFAULT_DOWNLOAD_SOURCE_DIR = API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR;

// --------------------
// Middleware
// --------------------
app.use(cors(API_CONFIG.CORS_OPTIONS));
app.use(express.json());

// Store file metadata (for downloads)
const fileStore = new Map();

// --------------------
// Routes
// --------------------
app.use("/api", healthRoutes);
app.use("/api", uploadRoutes);
app.use("/api", downloadRoutes);

// --------------------
// WebSocket Setup & Utilities
// --------------------

// Track connected WebSocket clients
const wsClients = new Set();

/**
 * Get files from Downloads directory
 */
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
          downloadLink: `http://localhost:3000/api/download_to_staging-from-disk/${encodeURIComponent(file.name)}`,
        };
      });
  } catch (error) {
    console.error("[WS] Error reading Downloads directory:", error);
    return [];
  }
}

/**
 * Broadcast to all connected clients whenever a file is uploaded
 */
function broadcastFileMetadata() {
  const fileList = getDownloadFilesFromDisk();

  wsClients.forEach((ws) => {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: "file_list", files: fileList }));
    }
  });
}

/**
 * WebSocket connection handler
 */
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

// --------------------
// Start Server
// --------------------
httpServer.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`WebSocket server running on ws://localhost:${PORT}`);
});