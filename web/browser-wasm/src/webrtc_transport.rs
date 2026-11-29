pub use altair_vega::webrtc_transport::{
    InboundDatagramSender, PeerDatagramSink, PreferWebRtcPathSelector, WEBRTC_TRANSPORT_ID,
    WebRtcTransport, is_webrtc_transport_addr, parse_peer_custom_addr, peer_custom_addr,
};

/// Compensate for browser `setTimeout` 4ms nesting clamp against `noq-proto`'s 2ms pacer bucket.
///
/// `Bbr3::window()` (cwnd) remains unchanged so in-flight bytes stay strictly BBRv3-bounded, while
/// scaling `pacing_rate` gives the 2ms pacer bucket a ~6ms burst capacity matching browser timer
/// wake granularity.
const BROWSER_PACING_SCALE: u64 = 3;

const fn scale_pacing_rate(rate: u64) -> u64 {
    rate.saturating_mul(BROWSER_PACING_SCALE)
}

#[cfg(target_arch = "wasm32")]
type ProtoInstant = n0_future::time::Instant;
#[cfg(not(target_arch = "wasm32"))]
type ProtoInstant = std::time::Instant;

#[derive(Debug, Default)]
pub struct BrowserBbr3Config {
    inner: std::sync::Arc<noq_proto::congestion::Bbr3Config>,
}

impl noq_proto::congestion::ControllerFactory for BrowserBbr3Config {
    fn build(
        self: std::sync::Arc<Self>,
        now: ProtoInstant,
        current_mtu: u16,
    ) -> Box<dyn noq_proto::congestion::Controller> {
        Box::new(BrowserBbr3 {
            inner: self.inner.clone().build(now, current_mtu),
        })
    }
}

#[derive(Debug)]
struct BrowserBbr3 {
    inner: Box<dyn noq_proto::congestion::Controller>,
}

impl noq_proto::congestion::Controller for BrowserBbr3 {
    fn on_sent(&mut self, now: ProtoInstant, bytes: u64, largest_pn: u64) {
        self.inner.on_sent(now, bytes, largest_pn);
    }

    fn on_packet_sent(&mut self, now: ProtoInstant, bytes: u16, pn: u64) {
        self.inner.on_packet_sent(now, bytes, pn);
    }

    fn on_cwnd_limited(&mut self) {
        self.inner.on_cwnd_limited();
    }

    fn on_ack(
        &mut self,
        now: ProtoInstant,
        sent: ProtoInstant,
        bytes: u64,
        pn: u64,
        app_limited: bool,
        rtt: &noq_proto::RttEstimator,
    ) {
        self.inner.on_ack(now, sent, bytes, pn, app_limited, rtt);
    }

    fn on_end_acks(
        &mut self,
        now: ProtoInstant,
        in_flight: u64,
        app_limited: bool,
        largest_packet_num_acked: Option<u64>,
    ) {
        self.inner
            .on_end_acks(now, in_flight, app_limited, largest_packet_num_acked);
    }

    fn on_congestion_event(
        &mut self,
        now: ProtoInstant,
        sent: ProtoInstant,
        is_persistent_congestion: bool,
        is_ecn: bool,
        lost_bytes: u64,
        largest_lost_pn: u64,
    ) {
        self.inner.on_congestion_event(
            now,
            sent,
            is_persistent_congestion,
            is_ecn,
            lost_bytes,
            largest_lost_pn,
        );
    }

    fn on_packet_lost(&mut self, lost_bytes: u16, pn: u64, now: ProtoInstant) {
        self.inner.on_packet_lost(lost_bytes, pn, now);
    }

    fn on_spurious_congestion_event(&mut self) {
        self.inner.on_spurious_congestion_event();
    }

    fn on_mtu_update(&mut self, new_mtu: u16) {
        self.inner.on_mtu_update(new_mtu);
    }

    fn on_ack_frequency_update(
        &mut self,
        ack_eliciting_threshold: u64,
        requested_max_ack_delay: std::time::Duration,
    ) {
        self.inner
            .on_ack_frequency_update(ack_eliciting_threshold, requested_max_ack_delay);
    }

    fn window(&self) -> u64 {
        self.inner.window()
    }

    fn metrics(&self) -> noq_proto::congestion::ControllerMetrics {
        let mut metrics = self.inner.metrics();
        metrics.pacing_rate = metrics.pacing_rate.map(scale_pacing_rate);
        metrics
    }

    fn clone_box(&self) -> Box<dyn noq_proto::congestion::Controller> {
        Box::new(Self {
            inner: self.inner.clone_box(),
        })
    }

    fn initial_window(&self) -> u64 {
        self.inner.initial_window()
    }

    fn into_any(self: Box<Self>) -> Box<dyn std::any::Any> {
        self
    }
}

#[cfg(target_arch = "wasm32")]
pub mod wasm_bridge {
    use std::{
        cell::RefCell,
        collections::HashMap,
        sync::atomic::{AtomicU64, Ordering},
    };

    use iroh::EndpointId;
    use wasm_bindgen::{JsCast, closure::Closure};
    use web_sys::{MessageEvent, RtcDataChannel, RtcDataChannelState, RtcDataChannelType};

    use super::{InboundDatagramSender, PeerDatagramSink};

    /// Cap queued DataChannel bytes so QUIC congestion control sees tail-drop instead of bufferbloat.
    const MAX_DATACHANNEL_BUFFERED_AMOUNT: u32 = 1024 * 1024;

    static NEXT_NODE_ID: AtomicU64 = AtomicU64::new(1);

    struct AttachedChannel {
        channel: RtcDataChannel,
        _onmessage: Closure<dyn FnMut(MessageEvent)>,
    }

    impl Drop for AttachedChannel {
        fn drop(&mut self) {
            self.channel.set_onmessage(None);
        }
    }

    thread_local! {
        static WASM_CHANNELS: RefCell<HashMap<(u64, EndpointId), AttachedChannel>> =
            RefCell::new(HashMap::new());
    }

    /// Single-threaded WASM datagram sink backed by browser [`RtcDataChannel`] instances.
    #[derive(Debug)]
    pub struct WasmDataChannelSink {
        node_id: u64,
    }

    impl WasmDataChannelSink {
        pub fn new() -> Self {
            Self {
                node_id: NEXT_NODE_ID.fetch_add(1, Ordering::Relaxed),
            }
        }

        pub fn attach_channel(
            &self,
            peer: EndpointId,
            channel: RtcDataChannel,
            inbound: InboundDatagramSender,
        ) {
            channel.set_binary_type(RtcDataChannelType::Arraybuffer);
            let onmessage = Closure::<dyn FnMut(MessageEvent)>::new(move |event: MessageEvent| {
                let data = event.data();
                if data.is_instance_of::<js_sys::ArrayBuffer>() {
                    let bytes = js_sys::Uint8Array::new(&data).to_vec();
                    inbound.push(peer, bytes);
                } else {
                    tracing::trace!(
                        peer = %peer.fmt_short(),
                        "ignoring non-ArrayBuffer message on webrtc data channel"
                    );
                }
            });
            channel.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));

            let attached = AttachedChannel {
                channel,
                _onmessage: onmessage,
            };
            WASM_CHANNELS.with(|channels| {
                channels.borrow_mut().insert((self.node_id, peer), attached);
            });
        }

        pub fn detach_channel(&self, peer: EndpointId, expected: Option<&RtcDataChannel>) {
            WASM_CHANNELS.with(|channels| {
                let mut guard = channels.borrow_mut();
                if let Some(expected_channel) = expected {
                    let matches = guard
                        .get(&(self.node_id, peer))
                        .is_some_and(|attached| attached.channel == *expected_channel);
                    if !matches {
                        return;
                    }
                }
                guard.remove(&(self.node_id, peer));
            });
        }

        fn get_open_channel(&self, peer: EndpointId) -> Option<RtcDataChannel> {
            let channel = WASM_CHANNELS.with(|channels| {
                channels
                    .borrow()
                    .get(&(self.node_id, peer))
                    .map(|attached| attached.channel.clone())
            })?;
            if channel.ready_state() != RtcDataChannelState::Open {
                return None;
            }
            Some(channel)
        }
    }

    impl Default for WasmDataChannelSink {
        fn default() -> Self {
            Self::new()
        }
    }

    impl Drop for WasmDataChannelSink {
        fn drop(&mut self) {
            let node_id = self.node_id;
            WASM_CHANNELS.with(|channels| {
                channels.borrow_mut().retain(|(id, _), _| *id != node_id);
            });
        }
    }

    impl PeerDatagramSink for WasmDataChannelSink {
        fn send(&self, peer: EndpointId, datagram: &[u8]) {
            let Some(channel) = self.get_open_channel(peer) else {
                return;
            };
            let buffered = channel.buffered_amount();
            if buffered > MAX_DATACHANNEL_BUFFERED_AMOUNT {
                tracing::trace!(
                    peer = %peer.fmt_short(),
                    buffered,
                    "dropping outbound webrtc datagram due to bufferedAmount cap"
                );
                return;
            }
            if let Err(err) = channel.send_with_u8_array(datagram) {
                tracing::trace!(
                    peer = %peer.fmt_short(),
                    ?err,
                    "webrtc data channel send failed"
                );
            }
        }

        fn send_batch(&self, peer: EndpointId, contents: &[u8], segment_size: Option<usize>) {
            if contents.is_empty() {
                return;
            }
            let segment_size = segment_size.unwrap_or(contents.len());
            if segment_size == 0 {
                return;
            }
            let Some(channel) = self.get_open_channel(peer) else {
                return;
            };
            for chunk in contents.chunks(segment_size) {
                let buffered = channel.buffered_amount();
                if buffered > MAX_DATACHANNEL_BUFFERED_AMOUNT {
                    tracing::trace!(
                        peer = %peer.fmt_short(),
                        buffered,
                        "dropping remaining outbound webrtc batch due to bufferedAmount cap"
                    );
                    break;
                }
                if let Err(err) = channel.send_with_u8_array(chunk) {
                    tracing::trace!(
                        peer = %peer.fmt_short(),
                        ?err,
                        "webrtc data channel send failed"
                    );
                    break;
                }
            }
        }

        fn has_peer(&self, peer: EndpointId) -> bool {
            self.get_open_channel(peer).is_some()
        }
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use std::sync::Arc;

    use super::*;

    #[test]
    fn browser_bbr3_scales_pacing_rate_and_preserves_window() {
        use noq_proto::congestion::{Bbr3Config, ControllerFactory};

        assert_eq!(scale_pacing_rate(1_000), 1_000 * BROWSER_PACING_SCALE);
        assert_eq!(scale_pacing_rate(u64::MAX), u64::MAX);

        let now = std::time::Instant::now();
        let mtu = 1200;
        let plain = Arc::new(Bbr3Config::default()).build(now, mtu);
        let browser = Arc::new(BrowserBbr3Config::default()).build(now, mtu);

        assert_eq!(browser.initial_window(), plain.initial_window());
        assert_eq!(browser.window(), plain.window());
        assert_eq!(
            browser.metrics().pacing_rate,
            plain.metrics().pacing_rate.map(scale_pacing_rate)
        );
    }
}
