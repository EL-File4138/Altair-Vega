import type { WasmBrowserNode } from 'altair-vega-browser'
import type { IceCandidateType } from '../../../diagnostics-protocol'
import { recordDiagnostic } from './diagnostics'
import type { LocalPairingPayload } from './local-pairing'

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
  private connectTimer = 0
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
      if (this.closed || !this.remoteEndpointId || !this.pc) return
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
      if (this.remoteEndpointId) {
        try {
          this.node.detach_webrtc_channel(this.remoteEndpointId)
        } catch {
          // Ignore detach failures during teardown.
        }
      }
      if (this.openedOnce) {
        this.setState('closed')
        this.callbacks.onClose?.(this.remoteEndpointId)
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
      } else if (ice === 'disconnected' && this.openedOnce) {
        // Allow transient ICE hiccups before tearing down; Iroh handles packet loss.
      } else if (ice === 'closed' && this.openedOnce) {
        this.setState('closed')
        this.callbacks.onClose?.(this.remoteEndpointId)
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
    if (this.connectTimer) {
      window.clearTimeout(this.connectTimer)
      this.connectTimer = 0
    }
    if (this.remoteEndpointId) {
      try {
        this.node.detach_webrtc_channel(this.remoteEndpointId)
      } catch {
        // Ignore detach error on failure cleanup.
      }
    }
    recordDiagnostic({
      atMs: 0,
      stage: 'webrtc',
      outcome: 'failed',
    })
    this.setState('failed')
    this.callbacks.onFailure?.(this.remoteEndpointId, reason)
  }

  async createLocalOffer(localEndpointId: string): Promise<LocalPairingPayload> {
    this.closed = false
    this.openedOnce = false
    this.setState('gathering')
    recordDiagnostic({ atMs: 0, stage: 'webrtc', outcome: 'start' })

    const pc = new RTCPeerConnection(buildRtcConfig([]))
    this.wirePeerConnection(pc)

    const dc = pc.createDataChannel(DATA_CHANNEL_LABEL, {
      ordered: false,
      maxRetransmits: 0,
    })
    this.wireDataChannel(dc)

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    await waitForIceGathering(pc)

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
    if (!this.pc) {
      throw new Error('Create a local offer before applying an answer')
    }
    this.registerPeerMetadata(answer)
    this.setState('connecting')
    await this.pc.setRemoteDescription({ type: 'answer', sdp: answer.s })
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
    this.registerPeerMetadata(offer)
    this.setState('gathering')
    recordDiagnostic({ atMs: 0, stage: 'webrtc', outcome: 'start' })

    const pc = new RTCPeerConnection(buildRtcConfig([]))
    this.wirePeerConnection(pc)
    pc.addEventListener('datachannel', (event) => {
      if (this.closed) return
      this.wireDataChannel(event.channel)
    })

    await pc.setRemoteDescription({ type: 'offer', sdp: offer.s })
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    await waitForIceGathering(pc)

    const localDesc = pc.localDescription
    if (!localDesc?.sdp) {
      throw new Error('Failed to generate local WebRTC answer')
    }

    const relayUrl = this.node.home_relay_url() ?? undefined
    this.setState('connecting')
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
    if (this.connectTimer) {
      window.clearTimeout(this.connectTimer)
      this.connectTimer = 0
    }
    if (this.remoteEndpointId) {
      try {
        this.node.detach_webrtc_channel(this.remoteEndpointId)
      } catch {
        // Ignore teardown detach errors.
      }
    }
    try {
      this.dc?.close()
    } catch {
      // Ignore DataChannel close errors.
    }
    try {
      this.pc?.close()
    } catch {
      // Ignore RTCPeerConnection close errors.
    }
    this.dc = null
    this.pc = null
    this.setState('closed')
  }
}
