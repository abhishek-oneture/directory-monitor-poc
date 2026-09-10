import { describe, it, expect, vi } from 'vitest'
import fc from 'fast-check'
import {
  compareSnapshots,
  resolveAmbiguousByHash,
} from '../src/utils/monitor.js'

// ---- Helpers ----

/** Builds a snapshot Map from a plain object of path -> { size, lastModified, content? }. */
function toSnapshotMap(obj) {
  const map = new Map()
  const encoder = new TextEncoder()
  for (const [path, meta] of Object.entries(obj)) {
    const entry = {
      path,
      name: path,
      size: meta.size,
      lastModified: meta.lastModified,
    }
    // When `content` is provided, attach a File-like object exposing
    // arrayBuffer() so the hash-resolution phase can hash real bytes.
    if (meta.content !== undefined) {
      const bytes = encoder.encode(meta.content)
      entry.file = { arrayBuffer: async () => bytes.buffer.slice(0) }
    }
    map.set(path, entry)
  }
  return map
}

/** Runs the full two-phase diff (cheap metadata + selective hashing). */
async function diff(prev, curr, hashCache = new Map()) {
  const changes = compareSnapshots(prev, curr)
  await resolveAmbiguousByHash(changes.ambiguous, changes.modified, hashCache)
  return changes
}

const fileMetaArb = fc.record({
  size: fc.nat({ max: 10_000_000 }),
  lastModified: fc.nat({ max: 10_000_000_000 }),
})

const snapshotObjArb = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 12 }),
  fileMetaArb,
  { maxKeys: 15 }
)

describe('monitor.compareSnapshots (cheap metadata phase)', () => {
  it('example: classifies added, size-changed (modified), and deleted files correctly', () => {
    const prev = toSnapshotMap({
      'kept.txt': { size: 10, lastModified: 100 },
      'changed.txt': { size: 20, lastModified: 200 },
      'removed.txt': { size: 30, lastModified: 300 },
    })
    const curr = toSnapshotMap({
      'kept.txt': { size: 10, lastModified: 100 },
      'changed.txt': { size: 25, lastModified: 200 },
      'new.txt': { size: 40, lastModified: 400 },
    })

    const result = compareSnapshots(prev, curr)

    expect(result.added.map((f) => f.path)).toEqual(['new.txt'])
    // Size changed => definitively modified, no hashing needed.
    expect(result.modified.map((f) => f.path)).toEqual(['changed.txt'])
    expect(result.deleted.map((f) => f.path)).toEqual(['removed.txt'])
    // Same-size files are deferred to the hash phase, not resolved here.
    expect(result.ambiguous.map((a) => a.currentFile.path)).toEqual(['kept.txt'])
  })

  it('example: empty snapshots produce no changes', () => {
    const result = compareSnapshots(new Map(), new Map())
    expect(result).toEqual({ added: [], modified: [], deleted: [], ambiguous: [] })
  })

  it('a size change is reported as modified WITHOUT being marked ambiguous (no hashing)', () => {
    const prev = toSnapshotMap({ 'a.bin': { size: 100, lastModified: 1 } })
    const curr = toSnapshotMap({ 'a.bin': { size: 200, lastModified: 1 } })

    const result = compareSnapshots(prev, curr)

    expect(result.modified.map((f) => f.path)).toEqual(['a.bin'])
    expect(result.ambiguous).toEqual([])
  })

  it('a same-size file is deferred to the ambiguous set regardless of lastModified', () => {
    const prev = toSnapshotMap({ 'a.bin': { size: 100, lastModified: 1 } })
    const curr = toSnapshotMap({ 'a.bin': { size: 100, lastModified: 999 } })

    const result = compareSnapshots(prev, curr)

    expect(result.modified).toEqual([])
    expect(result.ambiguous.map((a) => a.currentFile.path)).toEqual(['a.bin'])
  })
})

describe('monitor: two-phase diff (metadata + selective hashing)', () => {
  it('regression: an in-place edit with unchanged size AND lastModified is detected as modified via content hash', async () => {
    // The core bug: overwriting a file without changing its byte length or
    // modification timestamp used to be invisible, so it never re-uploaded.
    const prev = toSnapshotMap({
      'doc.txt': { size: 5, lastModified: 500, content: 'aaaaa' },
    })
    const curr = toSnapshotMap({
      'doc.txt': { size: 5, lastModified: 500, content: 'bbbbb' },
    })

    const result = await diff(prev, curr)

    expect(result.modified.map((f) => f.path)).toEqual(['doc.txt'])
    expect(result.added).toEqual([])
    expect(result.deleted).toEqual([])
  })

  it('does not flag a same-size file as modified when its content is identical, even if lastModified differs', async () => {
    const prev = toSnapshotMap({
      'doc.txt': { size: 5, lastModified: 500, content: 'hello' },
    })
    const curr = toSnapshotMap({
      'doc.txt': { size: 5, lastModified: 999, content: 'hello' },
    })

    const result = await diff(prev, curr)

    expect(result.modified).toEqual([])
  })

  it('falls back to lastModified for same-size files when hashing is unavailable (no file bytes)', async () => {
    // No `content` => no arrayBuffer => computeContentHash returns null, so
    // the resolver falls back to the lastModified signal.
    const prev = toSnapshotMap({ 'doc.txt': { size: 5, lastModified: 500 } })
    const curr = toSnapshotMap({ 'doc.txt': { size: 5, lastModified: 999 } })

    const result = await diff(prev, curr)

    expect(result.modified.map((f) => f.path)).toEqual(['doc.txt'])
  })

  it('reuses cached hashes: an unchanged file is hashed at most once across ticks', async () => {
    const encoder = new TextEncoder()
    const bytes = encoder.encode('stable')
    const arrayBuffer = vi.fn(async () => bytes.buffer.slice(0))

    // Same file object (same path/size/lastModified) across two ticks.
    const makeSnapshot = () => {
      const m = new Map()
      m.set('doc.txt', {
        path: 'doc.txt',
        name: 'doc.txt',
        size: 6,
        lastModified: 500,
        file: { arrayBuffer },
      })
      return m
    }

    const hashCache = new Map()

    // Tick 1: prev vs curr, both same-size => ambiguous => hashed.
    await diff(makeSnapshot(), makeSnapshot(), hashCache)
    const callsAfterFirst = arrayBuffer.mock.calls.length

    // Tick 2: metadata unchanged => cache hit for both sides => no new hashing.
    await diff(makeSnapshot(), makeSnapshot(), hashCache)
    const callsAfterSecond = arrayBuffer.mock.calls.length

    expect(callsAfterSecond).toBe(callsAfterFirst)
  })

  it('worst case: same size but lastModified changes every tick forces a re-hash, yet identical content is still NOT flagged as modified', async () => {
    // Documents the one case the cache cannot help: size stays the same while
    // lastModified jitters each tick, so the cache misses and the file is
    // re-hashed. The result must still be correct (identical bytes => not
    // modified) even though we paid to hash.
    const encoder = new TextEncoder()
    const bytes = encoder.encode('stable')
    const arrayBuffer = vi.fn(async () => bytes.buffer.slice(0))

    // `lastModified` advances each call so the cache key never matches.
    let mtime = 0
    const makeSnapshot = () => {
      mtime += 1
      const m = new Map()
      m.set('doc.txt', {
        path: 'doc.txt',
        name: 'doc.txt',
        size: 6,
        lastModified: mtime,
        file: { arrayBuffer },
      })
      return m
    }

    const hashCache = new Map()

    const first = await diff(makeSnapshot(), makeSnapshot(), hashCache)
    const callsAfterFirst = arrayBuffer.mock.calls.length

    const second = await diff(makeSnapshot(), makeSnapshot(), hashCache)
    const callsAfterSecond = arrayBuffer.mock.calls.length

    // Cache could not be reused: the second tick incurred fresh hash calls.
    expect(callsAfterSecond).toBeGreaterThan(callsAfterFirst)
    // ...but content never changed, so nothing is reported as modified.
    expect(first.modified).toEqual([])
    expect(second.modified).toEqual([])
  })
})

describe('monitor.compareSnapshots (properties)', () => {
  it('property: every path in curr but not prev is classified as added, and only those', () => {
    fc.assert(
      fc.property(snapshotObjArb, snapshotObjArb, (prevObj, currObj) => {
        const prev = toSnapshotMap(prevObj)
        const curr = toSnapshotMap(currObj)
        const { added } = compareSnapshots(prev, curr)

        const expectedAddedPaths = new Set(
          Object.keys(currObj).filter(
            (path) => !Object.prototype.hasOwnProperty.call(prevObj, path)
          )
        )

        expect(new Set(added.map((f) => f.path))).toEqual(expectedAddedPaths)
      })
    )
  })

  it('property: every path in prev but not curr is classified as deleted, and only those', () => {
    fc.assert(
      fc.property(snapshotObjArb, snapshotObjArb, (prevObj, currObj) => {
        const prev = toSnapshotMap(prevObj)
        const curr = toSnapshotMap(currObj)
        const { deleted } = compareSnapshots(prev, curr)

        const expectedDeletedPaths = new Set(
          Object.keys(prevObj).filter(
            (path) => !Object.prototype.hasOwnProperty.call(currObj, path)
          )
        )

        expect(new Set(deleted.map((f) => f.path))).toEqual(expectedDeletedPaths)
      })
    )
  })

  it('property: a path present in both with a DIFFERENT size is modified; a same-size path is deferred to ambiguous', () => {
    fc.assert(
      fc.property(snapshotObjArb, snapshotObjArb, (prevObj, currObj) => {
        const prev = toSnapshotMap(prevObj)
        const curr = toSnapshotMap(currObj)
        const { modified, ambiguous } = compareSnapshots(prev, curr)
        const modifiedPaths = new Set(modified.map((f) => f.path))
        const ambiguousPaths = new Set(ambiguous.map((a) => a.currentFile.path))

        for (const path of Object.keys(currObj)) {
          if (!Object.prototype.hasOwnProperty.call(prevObj, path)) continue // added
          const sizeChanged = prevObj[path].size !== currObj[path].size
          expect(modifiedPaths.has(path)).toBe(sizeChanged)
          expect(ambiguousPaths.has(path)).toBe(!sizeChanged)
        }
      })
    )
  })

  it("property: added + modified + deleted + ambiguous counts never exceed the union of both snapshots' keys", () => {
    fc.assert(
      fc.property(snapshotObjArb, snapshotObjArb, (prevObj, currObj) => {
        const prev = toSnapshotMap(prevObj)
        const curr = toSnapshotMap(currObj)
        const { added, modified, deleted, ambiguous } = compareSnapshots(prev, curr)

        const unionSize = new Set([...Object.keys(prevObj), ...Object.keys(currObj)]).size
        expect(
          added.length + modified.length + deleted.length + ambiguous.length
        ).toBeLessThanOrEqual(unionSize)
      })
    )
  })
})
