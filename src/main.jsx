import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './components/App.jsx'
import { ThemeProvider } from './contexts/ThemeProvider.jsx'

// Register Service Worker with automatic updates
if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      // Add cache buster to force fresh SW registration
      const registration = await navigator.serviceWorker.register('/sw.js?v=' + Date.now());
      console.log('[SW Reg] Service Worker registered:', registration);

      // Check for updates every 60 seconds
      setInterval(() => {
        registration.update().catch((error) => {
          console.error('[SW Reg] Error checking for updates:', error);
        });
      }, 60000);

      // Listen for new Service Worker activation
      registration.addEventListener('updatefound', () => {
        const newWorker = registration.installing;
        console.log('[SW Reg] New Service Worker found, installing...');

        newWorker.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
            console.log('[SW Reg] New Service Worker installed and ready to activate');
            // New SW is ready - it will take over on next page load
            // Optionally show a notification to user
          }
        });
      });

      // Handle controller change (new SW took over)
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        console.log('[SW Reg] New Service Worker is now active!');
        // You could reload the page or notify the user here
      });
    } catch (error) {
      console.error('[SW Reg] Service Worker registration failed:', error);
    }
  });
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </StrictMode>,
)
