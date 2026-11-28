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
const MAX_FULL_FRAME_DIM = 1280
const MAX_CROP_DIM = 960
const CROP_RATIO = 0.72

async function tryApplyContinuousFocus(track: MediaStreamTrack): Promise<void> {
  try {
    const capabilities = track.getCapabilities?.() as { focusMode?: string[] } | undefined
    if (capabilities?.focusMode?.includes('continuous')) {
      await track.applyConstraints({
        advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
      })
    }
  } catch {
    // Best-effort autofocus; ignore on browsers that do not expose focusMode.
  }
}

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
  const [scanHint, setScanHint] = createSignal<string>('Starting camera...')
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
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      })
      if (stopped || !videoRef) {
        for (const track of media.getTracks()) track.stop()
        if (!stopped) setStarting(false)
        return
      }
      stream = media
      const [videoTrack] = media.getVideoTracks()
      if (videoTrack) {
        void tryApplyContinuousFocus(videoTrack)
      }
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
      let tickCount = 0
      let reportedDims = false

      const decodeWithJsQr = (
        video: HTMLVideoElement,
        context: CanvasRenderingContext2D,
        centerCrop: boolean,
      ): string | null => {
        const vw = video.videoWidth
        const vh = video.videoHeight
        if (vw === 0 || vh === 0) return null

        let sx = 0
        let sy = 0
        let sw = vw
        let sh = vh
        let maxDim = MAX_FULL_FRAME_DIM

        if (centerCrop) {
          const side = Math.max(1, Math.round(Math.min(vw, vh) * CROP_RATIO))
          sx = Math.floor((vw - side) / 2)
          sy = Math.floor((vh - side) / 2)
          sw = side
          sh = side
          maxDim = MAX_CROP_DIM
        }

        const scale = Math.min(1, maxDim / Math.max(sw, sh))
        const dw = Math.max(1, Math.round(sw * scale))
        const dh = Math.max(1, Math.round(sh * scale))
        if (canvas.width !== dw || canvas.height !== dh) {
          canvas.width = dw
          canvas.height = dh
        }
        context.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh)
        const frame = context.getImageData(0, 0, dw, dh)
        const decoded = jsQR(frame.data, dw, dh, { inversionAttempts: 'attemptBoth' })
        return decoded?.data?.trim() || null
      }

      const tick = (now: number) => {
        if (stopped) return
        rafId = window.requestAnimationFrame(tick)
        if (busy || now - lastScan < SCAN_INTERVAL_MS) return
        if (!videoRef || videoRef.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || videoRef.videoWidth === 0) {
          return
        }
        if (!reportedDims) {
          reportedDims = true
          setScanHint(`Scanning (${videoRef.videoWidth}×${videoRef.videoHeight}) — center QR in frame`)
        }
        lastScan = now
        busy = true
        tickCount += 1

        void (async () => {
          try {
            if (nativeDetector && videoRef) {
              try {
                const results = await nativeDetector.detect(videoRef)
                const found = results.find((item) => item.rawValue && item.rawValue.trim().length > 0)?.rawValue
                if (found && !stopped) {
                  stopCamera()
                  props.onDetected(found)
                  return
                }
              } catch {
                // Fall through to jsQR if native BarcodeDetector fails on this frame.
              }
            }
            if (ctx && videoRef && !stopped) {
              // Alternate high-resolution center crop and full frame for dense QR codes.
              const found = decodeWithJsQr(videoRef, ctx, tickCount % 2 === 1)
              if (found && !stopped) {
                stopCamera()
                props.onDetected(found)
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
          <div class="qr-scanner__reticle" aria-hidden="true" />
          <Show when={starting()}>
            <div class="qr-scanner__overlay">Starting camera...</div>
          </Show>
        </div>
        <div class="qr-scanner__hint">{scanHint()}</div>
      </Show>
    </div>
  )
}
