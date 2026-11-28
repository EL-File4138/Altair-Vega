import type { PersistedReceivedFile, PersistedReceivedFileChunk } from './types'
import { makeChunkKey, chunkCount } from './format'

const STORAGE_DB_NAME = 'altair-vega-web'
const STORAGE_DB_VERSION = 2
const RECEIVED_FILE_STORE = 'received-files'
const RECEIVED_FILE_CHUNK_STORE = 'received-file-chunks'

let cachedDbPromise: Promise<IDBDatabase> | null = null

function openStorage(): Promise<IDBDatabase> {
  if (cachedDbPromise) {
    return cachedDbPromise
  }
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(STORAGE_DB_NAME, STORAGE_DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(RECEIVED_FILE_STORE)) {
        db.createObjectStore(RECEIVED_FILE_STORE, { keyPath: 'storageKey' })
      }
      if (!db.objectStoreNames.contains(RECEIVED_FILE_CHUNK_STORE)) {
        const chunkStore = db.createObjectStore(RECEIVED_FILE_CHUNK_STORE, {
          keyPath: 'chunkKey',
        })
        chunkStore.createIndex('storageKey', 'storageKey', { unique: false })
      }
    }
    request.onerror = () => {
      cachedDbPromise = null
      reject(request.error ?? new Error('failed to open IndexedDB'))
    }
    request.onblocked = () => {
      cachedDbPromise = null
      reject(new Error('IndexedDB open blocked'))
    }
    request.onsuccess = () => {
      const db = request.result
      db.onclose = () => {
        if (cachedDbPromise === promise) cachedDbPromise = null
      }
      db.onversionchange = () => {
        db.close()
        if (cachedDbPromise === promise) cachedDbPromise = null
      }
      resolve(db)
    }
  })
  cachedDbPromise = promise
  return promise
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    request.onsuccess = () => resolve(request.result)
  })
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

export async function listReceivedFiles(): Promise<PersistedReceivedFile[]> {
  const db = await openStorage()
  const tx = db.transaction(RECEIVED_FILE_STORE, 'readonly')
  const store = tx.objectStore(RECEIVED_FILE_STORE)
  const rows = await requestToPromise<PersistedReceivedFile[]>(store.getAll())
  await transactionDone(tx)
  return rows.sort((a, b) => a.storedAt - b.storedAt)
}

export async function loadReceivedFileManifest(storageKey: string): Promise<PersistedReceivedFile | null> {
  const db = await openStorage()
  const tx = db.transaction(RECEIVED_FILE_STORE, 'readonly')
  const store = tx.objectStore(RECEIVED_FILE_STORE)
  const row = await requestToPromise<PersistedReceivedFile | undefined>(store.get(storageKey))
  await transactionDone(tx)
  return row ?? null
}

export async function storeReceivedManifest(record: PersistedReceivedFile): Promise<void> {
  const db = await openStorage()
  const tx = db.transaction(RECEIVED_FILE_STORE, 'readwrite')
  tx.objectStore(RECEIVED_FILE_STORE).put(record)
  await transactionDone(tx)
}

export async function storeReceivedChunk(
  record: PersistedReceivedFile,
  chunk: PersistedReceivedFileChunk,
): Promise<void> {
  const db = await openStorage()
  const tx = db.transaction([RECEIVED_FILE_STORE, RECEIVED_FILE_CHUNK_STORE], 'readwrite')
  tx.objectStore(RECEIVED_FILE_STORE).put(record)
  tx.objectStore(RECEIVED_FILE_CHUNK_STORE).put(chunk)
  await transactionDone(tx)
}

export async function storeReceivedChunkAtomic(input: {
  storageKey: string
  transferId: number
  endpointId: string
  name: string
  sizeBytes: number
  chunkSizeBytes: number
  chunkIndex: number
  chunkBytes: number
  hashHex: string
  mimeType: string
  bytes: ArrayBuffer
}): Promise<PersistedReceivedFile> {
  const db = await openStorage()
  const chunkKey = makeChunkKey(input.storageKey, input.chunkIndex)
  return new Promise<PersistedReceivedFile>((resolve, reject) => {
    const tx = db.transaction([RECEIVED_FILE_STORE, RECEIVED_FILE_CHUNK_STORE], 'readwrite', {
      durability: 'relaxed',
    })
    const manifestStore = tx.objectStore(RECEIVED_FILE_STORE)
    const chunkStore = tx.objectStore(RECEIVED_FILE_CHUNK_STORE)

    let existingManifest: PersistedReceivedFile | undefined
    let hasExistingChunk = false
    let readsDone = 0
    let savedRecord: PersistedReceivedFile | null = null

    const maybeWrite = () => {
      readsDone += 1
      if (readsDone < 2) return
      const bytesComplete = (existingManifest?.bytesComplete ?? 0) + (hasExistingChunk ? 0 : input.chunkBytes)
      const record: PersistedReceivedFile = {
        storageKey: input.storageKey,
        transferId: input.transferId,
        endpointId: input.endpointId,
        name: input.name,
        sizeBytes: input.sizeBytes,
        bytesComplete,
        chunkSizeBytes: input.chunkSizeBytes,
        hashHex: input.hashHex,
        mimeType: input.mimeType,
        storedAt: existingManifest?.storedAt ?? Date.now(),
        completed: bytesComplete >= input.sizeBytes,
      }
      const chunk: PersistedReceivedFileChunk = {
        chunkKey,
        storageKey: input.storageKey,
        chunkIndex: input.chunkIndex,
        chunkBytes: input.chunkBytes,
        bytes: input.bytes,
      }
      savedRecord = record
      manifestStore.put(record)
      chunkStore.put(chunk)
    }

    const manifestReq = manifestStore.get(input.storageKey)
    manifestReq.onsuccess = () => {
      existingManifest = manifestReq.result as PersistedReceivedFile | undefined
      maybeWrite()
    }
    const chunkReq = chunkStore.getKey(chunkKey)
    chunkReq.onsuccess = () => {
      hasExistingChunk = chunkReq.result !== undefined
      maybeWrite()
    }

    tx.oncomplete = () => {
      if (savedRecord) {
        resolve(savedRecord)
      } else {
        reject(new Error('IndexedDB chunk write completed without record'))
      }
    }
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

export async function loadReceivedFileChunks(storageKey: string): Promise<PersistedReceivedFileChunk[]> {
  const db = await openStorage()
  const tx = db.transaction(RECEIVED_FILE_CHUNK_STORE, 'readonly')
  const store = tx.objectStore(RECEIVED_FILE_CHUNK_STORE)
  const index = store.index('storageKey')
  const rows = await requestToPromise<PersistedReceivedFileChunk[]>(index.getAll(storageKey))
  await transactionDone(tx)
  return rows.sort((a, b) => a.chunkIndex - b.chunkIndex)
}

export async function loadReceivedChunk(
  storageKey: string,
  chunkIndex: number,
): Promise<PersistedReceivedFileChunk | null> {
  const db = await openStorage()
  const tx = db.transaction(RECEIVED_FILE_CHUNK_STORE, 'readonly')
  const store = tx.objectStore(RECEIVED_FILE_CHUNK_STORE)
  const row = await requestToPromise<PersistedReceivedFileChunk | undefined>(
    store.get(makeChunkKey(storageKey, chunkIndex)),
  )
  await transactionDone(tx)
  return row ?? null
}

export async function deleteReceivedFile(storageKey: string): Promise<void> {
  const db = await openStorage()
  const tx = db.transaction([RECEIVED_FILE_STORE, RECEIVED_FILE_CHUNK_STORE], 'readwrite')
  tx.objectStore(RECEIVED_FILE_STORE).delete(storageKey)
  const chunkStore = tx.objectStore(RECEIVED_FILE_CHUNK_STORE)
  const index = chunkStore.index('storageKey')
  const rows = await requestToPromise<PersistedReceivedFileChunk[]>(index.getAll(storageKey))
  for (const row of rows) {
    chunkStore.delete(row.chunkKey)
  }
  await transactionDone(tx)
}

export async function getResumeInfo(
  storageKey: string,
  sizeBytes: number,
  chunkSizeBytes: number,
): Promise<{ localBytes: number; missingRanges: Array<{ start: number; end: number }> }> {
  const manifest = await loadReceivedFileManifest(storageKey)
  if (!manifest) {
    return {
      localBytes: 0,
      missingRanges: chunkCount(sizeBytes, chunkSizeBytes) === 0
        ? []
        : [{ start: 0, end: chunkCount(sizeBytes, chunkSizeBytes) }],
    }
  }

  const chunks = await loadReceivedFileChunks(storageKey)
  const present = new Set(chunks.map((chunk) => chunk.chunkIndex))
  const totalChunks = chunkCount(sizeBytes, chunkSizeBytes)
  const missingRanges: Array<{ start: number; end: number }> = []
  let rangeStart: number | null = null
  for (let index = 0; index < totalChunks; index += 1) {
    if (!present.has(index)) {
      rangeStart ??= index
      continue
    }
    if (rangeStart != null) {
      missingRanges.push({ start: rangeStart, end: index })
      rangeStart = null
    }
  }
  if (rangeStart != null) {
    missingRanges.push({ start: rangeStart, end: totalChunks })
  }
  return {
    localBytes: manifest.bytesComplete,
    missingRanges,
  }
}

export async function clearAllStoredFiles(): Promise<void> {
  const db = await openStorage()
  const tx = db.transaction([RECEIVED_FILE_STORE, RECEIVED_FILE_CHUNK_STORE], 'readwrite')
  tx.objectStore(RECEIVED_FILE_STORE).clear()
  tx.objectStore(RECEIVED_FILE_CHUNK_STORE).clear()
  await transactionDone(tx)
}
