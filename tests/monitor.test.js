import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { compareSnapshots } from '../src/utils/monitor.js'

// ---- Helpers ----

/** Builds a snapshot Map from a plain object of path -> { size, lastModified }. */
function toSnapshotMap(obj) {
  const map = new Map()
  for (const [path, meta] of Object.entries(obj)) {
    map.set(path, { path, name: path, size: meta.size, lastModified: meta.lastModified })
  }
  return map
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

describe('monitor.compareSnapshots (Preservation - Property 2)', () => {
  // Requirements: 3.3 - live detection via compareSnapshots is unaffected by
  // anything related to mount-time handle restoration (the function takes no
  // such input at all, so this documents/locks in the pure, unaffected contract).

  it('example: classifies added, modified, and deleted files correctly', () => {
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
    expect(result.modified.map((f) => f.path)).toEqual(['changed.txt'])
    expect(result.deleted.map((f) => f.path)).toEqual(['removed.txt'])
  })

  it('example: empty snapshots produce no changes', () => {
    const result = compareSnapshots(new Map(), new Map())
    expect(result).toEqual({ added: [], modified: [], deleted: [] })
  })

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

  it('property: a path present in both is modified iff size or lastModified differs', () => {
    fc.assert(
      fc.property(snapshotObjArb, snapshotObjArb, (prevObj, currObj) => {
        const prev = toSnapshotMap(prevObj)
        const curr = toSnapshotMap(currObj)
        const { modified } = compareSnapshots(prev, curr)
        const modifiedPaths = new Set(modified.map((f) => f.path))

        for (const path of Object.keys(currObj)) {
          if (!Object.prototype.hasOwnProperty.call(prevObj, path)) continue // added, not modified
          const prevMeta = prevObj[path]
          const currMeta = currObj[path]
          const shouldBeModified =
            prevMeta.size !== currMeta.size ||
            prevMeta.lastModified !== currMeta.lastModified

          expect(modifiedPaths.has(path)).toBe(shouldBeModified)
        }
      })
    )
  })

  it('property: added + modified + deleted counts never exceed the union of both snapshots\' keys', () => {
    fc.assert(
      fc.property(snapshotObjArb, snapshotObjArb, (prevObj, currObj) => {
        const prev = toSnapshotMap(prevObj)
        const curr = toSnapshotMap(currObj)
        const { added, modified, deleted } = compareSnapshots(prev, curr)

        const unionSize = new Set([...Object.keys(prevObj), ...Object.keys(currObj)]).size
        expect(added.length + modified.length + deleted.length).toBeLessThanOrEqual(unionSize)
      })
    )
  })

  it('property: result is unaffected by object identity of the snapshots (no hidden mount-time state)', () => {
    // compareSnapshots takes only the two snapshots as input - there is no
    // reference to directoryHandleRef, isMonitoring, or any restoration branch.
    // Calling it twice with structurally-equal-but-distinct Map instances must
    // yield structurally-equal results.
    fc.assert(
      fc.property(snapshotObjArb, snapshotObjArb, (prevObj, currObj) => {
        const resultA = compareSnapshots(toSnapshotMap(prevObj), toSnapshotMap(currObj))
        const resultB = compareSnapshots(toSnapshotMap(prevObj), toSnapshotMap(currObj))

        expect(resultA.added.map((f) => f.path).sort()).toEqual(
          resultB.added.map((f) => f.path).sort()
        )
        expect(resultA.modified.map((f) => f.path).sort()).toEqual(
          resultB.modified.map((f) => f.path).sort()
        )
        expect(resultA.deleted.map((f) => f.path).sort()).toEqual(
          resultB.deleted.map((f) => f.path).sort()
        )
      })
    )
  })
})
