import { Show, For, createSignal } from 'solid-js'
import { Activity, ChevronDown, Copy, Fingerprint, RadioTower, Settings, Trash2 } from 'lucide-solid'

import {
  PAIRING_MODE_STORAGE_KEY,
  RENDEZVOUS_URL_STORAGE_KEY,
  addToast,
  clearPeers,
  setConnectionState,
  setPairingMode,
  setRoomConnection,
  state,
} from '../lib/state'
import { diagnosticReport } from '../lib/diagnostics'
import { formatPathLabel } from '../lib/format'
import type { PairingMode } from '../lib/types'
import packageInfo from '../../package.json'

import './SidebarSettings.css'

const RENDEZVOUS_HISTORY_KEY = 'altair-vega:rendezvous-history'
const RELEASE_URL = `https://github.com/EL-File4138/Altair-Vega/releases/tag/v${packageInfo.version}`
const TELEMETRY_URL = 'https://github.com/EL-File4138/Altair-Vega/wiki/Telemetry'

/**
 * Compile-time default rendezvous URL.
 * Set via VITE_DEFAULT_RENDEZVOUS_URL env var at build time.
 * Falls back to empty string (meaning "same origin").
 */
const DEFAULT_RENDEZVOUS_URL = import.meta.env.VITE_DEFAULT_RENDEZVOUS_URL ?? ''

type RendezvousOption = PairingMode

function loadHistory(): string[] {
  try {
    const raw = window.localStorage.getItem(RENDEZVOUS_HISTORY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((s: unknown) => typeof s === 'string' && s.length > 0) : []
  } catch {
    return []
  }
}

function saveHistory(urls: string[]) {
  // Never persist the default — it's always injected at render time
  const filtered = DEFAULT_RENDEZVOUS_URL
    ? urls.filter((u) => u !== DEFAULT_RENDEZVOUS_URL)
    : urls
  window.localStorage.setItem(RENDEZVOUS_HISTORY_KEY, JSON.stringify(filtered.slice(0, 10)))
}

/** Returns the full history list including the pinned default (if set). */
function fullHistory(): string[] {
  const user = loadHistory()
  if (!DEFAULT_RENDEZVOUS_URL) return user
  // Default always last, deduplicated
  return [...user.filter((u) => u !== DEFAULT_RENDEZVOUS_URL), DEFAULT_RENDEZVOUS_URL]
}

function addToHistory(url: string) {
  const history = loadHistory().filter((u) => u !== url)
  history.unshift(url)
  saveHistory(history)
}

function removeFromHistory(url: string) {
  if (url === DEFAULT_RENDEZVOUS_URL) return // pinned, cannot remove
  saveHistory(loadHistory().filter((u) => u !== url))
}

function validateWsUrl(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null
    return url.href
  } catch {
    // Try prepending wss:// if no protocol
    try {
      const url = new URL(`wss://${trimmed}`)
      if (url.protocol !== 'wss:') return null
      return url.href
    } catch {
      return null
    }
  }
}

function currentCustomUrl(): string {
  return window.localStorage.getItem(RENDEZVOUS_URL_STORAGE_KEY)?.trim() ?? ''
}

export default function SidebarSettings() {
  const [open, setOpen] = createSignal(false)
  const [copied, setCopied] = createSignal(false)
  const [diagCopied, setDiagCopied] = createSignal(false)
  const [customInput, setCustomInput] = createSignal(currentCustomUrl() || DEFAULT_RENDEZVOUS_URL)
  const [inputError, setInputError] = createSignal<string | null>(null)
  const [history, setHistory] = createSignal(fullHistory())

  const selectedOption = () => state.pairingMode

  const wasmStatus = () => {
    if (state.node) return 'Loaded'
    if (state.connectionState === 'starting') return 'Starting'
    return 'Unavailable'
  }

  const selectedPeerPath = () => {
    const peer = state.peers.find((p) => p.endpointId === state.selectedPeerId)
    if (!peer?.path) return null
    const label = formatPathLabel(peer.path)
    if (!label) return null
    if (peer.path === 'webrtc' && peer.icePair) {
      return `${label} (${peer.icePair.local}/${peer.icePair.remote})`
    }
    return label
  }

  const switchOutOfActiveRoom = () => {
    state.roomConnection?.close()
    setRoomConnection(null)
    clearPeers()
    if (state.node) setConnectionState('ready')
  }

  const handleOptionChange = (option: RendezvousOption) => {
    setInputError(null)

    if (option === 'same-origin') {
      window.localStorage.removeItem(PAIRING_MODE_STORAGE_KEY)
      window.localStorage.removeItem(RENDEZVOUS_URL_STORAGE_KEY)
      switchOutOfActiveRoom()
      setPairingMode('same-origin')
      addToast('info', 'Switched to same-origin rendezvous')
    } else if (option === 'webrtc-local') {
      window.localStorage.setItem(PAIRING_MODE_STORAGE_KEY, 'webrtc-local')
      switchOutOfActiveRoom()
      setPairingMode('webrtc-local')
      addToast('info', 'Switched to Peer to Peer pairing')
    } else if (option === 'custom') {
      window.localStorage.removeItem(PAIRING_MODE_STORAGE_KEY)
      setPairingMode('custom')
      if (!customInput()) {
        setCustomInput(DEFAULT_RENDEZVOUS_URL)
      }
    }
  }

  const handleApplyCustomUrl = () => {
    const validated = validateWsUrl(customInput())
    if (!validated) {
      setInputError('Enter a valid ws:// or wss:// URL')
      return
    }
    setInputError(null)
    window.localStorage.removeItem(PAIRING_MODE_STORAGE_KEY)
    window.localStorage.setItem(RENDEZVOUS_URL_STORAGE_KEY, validated)
    addToHistory(validated)
    setHistory(fullHistory())
    setCustomInput(validated)
    switchOutOfActiveRoom()
    setPairingMode('custom')
    addToast('success', 'Rendezvous URL saved')
  }

  const handlePickHistory = (url: string) => {
    setCustomInput(url)
    setInputError(null)
    window.localStorage.removeItem(PAIRING_MODE_STORAGE_KEY)
    window.localStorage.setItem(RENDEZVOUS_URL_STORAGE_KEY, url)
    addToHistory(url)
    setHistory(fullHistory())
    switchOutOfActiveRoom()
    setPairingMode('custom')
    addToast('success', 'Rendezvous URL saved')
  }

  const handleCopyDiagnostics = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(diagnosticReport(), null, 2))
      setDiagCopied(true)
      window.setTimeout(() => setDiagCopied(false), 1200)
    } catch (err) {
      addToast('error', `Copy failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const handleRemoveHistory = (url: string) => {
    removeFromHistory(url)
    setHistory(fullHistory())
  }

  const handleCopyEndpointId = async () => {
    if (!state.endpointId) return
    try {
      await navigator.clipboard.writeText(state.endpointId)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch (err) {
      addToast('error', `Copy failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const defaultLabel = () => {
    if (DEFAULT_RENDEZVOUS_URL) return `Same origin (default: ${DEFAULT_RENDEZVOUS_URL})`
    return 'Same origin'
  }

  return (
    <div class="sidebar-card">
      <button class="sidebar-card__header" type="button" onClick={() => setOpen(!open())}>
        <span class="sidebar-card__title">
          <Settings size={15} />
          Settings
        </span>
        <ChevronDown class={`sidebar-card__chevron ${open() ? 'is-open' : ''}`} size={16} />
      </button>

      <Show when={open()}>
        <div class="sidebar-card__body sidebar-settings__body">
          {/* Rendezvous URL selector */}
          <div class="sidebar-settings__section">
            <div class="sidebar-settings__label">
              <RadioTower size={14} />
              Rendezvous Service
            </div>

            <div class="rendezvous-options" role="radiogroup" aria-label="Rendezvous service">
              <label class="rendezvous-option" classList={{ 'rendezvous-option--selected': selectedOption() === 'same-origin' }}>
                <input type="radio" name="rendezvous" class="rendezvous-radio" checked={selectedOption() === 'same-origin'} onChange={() => handleOptionChange('same-origin')} />
                <div class="rendezvous-option__content">
                  <span class="rendezvous-option__label">{defaultLabel()}</span>
                  <span class="rendezvous-option__desc">Connect via this server's built-in relay</span>
                </div>
              </label>

              <label class="rendezvous-option" classList={{ 'rendezvous-option--selected': selectedOption() === 'webrtc-local' }}>
                <input type="radio" name="rendezvous" class="rendezvous-radio" checked={selectedOption() === 'webrtc-local'} onChange={() => handleOptionChange('webrtc-local')} />
                <div class="rendezvous-option__content">
                  <span class="rendezvous-option__label">Peer to Peer</span>
                  <span class="rendezvous-option__desc">Pair directly via QR or text without a rendezvous server</span>
                </div>
              </label>

              <label class="rendezvous-option" classList={{ 'rendezvous-option--selected': selectedOption() === 'custom' }}>
                <input type="radio" name="rendezvous" class="rendezvous-radio" checked={selectedOption() === 'custom'} onChange={() => handleOptionChange('custom')} />
                <div class="rendezvous-option__content">
                  <span class="rendezvous-option__label">Custom URL</span>
                  <span class="rendezvous-option__desc">Use a specific rendezvous server</span>
                </div>
              </label>
            </div>

            <Show when={selectedOption() === 'custom'}>
              <div class="rendezvous-custom">
                <div class="rendezvous-custom__input-row">
                  <input
                    type="text"
                    class="input rendezvous-custom__input"
                    classList={{ 'rendezvous-custom__input--error': inputError() !== null }}
                    placeholder="wss://example.com/__altair_vega_rendezvous"
                    value={customInput()}
                    onInput={(e) => { setCustomInput(e.currentTarget.value); setInputError(null) }}
                    onKeyDown={(e) => { if (e.key === 'Enter') handleApplyCustomUrl() }}
                  />
                  <button class="btn btn-primary btn-sm" type="button" onClick={handleApplyCustomUrl}>Apply</button>
                </div>
                <Show when={inputError()}>
                  <div class="rendezvous-custom__error">{inputError()}</div>
                </Show>

                <Show when={history().length > 0}>
                  <div class="rendezvous-history">
                    <div class="rendezvous-history__label">Recent</div>
                    <For each={history()}>
                      {(url) => {
                        const isDefault = () => DEFAULT_RENDEZVOUS_URL && url === DEFAULT_RENDEZVOUS_URL
                        return (
                          <div class="rendezvous-history__item">
                            <button class="rendezvous-history__url" type="button" onClick={() => handlePickHistory(url)} title={url}>
                              {url}
                            </button>
                            <Show when={isDefault()}>
                              <span class="pill pill-neutral rendezvous-history__pin">Default</span>
                            </Show>
                            <Show when={!isDefault()}>
                              <button class="btn btn-ghost rendezvous-history__remove" type="button" onClick={() => handleRemoveHistory(url)} aria-label={`Remove ${url}`}>
                                <Trash2 size={14} />
                              </button>
                            </Show>
                          </div>
                        )
                      }}
                    </For>
                  </div>
                </Show>
              </div>
            </Show>
          </div>

          {/* Debug info */}
          <div class="sidebar-settings__section">
            <div class="sidebar-settings__label">
              <Fingerprint size={14} />
              Endpoint ID
            </div>
            <div class="sidebar-settings__value sidebar-settings__value--mono">
              <code>{state.endpointId || 'Not assigned'}</code>
              <button class="btn btn-ghost btn-sm sidebar-settings__copy" type="button" onClick={() => void handleCopyEndpointId()} disabled={!state.endpointId}>
                <Copy size={14} />
                {copied() ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          <div class="sidebar-settings__section">
            <div class="sidebar-settings__label">
              <Activity size={14} />
              Status
            </div>
            <div class="sidebar-settings__value">
              {state.connectionState} / WASM: {wasmStatus()}
              <Show when={selectedPeerPath()}>
                {` / Path: ${selectedPeerPath()}`}
              </Show>
            </div>
            <div>
              <button class="btn btn-ghost btn-sm" type="button" onClick={() => void handleCopyDiagnostics()}>
                <Copy size={13} />
                {diagCopied() ? 'Diagnostics copied' : 'Copy diagnostics JSON'}
              </button>
            </div>
          </div>

          <footer class="sidebar-settings__footer" aria-label="Project links">
            <div class="sidebar-settings__footer-row">
              <a href={RELEASE_URL} target="_blank" rel="noreferrer">v{packageInfo.version}</a>
              <span aria-hidden="true">|</span>
              <a href={TELEMETRY_URL} target="_blank" rel="noreferrer">Telemetry</a>
            </div>
            <div class="sidebar-settings__footer-row">
              <a href="https://github.com/EL-File4138/Altair-Vega" target="_blank" rel="noreferrer">GitHub</a>
              <span aria-hidden="true">|</span>
              <a href="https://github.com/EL-File4138" target="_blank" rel="noreferrer">Author</a>
              <span aria-hidden="true">|</span>
              <a href="https://github.com/sponsors/EL-File4138" target="_blank" rel="noreferrer">Donate</a>
            </div>
          </footer>
        </div>
      </Show>
    </div>
  )
}
