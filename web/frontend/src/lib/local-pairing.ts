export type LocalPairingKind = 'o' | 'a'

export type LocalPairingPayload = {
  v: 1
  t: LocalPairingKind
  e: string
  s: string
  r?: string
}

const TOKEN_PREFIX_DEFLATE = 'av1z:'
const TOKEN_PREFIX_RAW = 'av1:'
const HASH_PREFIX = '#pair='
const ENDPOINT_ID_PATTERN = /^[0-9a-f]{64}$/i
const MAX_SDP_BYTES = 16 * 1024
const MAX_RELAY_URL_CHARS = 512
const MAX_TOKEN_CHARS = 24 * 1024
const MAX_DECOMPRESSED_BYTES = 32 * 1024

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/')
  const padLen = (4 - (normalized.length % 4)) % 4
  const padded = normalized + '='.repeat(padLen)
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    throw new Error('Corrupted pairing payload')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

async function compressDeflateRaw(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null
  try {
    const copy = new Uint8Array(input.byteLength)
    copy.set(input)
    const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream('deflate-raw'))
    const buffer = await new Response(stream).arrayBuffer()
    return new Uint8Array(buffer)
  } catch {
    return null
  }
}

async function decompressDeflateRaw(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser does not support compressed pairing codes')
  }
  const copy = new Uint8Array(input.byteLength)
  copy.set(input)
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_DECOMPRESSED_BYTES) {
        await reader.cancel()
        throw new Error('Pairing payload exceeds maximum size')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function validatePayload(value: unknown): LocalPairingPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid pairing payload')
  }
  const candidate = value as Record<string, unknown>
  if (candidate.v !== 1) {
    throw new Error('Unsupported pairing payload version')
  }
  if (candidate.t !== 'o' && candidate.t !== 'a') {
    throw new Error('Invalid pairing payload kind')
  }
  if (typeof candidate.e !== 'string' || !ENDPOINT_ID_PATTERN.test(candidate.e)) {
    throw new Error('Invalid peer endpoint ID in pairing payload')
  }
  if (
    typeof candidate.s !== 'string' ||
    candidate.s.length === 0 ||
    candidate.s.length > MAX_SDP_BYTES ||
    !candidate.s.includes('v=0')
  ) {
    throw new Error('Invalid SDP in pairing payload')
  }

  let relayUrl: string | undefined
  if (candidate.r !== undefined) {
    if (typeof candidate.r !== 'string' || candidate.r.length > MAX_RELAY_URL_CHARS) {
      throw new Error('Invalid relay URL in pairing payload')
    }
    let parsed: URL
    try {
      parsed = new URL(candidate.r)
    } catch {
      throw new Error('Malformed relay URL in pairing payload')
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Unsupported relay URL protocol in pairing payload')
    }
    relayUrl = parsed.toString()
  }

  return {
    v: 1,
    t: candidate.t,
    e: candidate.e.toLowerCase(),
    s: candidate.s,
    ...(relayUrl ? { r: relayUrl } : {}),
  }
}

export async function encodePairingPayload(payload: LocalPairingPayload): Promise<string> {
  const validated = validatePayload(payload)
  const raw = new TextEncoder().encode(JSON.stringify(validated))
  const compressed = await compressDeflateRaw(raw)
  if (compressed && compressed.byteLength < raw.byteLength) {
    return `${TOKEN_PREFIX_DEFLATE}${bytesToBase64Url(compressed)}`
  }
  return `${TOKEN_PREFIX_RAW}${bytesToBase64Url(raw)}`
}

export function extractPairingToken(rawInput: string): string | null {
  const trimmed = rawInput.trim()
  if (!trimmed || trimmed.length > MAX_TOKEN_CHARS) return null

  if (trimmed.startsWith(TOKEN_PREFIX_DEFLATE) || trimmed.startsWith(TOKEN_PREFIX_RAW)) {
    return trimmed
  }

  const hashIdx = trimmed.indexOf(HASH_PREFIX)
  if (hashIdx >= 0) {
    const fragment = trimmed.slice(hashIdx + HASH_PREFIX.length)
    const endIdx = fragment.search(/[\s&#]/)
    const rawToken = endIdx >= 0 ? fragment.slice(0, endIdx) : fragment
    try {
      const decoded = decodeURIComponent(rawToken).trim()
      return decoded || null
    } catch {
      return null
    }
  }

  return null
}

export async function decodePairingPayload(rawInput: string): Promise<LocalPairingPayload> {
  const token = extractPairingToken(rawInput)
  if (!token) {
    throw new Error('No valid Altair Vega local pairing code found')
  }

  let jsonBytes: Uint8Array
  if (token.startsWith(TOKEN_PREFIX_DEFLATE)) {
    const compressed = base64UrlToBytes(token.slice(TOKEN_PREFIX_DEFLATE.length))
    jsonBytes = await decompressDeflateRaw(compressed)
  } else if (token.startsWith(TOKEN_PREFIX_RAW)) {
    jsonBytes = base64UrlToBytes(token.slice(TOKEN_PREFIX_RAW.length))
  } else {
    throw new Error('Unrecognized pairing token format')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(jsonBytes))
  } catch {
    throw new Error('Corrupted pairing payload')
  }

  return validatePayload(parsed)
}

export function buildPairingOfferUrl(token: string, baseHref = window.location.href): string {
  const url = new URL(baseHref)
  url.searchParams.delete('code')
  url.hash = `pair=${encodeURIComponent(token)}`
  return url.toString()
}

export function readPairingHashFromLocation(loc: Location = window.location): string | null {
  if (!loc.hash || !loc.hash.startsWith(HASH_PREFIX)) return null
  return extractPairingToken(loc.hash)
}
