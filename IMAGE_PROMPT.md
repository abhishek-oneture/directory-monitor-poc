# Image Generation Prompt — Directory Monitor Architecture & Data Flow

Feed the prompt below to any image-generation LLM (DALL·E, Midjourney, Gemini, etc.).
It describes a single wide, presentation-ready diagram split into two halves.

---

## PROMPT

Create a clean, modern, presentation-grade **technical architecture diagram** on a wide 16:9 canvas with a light background. Use a professional flat-design style with rounded rectangles, clear directional arrows, subtle drop shadows, and a legible sans-serif font. Split the canvas into **two vertical halves** separated by a thin divider line. Give the overall image the title banner at the top: **"Directory Monitor — Proposed Architecture & Data Flow"**.

Use a consistent color key throughout:
- **Blue** = client / browser components
- **Green** = backend service components
- **Purple** = network storage locations
- **Orange** = edge-case handling
- **Red** = failure / retry paths

---

### LEFT HALF — "Proposed App Architecture" (subtitle: *Network locations instead of local hardcoded folders*)

Draw a vertical, layered architecture. Show these boxes connected by labeled arrows:

1. **Browser Client (React SPA)** (blue) — top. Sub-labels: "Directory monitor UI", "Queue state", "Round-robin scheduler".
2. **Service Worker** (blue) — just below the client, labeled "Background upload / download", "Batch processing", "Retry attempts (max 3)".
3. **Backend API (Express)** (green) — middle. Sub-labels: "REST endpoints: upload / download / file-list", "WebSocket file-list broadcast".
4. **Network Storage Layer** (purple) — bottom, drawn as a distinct group of network-drive / cloud-share icons instead of local disk icons. Show TWO network locations side by side:
   - **Network Source Share** (purple) — labeled `\\\\network-share\\source` (UNC path / mounted network volume).
   - **Network Destination Share** (purple) — labeled `\\\\network-share\\destination`.

Arrows on the left half:
- Client ⇄ Service Worker (bidirectional, "postMessage").
- Service Worker → Backend API ("HTTPS upload / download").
- Backend API ⇄ Network Storage ("read / write over network").
- Backend API → Client ("WebSocket: available file list").

---

### RIGHT HALF — "Data Flow Mechanism with Edge Cases"

Draw a **horizontal left-to-right pipeline** showing the file lifecycle, with four labeled edge-case callout bubbles attached to the relevant stage. The pipeline stages:

1. **Detect** — "Monitor network source, snapshot changes"
2. **Queue** — "Merge added + modified files into pending queue"
3. **Batch** — "Build size-bounded batch (≤520 MB, ≤5 files per turn)"
4. **Transfer** — "Service Worker uploads / downloads via backend"
5. **Persist** — "Backend writes to network destination (atomic temp-file + rename)"

Attach these FOUR edge-case callouts (orange bubbles, red arrows for failure paths):

- **Edge Case 1 — Varying Network Speeds** → attached to the *Batch/Transfer* stage. Text: "Round-robin scheduler alternates upload vs download turns; a stalled side yields its turn so the other proceeds."
- **Edge Case 2 — Failed Files** → attached to the *Transfer* stage with a red loop-back arrow to *Queue*. Text: "Auto-retry up to 3 attempts; permanently-failed files move to a Failed list with manual 'Add to Next Queue'."
- **Edge Case 3 — Atomicity** → attached to the *Detect/Persist* stages. Text: "Skip 0-byte / in-progress files (retried next turn); ignore temp swap files; writes use temp-file + rename."
- **Edge Case 4 — High Volume of Pending Files** → attached to the *Batch* stage. Text: "Batch processing drains the queue in bounded chunks (520 MB budget, 5 files per round-robin turn) instead of all at once."

Add a small **legend / color key** box in a bottom corner mapping the five colors to their meaning.

Keep all text short and readable at presentation scale. Avoid clutter, keep generous whitespace, align boxes on a clean grid, and make arrows clearly directional.

---

## Notes for whoever runs this prompt
- If the tool struggles with the two-column layout, generate each half separately (one prompt per `### HALF` section) and place them side by side in the slide.
- The UNC paths (`\\network-share\source`) are illustrative — swap in your real network location naming if you prefer.
- Color key and edge-case wording are grounded in the current implementation (round-robin scheduler, max-3 retries, 520 MB / 5-file batching, 0-byte skip + temp-file rename atomicity).
