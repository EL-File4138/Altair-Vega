import { Show, createSignal, onCleanup, onMount } from 'solid-js'
import jsQR from 'jsqr'
import { CameraOff, X } from 'lucide-solid'

type BarcodeDetectorResult = { rawValue?: string }
type BarcodeDetectorInstance = {
  detect: (source: ImageBitmapSource) => Promise<BarcodeDetectorResult[]>
}
type BarcodeDetectorConstructor = {
  new (options?: { formats?: string[] }): BarcodeDetectorInstance
  getSupportedFormats?: () => Promise<string[]>
}

type QrScannerProps = {
  label: string
  onDetected: (value: string) => void
  onClose: () => void
}

const SCAN_INTERVAL_MS = 120
const MAX_CANVAS_WIDTH = 960

async function createNativeDetector(): Promise<BarcodeDetectorInstance | null> {
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector
  if (!ctor) return null
  try {
    if (typeof ctor.getSupportedFormats === 'function') {
      const formats = await ctor.getSupportedFormats()
      if (!formats.includes('qr_code')) return null
    }
    return new ctor({ formats: ['qr_code'] })
  } catch {
    return null
  }
}

export default function QrScanner(props: QrScannerProps) {
  const [error, setError] = createSignal<string | null>(null)
  const [starting, setStarting] = createSignal(true)
  let videoRef: HTMLVideoElement | undefined
  let stream: MediaStream | null = null
  let rafId = 0
  let stopped = false

  const stopCamera = () => {
    stopped = true
    if (rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
    if (stream) {
      for (const track of stream.getTracks()) track.stop()
      stream = null
    }
    if (videoRef) {
      videoRef.srcObject = null
    }
  }

  onMount(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setStarting(false)
      setError('Camera access is unavailable in this browser context. Paste the pairing code below instead.')
      return
    }

    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      })
      if (stopped || !videoRef) {
        for (const track of media.getTracks()) track.stop()
        if (!stopped) setStarting(false)
        return
      }
      stream = media
      videoRef.srcObject = media
      await videoRef.play()
      if (stopped) return
      setStarting(false)

      const nativeDetector = await createNativeDetector()
      if (stopped) return
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      let lastScan = 0
      let busy = false

      const tick = (now: number) => {
        if (stopped) return
        rafId = window.requestAnimationFrame(tick)
        if (busy || now - lastScan < SCAN_INTERVAL_MS) return
        if (!videoRef || videoRef.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || videoRef.videoWidth === 0) {
          return
        }
        lastScan = now
        busy = true

        void (async () => {
          try {
            if (nativeDetector && videoRef) {
              const results = await nativeDetector.detect(videoRef)
              const found = results.find((item) => item.rawValue && item.rawValue.trim().length > 0)?.rawValue
              if (found && !stopped) {
                stopCamera()
                props.onDetected(found)
                return
              }
            } else if (ctx && videoRef) {
              const scale = Math.min(1, MAX_CANVAS_WIDTH / videoRef.videoWidth)
              const width = Math.max(1, Math.round(videoRef.videoWidth * scale))
              const height = Math.max(1, Math.round(videoRef.videoHeight * scale))
              if (canvas.width !== width || canvas.height !== height) {
                canvas.width = width
                canvas.height = height
              }
              ctx.drawImage(videoRef, 0, 0, width, height)
              const frame = ctx.getImageData(0, 0, width, height)
              const decoded = jsQR(frame.data, width, height, { inversionAttempts: 'dontInvert' })
              if (decoded?.data && !stopped) {
                stopCamera()
                props.onDetected(decoded.data)
                return
              }
            }
          } catch {
            // Keep scanning on transient frame decode errors.
          } finally {
            busy = false
          }
        })()
      }

      rafId = window.requestAnimationFrame(tick)
    } catch (err) {
      setStarting(false)
      const message = err instanceof Error ? err.message : String(err)
      setError(`Camera unavailable (${message}). Paste the pairing code below instead.`)
    }
  })

  onCleanup(() => {
    stopCamera()
  })

  return (
    <div class="qr-scanner" role="region" aria-label={props.label}>
      <div class="qr-scanner__header">
        <span class="qr-scanner__title">{props.label}</span>
        <button
          type="button"
          class="btn btn-ghost btn-icon qr-scanner__close"
          onClick={() => {
            stopCamera()
            props.onClose()
          }}
          aria-label="Close scanner"
        >
          <X size={14} />
        </button>
      </div>

      <Show
        when={!error()}
        fallback={
          <div class="qr-scanner__error">
            <CameraOff size={16} />
            <span>{error()}</span>
          </div>
        }
      >
        <div class="qr-scanner__viewport">
          <video
            ref={videoRef}
            class="qr-scanner__video"
            playsinline
            muted
            autoplay
          />
          <Show when={starting()}>
            <div class="qr-scanner__overlay">Starting camera...</div>
          </Show>
        </div>
      </Show>
    </div>
  )
}
