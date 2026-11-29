import type { WasmBrowserNode } from 'altair-vega-browser'
import type { IceCandidateType } from '../../../diagnostics-protocol'
import { recordDiagnostic } from './diagnostics'
import { generateId } from './format'
import type { LocalPairingPayload } from './local-pairing'
import type {
  RendezvousRelayPayload,
  RoomConnection,
  WebRtcIceCandidatePayload,
  WebRtcOfferPayload,
  WebRtcSignalPayload,
} from './types'

export type WebRtcLinkState =
  | 'idle'
  | 'gathering'
  | 'waiting-answer'
  | 'connecting'
  | 'open'
  | 'failed'
  | 'closed'

export type IcePairSummary = {
  local: IceCandidateType
  remote: IceCandidateType
}

export const DATA_CHANNEL_LABEL = 'iroh-webrtc'
const DEFAULT_GATHER_TIMEOUT_MS = 2500
const DISCONNECTED_GRACE_MS = 4500
const ANSWER_KEEPALIVE_INTERVAL_MS = 4000
const ANSWER_KEEPALIVE_MAX_MS = 90_000
const DEFAULT_STUN_URLS = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
]
const MAX_EARLY_CANDIDATE_KEYS = 16
const MAX_EARLY_CANDIDATES_PER_SESSION = 64

export function getStunIceServers(): RTCIceServer[] {
  const configured = (import.meta.env.VITE_WEBRTC_STUN_URLS as string | undefined)?.trim() ?? ''
  const parsed = configured
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => /^stun:/i.test(entry))
  const urls = parsed.length > 0 ? parsed : DEFAULT_STUN_URLS
  return [{ urls }]
}

export function isWebRtcSignalPayload(
  payload: RendezvousRelayPayload,
): payload is WebRtcSignalPayload {
  return (
    payload.type === 'webrtc-offer' ||
    payload.type === 'webrtc-answer' ||
    payload.type === 'webrtc-candidate' ||
    payload.type === 'webrtc-close'
  )
}

function serializeIceCandidate(candidate: RTCIceCandidate | null): WebRtcIceCandidatePayload | null {
  if (!candidate || !candidate.candidate) return null
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid ?? null,
    sdpMLineIndex: candidate.sdpMLineIndex ?? null,
    usernameFragment: candidate.usernameFragment ?? null,
  }
}

export function isWebRtcBlocked(search: string = window.location.search): boolean {
  return new URLSearchParams(search).get('webrtc') === 'block'
}

function normalizeCandidateType(value: unknown): IceCandidateType {
  if (value === 'host' || value === 'srflx' || value === 'prflx' || value === 'relay') {
    return value
  }
  return 'unknown'
}

export async function inspectSelectedIcePair(
  pc: RTCPeerConnection,
): Promise<IcePairSummary | null> {
  try {
    const stats = await pc.getStats()
    let selectedPairId: string | undefined
    const candidatePairs: Array<Record<string, unknown>> = []
    const localCandidates = new Map<string, IceCandidateType>()
    const remoteCandidates = new Map<string, IceCandidateType>()

    stats.forEach((report) => {
      const rec = report as unknown as Record<string, unknown>
      if (rec.type === 'transport' && typeof rec.selectedCandidatePairId === 'string') {
        selectedPairId = rec.selectedCandidatePairId
      } else if (rec.type === 'candidate-pair') {
        candidatePairs.push(rec)
      } else if (rec.type === 'local-candidate' && typeof rec.id === 'string') {
        localCandidates.set(rec.id, normalizeCandidateType(rec.candidateType))
      } else if (rec.type === 'remote-candidate' && typeof rec.id === 'string') {
        remoteCandidates.set(rec.id, normalizeCandidateType(rec.candidateType))
      }
    })

    const selected =
      (selectedPairId ? candidatePairs.find((pair) => pair.id === selectedPairId) : undefined) ??
      candidatePairs.find((pair) => pair.selected === true && pair.state === 'succeeded') ??
      candidatePairs.find((pair) => pair.nominated === true && pair.state === 'succeeded')

    if (!selected) return null
    const localId = typeof selected.localCandidateId === 'string' ? selected.localCandidateId : ''
    const remoteId = typeof selected.remoteCandidateId === 'string' ? selected.remoteCandidateId : ''
    return {
      local: localCandidates.get(localId) ?? 'unknown',
      remote: remoteCandidates.get(remoteId) ?? 'unknown',
    }
  } catch {
    return null
  }
}

export function buildRtcConfig(iceServers: RTCIceServer[]): RTCConfiguration {
  if (isWebRtcBlocked()) {
    return {
      iceServers: [],
      iceTransportPolicy: 'relay',
    }
  }
  return { iceServers }
}

async function waitForIceGathering(
  pc: RTCPeerConnection,
  timeoutMs = DEFAULT_GATHER_TIMEOUT_MS,
): Promise<void> {
  if (pc.iceGatheringState === 'complete') return

  await new Promise<void>((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', onStateChange)
      pc.removeEventListener('icecandidate', onCandidate)
      resolve()
    }
    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') done()
    }
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) done()
    }
    const timer = window.setTimeout(done, timeoutMs)
    pc.addEventListener('icegatheringstatechange', onStateChange)
    pc.addEventListener('icecandidate', onCandidate)
  })
}

export type WebRtcSessionCallbacks = {
  onStateChange?: (state: WebRtcLinkState) => void
  onOpen?: (peerEndpointId: string, icePair: IcePairSummary | null) => void
  onClose?: (peerEndpointId: string | null) => void
  onFailure?: (peerEndpointId: string | null, reason: string) => void
}

export class LocalWebRtcSession {
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private remoteEndpointId: string | null = null
  private state: WebRtcLinkState = 'idle'
  private closed = false
  private openedOnce = false
  private pendingFailureReason: string | null = null
  private connectTimer = 0
  private disconnectTimer = 0
  private answerKeepaliveTimer = 0
  private answerKeepaliveCount = 0
  private node: WasmBrowserNode
  private callbacks: WebRtcSessionCallbacks

  constructor(node: WasmBrowserNode, callbacks: WebRtcSessionCallbacks = {}) {
    this.node = node
    this.callbacks = callbacks
  }

  get peerEndpointId(): string | null {
    return this.remoteEndpointId
  }

  get linkState(): WebRtcLinkState {
    return this.state
  }

  private setState(next: WebRtcLinkState) {
    if (this.state === next) return
    this.state = next
    this.callbacks.onStateChange?.(next)
  }

  private clearTimers() {
    if (this.connectTimer) {
      window.clearTimeout(this.connectTimer)
      this.connectTimer = 0
    }
    if (this.disconnectTimer) {
      window.clearTimeout(this.disconnectTimer)
      this.disconnectTimer = 0
    }
    this.stopAnswerKeepalive()
  }

  private stopAnswerKeepalive() {
    if (this.answerKeepaliveTimer) {
      window.clearInterval(this.answerKeepaliveTimer)
      this.answerKeepaliveTimer = 0
    }
  }

  private startAnswerKeepalive(pc: RTCPeerConnection) {
    this.stopAnswerKeepalive()
    if (isWebRtcBlocked()) return
    this.answerKeepaliveCount = 0
    const maxTicks = Math.floor(ANSWER_KEEPALIVE_MAX_MS / ANSWER_KEEPALIVE_INTERVAL_MS)
    const tick = () => {
      if (
        this.closed ||
        this.openedOnce ||
        this.pc !== pc ||
        pc.iceConnectionState === 'connected' ||
        pc.iceConnectionState === 'completed'
      ) {
        this.stopAnswerKeepalive()
        return
      }
      if (this.answerKeepaliveCount >= maxTicks) {
        this.stopAnswerKeepalive()
        return
      }
      this.answerKeepaliveCount += 1
      const port = 9000 + this.answerKeepaliveCount
      // Lowest-priority RFC 5737 / RFC 3849 documentation candidates keep Firefox nICEr's
      // ICE checklist in `checking` while waiting for the user to scan/apply the Answer QR,
      // so the offerer's incoming peer-reflexive (prflx) packets still succeed up to 90s later.
      void pc
        .addIceCandidate({
          candidate: `candidate:avka4_${this.answerKeepaliveCount} 1 udp 1 192.0.2.1 ${port} typ host`,
          sdpMid: '0',
          sdpMLineIndex: 0,
        })
        .catch(() => undefined)
      void pc
        .addIceCandidate({
          candidate: `candidate:avka6_${this.answerKeepaliveCount} 1 udp 1 2001:db8::1 ${port} typ host`,
          sdpMid: '0',
          sdpMLineIndex: 0,
        })
        .catch(() => undefined)
    }
    tick()
    this.answerKeepaliveTimer = window.setInterval(tick, ANSWER_KEEPALIVE_INTERVAL_MS)
  }

  private detachChannel(channel: RTCDataChannel | null = this.dc) {
    if (!this.remoteEndpointId || !channel) return
    try {
      this.node.detach_webrtc_channel(this.remoteEndpointId, channel)
    } catch {
      // Ignore detach failures during teardown.
    }
  }

  private releaseHandles() {
    const dc = this.dc
    const pc = this.pc
    this.dc = null
    this.pc = null
    this.detachChannel(dc)
    try {
      dc?.close()
    } catch {
      // Ignore DataChannel close errors.
    }
    try {
      pc?.close()
    } catch {
      // Ignore RTCPeerConnection close errors.
    }
  }

  private handleUnexpectedClose() {
    if (this.closed) return
    this.closed = true
    this.clearTimers()
    this.releaseHandles()
    this.setState('closed')
    this.callbacks.onClose?.(this.remoteEndpointId)
  }

  private registerPeerMetadata(payload: LocalPairingPayload) {
    this.remoteEndpointId = payload.e
    if (payload.r) {
      try {
        this.node.set_peer_relay_url(payload.e, payload.r)
      } catch {
        // Relay metadata is optional; keep local WebRTC path usable.
      }
    }
  }

  private wireDataChannel(channel: RTCDataChannel) {
    this.dc = channel
    channel.binaryType = 'arraybuffer'

    const handleOpen = async () => {
      if (this.closed || this.state === 'failed' || !this.remoteEndpointId || !this.pc) return
      this.stopAnswerKeepalive()
      if (this.connectTimer) {
        window.clearTimeout(this.connectTimer)
        this.connectTimer = 0
      }
      try {
        this.node.attach_webrtc_channel(this.remoteEndpointId, channel)
      } catch (err) {
        this.handleFailure(err instanceof Error ? err.message : 'Failed to attach WebRTC channel')
        return
      }
      this.openedOnce = true
      const icePair = await inspectSelectedIcePair(this.pc)
      if (this.closed || !this.remoteEndpointId) return
      recordDiagnostic({
        atMs: 0,
        stage: 'webrtc',
        outcome: 'ok',
        path: 'webrtc',
        ...(icePair ? { iceLocal: icePair.local, iceRemote: icePair.remote } : {}),
      })
      this.setState('open')
      this.callbacks.onOpen?.(this.remoteEndpointId, icePair)
    }

    if (channel.readyState === 'open') {
      void handleOpen()
    } else {
      channel.addEventListener('open', () => {
        void handleOpen()
      })
    }

    channel.addEventListener('close', () => {
      if (this.closed) return
      this.detachChannel(channel)
      if (this.openedOnce) {
        this.handleUnexpectedClose()
      } else {
        this.handleFailure('WebRTC DataChannel closed before opening')
      }
    })

    channel.addEventListener('error', () => {
      if (this.closed) return
      this.handleFailure('WebRTC DataChannel error')
    })
  }

  private wirePeerConnection(pc: RTCPeerConnection) {
    this.pc = pc
    pc.addEventListener('iceconnectionstatechange', () => {
      if (this.closed) return
      const ice = pc.iceConnectionState
      if (ice === 'failed') {
        this.handleFailure('WebRTC ICE connection failed')
      } else if (ice === 'connected' || ice === 'completed') {
        this.stopAnswerKeepalive()
        if (this.disconnectTimer) {
          window.clearTimeout(this.disconnectTimer)
          this.disconnectTimer = 0
        }
      } else if (ice === 'disconnected' && this.openedOnce) {
        if (!this.disconnectTimer) {
          this.disconnectTimer = window.setTimeout(() => {
            this.disconnectTimer = 0
            if (!this.closed && pc.iceConnectionState === 'disconnected') {
              this.handleUnexpectedClose()
            }
          }, DISCONNECTED_GRACE_MS)
        }
      } else if (ice === 'closed' && this.openedOnce) {
        this.handleUnexpectedClose()
      }
    })
    pc.addEventListener('connectionstatechange', () => {
      if (this.closed) return
      if (pc.connectionState === 'failed') {
        this.handleFailure('WebRTC peer connection failed')
      }
    })
  }

  private handleFailure(reason: string) {
    if (this.closed || this.state === 'failed') return
    if (this.state === 'gathering') {
      // Finish producing the offer/answer payload first so the peer can still receive our
      // EndpointId + relay URL (or connect once it applies the answer).
      this.pendingFailureReason = reason
      return
    }
    this.closed = true
    this.clearTimers()
    this.releaseHandles()
    recordDiagnostic({
      atMs: 0,
      stage: 'webrtc',
      outcome: 'failed',
    })
    this.setState('failed')
    this.callbacks.onFailure?.(this.remoteEndpointId, reason)
  }

  private getLocalIceServers(): RTCIceServer[] {
    // Use STUN when online so local QR pairing still negotiates direct WebRTC even when
    // mDNS .local hostnames cannot resolve across OSes or devices are on different subnets.
    // Never contacts the rendezvous server; falls back to host-only [] when offline.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return []
    }
    return getStunIceServers()
  }

  async createLocalOffer(localEndpointId: string): Promise<LocalPairingPayload> {
    this.closed = false
    this.openedOnce = false
    this.pendingFailureReason = null
    this.setState('gathering')
    recordDiagnostic({ atMs: 0, stage: 'webrtc', outcome: 'start' })

    const pc = new RTCPeerConnection(buildRtcConfig(this.getLocalIceServers()))
    this.wirePeerConnection(pc)

    const dc = pc.createDataChannel(DATA_CHANNEL_LABEL, {
      ordered: false,
      maxRetransmits: 0,
    })
    this.wireDataChannel(dc)

    const offer = await pc.createOffer()
    if (this.closed) throw new Error('Pairing cancelled')
    await pc.setLocalDescription(offer)
    if (this.closed) throw new Error('Pairing cancelled')
    await waitForIceGathering(pc)
    if (this.closed) throw new Error('Pairing cancelled')

    const localDesc = pc.localDescription
    if (!localDesc?.sdp) {
      throw new Error('Failed to generate local WebRTC offer')
    }

    const relayUrl = this.node.home_relay_url() ?? undefined
    this.setState('waiting-answer')
    return {
      v: 1,
      t: 'o',
      e: localEndpointId,
      s: localDesc.sdp,
      ...(relayUrl ? { r: relayUrl } : {}),
    }
  }

  async acceptLocalAnswer(answer: LocalPairingPayload): Promise<void> {
    if (answer.t !== 'a') {
      throw new Error('Expected a pairing answer, got an offer')
    }
    if (this.closed || !this.pc) {
      throw new Error('Create a local offer before applying an answer')
    }
    this.registerPeerMetadata(answer)
    this.setState('connecting')
    await this.pc.setRemoteDescription({ type: 'answer', sdp: answer.s })
    if (this.closed) return
    if (this.connectTimer) window.clearTimeout(this.connectTimer)
    this.connectTimer = window.setTimeout(() => {
      this.connectTimer = 0
      if (!this.openedOnce && !this.closed) {
        this.handleFailure('WebRTC connection timed out')
      }
    }, isWebRtcBlocked() ? 1500 : 8000)
  }

  async acceptLocalOffer(
    localEndpointId: string,
    offer: LocalPairingPayload,
  ): Promise<LocalPairingPayload> {
    if (offer.t !== 'o') {
      throw new Error('Expected a pairing offer, got an answer')
    }
    this.closed = false
    this.openedOnce = false
    this.pendingFailureReason = null
    this.registerPeerMetadata(offer)
    this.setState('gathering')
    recordDiagnostic({ atMs: 0, stage: 'webrtc', outcome: 'start' })

    const pc = new RTCPeerConnection(buildRtcConfig(this.getLocalIceServers()))
    this.wirePeerConnection(pc)
    pc.addEventListener('datachannel', (event) => {
      if (this.closed) return
      this.wireDataChannel(event.channel)
    })

    // Strip a=end-of-candidates from the remote offer so the answerer's ICE agent stays open
    // for trickle keepalives and incoming peer-reflexive (prflx) packets while the user scans
    // or pastes the Answer QR back to the offerer.
    const offerSdp = offer.s
      .split(/\r?\n/)
      .filter((line) => line.trim() !== 'a=end-of-candidates')
      .join('\r\n')

    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp })
    if (this.closed) throw new Error('Pairing cancelled')
    this.startAnswerKeepalive(pc)
    const answer = await pc.createAnswer()
    if (this.closed) throw new Error('Pairing cancelled')
    await pc.setLocalDescription(answer)
    if (this.closed) throw new Error('Pairing cancelled')
    await waitForIceGathering(pc)
    if (this.closed) throw new Error('Pairing cancelled')

    const localDesc = pc.localDescription
    if (!localDesc?.sdp) {
      throw new Error('Failed to generate local WebRTC answer')
    }

    const relayUrl = this.node.home_relay_url() ?? undefined
    this.setState('connecting')
    if (this.pendingFailureReason) {
      const reason = this.pendingFailureReason
      this.pendingFailureReason = null
      queueMicrotask(() => {
        if (!this.closed && !this.openedOnce) {
          this.handleFailure(reason)
        }
      })
    }
    return {
      v: 1,
      t: 'a',
      e: localEndpointId,
      s: localDesc.sdp,
      ...(relayUrl ? { r: relayUrl } : {}),
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.clearTimers()
    this.releaseHandles()
    this.setState('closed')
  }
}

export type RoomWebRtcCallbacks = {
  onPeerOpen?: (peerEndpointId: string, icePair: IcePairSummary | null) => void
  onPeerFallback?: (peerEndpointId: string) => void
}

type RoomPeerSession = {
  peerEndpointId: string
  sessionId: string
  role: 'offerer' | 'answerer'
  pc: RTCPeerConnection
  dc: RTCDataChannel | null
  state: WebRtcLinkState
  openedOnce: boolean
  closed: boolean
  descriptionSent: boolean
  remoteDescriptionSet: boolean
  pendingLocalCandidates: Array<WebRtcIceCandidatePayload | null>
  pendingRemoteCandidates: Array<WebRtcIceCandidatePayload | null>
  connectTimer: number
  disconnectTimer: number
}

function isWebRtcCapablePeer(peerType?: string): boolean {
  return peerType === 'browser-web' || peerType === 'native-browser-peer'
}

export class RoomWebRtcManager {
  private sessions = new Map<string, RoomPeerSession>()
  private earlyCandidates = new Map<string, Array<WebRtcIceCandidatePayload | null>>()
  private getNode: () => WasmBrowserNode | null
  private getLocalEndpointId: () => string
  private getRoomConnection: (peerEndpointId: string) => RoomConnection | null
  private callbacks: RoomWebRtcCallbacks

  constructor(
    getNode: () => WasmBrowserNode | null,
    getLocalEndpointId: () => string,
    getRoomConnection: (peerEndpointId: string) => RoomConnection | null,
    callbacks: RoomWebRtcCallbacks = {},
  ) {
    this.getNode = getNode
    this.getLocalEndpointId = getLocalEndpointId
    this.getRoomConnection = getRoomConnection
    this.callbacks = callbacks
  }

  syncPeers(
    peers: Array<{ endpointId: string; peerType?: string }>,
    keepIds?: Set<string>,
  ) {
    const activeIds = new Set(peers.map((peer) => peer.endpointId))
    for (const peerId of [...this.sessions.keys()]) {
      if (!activeIds.has(peerId) && !keepIds?.has(peerId)) {
        this.closePeer(peerId, false)
      }
    }
    for (const peer of peers) {
      this.handlePeerPresent(peer.endpointId, peer.peerType)
    }
  }

  handlePeerJoined(peerEndpointId: string, peerType?: string) {
    this.handlePeerPresent(peerEndpointId, peerType)
  }

  connectPeer(peerEndpointId: string, peerType?: string) {
    if (!isWebRtcCapablePeer(peerType)) return
    const localEndpointId = this.getLocalEndpointId()
    if (!localEndpointId || peerEndpointId === localEndpointId) return
    if (!this.getNode() || !this.getRoomConnection(peerEndpointId)) return

    const existing = this.sessions.get(peerEndpointId)
    if (existing && !existing.closed && existing.state !== 'failed' && existing.state !== 'closed') {
      return
    }

    void this.startOffer(peerEndpointId)
  }

  handlePeerLeft(peerEndpointId: string) {
    this.closePeer(peerEndpointId, false)
    this.clearEarlyCandidatesForPeer(peerEndpointId)
  }

  closeAll(sendCloseSignal = true) {
    for (const peerId of [...this.sessions.keys()]) {
      this.closePeer(peerId, sendCloseSignal)
    }
    this.earlyCandidates.clear()
  }

  private handlePeerPresent(peerEndpointId: string, peerType?: string) {
    if (!isWebRtcCapablePeer(peerType)) return
    const localEndpointId = this.getLocalEndpointId()
    if (!localEndpointId || peerEndpointId === localEndpointId) return
    if (!this.getNode() || !this.getRoomConnection(peerEndpointId)) return

    // Deterministic tie-breaker so only one browser initiates an offer per pair.
    if (localEndpointId >= peerEndpointId) return

    const existing = this.sessions.get(peerEndpointId)
    if (existing && !existing.closed && existing.state !== 'failed' && existing.state !== 'closed') {
      return
    }

    void this.startOffer(peerEndpointId)
  }

  async handleSignal(fromEndpointId: string, payload: WebRtcSignalPayload): Promise<void> {
    switch (payload.type) {
      case 'webrtc-offer':
        await this.handleOffer(fromEndpointId, payload)
        break
      case 'webrtc-answer':
        await this.handleAnswer(fromEndpointId, payload.sessionId, payload.sdp, payload.relayUrl)
        break
      case 'webrtc-candidate':
        await this.handleCandidate(fromEndpointId, payload.sessionId, payload.candidate)
        break
      case 'webrtc-close': {
        const session = this.sessions.get(fromEndpointId)
        if (session && session.sessionId === payload.sessionId) {
          this.closePeer(fromEndpointId, false)
          this.callbacks.onPeerFallback?.(fromEndpointId)
        }
        break
      }
    }
  }

  private earlyKey(peerEndpointId: string, sessionId: string) {
    return `${peerEndpointId}:${sessionId}`
  }

  private clearEarlyCandidatesForPeer(peerEndpointId: string) {
    const prefix = `${peerEndpointId}:`
    for (const key of [...this.earlyCandidates.keys()]) {
      if (key.startsWith(prefix)) {
        this.earlyCandidates.delete(key)
      }
    }
  }

  private isCurrent(session: RoomPeerSession): boolean {
    return !session.closed && this.sessions.get(session.peerEndpointId) === session
  }

  private sendSignal(peerEndpointId: string, payload: WebRtcSignalPayload) {
    const room = this.getRoomConnection(peerEndpointId)
    if (!room) return
    room.sendRelay(peerEndpointId, payload)
  }

  private registerPeerRelay(peerEndpointId: string, relayUrl?: string) {
    if (!relayUrl) return
    const node = this.getNode()
    if (!node) return
    try {
      node.set_peer_relay_url(peerEndpointId, relayUrl)
    } catch {
      // Relay metadata is optional; N0 lookup still covers fallback.
    }
  }

  private createSession(peerEndpointId: string, sessionId: string, role: 'offerer' | 'answerer'): RoomPeerSession {
    this.closePeer(peerEndpointId, false)
    const pc = new RTCPeerConnection(buildRtcConfig(getStunIceServers()))
    const session: RoomPeerSession = {
      peerEndpointId,
      sessionId,
      role,
      pc,
      dc: null,
      state: 'gathering',
      openedOnce: false,
      closed: false,
      descriptionSent: false,
      remoteDescriptionSet: false,
      pendingLocalCandidates: [],
      pendingRemoteCandidates: [],
      connectTimer: 0,
      disconnectTimer: 0,
    }
    this.sessions.set(peerEndpointId, session)

    pc.addEventListener('icecandidate', (event) => {
      if (!this.isCurrent(session)) return
      const serialized = serializeIceCandidate(event.candidate)
      if (!session.descriptionSent) {
        session.pendingLocalCandidates.push(serialized)
        return
      }
      this.sendSignal(peerEndpointId, {
        type: 'webrtc-candidate',
        sessionId,
        candidate: serialized,
      })
    })

    pc.addEventListener('iceconnectionstatechange', () => {
      if (!this.isCurrent(session)) return
      const ice = pc.iceConnectionState
      if (ice === 'failed') {
        this.failSession(session)
      } else if (ice === 'connected' || ice === 'completed') {
        if (session.disconnectTimer) {
          window.clearTimeout(session.disconnectTimer)
          session.disconnectTimer = 0
        }
      } else if (ice === 'disconnected' && session.openedOnce) {
        if (!session.disconnectTimer) {
          session.disconnectTimer = window.setTimeout(() => {
            session.disconnectTimer = 0
            if (this.isCurrent(session) && pc.iceConnectionState === 'disconnected') {
              this.closePeer(peerEndpointId, true)
              this.callbacks.onPeerFallback?.(peerEndpointId)
            }
          }, DISCONNECTED_GRACE_MS)
        }
      } else if (ice === 'closed' && session.openedOnce) {
        this.closePeer(peerEndpointId, false)
        this.callbacks.onPeerFallback?.(peerEndpointId)
      }
    })

    pc.addEventListener('connectionstatechange', () => {
      if (!this.isCurrent(session)) return
      if (pc.connectionState === 'failed') {
        this.failSession(session)
      }
    })

    return session
  }

  private wireDataChannel(session: RoomPeerSession, channel: RTCDataChannel) {
    session.dc = channel
    channel.binaryType = 'arraybuffer'

    const handleOpen = async () => {
      if (!this.isCurrent(session)) return
      const node = this.getNode()
      if (!node) return
      if (session.connectTimer) {
        window.clearTimeout(session.connectTimer)
        session.connectTimer = 0
      }
      try {
        node.attach_webrtc_channel(session.peerEndpointId, channel)
      } catch {
        this.failSession(session)
        return
      }
      session.openedOnce = true
      session.state = 'open'
      const icePair = await inspectSelectedIcePair(session.pc)
      if (!this.isCurrent(session)) return
      recordDiagnostic({
        atMs: 0,
        stage: 'webrtc',
        outcome: 'ok',
        path: 'webrtc',
        ...(icePair ? { iceLocal: icePair.local, iceRemote: icePair.remote } : {}),
      })
      this.callbacks.onPeerOpen?.(session.peerEndpointId, icePair)
    }

    if (channel.readyState === 'open') {
      void handleOpen()
    } else {
      channel.addEventListener('open', () => {
        void handleOpen()
      })
    }

    channel.addEventListener('close', () => {
      if (!this.isCurrent(session)) return
      this.detachPeerChannel(session.peerEndpointId, channel)
      if (session.openedOnce) {
        this.closePeer(session.peerEndpointId, false)
        this.callbacks.onPeerFallback?.(session.peerEndpointId)
      } else {
        this.failSession(session)
      }
    })

    channel.addEventListener('error', () => {
      if (!this.isCurrent(session)) return
      this.failSession(session)
    })
  }

  private armConnectTimeout(session: RoomPeerSession) {
    if (session.connectTimer) window.clearTimeout(session.connectTimer)
    session.connectTimer = window.setTimeout(() => {
      session.connectTimer = 0
      if (!this.isCurrent(session) || session.openedOnce) return
      this.failSession(session)
    }, isWebRtcBlocked() ? 1500 : 10000)
  }

  private flushLocalCandidates(session: RoomPeerSession) {
    session.descriptionSent = true
    const queued = session.pendingLocalCandidates.splice(0)
    for (const candidate of queued) {
      if (!this.isCurrent(session)) return
      this.sendSignal(session.peerEndpointId, {
        type: 'webrtc-candidate',
        sessionId: session.sessionId,
        candidate,
      })
    }
  }

  private async flushRemoteCandidates(session: RoomPeerSession) {
    const queued = session.pendingRemoteCandidates.splice(0)
    for (const candidate of queued) {
      if (!this.isCurrent(session)) return
      try {
        await session.pc.addIceCandidate(candidate ?? undefined)
      } catch {
        // Ignore stale or unsupported remote ICE candidates.
      }
    }
  }

  private async startOffer(peerEndpointId: string) {
    const node = this.getNode()
    if (!node || !this.getRoomConnection(peerEndpointId)) return

    const sessionId = generateId()
    recordDiagnostic({ atMs: 0, stage: 'webrtc', outcome: 'start' })

    let session: RoomPeerSession | null = null
    try {
      session = this.createSession(peerEndpointId, sessionId, 'offerer')
      const dc = session.pc.createDataChannel(DATA_CHANNEL_LABEL, {
        ordered: false,
        maxRetransmits: 0,
      })
      this.wireDataChannel(session, dc)

      const offer = await session.pc.createOffer()
      if (!this.isCurrent(session)) return
      await session.pc.setLocalDescription(offer)
      if (!this.isCurrent(session)) return

      const sdp = session.pc.localDescription?.sdp ?? offer.sdp
      if (!sdp) {
        this.failSession(session)
        return
      }
      const relayUrl = node.home_relay_url() ?? undefined
      session.state = 'waiting-answer'
      this.sendSignal(peerEndpointId, {
        type: 'webrtc-offer',
        sessionId,
        sdp,
        ...(relayUrl ? { relayUrl } : {}),
      })
      this.flushLocalCandidates(session)
      this.armConnectTimeout(session)
    } catch {
      if (session) {
        this.failSession(session)
      } else {
        recordDiagnostic({ atMs: 0, stage: 'webrtc', outcome: 'failed' })
        this.callbacks.onPeerFallback?.(peerEndpointId)
      }
    }
  }

  private async handleOffer(fromEndpointId: string, payload: WebRtcOfferPayload) {
    if (!payload.sdp || !payload.sessionId) return
    const node = this.getNode()
    if (!node || !this.getRoomConnection(fromEndpointId)) return

    const localEndpointId = this.getLocalEndpointId()
    const existing = this.sessions.get(fromEndpointId)
    if (
      existing &&
      !existing.closed &&
      existing.role === 'offerer' &&
      existing.state !== 'failed' &&
      existing.state !== 'closed' &&
      localEndpointId < fromEndpointId
    ) {
      return
    }

    this.registerPeerRelay(fromEndpointId, payload.relayUrl)
    recordDiagnostic({ atMs: 0, stage: 'webrtc', outcome: 'start' })

    let session: RoomPeerSession | null = null
    try {
      const current = this.createSession(fromEndpointId, payload.sessionId, 'answerer')
      session = current

      const earlyKey = this.earlyKey(fromEndpointId, payload.sessionId)
      const buffered = this.earlyCandidates.get(earlyKey)
      if (buffered) {
        current.pendingRemoteCandidates.push(...buffered)
        this.earlyCandidates.delete(earlyKey)
      }

      current.pc.addEventListener('datachannel', (event) => {
        if (!this.isCurrent(current)) return
        this.wireDataChannel(current, event.channel)
      })

      await current.pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp })
      if (!this.isCurrent(current)) return
      current.remoteDescriptionSet = true
      await this.flushRemoteCandidates(current)
      if (!this.isCurrent(current)) return

      const answer = await current.pc.createAnswer()
      if (!this.isCurrent(current)) return
      await current.pc.setLocalDescription(answer)
      if (!this.isCurrent(current)) return

      const sdp = current.pc.localDescription?.sdp ?? answer.sdp
      if (!sdp) {
        this.failSession(current)
        return
      }
      const relayUrl = node.home_relay_url() ?? undefined
      current.state = 'connecting'
      this.sendSignal(fromEndpointId, {
        type: 'webrtc-answer',
        sessionId: payload.sessionId,
        sdp,
        ...(relayUrl ? { relayUrl } : {}),
      })
      this.flushLocalCandidates(current)
      this.armConnectTimeout(current)
    } catch {
      if (session) {
        this.failSession(session)
      } else {
        recordDiagnostic({ atMs: 0, stage: 'webrtc', outcome: 'failed' })
        this.callbacks.onPeerFallback?.(fromEndpointId)
      }
    }
  }

  private async handleAnswer(
    fromEndpointId: string,
    sessionId: string,
    sdp: string,
    relayUrl?: string,
  ) {
    if (!sdp || !sessionId) return
    const session = this.sessions.get(fromEndpointId)
    if (!session || session.closed || session.sessionId !== sessionId) return
    if (session.pc.signalingState !== 'have-local-offer') return

    this.registerPeerRelay(fromEndpointId, relayUrl)
    try {
      session.state = 'connecting'
      await session.pc.setRemoteDescription({ type: 'answer', sdp })
      if (!this.isCurrent(session)) return
      session.remoteDescriptionSet = true
      await this.flushRemoteCandidates(session)
    } catch {
      this.failSession(session)
    }
  }

  private async handleCandidate(
    fromEndpointId: string,
    sessionId: string,
    candidate: WebRtcIceCandidatePayload | null,
  ) {
    if (!sessionId) return
    const session = this.sessions.get(fromEndpointId)
    if (!session || session.closed || session.sessionId !== sessionId) {
      if (!session || session.sessionId !== sessionId) {
        const key = this.earlyKey(fromEndpointId, sessionId)
        if (!this.earlyCandidates.has(key) && this.earlyCandidates.size >= MAX_EARLY_CANDIDATE_KEYS) {
          const oldestKey = this.earlyCandidates.keys().next().value
          if (oldestKey) this.earlyCandidates.delete(oldestKey)
        }
        const list = this.earlyCandidates.get(key) ?? []
        if (list.length < MAX_EARLY_CANDIDATES_PER_SESSION) {
          list.push(candidate)
          this.earlyCandidates.set(key, list)
        }
      }
      return
    }
    if (!session.remoteDescriptionSet) {
      if (session.pendingRemoteCandidates.length < MAX_EARLY_CANDIDATES_PER_SESSION) {
        session.pendingRemoteCandidates.push(candidate)
      }
      return
    }
    try {
      await session.pc.addIceCandidate(candidate ?? undefined)
    } catch {
      // Ignore stale or unsupported remote ICE candidates.
    }
  }

  private detachPeerChannel(peerEndpointId: string, channel?: RTCDataChannel | null) {
    const node = this.getNode()
    if (!node || !channel) return
    try {
      node.detach_webrtc_channel(peerEndpointId, channel)
    } catch {
      // Ignore detach failures during cleanup.
    }
  }

  private failSession(session: RoomPeerSession) {
    if (!this.isCurrent(session) || session.state === 'failed') return
    session.state = 'failed'
    this.sessions.delete(session.peerEndpointId)
    this.disposeSession(session, true)
    recordDiagnostic({
      atMs: 0,
      stage: 'webrtc',
      outcome: 'failed',
    })
    this.callbacks.onPeerFallback?.(session.peerEndpointId)
  }

  private closePeer(peerEndpointId: string, sendCloseSignal: boolean) {
    const session = this.sessions.get(peerEndpointId)
    if (!session) return
    this.sessions.delete(peerEndpointId)
    this.disposeSession(session, sendCloseSignal)
  }

  private disposeSession(session: RoomPeerSession, sendCloseSignal: boolean) {
    if (session.closed) return
    session.closed = true
    if (session.connectTimer) {
      window.clearTimeout(session.connectTimer)
      session.connectTimer = 0
    }
    if (session.disconnectTimer) {
      window.clearTimeout(session.disconnectTimer)
      session.disconnectTimer = 0
    }
    if (sendCloseSignal && session.descriptionSent) {
      this.sendSignal(session.peerEndpointId, {
        type: 'webrtc-close',
        sessionId: session.sessionId,
      })
    }
    const dc = session.dc
    session.dc = null
    this.detachPeerChannel(session.peerEndpointId, dc)
    try {
      dc?.close()
    } catch {
      // Ignore DataChannel close errors.
    }
    try {
      session.pc.close()
    } catch {
      // Ignore RTCPeerConnection close errors.
    }
  }
}
