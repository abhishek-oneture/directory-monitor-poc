import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import express from "express";
import fs from "fs";
import path from "path";
import downloadRouter from "../backend/routes/download.js";
import { API_CONFIG } from "../backend/config.js";

// ---------------------------------------------------------------------------
// Task 1, sub-test (a): Directory mismatch exploration test
//
// design.md's isBugCondition(input): the download route resolves file paths
// against its own hardcoded DEFAULT_DOWNLOAD_SOURCE_DIR constant
// ("test_destination") instead of the directory the WebSocket file-listing
// logic actually uses (API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR, "test_source").
//
// This test seeds a real file into API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR
// (the directory the listing logic uses) and requests it via the route's
// GET /api/download_to_staging-from-disk/:fileName endpoint.
//
// EXPECTED ON UNFIXED CODE: 404 "File not found" - this is the bug.
// EXPECTED AFTER THE FIX (task 3): 200 with the file's correct bytes.
//
// DO NOT attempt to fix the route here if this test fails on unfixed code -
// that failure is the desired outcome, confirming the bug exists.
// ---------------------------------------------------------------------------

const SOURCE_DIR = API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR;
const TEST_FILE_NAME = "exploration-directory-mismatch.txt";
const TEST_FILE_CONTENTS = "hello from test_source - directory mismatch exploration test";

let server;
let baseUrl;

beforeAll(async () => {
  const app = express();
  app.use("/api", downloadRouter);

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      const { port } = server.address();
      baseUrl = `http://localhost:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  if (!fs.existsSync(SOURCE_DIR)) {
    fs.mkdirSync(SOURCE_DIR, { recursive: true });
  }
  fs.writeFileSync(path.join(SOURCE_DIR, TEST_FILE_NAME), TEST_FILE_CONTENTS);
});

afterEach(() => {
  const filePath = path.join(SOURCE_DIR, TEST_FILE_NAME);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
});

// ---------------------------------------------------------------------------
// Task 2: Preservation test - GET /api/download_to_staging-files listing
// metadata shape (name, fileSize, lastModified, downloadLink) must remain
// unchanged by the fix (design.md Requirement 3.4).
//
// NOTE: this route currently reads from its own local (buggy,
// "test_destination") constant on unfixed code, and from
// API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR ("test_source") after the fix
// (task 3). This test is scoped to the *shape* of whatever it returns, not
// which directory it reads from (that's covered by the sub-test (a)
// exploration/fix-verification tests instead) - so it seeds a file directly
// into the legacy local directory the unfixed route currently reads from,
// and re-targets that seed to SOURCE_DIR once the fix lands (task 3.3 will
// re-run this same test unchanged; both directories are seeded here to keep
// it valid before and after the fix).
// ---------------------------------------------------------------------------
describe("Preservation: GET /api/download_to_staging-files listing metadata shape", () => {
  const LEGACY_LOCAL_DIR = "C:\\React Apps\\test_destination";
  const LISTING_TEST_FILE_NAME = "preservation-listing-shape.txt";
  const LISTING_TEST_FILE_CONTENTS = "listing shape preservation contents";

  beforeEach(() => {
    for (const dir of [SOURCE_DIR, LEGACY_LOCAL_DIR]) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(path.join(dir, LISTING_TEST_FILE_NAME), LISTING_TEST_FILE_CONTENTS);
    }
  });

  afterEach(() => {
    for (const dir of [SOURCE_DIR, LEGACY_LOCAL_DIR]) {
      const filePath = path.join(dir, LISTING_TEST_FILE_NAME);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
  });

  it("reports name, fileSize, lastModified, and downloadLink for each file listed", async () => {
    const response = await fetch(`${baseUrl}/api/download_to_staging-files`);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(Array.isArray(body)).toBe(true);

    const entry = body.find((f) => f.name === LISTING_TEST_FILE_NAME);
    expect(entry).toBeDefined();
    expect(typeof entry.name).toBe("string");
    expect(typeof entry.fileSize).toBe("number");
    expect(typeof entry.lastModified).toBe("number");
    expect(typeof entry.downloadLink).toBe("string");
    expect(entry.fileSize).toBe(LISTING_TEST_FILE_CONTENTS.length);
    expect(entry.downloadLink).toContain(encodeURIComponent(LISTING_TEST_FILE_NAME));
  });
});

// ---------------------------------------------------------------------------
// Task 6: Unit tests for the fixed download route.
// ---------------------------------------------------------------------------
describe("Unit: GET /api/download_to_staging-from-disk/:fileName (fixed route)", () => {
  it("returns 200 + correct bytes for a file that exists in API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR", async () => {
    const response = await fetch(
      `${baseUrl}/api/download_to_staging-from-disk/${encodeURIComponent(TEST_FILE_NAME)}`
    );

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toBe(TEST_FILE_CONTENTS);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("returns 404 for a file that does not exist in the source directory", async () => {
    const response = await fetch(
      `${baseUrl}/api/download_to_staging-from-disk/${encodeURIComponent("does-not-exist.txt")}`
    );
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body).toEqual({ success: false, message: "File not found" });
  });

  it("rejects a directory-traversal attack path with 403", async () => {
    const traversalPath = encodeURIComponent("..\\..\\..\\Windows\\System32\\drivers\\etc\\hosts");
    const response = await fetch(
      `${baseUrl}/api/download_to_staging-from-disk/${traversalPath}`
    );
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body).toEqual({ success: false, message: "Access denied" });
  });

  it("rejects a URL-encoded traversal attack path (../ variant) with 403", async () => {
    const traversalPath = "..%2F..%2F..%2Fetc%2Fpasswd";
    const response = await fetch(
      `${baseUrl}/api/download_to_staging-from-disk/${traversalPath}`
    );
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body).toEqual({ success: false, message: "Access denied" });
  });
});

describe("Task 1 sub-test (a) / Property 1: Bug Condition - download route directory mismatch", () => {
  it(
    "a file that exists in API_CONFIG.DEFAULT_DOWNLOAD_SOURCE_DIR (test_source, the listing " +
      "source dir) SHALL be served with 200 + correct bytes by its downloadLink " +
      "(design.md Property 1 / Requirement 2.1)",
    async () => {
      const response = await fetch(
        `${baseUrl}/api/download_to_staging-from-disk/${encodeURIComponent(TEST_FILE_NAME)}`
      );

      if (response.status !== 200) {
        const body = await response.json().catch(() => ({}));
        // Document the counterexample when the property does not hold
        // (expected on unfixed code, where the route resolves against its
        // own hardcoded test_destination constant instead of test_source).
        console.log(
          `[Exploration a] GET /api/download_to_staging-from-disk/${TEST_FILE_NAME} -> ` +
            `status=${response.status} body=${JSON.stringify(body)} ` +
            `(file demonstrably exists at ${path.join(SOURCE_DIR, TEST_FILE_NAME)})`
        );
      }

      // EXPECTED on unfixed code: FAILS (actual status is 404). This
      // failure IS the counterexample proving the bug exists - do not fix
      // the test or the code here.
      // EXPECTED after the fix (task 3): PASSES.
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toBe(TEST_FILE_CONTENTS);
    }
  );
});
