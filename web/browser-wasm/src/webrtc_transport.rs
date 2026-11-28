use std::{
    fmt, io,
    num::NonZeroUsize,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
};

use iroh::{
    EndpointId, TransportAddr,
    endpoint::transports::{
        Addr, CustomEndpoint, CustomSender, CustomTransport, PathSelection, PathSelectionContext,
        PathSelector, RecvInfo, Transmit,
    },
};
use iroh_base::CustomAddr;
use n0_future::Stream;

/// Custom transport identifier for Altair-Vega's browser WebRTC DataChannel transport ("webr").
pub const WEBRTC_TRANSPORT_ID: u64 = altair_vega::diagnostics::WEBRTC_TRANSPORT_ID;

const INBOUND_CHANNEL_CAPACITY: usize = 4096;
const MAX_TRANSMIT_SEGMENTS: usize = 16;

/// Encodes a peer's Iroh [`EndpointId`] as a WebRTC [`CustomAddr`].
pub fn peer_custom_addr(endpoint_id: EndpointId) -> CustomAddr {
    CustomAddr::from_parts(WEBRTC_TRANSPORT_ID, endpoint_id.as_bytes())
}

/// Decodes a peer's Iroh [`EndpointId`] from a WebRTC [`CustomAddr`].
pub fn parse_peer_custom_addr(addr: &CustomAddr) -> Option<EndpointId> {
    if addr.id() != WEBRTC_TRANSPORT_ID {
        return None;
    }
    let bytes: &[u8; 32] = addr.data().try_into().ok()?;
    EndpointId::from_bytes(bytes).ok()
}

/// Returns true if the given [`TransportAddr`] belongs to the WebRTC custom transport.
pub fn is_webrtc_transport_addr(addr: &TransportAddr) -> bool {
    matches!(addr, TransportAddr::Custom(custom) if custom.id() == WEBRTC_TRANSPORT_ID)
}

/// Best-effort outbound datagram sink keyed by target peer [`EndpointId`].
pub trait PeerDatagramSink: fmt::Debug + Send + Sync + 'static {
    /// Sends a single datagram to `peer`, dropping on backpressure or missing/closed channel.
    fn send(&self, peer: EndpointId, datagram: &[u8]);

    /// Sends a possibly segmented GSO payload to `peer`.
    ///
    /// Implementations can override this to amortize per-peer channel lookup across segments.
    fn send_batch(&self, peer: EndpointId, contents: &[u8], segment_size: Option<usize>) {
        if contents.is_empty() {
            return;
        }
        let segment_size = segment_size.unwrap_or(contents.len());
        if segment_size == 0 {
            return;
        }
        for chunk in contents.chunks(segment_size) {
            self.send(peer, chunk);
        }
    }

    /// Returns true if an open datagram channel is currently attached for `peer`.
    fn has_peer(&self, peer: EndpointId) -> bool;
}

#[derive(Debug)]
struct InboundDatagram {
    remote: CustomAddr,
    data: Vec<u8>,
}

/// Cheaply cloneable handle for pushing received datagrams into [`WebRtcTransport`].
#[derive(Debug, Clone)]
pub struct InboundDatagramSender {
    tx: async_channel::Sender<InboundDatagram>,
}

impl InboundDatagramSender {
    /// Enqueues an inbound datagram from `peer`, dropping if the receive queue is full.
    pub fn push(&self, peer: EndpointId, data: Vec<u8>) {
        if data.is_empty() {
            return;
        }
        let datagram = InboundDatagram {
            remote: peer_custom_addr(peer),
            data,
        };
        if let Err(err) = self.tx.try_send(datagram) {
            tracing::trace!(peer = %peer.fmt_short(), ?err, "dropped inbound webrtc datagram");
        }
    }
}

/// Iroh [`CustomTransport`] backed by per-peer WebRTC DataChannels (or an in-memory sink in tests).
#[derive(Debug)]
pub struct WebRtcTransport<S: PeerDatagramSink> {
    local_addr: CustomAddr,
    local_addrs_watch: n0_watcher::Watchable<Vec<CustomAddr>>,
    inbound_tx: async_channel::Sender<InboundDatagram>,
    inbound_rx: Mutex<Option<async_channel::Receiver<InboundDatagram>>>,
    sink: Arc<S>,
}

impl<S: PeerDatagramSink> WebRtcTransport<S> {
    /// Creates a new custom transport bound to `local_id` and backed by `sink`.
    pub fn new(local_id: EndpointId, sink: Arc<S>) -> Self {
        let local_addr = peer_custom_addr(local_id);
        let local_addrs_watch = n0_watcher::Watchable::new(vec![local_addr.clone()]);
        let (inbound_tx, inbound_rx) = async_channel::bounded(INBOUND_CHANNEL_CAPACITY);
        Self {
            local_addr,
            local_addrs_watch,
            inbound_tx,
            inbound_rx: Mutex::new(Some(inbound_rx)),
            sink,
        }
    }

    /// Returns this endpoint's local WebRTC [`CustomAddr`].
    pub fn local_addr(&self) -> &CustomAddr {
        &self.local_addr
    }

    /// Returns a handle for feeding inbound datagrams into the transport.
    pub fn inbound_sender(&self) -> InboundDatagramSender {
        InboundDatagramSender {
            tx: self.inbound_tx.clone(),
        }
    }

    /// Enqueues an inbound datagram from `peer`.
    pub fn push_inbound(&self, peer: EndpointId, data: Vec<u8>) {
        self.inbound_sender().push(peer, data);
    }

    /// Returns true if an open channel is currently attached for `peer`.
    pub fn has_peer(&self, peer: EndpointId) -> bool {
        self.sink.has_peer(peer)
    }

    /// Returns the underlying datagram sink.
    pub fn sink(&self) -> &Arc<S> {
        &self.sink
    }
}

impl<S: PeerDatagramSink> CustomTransport for WebRtcTransport<S> {
    fn bind(&self) -> io::Result<Box<dyn CustomEndpoint>> {
        let inbound_rx = self
            .inbound_rx
            .lock()
            .expect("webrtc inbound_rx mutex should not be poisoned")
            .take()
            .ok_or_else(|| io::Error::other("webrtc custom transport already bound"))?;
        Ok(Box::new(WebRtcEndpoint {
            local_addr: self.local_addr.clone(),
            local_addrs_watch: self.local_addrs_watch.clone(),
            inbound_rx: Box::pin(inbound_rx),
            sink: self.sink.clone(),
        }))
    }
}

#[derive(Debug)]
struct WebRtcEndpoint<S: PeerDatagramSink> {
    local_addr: CustomAddr,
    local_addrs_watch: n0_watcher::Watchable<Vec<CustomAddr>>,
    inbound_rx: Pin<Box<async_channel::Receiver<InboundDatagram>>>,
    sink: Arc<S>,
}

impl<S: PeerDatagramSink> CustomEndpoint for WebRtcEndpoint<S> {
    fn watch_local_addrs(&self) -> n0_watcher::Direct<Vec<CustomAddr>> {
        self.local_addrs_watch.watch()
    }

    fn create_sender(&self) -> Arc<dyn CustomSender> {
        Arc::new(WebRtcSender {
            sink: self.sink.clone(),
        })
    }

    fn max_transmit_segments(&self) -> NonZeroUsize {
        NonZeroUsize::new(MAX_TRANSMIT_SEGMENTS).expect("MAX_TRANSMIT_SEGMENTS must be nonzero")
    }

    fn poll_recv(
        &mut self,
        cx: &mut Context<'_>,
        bufs: &mut [io::IoSliceMut<'_>],
        metas: &mut [noq_udp::RecvMeta],
        recv_infos: &mut [RecvInfo],
    ) -> Poll<io::Result<usize>> {
        assert_eq!(bufs.len(), metas.len(), "non matching bufs & metas");
        assert_eq!(
            bufs.len(),
            recv_infos.len(),
            "non matching bufs & recv_infos"
        );
        if bufs.is_empty() {
            return Poll::Ready(Ok(0));
        }

        let mut count = 0;
        while count < bufs.len() {
            let datagram = if count == 0 {
                match self.inbound_rx.as_mut().poll_next(cx) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(None) => {
                        return Poll::Ready(Err(io::Error::other(
                            "webrtc custom transport channel closed",
                        )));
                    }
                    Poll::Ready(Some(datagram)) => datagram,
                }
            } else {
                match self.inbound_rx.try_recv() {
                    Ok(datagram) => datagram,
                    Err(_) => break,
                }
            };

            if datagram.data.len() > bufs[count].len() {
                tracing::warn!(
                    len = datagram.data.len(),
                    cap = bufs[count].len(),
                    "dropping oversized webrtc datagram"
                );
                continue;
            }

            bufs[count][..datagram.data.len()].copy_from_slice(&datagram.data);
            metas[count].len = datagram.data.len();
            metas[count].stride = datagram.data.len();
            recv_infos[count] = RecvInfo::new(datagram.remote, Some(self.local_addr.clone()));
            count += 1;
        }

        Poll::Ready(Ok(count))
    }
}

#[derive(Debug)]
struct WebRtcSender<S: PeerDatagramSink> {
    sink: Arc<S>,
}

fn send_segments(
    sink: &impl PeerDatagramSink,
    peer: EndpointId,
    contents: &[u8],
    segment_size: Option<usize>,
) {
    sink.send_batch(peer, contents, segment_size);
}

impl<S: PeerDatagramSink> CustomSender for WebRtcSender<S> {
    fn is_valid_send_addr(&self, addr: &CustomAddr) -> bool {
        parse_peer_custom_addr(addr).is_some()
    }

    fn poll_send(
        &self,
        _cx: &mut Context<'_>,
        dst: &CustomAddr,
        _src: Option<&CustomAddr>,
        transmit: &Transmit<'_>,
    ) -> Poll<io::Result<()>> {
        let Some(peer) = parse_peer_custom_addr(dst) else {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid webrtc custom address",
            )));
        };
        send_segments(
            self.sink.as_ref(),
            peer,
            transmit.contents,
            transmit.segment_size,
        );
        Poll::Ready(Ok(()))
    }
}

/// [`PathSelector`] that prefers an active WebRTC custom path over relay/other paths.
#[derive(Debug, Default)]
pub struct PreferWebRtcPathSelector;

impl PathSelector for PreferWebRtcPathSelector {
    fn select(&self, ctx: &PathSelectionContext<'_>) -> PathSelection {
        let mut selection = PathSelection::none();
        if let Some(path) = ctx.paths().filter(|p| p.stats().is_some()).find(|p| {
            matches!(
                p.network_path().remote(),
                Addr::Custom(custom) if custom.id() == WEBRTC_TRANSPORT_ID
            )
        }) {
            selection.set(&path);
            return selection;
        }
        if let Some(path) = ctx
            .paths()
            .filter_map(|p| p.stats().map(|stats| (p, stats.rtt)))
            .min_by_key(|(_, rtt)| *rtt)
            .map(|(path, _)| path)
        {
            selection.set(&path);
        }
        selection
    }
}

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
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex},
        time::Duration,
    };

    use iroh::{
        Endpoint, EndpointAddr, SecretKey, TransportAddr,
        endpoint::{Connection, presets},
        protocol::{AcceptError, ProtocolHandler, Router},
    };
    use iroh_base::CustomAddr;

    use super::*;

    const TEST_ALPN: &[u8] = b"altair-vega/test-webrtc/1";

    #[derive(Debug, Default)]
    struct InMemoryRouter {
        routes: Mutex<HashMap<(EndpointId, EndpointId), (EndpointId, InboundDatagramSender)>>,
    }

    impl InMemoryRouter {
        fn connect(
            self: &Arc<Self>,
            a_id: EndpointId,
            a_tx: InboundDatagramSender,
            b_id: EndpointId,
            b_tx: InboundDatagramSender,
        ) {
            let mut routes = self.routes.lock().expect("routes mutex poisoned");
            routes.insert((a_id, b_id), (a_id, b_tx));
            routes.insert((b_id, a_id), (b_id, a_tx));
        }

        fn connect_misrouted(
            self: &Arc<Self>,
            sender_id: EndpointId,
            intended_peer_id: EndpointId,
            actual_receiver_id: EndpointId,
            actual_receiver_tx: InboundDatagramSender,
            sender_tx: InboundDatagramSender,
        ) {
            let mut routes = self.routes.lock().expect("routes mutex poisoned");
            routes.insert(
                (sender_id, intended_peer_id),
                (sender_id, actual_receiver_tx),
            );
            routes.insert(
                (actual_receiver_id, sender_id),
                (intended_peer_id, sender_tx),
            );
        }

        fn disconnect(self: &Arc<Self>, a_id: EndpointId, b_id: EndpointId) {
            let mut routes = self.routes.lock().expect("routes mutex poisoned");
            routes.remove(&(a_id, b_id));
            routes.remove(&(b_id, a_id));
        }
    }

    #[derive(Debug)]
    struct InMemoryPeerSink {
        local_id: EndpointId,
        router: Arc<InMemoryRouter>,
    }

    impl PeerDatagramSink for InMemoryPeerSink {
        fn send(&self, peer: EndpointId, datagram: &[u8]) {
            let route = self
                .router
                .routes
                .lock()
                .expect("routes mutex poisoned")
                .get(&(self.local_id, peer))
                .cloned();
            if let Some((reported_from, tx)) = route {
                tx.push(reported_from, datagram.to_vec());
            }
        }

        fn has_peer(&self, peer: EndpointId) -> bool {
            self.router
                .routes
                .lock()
                .expect("routes mutex poisoned")
                .contains_key(&(self.local_id, peer))
        }
    }

    #[derive(Debug, Clone)]
    struct EchoProtocol;

    impl ProtocolHandler for EchoProtocol {
        async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
            let (mut send, mut recv) = connection.accept_bi().await?;
            tokio::io::copy(&mut recv, &mut send).await?;
            send.finish()?;
            connection.closed().await;
            Ok(())
        }
    }

    #[test]
    fn custom_addr_roundtrip_and_validation() {
        let key = SecretKey::generate();
        let id = key.public();
        let addr = peer_custom_addr(id);
        assert_eq!(addr.id(), WEBRTC_TRANSPORT_ID);
        assert_eq!(parse_peer_custom_addr(&addr), Some(id));
        assert!(is_webrtc_transport_addr(&TransportAddr::Custom(addr)));

        let wrong_id = CustomAddr::from_parts(WEBRTC_TRANSPORT_ID + 1, id.as_bytes());
        assert_eq!(parse_peer_custom_addr(&wrong_id), None);
        assert!(!is_webrtc_transport_addr(&TransportAddr::Custom(wrong_id)));

        let wrong_len = CustomAddr::from_parts(WEBRTC_TRANSPORT_ID, &[1, 2, 3]);
        assert_eq!(parse_peer_custom_addr(&wrong_len), None);
    }

    #[test]
    fn send_segments_splits_gso_and_handles_empty() {
        #[derive(Debug, Default)]
        struct RecordingSink(Mutex<Vec<Vec<u8>>>);
        impl PeerDatagramSink for RecordingSink {
            fn send(&self, _peer: EndpointId, datagram: &[u8]) {
                self.0.lock().unwrap().push(datagram.to_vec());
            }
            fn has_peer(&self, _peer: EndpointId) -> bool {
                true
            }
        }

        let sink = RecordingSink::default();
        let peer = SecretKey::generate().public();

        send_segments(&sink, peer, &[], None);
        send_segments(&sink, peer, b"abc", Some(0));
        assert!(sink.0.lock().unwrap().is_empty());

        send_segments(&sink, peer, b"abcdefg", Some(3));
        assert_eq!(
            *sink.0.lock().unwrap(),
            vec![b"abc".to_vec(), b"def".to_vec(), b"g".to_vec()]
        );
    }

    #[tokio::test]
    async fn custom_only_iroh_transfer_succeeds_without_relay_or_ip() {
        let router = Arc::new(InMemoryRouter::default());
        let key_a = SecretKey::generate();
        let key_b = SecretKey::generate();

        let transport_a = Arc::new(WebRtcTransport::new(
            key_a.public(),
            Arc::new(InMemoryPeerSink {
                local_id: key_a.public(),
                router: router.clone(),
            }),
        ));
        let transport_b = Arc::new(WebRtcTransport::new(
            key_b.public(),
            Arc::new(InMemoryPeerSink {
                local_id: key_b.public(),
                router: router.clone(),
            }),
        ));
        router.connect(
            key_a.public(),
            transport_a.inbound_sender(),
            key_b.public(),
            transport_b.inbound_sender(),
        );

        let ep_a = Endpoint::builder(presets::Minimal)
            .secret_key(key_a.clone())
            .clear_ip_transports()
            .clear_relay_transports()
            .add_custom_transport(transport_a)
            .path_selector(Arc::new(PreferWebRtcPathSelector))
            .bind()
            .await
            .expect("bind custom-only endpoint A");
        let ep_b = Endpoint::builder(presets::Minimal)
            .secret_key(key_b.clone())
            .clear_ip_transports()
            .clear_relay_transports()
            .add_custom_transport(transport_b)
            .path_selector(Arc::new(PreferWebRtcPathSelector))
            .alpns(vec![TEST_ALPN.to_vec()])
            .bind()
            .await
            .expect("bind custom-only endpoint B");

        let server = Router::builder(ep_b)
            .accept(TEST_ALPN, EchoProtocol)
            .spawn();

        let target = EndpointAddr::from_parts(
            key_b.public(),
            [TransportAddr::Custom(peer_custom_addr(key_b.public()))],
        );
        let conn = ep_a
            .connect(target, TEST_ALPN)
            .await
            .expect("connect over custom-only transport");

        let selected = conn
            .paths()
            .iter()
            .find(|p| p.is_selected())
            .map(|p| p.remote_addr().clone());
        assert!(
            selected.as_ref().is_some_and(is_webrtc_transport_addr),
            "expected WebRTC custom path to be selected, got {selected:?}"
        );

        let payload: Vec<u8> = (0..(512 * 1024)).map(|i| (i % 251) as u8).collect();
        let (mut send, mut recv) = conn.open_bi().await.expect("open bi stream");
        send.write_all(&payload).await.expect("write payload");
        send.finish().expect("finish send stream");
        let echoed = recv
            .read_to_end(payload.len() + 1024)
            .await
            .expect("read echoed payload");
        assert_eq!(blake3::hash(&echoed), blake3::hash(&payload));

        conn.close(0u32.into(), b"done");
        ep_a.close().await;
        server.shutdown().await.expect("shutdown server");
    }

    #[tokio::test]
    async fn custom_path_preferred_when_mixed_with_ip_and_falls_back_when_detached() {
        let router = Arc::new(InMemoryRouter::default());
        let key_a = SecretKey::generate();
        let key_b = SecretKey::generate();

        let transport_a = Arc::new(WebRtcTransport::new(
            key_a.public(),
            Arc::new(InMemoryPeerSink {
                local_id: key_a.public(),
                router: router.clone(),
            }),
        ));
        let transport_b = Arc::new(WebRtcTransport::new(
            key_b.public(),
            Arc::new(InMemoryPeerSink {
                local_id: key_b.public(),
                router: router.clone(),
            }),
        ));
        router.connect(
            key_a.public(),
            transport_a.inbound_sender(),
            key_b.public(),
            transport_b.inbound_sender(),
        );

        let ep_a = Endpoint::builder(presets::Minimal)
            .secret_key(key_a.clone())
            .clear_relay_transports()
            .add_custom_transport(transport_a.clone())
            .path_selector(Arc::new(PreferWebRtcPathSelector))
            .bind()
            .await
            .expect("bind mixed endpoint A");
        let ep_b = Endpoint::builder(presets::Minimal)
            .secret_key(key_b.clone())
            .clear_relay_transports()
            .add_custom_transport(transport_b)
            .path_selector(Arc::new(PreferWebRtcPathSelector))
            .alpns(vec![TEST_ALPN.to_vec()])
            .bind()
            .await
            .expect("bind mixed endpoint B");

        let ip_addrs: Vec<TransportAddr> = ep_b
            .addr()
            .addrs
            .into_iter()
            .filter(|a| a.is_ip())
            .collect();
        assert!(
            !ip_addrs.is_empty(),
            "expected local IP transport addresses"
        );

        let server = Router::builder(ep_b)
            .accept(TEST_ALPN, EchoProtocol)
            .spawn();

        // 1. With custom channel attached + IP addresses present, custom path wins.
        let mixed_target = EndpointAddr::from_parts(
            key_b.public(),
            ip_addrs
                .iter()
                .cloned()
                .chain(std::iter::once(TransportAddr::Custom(peer_custom_addr(
                    key_b.public(),
                )))),
        );
        let conn = ep_a
            .connect(mixed_target, TEST_ALPN)
            .await
            .expect("connect over mixed addr");
        let selected = conn
            .paths()
            .iter()
            .find(|p| p.is_selected())
            .map(|p| p.remote_addr().clone());
        assert!(
            selected.as_ref().is_some_and(is_webrtc_transport_addr),
            "expected WebRTC custom path to be selected over IP, got {selected:?}"
        );
        conn.close(0u32.into(), b"done");
        // Let Iroh clear selected_path after the last connection closes.
        tokio::time::sleep(Duration::from_millis(50)).await;

        // 2. Detach custom channel: dialing with remaining (IP) addresses completes via fallback.
        router.disconnect(key_a.public(), key_b.public());
        assert!(!transport_a.has_peer(key_b.public()));

        let fallback_target = EndpointAddr::from_parts(key_b.public(), ip_addrs);
        let fallback_conn = ep_a
            .connect(fallback_target, TEST_ALPN)
            .await
            .expect("connect over fallback IP path after detaching custom channel");
        let fallback_selected = fallback_conn
            .paths()
            .iter()
            .find(|p| p.is_selected())
            .map(|p| p.remote_addr().clone());
        assert!(
            fallback_selected.as_ref().is_some_and(|a| a.is_ip()),
            "expected fallback IP path after detaching WebRTC, got {fallback_selected:?}"
        );

        let (mut send, mut recv) = fallback_conn.open_bi().await.expect("open fallback bi");
        send.write_all(b"fallback-ok").await.expect("write");
        send.finish().expect("finish");
        let echoed = recv.read_to_end(128).await.expect("read");
        assert_eq!(echoed, b"fallback-ok");

        fallback_conn.close(0u32.into(), b"done");
        ep_a.close().await;
        server.shutdown().await.expect("shutdown server");
    }

    #[tokio::test]
    async fn tls_rejects_peer_impersonation_even_if_signaling_misroutes_channel() {
        let router = Arc::new(InMemoryRouter::default());
        let key_a = SecretKey::generate();
        let key_b = SecretKey::generate();
        let key_c = SecretKey::generate();

        let transport_a = Arc::new(WebRtcTransport::new(
            key_a.public(),
            Arc::new(InMemoryPeerSink {
                local_id: key_a.public(),
                router: router.clone(),
            }),
        ));
        let transport_c = Arc::new(WebRtcTransport::new(
            key_c.public(),
            Arc::new(InMemoryPeerSink {
                local_id: key_c.public(),
                router: router.clone(),
            }),
        ));
        // Signaling claimed this channel belongs to key_b, but it actually delivers to key_c.
        router.connect_misrouted(
            key_a.public(),
            key_b.public(),
            key_c.public(),
            transport_c.inbound_sender(),
            transport_a.inbound_sender(),
        );

        let ep_a = Endpoint::builder(presets::Minimal)
            .secret_key(key_a.clone())
            .clear_ip_transports()
            .clear_relay_transports()
            .add_custom_transport(transport_a)
            .path_selector(Arc::new(PreferWebRtcPathSelector))
            .bind()
            .await
            .expect("bind A");
        let ep_c = Endpoint::builder(presets::Minimal)
            .secret_key(key_c.clone())
            .clear_ip_transports()
            .clear_relay_transports()
            .add_custom_transport(transport_c)
            .path_selector(Arc::new(PreferWebRtcPathSelector))
            .alpns(vec![TEST_ALPN.to_vec()])
            .bind()
            .await
            .expect("bind C");
        let server = Router::builder(ep_c)
            .accept(TEST_ALPN, EchoProtocol)
            .spawn();

        // A dials key_b over the misrouted custom channel -> Iroh TLS must reject key_c's cert.
        let target_b = EndpointAddr::from_parts(
            key_b.public(),
            [TransportAddr::Custom(peer_custom_addr(key_b.public()))],
        );
        let result =
            tokio::time::timeout(Duration::from_secs(5), ep_a.connect(target_b, TEST_ALPN))
                .await
                .expect("connect should fail promptly rather than hang");
        assert!(
            result.is_err(),
            "expected TLS authentication failure when signaling misroutes to wrong peer"
        );

        ep_a.close().await;
        server.shutdown().await.expect("shutdown server");
    }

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

    #[test]
    fn poll_recv_drops_oversized_and_drains_batches() {
        let local = SecretKey::generate().public();
        let remote = SecretKey::generate().public();
        let transport = WebRtcTransport::new(
            local,
            Arc::new(InMemoryPeerSink {
                local_id: local,
                router: Arc::new(InMemoryRouter::default()),
            }),
        );
        let mut endpoint = transport.bind().expect("bind transport");
        let sender = transport.inbound_sender();

        // Push oversized packet followed by two valid packets.
        sender.push(remote, vec![0xAA; 64]);
        sender.push(remote, b"first".to_vec());
        sender.push(remote, b"second".to_vec());

        let waker = std::task::Waker::noop();
        let mut cx = Context::from_waker(waker);
        let mut b0 = [0u8; 16];
        let mut b1 = [0u8; 16];
        let mut b2 = [0u8; 16];
        let mut bufs = [
            io::IoSliceMut::new(&mut b0),
            io::IoSliceMut::new(&mut b1),
            io::IoSliceMut::new(&mut b2),
        ];
        let mut metas = [noq_udp::RecvMeta::default(); 3];
        let mut infos = [
            RecvInfo::new(peer_custom_addr(local), None),
            RecvInfo::new(peer_custom_addr(local), None),
            RecvInfo::new(peer_custom_addr(local), None),
        ];

        let ready = endpoint.poll_recv(&mut cx, &mut bufs, &mut metas, &mut infos);
        match ready {
            Poll::Ready(Ok(count)) => assert_eq!(count, 2),
            other => panic!("expected Ready(Ok(2)), got {other:?}"),
        }
        assert_eq!(&bufs[0][..metas[0].len], b"first");
        assert_eq!(metas[0].stride, 5);
        assert_eq!(&bufs[1][..metas[1].len], b"second");
        assert_eq!(metas[1].stride, 6);
        let expected_info = RecvInfo::new(peer_custom_addr(remote), Some(peer_custom_addr(local)));
        assert_eq!(format!("{:?}", infos[0]), format!("{expected_info:?}"));
        assert_eq!(format!("{:?}", infos[1]), format!("{expected_info:?}"));

        // Subsequent poll when empty must return Pending, never Ready(Ok(0)).
        let empty = endpoint.poll_recv(&mut cx, &mut bufs, &mut metas, &mut infos);
        assert!(matches!(empty, Poll::Pending));
    }
}
