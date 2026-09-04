import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fc from "fast-check";
import { WebSocketManager } from "../src/services/websocket.js";

// ---------------------------------------------------------------------------
// Task 2: Preservation property test - WebSocketManager's exponential
// backoff reconnection logic (design.md Preservation Requirements,
// Requirement 3.2). Observed on UNFIXED code first; must keep passing
// unchanged after every fix task (3.3, 4.3, 5.5).
// ---------------------------------------------------------------------------

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  close() {}
}
FakeWebSocket.instances = [];
FakeWebSocket.OPEN = 1;

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Preservation: WebSocketManager exponential backoff reconnection (observed on unfixed code)", () => {
  it("property: reconnect delay follows baseDelay * 2^attempt capped at maxDelay, and stops after maxAttempts", () => {
    fc.assert(
      fc.property(
        fc.record({
          maxAttempts: fc.integer({ min: 1, max: 5 }),
          baseDelay: fc.integer({ min: 100, max: 2000 }),
          maxDelay: fc.integer({ min: 2000, max: 30000 }),
        }),
        ({ maxAttempts, baseDelay, maxDelay }) => {
          FakeWebSocket.instances = [];
          const manager = new WebSocketManager("ws://localhost:9999", {
            maxAttempts,
            baseDelay,
            maxDelay,
          });

          const maxAttemptsReachedHandler = vi.fn();
          manager.onMessage((msg) => {
            if (msg.type === "maxReconnectAttemptsReached") maxAttemptsReachedHandler();
          });

          manager.connect();
          expect(FakeWebSocket.instances.length).toBe(1);

          // Simulate the socket closing (non-manual) after each connect,
          // and verify the delay before the next connect attempt matches
          // baseDelay * 2^attempt capped at maxDelay.
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const expectedDelay = Math.min(baseDelay * Math.pow(2, attempt), maxDelay);
            const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
            socket.onclose();

            // No new connection before the expected delay elapses.
            vi.advanceTimersByTime(Math.max(expectedDelay - 1, 0));
            expect(FakeWebSocket.instances.length).toBe(attempt + 1);

            // New connection fires once the delay has fully elapsed.
            vi.advanceTimersByTime(1);
            expect(FakeWebSocket.instances.length).toBe(attempt + 2);
          }

          // After maxAttempts reconnections, one more close should NOT
          // schedule a further reconnect attempt.
          const finalSocket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
          const countBeforeFinalClose = FakeWebSocket.instances.length;
          finalSocket.onclose();
          expect(maxAttemptsReachedHandler).toHaveBeenCalledTimes(1);

          vi.advanceTimersByTime(maxDelay + 1000);
          expect(FakeWebSocket.instances.length).toBe(countBeforeFinalClose);
        }
      ),
      { numRuns: 15 }
    );
  });

  it("example: manual close() does not trigger reconnection", () => {
    const manager = new WebSocketManager("ws://localhost:9999", {
      maxAttempts: 3,
      baseDelay: 100,
      maxDelay: 1000,
    });
    manager.connect();
    expect(FakeWebSocket.instances.length).toBe(1);

    manager.close();
    vi.advanceTimersByTime(5000);
    expect(FakeWebSocket.instances.length).toBe(1);
  });
});
