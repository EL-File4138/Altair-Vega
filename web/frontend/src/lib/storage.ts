import type { PersistedReceivedFile, PersistedReceivedFileChunk } from './types'
import { makeChunkKey, chunkCount } from './format'

const STORAGE_DB_NAME = 'altair-vega-web'
const STORAGE_DB_VERSION = 2
const RECEIVED_FILE_STORE = 'received-files'
const RECEIVED_FILE_CHUNK_STORE = 'received-file-chunks'

let cachedDbPromise: Promise<IDBDatabase> | null = null

export type StoreChunkInput = {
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
}

function openStorage(): Promise<IDBDatabase> {
  if (cachedDbPromise) {
    return cachedDbPromise
  }
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false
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
      if (cachedDbPromise === promise) cachedDbPromise = null
      if (!settled) {
        settled = true
        reject(request.error ?? new Error('failed to open IndexedDB'))
      }
    }
    request.onblocked = () => {
      if (cachedDbPromise === promise) cachedDbPromise = null
      if (!settled) {
        settled = true
        reject(new Error('IndexedDB open blocked'))
      }
    }
    request.onsuccess = () => {
      const db = request.result
      if (settled) {
        db.close()
        return
      }
      settled = true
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

async function openTransaction(
  storeNames: string | string[],
  mode: IDBTransactionMode,
  options?: IDBTransactionOptions,
): Promise<IDBTransaction> {
  const db = await openStorage()
  try {
    return options ? db.transaction(storeNames, mode, options) : db.transaction(storeNames, mode)
  } catch (err) {
    if (err instanceof DOMException && err.name === 'InvalidStateError') {
      cachedDbPromise = null
      const reopened = await openStorage()
      return options
        ? reopened.transaction(storeNames, mode, options)
        : reopened.transaction(storeNames, mode)
    }
    throw err
  }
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
  const tx = await openTransaction(RECEIVED_FILE_STORE, 'readonly')
  const store = tx.objectStore(RECEIVED_FILE_STORE)
  const rows = await requestToPromise<PersistedReceivedFile[]>(store.getAll())
  await transactionDone(tx)
  return rows.sort((a, b) => a.storedAt - b.storedAt)
}

export async function loadReceivedFileManifest(storageKey: string): Promise<PersistedReceivedFile | null> {
  const tx = await openTransaction(RECEIVED_FILE_STORE, 'readonly')
  const store = tx.objectStore(RECEIVED_FILE_STORE)
  const row = await requestToPromise<PersistedReceivedFile | undefined>(store.get(storageKey))
  await transactionDone(tx)
  return row ?? null
}

export async function storeReceivedManifest(record: PersistedReceivedFile): Promise<void> {
  const tx = await openTransaction(RECEIVED_FILE_STORE, 'readwrite')
  tx.objectStore(RECEIVED_FILE_STORE).put(record)
  await transactionDone(tx)
}

export async function storeReceivedChunk(
  record: PersistedReceivedFile,
  chunk: PersistedReceivedFileChunk,
): Promise<void> {
  const tx = await openTransaction([RECEIVED_FILE_STORE, RECEIVED_FILE_CHUNK_STORE], 'readwrite')
  tx.objectStore(RECEIVED_FILE_STORE).put(record)
  tx.objectStore(RECEIVED_FILE_CHUNK_STORE).put(chunk)
  await transactionDone(tx)
}

export async function storeReceivedChunksBatch(
  inputs: StoreChunkInput[],
): Promise<PersistedReceivedFile[]> {
  if (inputs.length === 0) return []
  const tx = await openTransaction([RECEIVED_FILE_STORE, RECEIVED_FILE_CHUNK_STORE], 'readwrite', {
    durability: 'relaxed',
  })

  return new Promise<PersistedReceivedFile[]>((resolve, reject) => {
    const manifestStore = tx.objectStore(RECEIVED_FILE_STORE)
    const chunkStore = tx.objectStore(RECEIVED_FILE_CHUNK_STORE)

    const uniqueKeys = Array.from(new Set(inputs.map((item) => item.storageKey)))
    const existingManifests = new Map<string, PersistedReceivedFile | undefined>()
    const existingChunks = new Map<string, boolean>()
    const chunkKeys = inputs.map((item) => makeChunkKey(item.storageKey, item.chunkIndex))
    const uniqueChunkKeys = Array.from(new Set(chunkKeys))

    const totalReads = uniqueKeys.length + uniqueChunkKeys.length
    let readsDone = 0
    const savedRecords = new Map<string, PersistedReceivedFile>()

    const maybeWrite = () => {
      readsDone += 1
      if (readsDone < totalReads) return

      const seenInBatch = new Set<string>()
      const now = Date.now()
      for (let i = 0; i < inputs.length; i += 1) {
        const input = inputs[i]
        const chunkKey = chunkKeys[i]
        const current = savedRecords.get(input.storageKey) ?? existingManifests.get(input.storageKey)
        const alreadyStored = existingChunks.get(chunkKey) === true || seenInBatch.has(chunkKey)
        seenInBatch.add(chunkKey)

        const bytesComplete = (current?.bytesComplete ?? 0) + (alreadyStored ? 0 : input.chunkBytes)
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
          storedAt: current?.storedAt ?? now,
          completed: bytesComplete >= input.sizeBytes,
        }
        const chunk: PersistedReceivedFileChunk = {
          chunkKey,
          storageKey: input.storageKey,
          chunkIndex: input.chunkIndex,
          chunkBytes: input.chunkBytes,
          bytes: input.bytes,
        }
        savedRecords.set(input.storageKey, record)
        chunkStore.put(chunk)
      }

      for (const record of savedRecords.values()) {
        manifestStore.put(record)
      }
    }

    for (const storageKey of uniqueKeys) {
      const req = manifestStore.get(storageKey)
      req.onsuccess = () => {
        existingManifests.set(storageKey, req.result as PersistedReceivedFile | undefined)
        maybeWrite()
      }
    }
    for (const chunkKey of uniqueChunkKeys) {
      const req = chunkStore.getKey(chunkKey)
      req.onsuccess = () => {
        existingChunks.set(chunkKey, req.result !== undefined)
        maybeWrite()
      }
    }

    tx.oncomplete = () => resolve(Array.from(savedRecords.values()))
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

export async function storeReceivedChunkAtomic(
  input: StoreChunkInput,
): Promise<PersistedReceivedFile> {
  const [record] = await storeReceivedChunksBatch([input])
  if (!record) {
    throw new Error('IndexedDB chunk write completed without record')
  }
  return record
}

export async function loadReceivedFileChunks(storageKey: string): Promise<PersistedReceivedFileChunk[]> {
  const tx = await openTransaction(RECEIVED_FILE_CHUNK_STORE, 'readonly')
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
  const tx = await openTransaction(RECEIVED_FILE_CHUNK_STORE, 'readonly')
  const store = tx.objectStore(RECEIVED_FILE_CHUNK_STORE)
  const row = await requestToPromise<PersistedReceivedFileChunk | undefined>(
    store.get(makeChunkKey(storageKey, chunkIndex)),
  )
  await transactionDone(tx)
  return row ?? null
}

export async function deleteReceivedFile(storageKey: string): Promise<void> {
  const tx = await openTransaction([RECEIVED_FILE_STORE, RECEIVED_FILE_CHUNK_STORE], 'readwrite')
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
  const tx = await openTransaction([RECEIVED_FILE_STORE, RECEIVED_FILE_CHUNK_STORE], 'readwrite')
  tx.objectStore(RECEIVED_FILE_STORE).clear()
  tx.objectStore(RECEIVED_FILE_CHUNK_STORE).clear()
  await transactionDone(tx)
}
