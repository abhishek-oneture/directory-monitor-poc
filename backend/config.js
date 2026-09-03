// Backend configuration

export const API_CONFIG = {
  PORT: process.env.PORT || 3000,
  
  // Upload directory
  DEFAULT_UPLOAD_DIR: "C:\\React Apps\\test_destination",
  
  // Download directory
  DEFAULT_DOWNLOAD_SOURCE_DIR: "C:\\React Apps\\test_source",
  
  // CORS configuration
  CORS_OPTIONS: {
    origin: "http://localhost:5173",
    methods: ["GET", "POST"],
    credentials: true,
  },
};

export default API_CONFIG;
