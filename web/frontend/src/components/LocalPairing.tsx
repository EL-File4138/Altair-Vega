import { Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import qrcode from 'qrcode-generator'
import { Camera, Check, CheckCircle2, Copy, Link2, Maximize2, QrCode, RefreshCcw, Wifi, X } from 'lucide-solid'

import {
  addToast,
  markPeerLeft,
  setConnectionState,
  setPeerTransport,
  state,
  upsertPeer,
} from '../lib/state'
import {
  buildPairingOfferUrl,
  decodePairingPayload,
  encodePairingPayload,
} from '../lib/local-pairing'
import {
  LocalWebRtcSession,
  isWebRtcBlocked,
  type IcePairSummary,
} from '../lib/webrtc'
import QrScanner from './QrScanner'

import './LocalPairing.css'

type LocalPairingProps = {
  initialOfferToken?: string | null
  onInitialOfferConsumed?: () => void
}

type PairingStep =
  | 'idle'
  | 'paste-offer'
  | 'creating-offer'
  | 'show-offer'
  | 'creating-answer'
  | 'show-answer'
  | 'connecting'
  | 'connected'

function renderQrDataUrl(text: string): string | null {
  if (!text) return null
  try {
    const qr = qrcode(0, 'L')
    qr.addData(text)
    qr.make()
    // 4-module quiet zone (ISO/IEC 18004) at 6px/module for reliable mobile camera scanning.
    return qr.createDataURL(6, 24)
  } catch {
    return null
  }
}

async function copyClipboardText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.readOnly = true
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  document.execCommand('copy')
  textarea.remove()
}

export default function LocalPairing(props: LocalPairingProps) {
  const [step, setStep] = createSignal<PairingStep>('idle')
  const [offerToken, setOfferToken] = createSignal('')
  const [answerToken, setAnswerToken] = createSignal('')
  const [pasteInput, setPasteInput] = createSignal('')
  const [scannerMode, setScannerMode] = createSignal<'offer' | 'answer' | null>(null)
  const [statusMessage, setStatusMessage] = createSignal<string | null>(null)
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null)
  const [copiedKind, setCopiedKind] = createSignal<'link' | 'code' | 'answer' | null>(null)
  const [connectedSummary, setConnectedSummary] = createSignal<string>('')
  const [connectedPath, setConnectedPath] = createSignal<'webrtc' | 'relay'>('webrtc')
  const [answerFallbackReady, setAnswerFallbackReady] = createSignal(false)
  const [enlargedQr, setEnlargedQr] = createSignal<{ src: string; title: string } | null>(null)

  const activeSessions = new Map<string, LocalWebRtcSession>()
  const peersWithRelay = new Set<string>()
  let pendingSession: LocalWebRtcSession | null = null
  let consumedInitialToken = false
  let applyingOffer = false
  let copiedTimer = 0

  const offerUrl = createMemo(() => (offerToken() ? buildPairingOfferUrl(offerToken()) : ''))
  const offerQrUrl = createMemo(() => renderQrDataUrl(offerUrl()))
  const answerQrUrl = createMemo(() => renderQrDataUrl(answerToken()))

  const clearPendingSession = () => {
    if (pendingSession) {
      pendingSession.close()
      pendingSession = null
    }
  }

  const resetToIdle = () => {
    clearPendingSession()
    setScannerMode(null)
    setEnlargedQr(null)
    setOfferToken('')
    setAnswerToken('')
    setAnswerFallbackReady(false)
    setPasteInput('')
    setStatusMessage(null)
    setErrorMessage(null)
    setStep('idle')
  }

  const finishAnswerWithFallback = () => {
    clearPendingSession()
    setScannerMode(null)
    setEnlargedQr(null)
    setAnswerToken('')
    setAnswerFallbackReady(false)
    setConnectedPath('relay')
    setConnectedSummary('Iroh relay fallback')
    setStatusMessage(null)
    setErrorMessage(null)
    setStep('connected')
  }

  const promoteSession = (
    session: LocalWebRtcSession,
    peerEndpointId: string,
    path: 'webrtc' | 'relay',
    icePair: IcePairSummary | null,
  ) => {
    const existing = activeSessions.get(peerEndpointId)
    if (path === 'webrtc') {
      if (existing && existing !== session) {
        existing.close()
      }
      activeSessions.set(peerEndpointId, session)
    } else {
      if (existing && existing !== session) {
        // Keep the existing active WebRTC session rather than downgrading on a secondary failure.
        if (pendingSession === session) {
          pendingSession = null
        }
        return
      }
      activeSessions.delete(peerEndpointId)
    }
    if (pendingSession === session) {
      pendingSession = null
    }

    setEnlargedQr(null)
    upsertPeer(peerEndpointId, Date.now(), 'browser-web', 'Local peer')
    setPeerTransport(peerEndpointId, path, icePair ?? null)
    setConnectionState(path === 'webrtc' ? 'connected' : 'fallback')

    if (path === 'webrtc') {
      const pairLabel = icePair ? ` (${icePair.local}/${icePair.remote})` : ''
      setConnectedPath('webrtc')
      setConnectedSummary(`WebRTC direct${pairLabel}`)
      setAnswerFallbackReady(false)
      setStatusMessage(null)
      setErrorMessage(null)
      setStep('connected')
      addToast('success', `Local WebRTC connected${pairLabel}`)
    } else {
      setConnectedPath('relay')
      setConnectedSummary('Iroh relay fallback')
      setAnswerFallbackReady(false)
      setStatusMessage(null)
      setErrorMessage(null)
      setStep('connected')
      addToast('warning', 'WebRTC unavailable; using Iroh relay fallback')
    }
  }

  const canFallbackToRelay = (peerEndpointId: string): boolean => {
    return Boolean(peersWithRelay.has(peerEndpointId) || state.node?.home_relay_url())
  }

  const createTrackedSession = () => {
    if (!state.node) throw new Error('Browser node is not ready yet')
    const session = new LocalWebRtcSession(state.node, {
      onOpen(peerEndpointId, icePair) {
        promoteSession(session, peerEndpointId, 'webrtc', icePair)
      },
      onClose(peerEndpointId) {
        if (peerEndpointId && activeSessions.get(peerEndpointId) === session) {
          activeSessions.delete(peerEndpointId)
          if (canFallbackToRelay(peerEndpointId)) {
            setPeerTransport(peerEndpointId, 'relay', null)
          } else {
            markPeerLeft(peerEndpointId)
          }
          addToast('warning', 'Local WebRTC link closed')
        }
      },
      onFailure(peerEndpointId, reason) {
        if (peerEndpointId && canFallbackToRelay(peerEndpointId)) {
          // While creating or displaying the Answer QR, keep the QR visible so the offerer can
          // still scan or paste it to learn our endpoint ID and relay URL.
          if (step() === 'show-answer' || step() === 'creating-answer' || applyingOffer) {
            upsertPeer(peerEndpointId, Date.now(), 'browser-web', 'Local peer')
            setPeerTransport(peerEndpointId, 'relay', null)
            setConnectionState('fallback')
            setAnswerFallbackReady(true)
            setStatusMessage(
              'WebRTC unavailable — relay fallback ready. Still show or send this Answer QR to the first device.',
            )
            addToast('warning', 'WebRTC failed; relay fallback ready after peer applies answer')
            return
          }
          promoteSession(session, peerEndpointId, 'relay', null)
          return
        }
        setErrorMessage(reason)
        if (pendingSession === session) {
          pendingSession = null
          if (step() !== 'show-answer') {
            setStep('idle')
          }
        }
        addToast('error', reason)
      },
    })
    return session
  }

  const handleCreateOffer = async () => {
    if (!state.node || !state.endpointId) return
    clearPendingSession()
    setScannerMode(null)
    setErrorMessage(null)
    setStatusMessage('Gathering local network candidates...')
    setStep('creating-offer')

    let session: LocalWebRtcSession | null = null
    try {
      session = createTrackedSession()
      pendingSession = session
      const payload = await session.createLocalOffer(state.endpointId)
      if (pendingSession !== session) return
      const encoded = await encodePairingPayload(payload)
      if (pendingSession !== session) return
      setOfferToken(encoded)
      setAnswerToken('')
      setPasteInput('')
      setStatusMessage(null)
      setStep('show-offer')
    } catch (err) {
      if (session && pendingSession !== session) return
      clearPendingSession()
      setStep('idle')
      const message = err instanceof Error ? err.message : String(err)
      setErrorMessage(message)
      addToast('error', `Failed to create offer: ${message}`)
    }
  }

  const handleApplyOffer = async (rawValue: string) => {
    if (!state.node || !state.endpointId || applyingOffer) return
    applyingOffer = true
    setErrorMessage(null)
    setStatusMessage('Preparing local pairing answer...')
    if (scannerMode() !== 'offer') {
      setStep('creating-answer')
    }

    let session: LocalWebRtcSession | null = null
    try {
      const offer = await decodePairingPayload(rawValue)
      if (offer.t !== 'o') {
        throw new Error('That code is an answer, not an offer')
      }
      if (offer.e === state.endpointId) {
        throw new Error('Cannot pair this tab with itself using the same endpoint ID')
      }

      clearPendingSession()
      session = createTrackedSession()
      pendingSession = session
      if (offer.r) peersWithRelay.add(offer.e)

      // Keep any active QR scanner camera stream open until local ICE candidates are gathered,
      // so browsers reveal the device's real LAN host IP in the Answer SDP instead of an
      // mDNS .local alias.
      const answer = await session.acceptLocalOffer(state.endpointId, offer)
      setScannerMode(null)
      if (pendingSession !== session) return
      const encodedAnswer = await encodePairingPayload(answer)
      if (pendingSession !== session) return
      setAnswerToken(encodedAnswer)
      setOfferToken('')
      setPasteInput('')
      setStep('show-answer')

      if (session.linkState === 'failed' && canFallbackToRelay(offer.e)) {
        upsertPeer(offer.e, Date.now(), 'browser-web', 'Local peer')
        setPeerTransport(offer.e, 'relay', null)
        setConnectionState('fallback')
        setAnswerFallbackReady(true)
        setStatusMessage(
          'WebRTC unavailable — relay fallback ready. Still show or send this Answer QR to the first device.',
        )
      } else if (isWebRtcBlocked() && canFallbackToRelay(offer.e)) {
        upsertPeer(offer.e, Date.now(), 'browser-web', 'Local peer')
        setPeerTransport(offer.e, 'relay', null)
        setConnectionState('fallback')
        setAnswerFallbackReady(true)
        setStatusMessage('WebRTC blocked (?webrtc=block). Relay peer registered; send answer to the first device.')
      } else {
        setAnswerFallbackReady(false)
        setStatusMessage('Show this QR or send the answer code to the first device.')
      }
    } catch (err) {
      setScannerMode(null)
      if (session && pendingSession !== session) return
      clearPendingSession()
      setStep('paste-offer')
      const message = err instanceof Error ? err.message : String(err)
      setErrorMessage(message)
      addToast('error', message)
    } finally {
      applyingOffer = false
    }
  }

  const handleApplyAnswer = async (rawValue: string) => {
    const session = pendingSession
    if (!session) {
      setErrorMessage('Create an offer first before applying an answer')
      return
    }
    setErrorMessage(null)
    setScannerMode(null)
    setStatusMessage('Establishing direct WebRTC link...')
    setStep('connecting')

    try {
      const answer = await decodePairingPayload(rawValue)
      if (pendingSession !== session) return
      if (answer.t !== 'a') {
        throw new Error('Expected a pairing answer code')
      }
      if (answer.e === state.endpointId) {
        throw new Error('Cannot pair with your own endpoint ID')
      }
      if (answer.r) peersWithRelay.add(answer.e)
      await session.acceptLocalAnswer(answer)
    } catch (err) {
      if (pendingSession !== session) return
      setStep('show-offer')
      const message = err instanceof Error ? err.message : String(err)
      setErrorMessage(message)
      addToast('error', message)
    }
  }

  const handleCopy = async (kind: 'link' | 'code' | 'answer', text: string) => {
    if (!text) return
    try {
      await copyClipboardText(text)
      setCopiedKind(kind)
      if (copiedTimer) window.clearTimeout(copiedTimer)
      copiedTimer = window.setTimeout(() => {
        setCopiedKind(null)
        copiedTimer = 0
      }, 1400)
    } catch (err) {
      addToast('error', `Copy failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  createEffect(() => {
    const token = props.initialOfferToken
    if (!token || consumedInitialToken || !state.node || !state.endpointId) return
    consumedInitialToken = true
    props.onInitialOfferConsumed?.()
    void handleApplyOffer(token)
  })

  onCleanup(() => {
    if (copiedTimer) window.clearTimeout(copiedTimer)
    clearPendingSession()
    for (const session of activeSessions.values()) {
      session.close()
    }
    activeSessions.clear()
  })

  const ready = () => Boolean(state.node && state.endpointId)

  return (
    <section class="local-pairing card" aria-label="Local pairing">
      <div class="local-pairing__header">
        <span class="local-pairing__title">
          <Wifi size={14} />
          Local Pairing
        </span>
        <span class="pill pill-neutral">No server</span>
      </div>

      <Show when={errorMessage()}>
        <div class="local-pairing__error" role="alert">{errorMessage()}</div>
      </Show>

      <Show when={statusMessage()}>
        <div class="local-pairing__status" role="status">{statusMessage()}</div>
      </Show>

      <Show when={step() === 'idle'}>
        <p class="local-pairing__hint">
          Pair directly with another browser on your network using QR or copy/paste.
        </p>
        <div class="local-pairing__actions">
          <button
            type="button"
            class="btn btn-primary"
            disabled={!ready()}
            onClick={() => void handleCreateOffer()}
          >
            <QrCode size={14} />
            Create Offer
          </button>
          <button
            type="button"
            class="btn btn-subtle"
            disabled={!ready()}
            onClick={() => {
              setErrorMessage(null)
              setPasteInput('')
              setStep('paste-offer')
            }}
          >
            <Camera size={14} />
            Scan / Paste Offer
          </button>
        </div>
      </Show>

      <Show when={step() === 'paste-offer'}>
        <div class="local-pairing__step">
          <div class="local-pairing__step-label">Scan or paste peer's offer</div>
          <div class="local-pairing__actions">
            <button
              type="button"
              class="btn btn-subtle"
              onClick={() => setScannerMode(scannerMode() === 'offer' ? null : 'offer')}
            >
              <Camera size={14} />
              {scannerMode() === 'offer' ? 'Hide Camera' : 'Scan Offer QR'}
            </button>
            <button type="button" class="btn btn-ghost" onClick={resetToIdle}>
              Back
            </button>
          </div>

          <Show when={scannerMode() === 'offer'}>
            <QrScanner
              label="Scan Offer QR"
              onDetected={(value) => void handleApplyOffer(value)}
              onClose={() => setScannerMode(null)}
            />
          </Show>

          <textarea
            class="input local-pairing__textarea"
            rows={3}
            placeholder="Paste offer link or av1z:... code"
            value={pasteInput()}
            onInput={(e) => setPasteInput(e.currentTarget.value)}
            aria-label="Offer code"
          />
          <button
            type="button"
            class="btn btn-primary"
            disabled={!pasteInput().trim() || !ready()}
            onClick={() => void handleApplyOffer(pasteInput())}
          >
            Accept Offer &amp; Create Answer
          </button>
        </div>
      </Show>

      <Show when={step() === 'show-offer' || step() === 'connecting'}>
        <div class="local-pairing__step">
          <div class="local-pairing__step-label">1. Show QR or share link with peer</div>
          <Show when={offerQrUrl()}>
            <button
              type="button"
              class="local-pairing__qr-wrap"
              onClick={() => setEnlargedQr({ src: offerQrUrl()!, title: 'Offer QR' })}
              title="Click to enlarge QR code for easier scanning"
            >
              <img
                src={offerQrUrl()!}
                alt="QR code for local pairing offer"
                class="local-pairing__qr-image"
              />
              <span class="local-pairing__qr-enlarge">
                <Maximize2 size={11} />
                Tap to enlarge
              </span>
            </button>
          </Show>
          <div class="local-pairing__actions">
            <button
              type="button"
              class={`btn btn-ghost ${copiedKind() === 'link' ? 'is-copied' : ''}`}
              onClick={() => void handleCopy('link', offerUrl())}
            >
              {copiedKind() === 'link' ? <Check size={13} /> : <Link2 size={13} />}
              {copiedKind() === 'link' ? 'Link copied' : 'Copy link'}
            </button>
            <button
              type="button"
              class={`btn btn-ghost ${copiedKind() === 'code' ? 'is-copied' : ''}`}
              onClick={() => void handleCopy('code', offerToken())}
            >
              {copiedKind() === 'code' ? <Check size={13} /> : <Copy size={13} />}
              {copiedKind() === 'code' ? 'Code copied' : 'Copy code'}
            </button>
          </div>

          <div class="local-pairing__divider" />

          <div class="local-pairing__step-label">2. Scan or paste peer's answer</div>
          <div class="local-pairing__actions">
            <button
              type="button"
              class="btn btn-subtle"
              disabled={step() === 'connecting'}
              onClick={() => setScannerMode(scannerMode() === 'answer' ? null : 'answer')}
            >
              <Camera size={14} />
              {scannerMode() === 'answer' ? 'Hide Camera' : 'Scan Answer QR'}
            </button>
            <button type="button" class="btn btn-ghost" onClick={resetToIdle}>
              Cancel
            </button>
          </div>

          <Show when={scannerMode() === 'answer'}>
            <QrScanner
              label="Scan Answer QR"
              onDetected={(value) => void handleApplyAnswer(value)}
              onClose={() => setScannerMode(null)}
            />
          </Show>

          <textarea
            class="input local-pairing__textarea"
            rows={3}
            placeholder="Paste peer's answer code (av1z:...)"
            value={pasteInput()}
            onInput={(e) => setPasteInput(e.currentTarget.value)}
            disabled={step() === 'connecting'}
            aria-label="Answer code"
          />
          <button
            type="button"
            class="btn btn-primary"
            disabled={!pasteInput().trim() || step() === 'connecting'}
            onClick={() => void handleApplyAnswer(pasteInput())}
          >
            {step() === 'connecting' ? 'Connecting...' : 'Connect'}
          </button>
        </div>
      </Show>

      <Show when={step() === 'show-answer'}>
        <div class="local-pairing__step">
          <div class="local-pairing__step-label">Show this Answer QR to the first device</div>
          <Show when={answerQrUrl()}>
            <button
              type="button"
              class="local-pairing__qr-wrap"
              onClick={() => setEnlargedQr({ src: answerQrUrl()!, title: 'Answer QR' })}
              title="Click to enlarge QR code for easier scanning"
            >
              <img
                src={answerQrUrl()!}
                alt="QR code for local pairing answer"
                class="local-pairing__qr-image"
              />
              <span class="local-pairing__qr-enlarge">
                <Maximize2 size={11} />
                Tap to enlarge
              </span>
            </button>
          </Show>
          <div class="local-pairing__actions">
            <button
              type="button"
              class={`btn btn-primary ${copiedKind() === 'answer' ? 'is-copied' : ''}`}
              onClick={() => void handleCopy('answer', answerToken())}
            >
              {copiedKind() === 'answer' ? <Check size={13} /> : <Copy size={13} />}
              {copiedKind() === 'answer' ? 'Answer copied' : 'Copy answer'}
            </button>
            <Show
              when={answerFallbackReady()}
              fallback={
                <button type="button" class="btn btn-ghost" onClick={resetToIdle}>
                  Cancel
                </button>
              }
            >
              <button type="button" class="btn btn-subtle" onClick={finishAnswerWithFallback}>
                Done
              </button>
            </Show>
          </div>
        </div>
      </Show>

      <Show when={step() === 'connected'}>
        <div class="local-pairing__connected">
          <div
            class={`local-pairing__connected-row ${
              connectedPath() === 'relay' ? 'local-pairing__connected-row--fallback' : ''
            }`}
          >
            <CheckCircle2 size={15} />
            <span>{connectedSummary() || 'Connected'}</span>
          </div>
          <button type="button" class="btn btn-subtle" onClick={resetToIdle}>
            <RefreshCcw size={13} />
            Pair another device
          </button>
        </div>
      </Show>

      <Show when={enlargedQr()}>
        {(qr) => (
          <div
            class="local-pairing__qr-modal"
            role="dialog"
            aria-modal="true"
            aria-label={qr().title}
            onClick={() => setEnlargedQr(null)}
          >
            <div class="local-pairing__qr-modal-card" onClick={(e) => e.stopPropagation()}>
              <div class="local-pairing__qr-modal-header">
                <span>{qr().title}</span>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon"
                  onClick={() => setEnlargedQr(null)}
                  aria-label="Close enlarged QR"
                >
                  <X size={16} />
                </button>
              </div>
              <img src={qr().src} alt={qr().title} class="local-pairing__qr-modal-image" />
            </div>
          </div>
        )}
      </Show>
    </section>
  )
}
