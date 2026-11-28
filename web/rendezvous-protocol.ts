export const RENDEZVOUS_PATH = '/__altair_vega_rendezvous'
export const RENDEZVOUS_NEARBY_MODE = 'nearby'

export const RENDEZVOUS_CLOSE_INVALID_PAYLOAD = 1003
export const RENDEZVOUS_CLOSE_MESSAGE_TOO_LARGE = 1009
export const RENDEZVOUS_CLOSE_ROOM_EXPIRED = 4000

function parseIpv4(raw: string): string | null {
  const parts = raw.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    octets.push(value)
  }
  if (octets[0] === 127) return 'loopback'
  return `v4:${octets.join('.')}`
}

function expandIpv6(raw: string): number[] | null {
  let addr = raw.toLowerCase()
  const lastColon = addr.lastIndexOf(':')
  if (lastColon !== -1 && addr.includes('.')) {
    const ipv4Tail = addr.slice(lastColon + 1)
    const parts = ipv4Tail.split('.')
    if (parts.length !== 4) return null
    const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1))
    if (octets.some((o) => o < 0 || o > 255)) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`
  }

  const halves = addr.split('::')
  if (halves.length > 2) return null

  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  if (halves.length === 1 && left.length !== 8) return null
  if (halves.length === 2 && left.length + right.length >= 8) return null

  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  if (groups.length !== 8) return null

  const values: number[] = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    values.push(Number.parseInt(group, 16))
  }
  return values
}

/**
 * Normalizes a client IP into a same-network grouping key:
 * - Loopback (127.0.0.0/8, ::1) -> "loopback"
 * - IPv4 and IPv4-mapped IPv6 (::ffff:a.b.c.d) -> "v4:a.b.c.d"
 * - IPv6 -> /64 LAN prefix "v6:xxxx:xxxx:xxxx:xxxx"
 */
export function normalizeClientNetworkGroup(rawIp: string | null | undefined): string | null {
  if (!rawIp) return null
  let trimmed = rawIp.trim()
  if (!trimmed) return null
  const outerZoneIndex = trimmed.indexOf('%')
  if (outerZoneIndex !== -1 && !trimmed.slice(outerZoneIndex).includes(']')) {
    trimmed = trimmed.slice(0, outerZoneIndex)
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1)
  }
  const zoneIndex = trimmed.indexOf('%')
  if (zoneIndex !== -1) {
    trimmed = trimmed.slice(0, zoneIndex)
  }

  if (!trimmed.includes(':')) {
    return parseIpv4(trimmed)
  }

  const groups = expandIpv6(trimmed)
  if (!groups) return null

  // ::1 loopback
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) {
    return 'loopback'
  }

  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const a = (groups[6] >> 8) & 0xff
    const b = groups[6] & 0xff
    const c = (groups[7] >> 8) & 0xff
    const d = groups[7] & 0xff
    if (a === 127) return 'loopback'
    return `v4:${a}.${b}.${c}.${d}`
  }

  const prefix = groups
    .slice(0, 4)
    .map((g) => g.toString(16).padStart(4, '0'))
    .join(':')
  return `v6:${prefix}`
}

export function describeRendezvousClose(code: number, reason?: string): string | null {
  const detail = reason?.trim()
  switch (code) {
    case RENDEZVOUS_CLOSE_INVALID_PAYLOAD:
      return detail || 'The room service rejected an invalid rendezvous message.'
    case RENDEZVOUS_CLOSE_MESSAGE_TOO_LARGE:
      return detail || 'The room service rejected a rendezvous message that was too large.'
    case RENDEZVOUS_CLOSE_ROOM_EXPIRED:
      return detail || 'The rendezvous room expired. Start a new room with a fresh code.'
    default:
      return null
  }
}

export type RoomPeerInfo = {
  endpointId: string
  connectedAt: number
  peerType?: string
  label?: string
}

export type ResumeQueryPayload = {
  type: 'resume-query'
  requestId: string
  sourceEndpointId: string
  storageKey: string
  hashHex: string
  sizeBytes: number
  chunkSizeBytes: number
  name: string
  mimeType: string
}

export type ResumeReplyPayload = {
  type: 'resume-reply'
  requestId: string
  storageKey: string
  localBytes: number
  missingRanges: Array<{ start: number; end: number }>
}

export type ResumeRelayPayload = ResumeQueryPayload | ResumeReplyPayload

export type WebRtcIceCandidatePayload = {
  candidate: string
  sdpMid?: string | null
  sdpMLineIndex?: number | null
  usernameFragment?: string | null
}

export type WebRtcOfferPayload = {
  type: 'webrtc-offer'
  sessionId: string
  sdp: string
  relayUrl?: string
}

export type WebRtcAnswerPayload = {
  type: 'webrtc-answer'
  sessionId: string
  sdp: string
  relayUrl?: string
}

export type WebRtcCandidatePayload = {
  type: 'webrtc-candidate'
  sessionId: string
  candidate: WebRtcIceCandidatePayload | null
}

export type WebRtcClosePayload = {
  type: 'webrtc-close'
  sessionId: string
}

export type WebRtcSignalPayload =
  | WebRtcOfferPayload
  | WebRtcAnswerPayload
  | WebRtcCandidatePayload
  | WebRtcClosePayload

export type RendezvousRelayPayload = ResumeRelayPayload | WebRtcSignalPayload

export type RendezvousServerEvent =
  | { type: 'snapshot'; peers: RoomPeerInfo[] }
  | { type: 'peer-joined'; endpointId: string; connectedAt: number; peerType?: string; label?: string }
  | { type: 'peer-left'; endpointId: string }
  | { type: 'relay'; fromEndpointId: string; payload: RendezvousRelayPayload }

export type RendezvousClientEvent =
  | { type: 'relay'; toEndpointId: string; payload: RendezvousRelayPayload }
