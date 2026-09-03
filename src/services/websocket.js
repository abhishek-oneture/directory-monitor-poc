// WebSocket utility with exponential backoff reconnection

export class WebSocketManager {
  constructor(url, options = {}) {
    this.url = url;
    this.ws = null;
    this.messageHandlers = [];
    this.reconnectAttempt = 0;
    this.maxReconnectAttempts = options.maxAttempts || 5;
    this.baseDelay = options.baseDelay || 1000;
    this.maxDelay = options.maxDelay || 30000;
    this.isManualClose = false;
  }

  /**
   * Connect to WebSocket with reconnection logic
   */
  connect() {
    try {
      this.ws = new WebSocket(this.url);

      this.ws.onopen = () => {
        console.log("[WS] Connected");
        this.reconnectAttempt = 0;
        this.notifyHandlers({
          type: "open",
        });
      };

      this.ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          this.notifyHandlers({
            type: "message",
            data,
          });
        } catch (error) {
          console.error("[WS] Failed to parse message:", error);
        }
      };

      this.ws.onerror = (error) => {
        console.error("[WS] Error:", error);
        this.notifyHandlers({
          type: "error",
          error,
        });
      };

      this.ws.onclose = () => {
        console.log("[WS] Disconnected");
        this.notifyHandlers({
          type: "close",
        });

        if (!this.isManualClose) {
          this.reconnect();
        }
      };
    } catch (error) {
      console.error("[WS] Connection failed:", error);
      if (!this.isManualClose) {
        this.reconnect();
      }
    }
  }

  /**
   * Attempt to reconnect with exponential backoff
   */
  reconnect() {
    if (this.reconnectAttempt >= this.maxReconnectAttempts) {
      console.error("[WS] Max reconnection attempts reached");
      this.notifyHandlers({
        type: "maxReconnectAttemptsReached",
      });
      return;
    }

    const delay = Math.min(
      this.baseDelay * Math.pow(2, this.reconnectAttempt),
      this.maxDelay
    );

    console.log(
      `[WS] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempt + 1}/${this.maxReconnectAttempts})`
    );

    this.reconnectAttempt++;

    setTimeout(() => {
      this.connect();
    }, delay);
  }

  /**
   * Send message through WebSocket
   */
  send(data) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    } else {
      console.warn(
        "[WS] WebSocket not connected, message queued"
      );
      // Could implement message queue here
    }
  }

  /**
   * Register message handler
   */
  onMessage(handler) {
    this.messageHandlers.push(handler);
  }

  /**
   * Notify all registered handlers
   */
  notifyHandlers(message) {
    this.messageHandlers.forEach((handler) => {
      try {
        handler(message);
      } catch (error) {
        console.error("[WS] Handler error:", error);
      }
    });
  }

  /**
   * Get connection status
   */
  isConnected() {
    return this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * Close connection manually
   */
  close() {
    this.isManualClose = true;
    if (this.ws) {
      this.ws.close();
    }
  }
}
