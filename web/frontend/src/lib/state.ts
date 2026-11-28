import { createStore, produce } from 'solid-js/store'
import type {
  Peer,
  PeerPath,
  PairingMode,
  NearbyState,
  IcePairSummary,
  ReceivedFile,
  RoomConnection,
  ChatMessage,
  ConnectionState,
  ToastMessage,
} from './types'
import type { WasmBrowserNode } from 'altair-vega-browser'
import { generate_short_code } from './short-code'
import { readPairingHashFromLocation } from './local-pairing'

export const RENDEZVOUS_URL_STORAGE_KEY = 'altair-vega:rendezvous-url'
export const PAIRING_MODE_STORAGE_KEY = 'altair-vega:pairing-mode'
export const NEARBY_DISCOVERY_STORAGE_KEY = 'altair-vega:nearby-discovery'

export type AppState = {
  node: WasmBrowserNode | null
  endpointId: string
  code: string
  pairingMode: PairingMode
  nearbyEnabled: boolean
  nearbyState: NearbyState
  connectionState: ConnectionState
  roomConnection: RoomConnection | null
  peers: Peer[]
  selectedPeerId: string
  receivedFiles: ReceivedFile[]
  chatMessages: Record<string, ChatMessage[]>
  toasts: ToastMessage[]
  theme: 'light' | 'dark'
  settingsOpen: boolean
  sidebarOpen: boolean
}

function getInitialPairingMode(): PairingMode {
  if (readPairingHashFromLocation()) return 'webrtc-local'
  const storedMode = window.localStorage.getItem(PAIRING_MODE_STORAGE_KEY)?.trim()
  if (storedMode === 'webrtc-local') return 'webrtc-local'
  const storedUrl = window.localStorage.getItem(RENDEZVOUS_URL_STORAGE_KEY)?.trim()
  return storedUrl ? 'custom' : 'same-origin'
}

function getInitialNearbyEnabled(): boolean {
  return window.localStorage.getItem(NEARBY_DISCOVERY_STORAGE_KEY) === 'true'
}

function getInitialTheme(): 'light' | 'dark' {
  const stored = window.localStorage.getItem('altair-vega:theme')
  if (stored === 'light' || stored === 'dark') return stored
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

const [state, setState] = createStore<AppState>({
  node: null,
  endpointId: '',
  code: generate_short_code(),
  pairingMode: getInitialPairingMode(),
  nearbyEnabled: getInitialNearbyEnabled(),
  nearbyState: 'off',
  connectionState: 'starting',
  roomConnection: null,
  peers: [],
  selectedPeerId: '',
  receivedFiles: [],
  chatMessages: {},
  toasts: [],
  theme: getInitialTheme(),
  settingsOpen: false,
  sidebarOpen: false,
})

export { state }

export function setPairingMode(mode: PairingMode) {
  setState('pairingMode', mode)
}

export function setNearbyEnabled(enabled: boolean) {
  window.localStorage.setItem(NEARBY_DISCOVERY_STORAGE_KEY, enabled ? 'true' : 'false')
  setState('nearbyEnabled', enabled)
  if (!enabled) {
    setState('nearbyState', 'off')
  }
}

export function setNearbyState(nearbyState: NearbyState) {
  setState('nearbyState', nearbyState)
}

export function setPeerTransport(
  endpointId: string,
  path?: PeerPath | null,
  icePair?: IcePairSummary | null,
) {
  setState(
    produce((s) => {
      const peer = s.peers.find((p) => p.endpointId === endpointId)
      if (!peer) return
      if (path !== undefined) peer.path = path ?? undefined
      if (icePair !== undefined) peer.icePair = icePair ?? undefined
    }),
  )
}

export function setNode(node: WasmBrowserNode) {
  setState('node', node)
  setState('endpointId', node.endpoint_id())
  setState('connectionState', 'ready')
}

export function setCode(code: string) {
  setState('code', code)
}

export function saveCode(code: string) {
  setState('code', code)
}

export function clearSavedCode() {
  setState('code', generate_short_code())
}

export function setConnectionState(s: ConnectionState) {
  setState('connectionState', s)
}

export function setRoomConnection(conn: RoomConnection | null) {
  setState('roomConnection', conn)
}

export function clearPeers() {
  setState('peers', [])
  setState('selectedPeerId', '')
}

export function upsertPeer(
  endpointId: string,
  connectedAt: number,
  peerType?: string,
  label?: string,
  options?: { autoSelect?: boolean; nearby?: boolean },
): boolean {
  const selfId = state.endpointId
  if (endpointId === selfId) return false
  const autoSelect = options?.autoSelect ?? true

  const existing = state.peers.find((p) => p.endpointId === endpointId)
  if (existing) {
    const rejoined = Boolean(existing.left)
    setState(
      produce((s) => {
        const peer = s.peers.find((p) => p.endpointId === endpointId)
        if (peer) {
          peer.lastSeenAt = connectedAt
          peer.left = false
          if (peerType !== undefined) peer.peerType = peerType
          if (label !== undefined) peer.label = label
          if (options?.nearby !== undefined) peer.nearby = options.nearby
        }
      }),
    )
    if (autoSelect && !state.selectedPeerId) {
      setState('selectedPeerId', endpointId)
    }
    return rejoined
  }

  setState(
    produce((s) => {
      s.peers.push({
        endpointId,
        lastSeenAt: connectedAt,
        peerType,
        label,
        nearby: options?.nearby,
        left: false,
      })
    }),
  )

  // Auto-select if nothing is selected yet
  if (autoSelect && !state.selectedPeerId) {
    setState('selectedPeerId', endpointId)
  }

  return true
}

export function markPeerLeft(endpointId: string, dropIfUnused = false): boolean {
  const existing = state.peers.find((p) => p.endpointId === endpointId)
  if (!existing) return false

  if (dropIfUnused) {
    const hasHistory = (state.chatMessages[endpointId]?.length ?? 0) > 0
    if (!hasHistory && state.selectedPeerId !== endpointId) {
      return removePeer(endpointId)
    }
  }

  if (existing.left) return false

  setState(
    produce((s) => {
      const peer = s.peers.find((p) => p.endpointId === endpointId)
      if (!peer) return
      peer.left = true
      peer.path = undefined
      peer.icePair = undefined
    }),
  )
  return true
}

export function reconcileRoomPeers(
  activePeers: Array<{
    endpointId: string
    connectedAt: number
    peerType?: string
    label?: string
    nearby?: boolean
    autoSelect?: boolean
  }>,
) {
  const selfId = state.endpointId
  const activeIds = new Set(activePeers.map((p) => p.endpointId))

  setState(
    produce((s) => {
      const nextPeers: Peer[] = []
      for (const peer of s.peers) {
        if (activeIds.has(peer.endpointId)) {
          nextPeers.push(peer)
          continue
        }
        const hasHistory = (s.chatMessages[peer.endpointId]?.length ?? 0) > 0
        if (hasHistory || s.selectedPeerId === peer.endpointId) {
          peer.left = true
          peer.path = undefined
          peer.icePair = undefined
          nextPeers.push(peer)
        }
      }
      s.peers = nextPeers
    }),
  )

  for (const peer of activePeers) {
    if (peer.endpointId !== selfId) {
      upsertPeer(peer.endpointId, peer.connectedAt, peer.peerType, peer.label, {
        autoSelect: peer.autoSelect,
        nearby: peer.nearby,
      })
    }
  }
}

export function removePeer(endpointId: string): boolean {
  const existed = state.peers.some((p) => p.endpointId === endpointId)
  if (!existed) return false

  setState(
    produce((s) => {
      s.peers = s.peers.filter((p) => p.endpointId !== endpointId)
      if (s.selectedPeerId === endpointId) {
        s.selectedPeerId = s.peers.length === 1 ? s.peers[0].endpointId : ''
      }
    }),
  )
  return true
}

export function selectPeer(endpointId: string) {
  setState('selectedPeerId', endpointId)
}

export function setReceivedFiles(files: ReceivedFile[]) {
  setState('receivedFiles', files)
}

export function upsertReceivedFile(file: ReceivedFile) {
  setState(
    produce((s) => {
      s.receivedFiles = s.receivedFiles.filter((f) => f.storageKey !== file.storageKey)
      s.receivedFiles.push(file)
    }),
  )
}

export function removeReceivedFile(storageKey: string) {
  setState(
    produce((s) => {
      s.receivedFiles = s.receivedFiles.filter((f) => f.storageKey !== storageKey)
    }),
  )
}

export function addChatMessage(msg: ChatMessage) {
  const peerId = msg.peerEndpointId
  setState(
    produce((s) => {
      if (!s.chatMessages[peerId]) {
        s.chatMessages[peerId] = []
      }
      s.chatMessages[peerId].push(msg)
    }),
  )
}

export function updateFileInChat(
  storageKey: string,
  update: Partial<ChatMessage['fileTransfer']>,
  peerEndpointId?: string,
): boolean {
  let updated = false
  setState(
    produce((s) => {
      const peerIds = peerEndpointId ? [peerEndpointId] : Object.keys(s.chatMessages)
      for (const peerId of peerIds) {
        const msgs = s.chatMessages[peerId]
        if (!msgs) continue
        const msg = [...msgs].reverse().find(
          (m) => m.variant === 'file' && m.fileTransfer?.storageKey === storageKey,
        )
        if (msg?.fileTransfer) {
          const next = { ...update }
          if (next.bytesComplete !== undefined && msg.fileTransfer.bytesComplete > next.bytesComplete) {
            next.bytesComplete = msg.fileTransfer.bytesComplete
          }
          Object.assign(msg.fileTransfer, next)
          updated = true
          return
        }
      }
    }),
  )
  return updated
}

export function clearChat() {
  setState('chatMessages', {})
}

export function addToast(type: ToastMessage['type'], text: string) {
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`
  setState(
    produce((s) => {
      s.toasts.push({ id, type, text, timestamp: Date.now() })
    }),
  )
  setTimeout(() => dismissToast(id), 4000)
}

export function dismissToast(id: string) {
  setState(
    produce((s) => {
      s.toasts = s.toasts.filter((t) => t.id !== id)
    }),
  )
}

export function toggleTheme() {
  const next = state.theme === 'light' ? 'dark' : 'light'
  setState('theme', next)
  window.localStorage.setItem('altair-vega:theme', next)
  document.documentElement.setAttribute('data-theme', next)
}

export function setSettingsOpen(open: boolean) {
  setState('settingsOpen', open)
}

export function setSidebarOpen(open: boolean) {
  setState('sidebarOpen', open)
}

export function toggleSidebar() {
  setState('sidebarOpen', !state.sidebarOpen)
}
