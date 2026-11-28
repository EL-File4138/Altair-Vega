/* Shared TypeScript types for Altair Vega web frontend */
import type {
  RendezvousRelayPayload,
  RoomPeerInfo,
  ResumeQueryPayload,
  ResumeRelayPayload,
  ResumeReplyPayload,
  WebRtcAnswerPayload,
  WebRtcCandidatePayload,
  WebRtcClosePayload,
  WebRtcIceCandidatePayload,
  WebRtcOfferPayload,
  WebRtcSignalPayload,
} from '../../../rendezvous-protocol'

export type {
  RendezvousRelayPayload,
  RoomPeerInfo,
  ResumeQueryPayload,
  ResumeRelayPayload,
  ResumeReplyPayload,
  WebRtcAnswerPayload,
  WebRtcCandidatePayload,
  WebRtcClosePayload,
  WebRtcIceCandidatePayload,
  WebRtcOfferPayload,
  WebRtcSignalPayload,
}

export type BrowserEvent =
  | { type: 'ready'; endpointId: string }
  | { type: 'receivedMessage'; endpointId: string; body: string }
  | { type: 'sentMessage'; endpointId: string; body: string }
  | {
      type: 'receivedFileChunk'
      endpointId: string
      transferId: number
      chunkIndex: number
      name: string
      sizeBytes: number
      chunkSizeBytes: number
      chunkBytes: number
      bytesComplete: number
      hashHex: string
      mimeType: string
    }
  | {
      type: 'receivedFileCompleted'
      endpointId: string
      transferId: number
      name: string
      sizeBytes: number
      chunkSizeBytes: number
      hashHex: string
      mimeType: string
    }
  | {
      type: 'sentFile'
      endpointId: string
      transferId: number
      name: string
      sizeBytes: number
    }
  | {
      type: 'sentFileChunk'
      endpointId: string
      transferId: number
      chunkIndex: number
      name: string
      sizeBytes: number
      chunkSizeBytes: number
      chunkBytes: number
      bytesComplete: number
      hashHex: string
      mimeType: string
    }
  | { type: 'error'; message: string }

export type RawBrowserEvent = {
  type?: string
  endpointId?: string
  endpoint_id?: string
  body?: string
  message?: string
  transferId?: number
  transfer_id?: number
  chunkIndex?: number
  chunk_index?: number
  name?: string
  sizeBytes?: number
  size_bytes?: number
  chunkSizeBytes?: number
  chunk_size_bytes?: number
  chunkBytes?: number
  chunk_bytes?: number
  bytesComplete?: number
  bytes_complete?: number
  hashHex?: string
  hash_hex?: string
  mimeType?: string
  mime_type?: string
}

export type PresenceMessage = {
  type: 'presence'
  endpointId: string
  announcedAt: number
  requestReply: boolean
}

export type RendezvousEvent =
  | { type: 'snapshot'; peers: Array<{ endpointId: string; connectedAt: number; peerType?: string; label?: string }> }
  | { type: 'peer-joined'; endpointId: string; connectedAt: number; peerType?: string; label?: string }
  | { type: 'peer-left'; endpointId: string }
  | { type: 'relay'; fromEndpointId: string; payload: RendezvousRelayPayload }

export type RoomConnection = {
  close: () => void
  sendRelay: (toEndpointId: string, payload: RendezvousRelayPayload) => void
}

export type PairingMode = 'same-origin' | 'webrtc-local' | 'custom'

export type PeerPath = 'webrtc' | 'relay' | 'direct' | 'unknown'

export type IcePairSummary = {
  local: 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown'
  remote: 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown'
}

export type Peer = {
  endpointId: string
  lastSeenAt: number
  peerType?: string
  label?: string
  path?: PeerPath
  icePair?: IcePairSummary
  nearby?: boolean
  left?: boolean
}

export type NearbyState = 'off' | 'connecting' | 'connected' | 'reconnecting' | 'error'

export type ReceivedFile = {
  storageKey: string
  transferId: number
  endpointId: string
  name: string
  sizeBytes: number
  bytesComplete: number
  chunkSizeBytes: number
  hashHex: string
  mimeType: string
  storedAt: number
  completed: boolean
}

export type PersistedReceivedFile = ReceivedFile & {
  storedAt: number
}

export type PersistedReceivedFileChunk = {
  chunkKey: string
  storageKey: string
  chunkIndex: number
  chunkBytes: number
  bytes: ArrayBuffer
}

export type ChatMessage = {
  id: string
  direction: 'sent' | 'received'
  variant: 'text' | 'file'
  peerEndpointId: string
  timestamp: number
  text?: string
  fileTransfer?: {
    name: string
    sizeBytes: number
    bytesComplete: number
    hashHex: string
    mimeType: string
    completed: boolean
    storageKey: string
    blobUrl?: string
    durationMs?: number
    transferredBytes?: number
    path?: PeerPath
  }
}

export type ConnectionState =
  | 'starting'
  | 'ready'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'fallback'
  | 'disconnected'
  | 'error'

export type ToastMessage = {
  id: string
  type: 'info' | 'success' | 'warning' | 'error'
  text: string
  timestamp: number
}
