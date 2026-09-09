import '@testing-library/jest-dom/vitest'

// jsdom does not implement IndexedDB. App.jsx and the database service touch the
// global `indexedDB` during folder selection / state restore, which otherwise
// throws "indexedDB is not defined" in the App.* tests. fake-indexeddb/auto
// installs a spec-compliant in-memory implementation on the global scope.
import 'fake-indexeddb/auto'
