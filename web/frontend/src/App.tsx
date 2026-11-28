import { createEffect, createSignal, onMount, onCleanup, Show } from 'solid-js'
import {
  state,
  setNode,
  saveCode,
  setCode,
  setPairingMode,
  setPeerTransport,
  clearPeers,
  setConnectionState,
  setRoomConnection,
  upsertPeer,
  markPeerLeft,
  reconcileRoomPeers,
  setReceivedFiles,
  upsertReceivedFile,
  addChatMessage,
  updateFileInChat,
  clearChat,
  addToast,
  setSidebarOpen,
} from './lib/state'
import {
  spawnNode,
  normalizeBrowserEvent,
  extractReceivedChunk,
  persistReceivedChunkBatch,
  markReceivedFileCompleted,
} from './lib/wasm'
import { connectRoom } from './lib/rendezvous'
import { handleRelayPayload, requestResumeInfo } from './lib/resume'
import { listReceivedFiles, type StoreChunkInput } from './lib/storage'
import { makeStorageKey, fullMissingRanges, generateId } from './lib/format'
import { encodeMessageBody, type MessageRenderMode } from './lib/message-format'
import { generate_short_code, normalize_short_code } from './lib/short-code'
import { readPairingHashFromLocation } from './lib/local-pairing'
import { isWebRtcSignalPayload, RoomWebRtcManager } from './lib/webrtc'
import type { RendezvousEvent, RawBrowserEvent, BrowserEvent, PeerPath } from './lib/types'

import Header from './components/Header'
import CodeInput from './components/CodeInput'
import LocalPairing from './components/LocalPairing'
import PeerBanner from './components/PeerBanner'
import ChatThread from './components/ChatThread'
import ComposeBar from './components/ComposeBar'
import Toast from './components/Toast'
import SidebarFiles from './components/SidebarFiles'
import SidebarSettings from './components/SidebarSettings'

import './App.css'
import { diagnostic, recordDiagnostic, startDiagnostics, submitDiagnostics } from './lib/diagnostics'

const FILE_CHUNK_SIZE_BYTES = 256 * 1024
const CHUNK_BATCH_SIZE = 16
const CHUNK_FLUSH_DELAY_MS = 16

function rangeBytes(
  ranges: Array<{ start: number; end: number }>,
  sizeBytes: number,
  chunkSizeBytes: number,
): number {
  let total = 0
  for (const range of ranges) {
    for (let idx = range.start; idx < range.end; idx += 1) {
      const start = idx * chunkSizeBytes
      if (start >= sizeBytes) break
      total += Math.min(chunkSizeBytes, sizeBytes - start)
    }
  }
  return total
}

export default function App() {
  let announceTimer = 0
  let backdropTimer = 0
  let chunkFlushTimer = 0
  let stopDiagnostics: (() => void) | undefined
  const [renderSidebarBackdrop, setRenderSidebarBackdrop] = createSignal(state.sidebarOpen)
  const [chatDragDepth, setChatDragDepth] = createSignal(0)
  const [initialPairToken, setInitialPairToken] = createSignal<string | null>(null)
  const receiveStartTimes = new Map<string, number>()
  const receiveTransferredBytes = new Map<string, number>()
  let pendingChunks: StoreChunkInput[] = []
  let chunkFlushChain: Promise<void> = Promise.resolve()

  const flushPendingChunks = (): Promise<void> => {
    if (chunkFlushTimer) {
      window.clearTimeout(chunkFlushTimer)
      chunkFlushTimer = 0
    }
    if (pendingChunks.length === 0) {
      return chunkFlushChain
    }
    const batch = pendingChunks
    pendingChunks = []
    const run = chunkFlushChain.then(async () => {
      const files = await persistReceivedChunkBatch(batch)
      for (const file of files) {
        upsertReceivedFile(file)
        updateFileInChat(file.storageKey, { bytesComplete: file.bytesComplete, completed: file.completed })
      }
    })
    chunkFlushChain = run.catch(() => {})
    return run
  }

  const roomWebRtc = new RoomWebRtcManager(
    () => state.node,
    () => state.endpointId,
    () => (state.connectionState === 'connected' ? state.roomConnection : null),
    {
      onPeerOpen(peerEndpointId, icePair) {
        setPeerTransport(peerEndpointId, 'webrtc', icePair ?? null)
      },
      onPeerFallback(peerEndpointId) {
        setPeerTransport(peerEndpointId, null, null)
      },
    },
  )

  const selectedPeer = () => state.peers.find((peer) => peer.endpointId === state.selectedPeerId)
  const canSendToSelectedPeer = () => Boolean(state.selectedPeerId) && !selectedPeer()?.left

  function resolvePeerPath(node: any, peerId: string): PeerPath {
    try {
      const raw = node?.last_peer_path?.(peerId)
      if (raw === 'webrtc' || raw === 'relay' || raw === 'direct' || raw === 'unknown') {
        setPeerTransport(peerId, raw, raw === 'webrtc' ? undefined : null)
        return raw
      }
    } catch {
      // Ignore path lookup errors on invalid peer IDs.
    }
    return 'unknown'
  }

  onMount(async () => {
    stopDiagnostics = startDiagnostics()
    diagnostic('endpoint', 'start')
    document.documentElement.setAttribute('data-theme', state.theme)
    const pairHashToken = readPairingHashFromLocation()
    if (pairHashToken) {
      setPairingMode('webrtc-local')
      setInitialPairToken(pairHashToken)
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
    }
    const queryCode = new URLSearchParams(window.location.search).get('code')?.trim()
    if (queryCode) {
      try {
        setCode(normalize_short_code(queryCode))
      } catch {
        addToast('warning', 'Invalid code in link')
      }
    }
    try {
      const node = await spawnNode()
      diagnostic('endpoint', 'ok')
      void submitDiagnostics()
      setNode(node)
      const files = await listReceivedFiles()
      if (files.length > 0) setReceivedFiles(files)
      attachEventStream(node)
    } catch (err) {
      diagnostic('endpoint', 'failed')
      void submitDiagnostics('failure')
      setConnectionState('error')
      addToast('error', `Failed to start: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  onCleanup(() => {
    stopDiagnostics?.()
    if (announceTimer) window.clearInterval(announceTimer)
    if (backdropTimer) window.clearTimeout(backdropTimer)
    if (chunkFlushTimer) window.clearTimeout(chunkFlushTimer)
    roomWebRtc.closeAll()
    state.roomConnection?.close()
  })

  createEffect(() => {
    if (state.pairingMode === 'webrtc-local' || !state.roomConnection) {
      roomWebRtc.closeAll()
    }
  })

  createEffect(() => {
    if (backdropTimer) {
      window.clearTimeout(backdropTimer)
      backdropTimer = 0
    }

    if (state.sidebarOpen) {
      setRenderSidebarBackdrop(true)
      return
    }

    backdropTimer = window.setTimeout(() => {
      setRenderSidebarBackdrop(false)
      backdropTimer = 0
    }, 180)
  })

  function joinCode(rawCode: string) {
    let normalized: string
    try { normalized = normalize_short_code(rawCode) }
    catch { addToast('error', 'Invalid code format'); return }
    saveCode(normalized)
    roomWebRtc.closeAll()
    receiveStartTimes.clear()
    receiveTransferredBytes.clear()
    clearPeers()
    clearChat()
    state.roomConnection?.close()
    if (announceTimer) { window.clearInterval(announceTimer); announceTimer = 0 }
    setConnectionState('connecting')
    diagnostic('rendezvous', 'start')

    const conn = connectRoom(normalized, state.endpointId, {
      onOpen() { diagnostic('rendezvous', 'ok'); setConnectionState('connected'); addToast('success', `Joined room`) },
      onEvent(event: RendezvousEvent) { handleRendezvousEvent(event) },
      onClose(_code, reason) {
        roomWebRtc.closeAll()
        diagnostic('rendezvous', 'failed')
        void submitDiagnostics('failure')
        setConnectionState('fallback')
        addToast('warning', reason ?? 'Room service disconnected, using local fallback')
      },
      onError() { diagnostic('rendezvous', 'failed'); void submitDiagnostics('failure'); addToast('warning', 'Room service connection failed') },
      onReconnecting(_code, attempt, delayMs) {
        roomWebRtc.closeAll()
        diagnostic('rendezvous', 'retry', attempt)
        setConnectionState('reconnecting')
        addToast('warning', `Reconnecting to room service (${attempt}) in ${Math.round(delayMs / 1000)}s`)
      },
      onFallbackPresence(endpointId, announcedAt) {
        setConnectionState('fallback')
        if (upsertPeer(endpointId, announcedAt)) addToast('info', 'Peer discovered')
      },
      onFallbackRelayUnavailable() { addToast('warning', 'Resume not available in local fallback mode') },
    })
    setRoomConnection(conn)
  }

  function handleRendezvousEvent(event: RendezvousEvent) {
    switch (event.type) {
      case 'snapshot':
        reconcileRoomPeers(event.peers)
        roomWebRtc.syncPeers(event.peers)
        break
      case 'peer-joined':
        if (upsertPeer(event.endpointId, event.connectedAt, event.peerType, event.label)) addToast('info', 'Peer joined')
        roomWebRtc.handlePeerJoined(event.endpointId, event.peerType)
        break
      case 'peer-left':
        roomWebRtc.handlePeerLeft(event.endpointId)
        if (markPeerLeft(event.endpointId)) addToast('info', 'Peer left')
        break
      case 'relay':
        if (isWebRtcSignalPayload(event.payload)) {
          void roomWebRtc.handleSignal(event.fromEndpointId, event.payload)
        } else {
          void handleRelayPayload(event.fromEndpointId, event.payload, state.roomConnection)
        }
        break
    }
  }

  async function attachEventStream(node: any) {
    const reader = node.events().getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && typeof value === 'object' && value.type === 'diagnostic') {
        recordDiagnostic(value.event)
        continue
      }
      await handleBrowserEvent(normalizeBrowserEvent(value as RawBrowserEvent), node)
    }
  }

  async function handleBrowserEvent(event: BrowserEvent, node: any) {
    switch (event.type) {
      case 'ready': break
      case 'receivedMessage':
        if (state.pairingMode === 'webrtc-local') upsertPeer(event.endpointId, Date.now(), 'browser-web', 'Local peer')
        resolvePeerPath(node, event.endpointId)
        addChatMessage({ id: generateId(), direction: 'received', variant: 'text', peerEndpointId: event.endpointId, timestamp: Date.now(), text: event.body })
        break
      case 'sentMessage': break
      case 'receivedFileChunk': {
        if (state.pairingMode === 'webrtc-local') upsertPeer(event.endpointId, Date.now(), 'browser-web', 'Local peer')
        const transferKey = `${event.endpointId}:${event.transferId}`
        if (event.chunkIndex === 0 || !receiveStartTimes.has(transferKey)) {
          receiveStartTimes.set(transferKey, performance.now())
          if (event.chunkIndex === 0) {
            receiveTransferredBytes.set(transferKey, 0)
          }
        }
        receiveTransferredBytes.set(
          transferKey,
          (receiveTransferredBytes.get(transferKey) ?? 0) + event.chunkBytes,
        )
        const storageKey = makeStorageKey(event.endpointId, event.hashHex)
        if (event.chunkIndex === 0) {
          addChatMessage({ id: generateId(), direction: 'received', variant: 'file', peerEndpointId: event.endpointId, timestamp: Date.now(),
            fileTransfer: { name: event.name, sizeBytes: event.sizeBytes, bytesComplete: event.bytesComplete, hashHex: event.hashHex, mimeType: event.mimeType, completed: false, storageKey },
          })
        } else {
          updateFileInChat(storageKey, { bytesComplete: event.bytesComplete })
        }
        pendingChunks.push(extractReceivedChunk(event, node))
        if (pendingChunks.length >= CHUNK_BATCH_SIZE) {
          await flushPendingChunks()
        } else if (!chunkFlushTimer) {
          chunkFlushTimer = window.setTimeout(() => {
            chunkFlushTimer = 0
            void flushPendingChunks().catch((err) => {
              addToast('error', `Failed to save received chunk: ${err instanceof Error ? err.message : String(err)}`)
            })
          }, CHUNK_FLUSH_DELAY_MS)
        }
        break
      }
      case 'receivedFileCompleted': {
        await flushPendingChunks()
        const transferKey = `${event.endpointId}:${event.transferId}`
        const startedAt = receiveStartTimes.get(transferKey)
        const transferredBytes = receiveTransferredBytes.get(transferKey)
        receiveStartTimes.delete(transferKey)
        receiveTransferredBytes.delete(transferKey)
        const durationMs = startedAt !== undefined ? Math.max(1, Math.round(performance.now() - startedAt)) : undefined
        const path = resolvePeerPath(node, event.endpointId)
        recordDiagnostic({
          atMs: 0,
          stage: 'transfer',
          outcome: 'ok',
          path,
          ...(durationMs !== undefined ? { durationMs } : {}),
        })
        const file = await markReceivedFileCompleted(event)
        upsertReceivedFile(file)
        updateFileInChat(file.storageKey, {
          bytesComplete: file.sizeBytes,
          completed: true,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(transferredBytes !== undefined && transferredBytes > 0 ? { transferredBytes } : {}),
          path,
        })
        addToast('success', `Received ${event.name}`)
        break
      }
      case 'sentFileChunk':
        updateFileInChat(makeStorageKey(state.endpointId, event.hashHex), {
          bytesComplete: event.bytesComplete,
        })
        break
      case 'sentFile': addToast('success', `Sent ${event.name}`); break
      case 'error': addToast('error', event.message); break
    }
  }

  async function handleSendMessage(text: string, mode: MessageRenderMode) {
    if (!state.node || !canSendToSelectedPeer()) return
    const targetPeerId = state.selectedPeerId
    const body = encodeMessageBody(text, mode)
    diagnostic('transfer', 'start')
    try {
      await state.node.send_message(targetPeerId, body)
      const path = resolvePeerPath(state.node, targetPeerId)
      recordDiagnostic({ atMs: 0, stage: 'transfer', outcome: 'ok', path })
      addChatMessage({ id: generateId(), direction: 'sent', variant: 'text', peerEndpointId: targetPeerId, timestamp: Date.now(), text: body })
    } catch (err) {
      diagnostic('transfer', 'failed')
      void submitDiagnostics('failure')
      addToast('error', `Send failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function handleSendFile(file: File) {
    if (!state.node || !canSendToSelectedPeer()) return
    const targetPeerId = state.selectedPeerId
    diagnostic('transfer', 'start')
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const { hash_bytes_hex } = await import('altair-vega-browser')
      const hashHex = hash_bytes_hex(bytes)
      const storageKey = makeStorageKey(state.endpointId, hashHex)
      const mimeType = file.type || 'application/octet-stream'
      const blobUrl = URL.createObjectURL(file)
      addChatMessage({ id: generateId(), direction: 'sent', variant: 'file', peerEndpointId: targetPeerId, timestamp: Date.now(),
        fileTransfer: { name: file.name, sizeBytes: bytes.byteLength, bytesComplete: 0, hashHex, mimeType, completed: bytes.byteLength === 0, storageKey, blobUrl },
      })
      const resume = await requestResumeInfo(state.roomConnection, state.endpointId, targetPeerId, {
        storageKey, hashHex, sizeBytes: bytes.byteLength, chunkSizeBytes: FILE_CHUNK_SIZE_BYTES, name: file.name, mimeType,
      })
      const missingRanges = resume?.missingRanges ?? fullMissingRanges(bytes.byteLength, FILE_CHUNK_SIZE_BYTES)
      const transferredBytes = rangeBytes(missingRanges, bytes.byteLength, FILE_CHUNK_SIZE_BYTES)
      const startedAt = performance.now()
      await state.node.send_file_with_ranges(targetPeerId, file.name, mimeType, bytes, missingRanges, hashHex)
      const durationMs = Math.max(1, Math.round(performance.now() - startedAt))
      const path = resolvePeerPath(state.node, targetPeerId)
      recordDiagnostic({ atMs: 0, stage: 'transfer', outcome: 'ok', path, durationMs })
      updateFileInChat(storageKey, {
        bytesComplete: bytes.byteLength,
        completed: true,
        durationMs,
        transferredBytes,
        path,
      })
    } catch (err) {
      diagnostic('transfer', 'failed')
      void submitDiagnostics('failure')
      addToast('error', `File send failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const hasDraggedFiles = (event: DragEvent) => {
    return Array.from(event.dataTransfer?.types ?? []).includes('Files')
  }

  const isComposerDragTarget = (event: DragEvent) => {
    const target = event.target
    return target instanceof Element && target.closest('.compose-bar') !== null
  }

  const chatDropEnabled = (event: DragEvent) => {
    return canSendToSelectedPeer() && hasDraggedFiles(event) && !isComposerDragTarget(event)
  }

  const handleChatDragEnter = (event: DragEvent) => {
    if (!chatDropEnabled(event)) return
    event.preventDefault()
    setChatDragDepth((value) => value + 1)
  }

  const handleChatDragOver = (event: DragEvent) => {
    if (!chatDropEnabled(event)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }

  const handleChatDragLeave = (event: DragEvent) => {
    if (!chatDropEnabled(event)) return
    event.preventDefault()
    setChatDragDepth((value) => Math.max(0, value - 1))
  }

  const handleChatDrop = (event: DragEvent) => {
    if (!chatDropEnabled(event)) return
    event.preventDefault()
    setChatDragDepth(0)
    const file = event.dataTransfer?.files?.[0]
    if (file) void handleSendFile(file)
  }

  function handleCodeSubmit(code: string) { joinCode(code) }
  function handleGenerateCode() { setCode(generate_short_code()) }

  return (
    <div class="app-layout">
      <Header />

      <main class="app-main">
        {/* Mobile backdrop */}
        <Show when={renderSidebarBackdrop()}>
          <button
            class={`sidebar-backdrop ${state.sidebarOpen ? 'is-open' : ''}`}
            type="button"
            aria-label="Close sidebar"
            onClick={() => setSidebarOpen(false)}
          />
        </Show>

        <aside class={`app-sidebar ${state.sidebarOpen ? 'is-open' : ''}`}>
          <div class="app-sidebar__top">
            <Show
              when={state.pairingMode === 'webrtc-local'}
              fallback={
                <CodeInput code={state.code} onCodeChange={setCode} onSubmit={handleCodeSubmit} onGenerate={handleGenerateCode} />
              }
            >
              <LocalPairing
                initialOfferToken={initialPairToken()}
                onInitialOfferConsumed={() => setInitialPairToken(null)}
              />
            </Show>
            <PeerBanner />
          </div>
          <div class="app-sidebar__bottom">
            <SidebarFiles />
            <SidebarSettings />
          </div>
        </aside>

        <div
          class={`app-chat ${chatDragDepth() > 0 ? 'is-dragging-file' : ''}`}
          onDragEnter={handleChatDragEnter}
          onDragOver={handleChatDragOver}
          onDragLeave={handleChatDragLeave}
          onDrop={handleChatDrop}
        >
          <div class="app-chat__drop-surface">
            <ChatThread />
            <Show when={chatDragDepth() > 0}>
              <div class="app-chat__drop-overlay" aria-live="polite">
                <div class="app-chat__drop-card">
                  <strong>Drop file to send</strong>
                  <span>Release anywhere in the chat area.</span>
                </div>
              </div>
            </Show>
          </div>
          <ComposeBar onSendMessage={handleSendMessage} onSendFile={handleSendFile} />
        </div>
      </main>

      <Toast />
    </div>
  )
}
