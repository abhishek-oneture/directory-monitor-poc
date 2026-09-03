import { describe, it, expect, beforeEach } from "vitest";
import {
  saveDirectoryHandle,
  getDirectoryHandle,
  clearDirectoryHandle,
} from "../src/services/database.js";

// ---------------------------------------------------------------------------
// Minimal in-memory mock of the IndexedDB API.
//
// jsdom does not implement IndexedDB at all, so database.js's calls to the
// global `indexedDB` need a stand-in. This mock only implements the surface
// area database.js actually uses (open/onupgradeneeded, transaction,
// objectStore, put/get/delete/clear) - just enough to let
// saveDirectoryHandle/getDirectoryHandle/clearDirectoryHandle round-trip a
// value through a store, exactly like the real API would.
// ---------------------------------------------------------------------------

class FakeIDBRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
  }

  _succeed(result) {
    this.result = result;
    queueMicrotask(() => this.onsuccess && this.onsuccess({ target: this }));
  }
}

class FakeObjectStore {
  constructor(dataMap) {
    this.dataMap = dataMap;
  }

  put(value, key) {
    const request = new FakeIDBRequest();
    this.dataMap.set(key, value);
    request._succeed(undefined);
    return request;
  }

  get(key) {
    const request = new FakeIDBRequest();
    request._succeed(this.dataMap.get(key));
    return request;
  }

  delete(key) {
    const request = new FakeIDBRequest();
    this.dataMap.delete(key);
    request._succeed(undefined);
    return request;
  }

  clear() {
    const request = new FakeIDBRequest();
    this.dataMap.clear();
    request._succeed(undefined);
    return request;
  }
}

class FakeIDBDatabase {
  constructor() {
    this._stores = new Map();
    this.objectStoreNames = {
      contains: (name) => this._stores.has(name),
    };
  }

  createObjectStore(name) {
    this._stores.set(name, new Map());
    return new FakeObjectStore(this._stores.get(name));
  }

  transaction(storeNames) {
    const db = this;
    return {
      objectStore(name) {
        return new FakeObjectStore(db._stores.get(name));
      },
    };
  }
}

class FakeIndexedDB {
  constructor() {
    this._databases = new Map();
  }

  open(name) {
    const request = new FakeIDBRequest();
    queueMicrotask(() => {
      let database = this._databases.get(name);
      const isNew = !database;
      if (isNew) {
        database = new FakeIDBDatabase();
        this._databases.set(name, database);
      }

      request.result = database;

      if (isNew && request.onupgradeneeded) {
        request.onupgradeneeded({ target: request });
      }

      if (request.onsuccess) request.onsuccess({ target: request });
    });
    return request;
  }
}

globalThis.indexedDB = new FakeIndexedDB();

function makeFakeDirectoryHandle(name = "test-folder") {
  return {
    name,
    kind: "directory",
  };
}

describe("database: saveDirectoryHandle / getDirectoryHandle / clearDirectoryHandle", () => {
  beforeEach(async () => {
    // Reset the dedicated "directoryHandle" key between tests so each test
    // starts from a clean, unpersisted state.
    await clearDirectoryHandle();
  });

  it("getDirectoryHandle resolves null when no handle has ever been saved", async () => {
    const handle = await getDirectoryHandle();
    expect(handle).toBeNull();
  });

  it("round-trips a saved handle: saveDirectoryHandle then getDirectoryHandle returns the same value", async () => {
    const fakeHandle = makeFakeDirectoryHandle("my-folder");

    await saveDirectoryHandle(fakeHandle);
    const restored = await getDirectoryHandle();

    expect(restored).toEqual(fakeHandle);
  });

  it("saveDirectoryHandle overwrites any previously saved handle", async () => {
    await saveDirectoryHandle(makeFakeDirectoryHandle("first-folder"));
    await saveDirectoryHandle(makeFakeDirectoryHandle("second-folder"));

    const restored = await getDirectoryHandle();
    expect(restored.name).toBe("second-folder");
  });

  it("clearDirectoryHandle removes the persisted handle so getDirectoryHandle resolves null again", async () => {
    await saveDirectoryHandle(makeFakeDirectoryHandle("to-be-cleared"));
    expect(await getDirectoryHandle()).not.toBeNull();

    await clearDirectoryHandle();

    expect(await getDirectoryHandle()).toBeNull();
  });
});
