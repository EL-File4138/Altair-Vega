use std::{
    collections::HashMap,
    sync::{
        Arc, RwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use altair_vega::webrtc_transport::{InboundDatagramSender, PeerDatagramSink, WebRtcTransport};
use anyhow::{Context, Result};
use bytes::BytesMut;
use iroh::{Endpoint, EndpointId};
use serde::{Deserialize, Serialize};
use tokio::{
    sync::{Mutex, mpsc},
    task::JoinHandle,
};
use webrtc::{
    data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit},
    peer_connection::{
        PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
        RTCIceCandidateInit, RTCIceConnectionState, RTCIceServer, RTCPeerConnectionIceEvent,
        RTCPeerConnectionState, RTCSessionDescription,
    },
};

const DATA_CHANNEL_LABEL: &str = "iroh-webrtc";
const OUTBOUND_QUEUE_CAPACITY: usize = 512;
const DATACHANNEL_SEND_BUFFER_LIMIT: usize = 1024 * 1024;
const MAX_EARLY_CANDIDATES: usize = 128;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const DISCONNECTED_GRACE: Duration = Duration::from_millis(4_500);
const DEFAULT_STUN_URLS: &[&str] = &[
    "stun:stun.cloudflare.com:3478",
    "stun:stun.l.google.com:19302",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireIceCandidate {
    pub candidate: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sdp_mid: Option<String>,
    #[serde(rename = "sdpMLineIndex", skip_serializing_if = "Option::is_none")]
    pub sdp_mline_index: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum WebRtcSignalPayload {
    #[serde(rename = "webrtc-offer")]
    Offer {
        #[serde(rename = "sessionId")]
        session_id: String,
        sdp: String,
        #[serde(rename = "relayUrl", skip_serializing_if = "Option::is_none")]
        relay_url: Option<String>,
    },
    #[serde(rename = "webrtc-answer")]
    Answer {
        #[serde(rename = "sessionId")]
        session_id: String,
        sdp: String,
        #[serde(rename = "relayUrl", skip_serializing_if = "Option::is_none")]
        relay_url: Option<String>,
    },
    #[serde(rename = "webrtc-candidate")]
    Candidate {
        #[serde(rename = "sessionId")]
        session_id: String,
        candidate: Option<WireIceCandidate>,
    },
    #[serde(rename = "webrtc-close")]
    Close {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RelayEnvelope<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    to_endpoint_id: &'a str,
    payload: &'a WebRtcSignalPayload,
}

#[derive(Debug)]
struct AttachedNativeChannel {
    id: u64,
    tx: mpsc::Sender<Vec<u8>>,
}

/// Thread-safe native datagram sink forwarding Iroh packets to per-peer WebRTC DataChannel writers.
#[derive(Debug, Default)]
pub struct NativeDataChannelSink {
    next_id: AtomicU64,
    channels: RwLock<HashMap<EndpointId, AttachedNativeChannel>>,
}

impl NativeDataChannelSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn attach(&self, peer: EndpointId, tx: mpsc::Sender<Vec<u8>>) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let mut guard = self
            .channels
            .write()
            .expect("native webrtc sink rwlock poisoned");
        guard.insert(peer, AttachedNativeChannel { id, tx });
        id
    }

    pub fn detach(&self, peer: EndpointId, expected_id: Option<u64>) {
        let mut guard = self
            .channels
            .write()
            .expect("native webrtc sink rwlock poisoned");
        if let Some(expected) = expected_id {
            let matches = guard
                .get(&peer)
                .is_some_and(|attached| attached.id == expected);
            if !matches {
                return;
            }
        }
        guard.remove(&peer);
    }

    pub fn clear(&self) {
        self.channels
            .write()
            .expect("native webrtc sink rwlock poisoned")
            .clear();
    }
}

impl PeerDatagramSink for NativeDataChannelSink {
    fn send(&self, peer: EndpointId, datagram: &[u8]) {
        let guard = self
            .channels
            .read()
            .expect("native webrtc sink rwlock poisoned");
        let Some(channel) = guard.get(&peer) else {
            return;
        };
        if let Err(err) = channel.tx.try_send(datagram.to_vec()) {
            tracing::trace!(peer = %peer.fmt_short(), ?err, "dropped outbound native webrtc datagram");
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
        let guard = self
            .channels
            .read()
            .expect("native webrtc sink rwlock poisoned");
        let Some(channel) = guard.get(&peer) else {
            return;
        };
        for chunk in contents.chunks(segment_size) {
            if let Err(err) = channel.tx.try_send(chunk.to_vec()) {
                tracing::trace!(peer = %peer.fmt_short(), ?err, "dropped remaining outbound native webrtc batch");
                break;
            }
        }
    }

    fn has_peer(&self, peer: EndpointId) -> bool {
        self.channels
            .read()
            .expect("native webrtc sink rwlock poisoned")
            .contains_key(&peer)
    }
}

struct PeerSession {
    id: u64,
    wire_session_id: String,
    pc: Arc<dyn PeerConnection>,
    remote_description_set: bool,
    description_sent: bool,
    open: bool,
    pending_local_candidates: Vec<WireIceCandidate>,
    timeout_task: Option<JoinHandle<()>>,
    disconnect_task: Option<JoinHandle<()>>,
}

/// Manages native WebRTC DataChannel sessions for `serve browser-peer` over rendezvous signaling.
pub struct NativeWebRtcManager {
    local_id: EndpointId,
    local_id_str: String,
    endpoint: Option<Endpoint>,
    transport: Arc<WebRtcTransport<NativeDataChannelSink>>,
    ws_out_tx: mpsc::Sender<String>,
    stun_urls: Vec<String>,
    udp_addrs: Vec<String>,
    next_session_id: AtomicU64,
    sessions: Mutex<HashMap<EndpointId, PeerSession>>,
    early_candidates: Mutex<HashMap<(EndpointId, String), Vec<RTCIceCandidateInit>>>,
}

impl NativeWebRtcManager {
    pub fn new(
        endpoint: Endpoint,
        transport: Arc<WebRtcTransport<NativeDataChannelSink>>,
        ws_out_tx: mpsc::Sender<String>,
    ) -> Arc<Self> {
        let local_id = endpoint.id();
        let stun_urls = resolve_stun_urls();
        Self::with_config(
            local_id,
            Some(endpoint),
            transport,
            ws_out_tx,
            stun_urls,
            vec!["0.0.0.0:0".to_string(), "[::]:0".to_string()],
        )
    }

    pub fn with_config(
        local_id: EndpointId,
        endpoint: Option<Endpoint>,
        transport: Arc<WebRtcTransport<NativeDataChannelSink>>,
        ws_out_tx: mpsc::Sender<String>,
        stun_urls: Vec<String>,
        udp_addrs: Vec<String>,
    ) -> Arc<Self> {
        Arc::new(Self {
            local_id,
            local_id_str: local_id.to_string(),
            endpoint,
            transport,
            ws_out_tx,
            stun_urls,
            udp_addrs,
            next_session_id: AtomicU64::new(1),
            sessions: Mutex::new(HashMap::new()),
            early_candidates: Mutex::new(HashMap::new()),
        })
    }

    fn home_relay_url(&self) -> Option<String> {
        self.endpoint
            .as_ref()
            .and_then(|ep| ep.addr().relay_urls().next().map(|url| url.to_string()))
    }

    pub async fn handle_peer_present(self: &Arc<Self>, peer_id_str: &str, peer_type: Option<&str>) {
        if !matches!(peer_type, Some("browser-web" | "native-browser-peer")) {
            return;
        }
        let Ok(peer_id) = peer_id_str.parse::<EndpointId>() else {
            return;
        };
        if peer_id == self.local_id {
            return;
        }
        if self.local_id_str.as_str() < peer_id_str
            && let Err(err) = self.start_offer(peer_id).await
        {
            tracing::debug!(peer = %peer_id.fmt_short(), ?err, "native webrtc offer failed");
        }
    }

    pub async fn handle_peer_left(self: &Arc<Self>, peer_id_str: &str) {
        let Ok(peer_id) = peer_id_str.parse::<EndpointId>() else {
            return;
        };
        self.close_peer(peer_id, false).await;
    }

    pub async fn handle_signal(
        self: &Arc<Self>,
        from_peer_str: &str,
        payload: WebRtcSignalPayload,
    ) {
        let Ok(peer_id) = from_peer_str.parse::<EndpointId>() else {
            return;
        };
        if peer_id == self.local_id {
            return;
        }
        match payload {
            WebRtcSignalPayload::Offer {
                session_id, sdp, ..
            } => {
                if session_id.is_empty() || sdp.is_empty() {
                    return;
                }
                if let Err(err) = self.handle_offer(peer_id, session_id.clone(), sdp).await {
                    tracing::debug!(peer = %peer_id.fmt_short(), ?err, "native webrtc handle offer failed");
                    self.close_peer(peer_id, true).await;
                }
            }
            WebRtcSignalPayload::Answer {
                session_id, sdp, ..
            } => {
                if session_id.is_empty() || sdp.is_empty() {
                    return;
                }
                if let Err(err) = self.handle_answer(peer_id, &session_id, sdp).await {
                    tracing::debug!(peer = %peer_id.fmt_short(), ?err, "native webrtc handle answer failed");
                    self.close_peer(peer_id, true).await;
                }
            }
            WebRtcSignalPayload::Candidate {
                session_id,
                candidate,
            } => {
                if session_id.is_empty() {
                    return;
                }
                if let Some(candidate) = candidate {
                    self.handle_remote_candidate(peer_id, session_id, candidate)
                        .await;
                }
            }
            WebRtcSignalPayload::Close { session_id } => {
                let matches = {
                    let sessions = self.sessions.lock().await;
                    sessions
                        .get(&peer_id)
                        .is_some_and(|s| s.wire_session_id == session_id)
                };
                if matches {
                    self.close_peer(peer_id, false).await;
                }
            }
        }
    }

    pub async fn shutdown(self: &Arc<Self>) {
        let drained: Vec<(EndpointId, PeerSession)> = {
            let mut sessions = self.sessions.lock().await;
            sessions.drain().collect()
        };
        self.early_candidates.lock().await.clear();
        for (peer_id, mut session) in drained {
            cancel_session_timers(&mut session);
            self.transport.sink().detach(peer_id, None);
            let _ = session.pc.close().await;
        }
        self.transport.sink().clear();
    }

    async fn build_peer_connection(
        self: &Arc<Self>,
        peer_id: EndpointId,
        session_id: u64,
    ) -> Result<Arc<dyn PeerConnection>> {
        let ice_servers = if self.stun_urls.is_empty() {
            Vec::new()
        } else {
            vec![RTCIceServer {
                urls: self.stun_urls.clone(),
                ..Default::default()
            }]
        };
        let config = RTCConfigurationBuilder::new()
            .with_ice_servers(ice_servers)
            .build();
        let handler = Arc::new(NativePeerHandler {
            manager: Arc::clone(self),
            peer_id,
            session_id,
        });
        let pc = PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_handler(handler)
            .with_udp_addrs(self.udp_addrs.clone())
            .with_data_channel_send_buffer_limit(DATACHANNEL_SEND_BUFFER_LIMIT)
            .build()
            .await
            .context("build native WebRTC PeerConnection")?;
        Ok(Arc::new(pc))
    }

    async fn start_offer(self: &Arc<Self>, peer_id: EndpointId) -> Result<()> {
        {
            let sessions = self.sessions.lock().await;
            if sessions.contains_key(&peer_id) {
                return Ok(());
            }
        }

        let session_id = self.next_session_id.fetch_add(1, Ordering::Relaxed);
        let wire_session_id = format!("native-{session_id}");
        let pc = self.build_peer_connection(peer_id, session_id).await?;

        let dc = pc
            .create_data_channel(
                DATA_CHANNEL_LABEL,
                Some(RTCDataChannelInit {
                    ordered: false,
                    max_retransmits: Some(0),
                    ..Default::default()
                }),
            )
            .await
            .context("create native WebRTC data channel")?;

        let timeout_task = self.spawn_connect_timeout(peer_id, session_id);
        {
            let mut sessions = self.sessions.lock().await;
            if sessions.contains_key(&peer_id) {
                timeout_task.abort();
                drop(sessions);
                let _ = pc.close().await;
                return Ok(());
            }
            sessions.insert(
                peer_id,
                PeerSession {
                    id: session_id,
                    wire_session_id: wire_session_id.clone(),
                    pc: Arc::clone(&pc),
                    remote_description_set: false,
                    description_sent: false,
                    open: false,
                    pending_local_candidates: Vec::new(),
                    timeout_task: Some(timeout_task),
                    disconnect_task: None,
                },
            );
        }

        self.spawn_data_channel_driver(peer_id, session_id, dc);

        let offer = pc
            .create_offer(None)
            .await
            .context("create native WebRTC offer")?;
        let sdp = offer.sdp.clone();
        pc.set_local_description(offer)
            .await
            .context("set native WebRTC local offer")?;

        if !self.is_current_session(peer_id, session_id).await {
            return Ok(());
        }

        self.send_signal(
            peer_id,
            WebRtcSignalPayload::Offer {
                session_id: wire_session_id,
                sdp,
                relay_url: self.home_relay_url(),
            },
        )
        .await;
        self.flush_local_candidates(peer_id, session_id).await;
        Ok(())
    }

    async fn handle_offer(
        self: &Arc<Self>,
        peer_id: EndpointId,
        wire_session_id: String,
        sdp: String,
    ) -> Result<()> {
        let polite = self.local_id_str > peer_id.to_string();
        let existing = {
            let mut sessions = self.sessions.lock().await;
            if sessions.contains_key(&peer_id) {
                if !polite {
                    return Ok(());
                }
                sessions.remove(&peer_id)
            } else {
                None
            }
        };
        if let Some(mut old) = existing {
            cancel_session_timers(&mut old);
            self.transport.sink().detach(peer_id, None);
            let _ = old.pc.close().await;
        }

        let session_id = self.next_session_id.fetch_add(1, Ordering::Relaxed);
        let pc = self.build_peer_connection(peer_id, session_id).await?;
        let timeout_task = self.spawn_connect_timeout(peer_id, session_id);
        {
            let mut sessions = self.sessions.lock().await;
            sessions.insert(
                peer_id,
                PeerSession {
                    id: session_id,
                    wire_session_id: wire_session_id.clone(),
                    pc: Arc::clone(&pc),
                    remote_description_set: false,
                    description_sent: false,
                    open: false,
                    pending_local_candidates: Vec::new(),
                    timeout_task: Some(timeout_task),
                    disconnect_task: None,
                },
            );
        }

        let remote_offer =
            RTCSessionDescription::offer(sdp).context("parse remote WebRTC offer SDP")?;
        pc.set_remote_description(remote_offer)
            .await
            .context("apply remote WebRTC offer")?;
        self.mark_remote_description_set(peer_id, session_id, &wire_session_id, &pc)
            .await;

        let answer = pc
            .create_answer(None)
            .await
            .context("create native WebRTC answer")?;
        let answer_sdp = answer.sdp.clone();
        pc.set_local_description(answer)
            .await
            .context("apply native WebRTC local answer")?;

        if !self.is_current_session(peer_id, session_id).await {
            return Ok(());
        }

        self.send_signal(
            peer_id,
            WebRtcSignalPayload::Answer {
                session_id: wire_session_id,
                sdp: answer_sdp,
                relay_url: self.home_relay_url(),
            },
        )
        .await;
        self.flush_local_candidates(peer_id, session_id).await;
        Ok(())
    }

    async fn handle_answer(
        self: &Arc<Self>,
        peer_id: EndpointId,
        wire_session_id: &str,
        sdp: String,
    ) -> Result<()> {
        let Some((session_id, pc)) = ({
            let sessions = self.sessions.lock().await;
            sessions
                .get(&peer_id)
                .filter(|s| s.wire_session_id == wire_session_id)
                .map(|s| (s.id, Arc::clone(&s.pc)))
        }) else {
            return Ok(());
        };
        let remote_answer =
            RTCSessionDescription::answer(sdp).context("parse remote WebRTC answer SDP")?;
        pc.set_remote_description(remote_answer)
            .await
            .context("apply remote WebRTC answer")?;
        self.mark_remote_description_set(peer_id, session_id, wire_session_id, &pc)
            .await;
        Ok(())
    }

    async fn handle_remote_candidate(
        self: &Arc<Self>,
        peer_id: EndpointId,
        wire_session_id: String,
        candidate: WireIceCandidate,
    ) {
        if candidate.candidate.is_empty() {
            return;
        }
        let init = RTCIceCandidateInit {
            candidate: candidate.candidate,
            sdp_mid: candidate.sdp_mid,
            sdp_mline_index: candidate.sdp_mline_index,
            ..Default::default()
        };
        let pc_ready = {
            let sessions = self.sessions.lock().await;
            sessions
                .get(&peer_id)
                .filter(|s| s.wire_session_id == wire_session_id && s.remote_description_set)
                .map(|s| Arc::clone(&s.pc))
        };
        if let Some(pc) = pc_ready {
            if let Err(err) = pc.add_ice_candidate(init).await {
                tracing::trace!(peer = %peer_id.fmt_short(), ?err, "ignoring remote ICE candidate error");
            }
            return;
        }
        let mut early = self.early_candidates.lock().await;
        let queue = early.entry((peer_id, wire_session_id)).or_default();
        if queue.len() < MAX_EARLY_CANDIDATES {
            queue.push(init);
        }
    }

    async fn mark_remote_description_set(
        self: &Arc<Self>,
        peer_id: EndpointId,
        session_id: u64,
        wire_session_id: &str,
        pc: &Arc<dyn PeerConnection>,
    ) {
        {
            let mut sessions = self.sessions.lock().await;
            let Some(session) = sessions.get_mut(&peer_id) else {
                return;
            };
            if session.id != session_id {
                return;
            }
            session.remote_description_set = true;
        }
        let buffered = self
            .early_candidates
            .lock()
            .await
            .remove(&(peer_id, wire_session_id.to_string()));
        if let Some(candidates) = buffered {
            for candidate in candidates {
                if let Err(err) = pc.add_ice_candidate(candidate).await {
                    tracing::trace!(peer = %peer_id.fmt_short(), ?err, "ignoring buffered ICE candidate error");
                }
            }
        }
    }

    async fn on_local_ice_candidate(
        self: &Arc<Self>,
        peer_id: EndpointId,
        session_id: u64,
        candidate: WireIceCandidate,
    ) {
        let send_session_id = {
            let mut sessions = self.sessions.lock().await;
            let Some(session) = sessions.get_mut(&peer_id) else {
                return;
            };
            if session.id != session_id {
                return;
            }
            if session.description_sent {
                Some(session.wire_session_id.clone())
            } else {
                if session.pending_local_candidates.len() < MAX_EARLY_CANDIDATES {
                    session.pending_local_candidates.push(candidate.clone());
                }
                None
            }
        };
        if let Some(wire_session_id) = send_session_id {
            self.send_signal(
                peer_id,
                WebRtcSignalPayload::Candidate {
                    session_id: wire_session_id,
                    candidate: Some(candidate),
                },
            )
            .await;
        }
    }

    async fn flush_local_candidates(self: &Arc<Self>, peer_id: EndpointId, session_id: u64) {
        let (wire_session_id, pending) = {
            let mut sessions = self.sessions.lock().await;
            let Some(session) = sessions.get_mut(&peer_id) else {
                return;
            };
            if session.id != session_id {
                return;
            }
            session.description_sent = true;
            (
                session.wire_session_id.clone(),
                std::mem::take(&mut session.pending_local_candidates),
            )
        };
        for candidate in pending {
            self.send_signal(
                peer_id,
                WebRtcSignalPayload::Candidate {
                    session_id: wire_session_id.clone(),
                    candidate: Some(candidate),
                },
            )
            .await;
        }
    }

    fn spawn_connect_timeout(
        self: &Arc<Self>,
        peer_id: EndpointId,
        session_id: u64,
    ) -> JoinHandle<()> {
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(CONNECT_TIMEOUT).await;
            manager.fail_session_if_unopened(peer_id, session_id).await;
        })
    }

    async fn fail_session_if_unopened(self: &Arc<Self>, peer_id: EndpointId, session_id: u64) {
        let should_fail = {
            let sessions = self.sessions.lock().await;
            sessions
                .get(&peer_id)
                .is_some_and(|s| s.id == session_id && !s.open)
        };
        if should_fail {
            tracing::debug!(peer = %peer_id.fmt_short(), "native webrtc connect timed out; falling back to relay");
            self.fail_session(peer_id, session_id, true).await;
        }
    }

    async fn handle_ice_state(
        self: &Arc<Self>,
        peer_id: EndpointId,
        session_id: u64,
        state: RTCIceConnectionState,
    ) {
        match state {
            RTCIceConnectionState::Connected | RTCIceConnectionState::Completed => {
                let mut sessions = self.sessions.lock().await;
                if let Some(session) = sessions.get_mut(&peer_id)
                    && session.id == session_id
                    && let Some(task) = session.disconnect_task.take()
                {
                    task.abort();
                }
            }
            RTCIceConnectionState::Disconnected => {
                let manager = Arc::clone(self);
                let mut sessions = self.sessions.lock().await;
                if let Some(session) = sessions.get_mut(&peer_id)
                    && session.id == session_id
                    && session.disconnect_task.is_none()
                {
                    session.disconnect_task = Some(tokio::spawn(async move {
                        tokio::time::sleep(DISCONNECTED_GRACE).await;
                        manager.fail_session(peer_id, session_id, true).await;
                    }));
                }
            }
            RTCIceConnectionState::Failed | RTCIceConnectionState::Closed => {
                self.fail_session(peer_id, session_id, true).await;
            }
            _ => {}
        }
    }

    async fn handle_connection_state(
        self: &Arc<Self>,
        peer_id: EndpointId,
        session_id: u64,
        state: RTCPeerConnectionState,
    ) {
        if matches!(
            state,
            RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
        ) {
            self.fail_session(peer_id, session_id, true).await;
        }
    }

    fn spawn_data_channel_driver(
        self: &Arc<Self>,
        peer_id: EndpointId,
        session_id: u64,
        dc: Arc<dyn DataChannel>,
    ) {
        let manager = Arc::clone(self);
        let inbound: InboundDatagramSender = self.transport.inbound_sender();
        tokio::spawn(async move {
            let mut attached_id: Option<u64> = None;
            let mut writer_task: Option<JoinHandle<()>> = None;

            while let Some(event) = dc.poll().await {
                match event {
                    DataChannelEvent::OnOpen => {
                        if !manager.is_current_session(peer_id, session_id).await {
                            let _ = dc.close().await;
                            break;
                        }
                        let (out_tx, mut out_rx) =
                            mpsc::channel::<Vec<u8>>(OUTBOUND_QUEUE_CAPACITY);
                        let channel_id = manager.transport.sink().attach(peer_id, out_tx);
                        attached_id = Some(channel_id);

                        {
                            let mut sessions = manager.sessions.lock().await;
                            if let Some(session) = sessions.get_mut(&peer_id)
                                && session.id == session_id
                            {
                                session.open = true;
                                if let Some(task) = session.timeout_task.take() {
                                    task.abort();
                                }
                                if let Some(task) = session.disconnect_task.take() {
                                    task.abort();
                                }
                            } else {
                                drop(sessions);
                                manager.transport.sink().detach(peer_id, Some(channel_id));
                                let _ = dc.close().await;
                                break;
                            }
                        }

                        let dc_writer = Arc::clone(&dc);
                        writer_task = Some(tokio::spawn(async move {
                            while let Some(packet) = out_rx.recv().await {
                                match dc_writer.try_send(BytesMut::from(packet.as_slice())).await {
                                    Ok(()) => {}
                                    Err(webrtc::error::Error::ErrSendBufferFull) => {
                                        tracing::trace!(peer = %peer_id.fmt_short(), "dropped outbound native webrtc datagram (send buffer full)");
                                    }
                                    Err(err) => {
                                        tracing::trace!(peer = %peer_id.fmt_short(), ?err, "native webrtc data channel write stopped");
                                        break;
                                    }
                                }
                            }
                        }));

                        println!("webrtc direct channel open with {peer_id}");
                    }
                    DataChannelEvent::OnMessage(msg) if attached_id.is_some() => {
                        inbound.push(peer_id, msg.data.to_vec());
                    }
                    DataChannelEvent::OnClose => {
                        break;
                    }
                    _ => {}
                }
            }

            if let Some(channel_id) = attached_id {
                manager.transport.sink().detach(peer_id, Some(channel_id));
            }
            if let Some(task) = writer_task {
                task.abort();
            }
            manager.fail_session(peer_id, session_id, false).await;
        });
    }

    async fn is_current_session(&self, peer_id: EndpointId, session_id: u64) -> bool {
        let sessions = self.sessions.lock().await;
        sessions.get(&peer_id).is_some_and(|s| s.id == session_id)
    }

    async fn fail_session(
        self: &Arc<Self>,
        peer_id: EndpointId,
        session_id: u64,
        notify_remote: bool,
    ) {
        let removed = {
            let mut sessions = self.sessions.lock().await;
            if sessions.get(&peer_id).is_some_and(|s| s.id == session_id) {
                sessions.remove(&peer_id)
            } else {
                None
            }
        };
        let Some(mut session) = removed else {
            return;
        };
        cancel_session_timers(&mut session);
        self.early_candidates
            .lock()
            .await
            .remove(&(peer_id, session.wire_session_id.clone()));
        self.transport.sink().detach(peer_id, None);
        if notify_remote {
            self.send_signal(
                peer_id,
                WebRtcSignalPayload::Close {
                    session_id: session.wire_session_id.clone(),
                },
            )
            .await;
        }
        let _ = session.pc.close().await;
    }

    async fn close_peer(self: &Arc<Self>, peer_id: EndpointId, notify_remote: bool) {
        let removed = self.sessions.lock().await.remove(&peer_id);
        self.early_candidates
            .lock()
            .await
            .retain(|(id, _), _| *id != peer_id);
        self.transport.sink().detach(peer_id, None);
        if let Some(mut session) = removed {
            cancel_session_timers(&mut session);
            if notify_remote {
                self.send_signal(
                    peer_id,
                    WebRtcSignalPayload::Close {
                        session_id: session.wire_session_id.clone(),
                    },
                )
                .await;
            }
            let _ = session.pc.close().await;
        }
    }

    async fn send_signal(&self, peer_id: EndpointId, payload: WebRtcSignalPayload) {
        let peer_str = peer_id.to_string();
        let envelope = RelayEnvelope {
            kind: "relay",
            to_endpoint_id: &peer_str,
            payload: &payload,
        };
        if let Ok(json) = serde_json::to_string(&envelope) {
            let _ = self.ws_out_tx.try_send(json);
        }
    }
}

fn cancel_session_timers(session: &mut PeerSession) {
    if let Some(task) = session.timeout_task.take() {
        task.abort();
    }
    if let Some(task) = session.disconnect_task.take() {
        task.abort();
    }
}

struct NativePeerHandler {
    manager: Arc<NativeWebRtcManager>,
    peer_id: EndpointId,
    session_id: u64,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for NativePeerHandler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        let Ok(init) = event.candidate.to_json() else {
            return;
        };
        if init.candidate.is_empty() {
            return;
        }
        let wire = WireIceCandidate {
            candidate: init.candidate,
            sdp_mid: init.sdp_mid,
            sdp_mline_index: init.sdp_mline_index,
        };
        self.manager
            .on_local_ice_candidate(self.peer_id, self.session_id, wire)
            .await;
    }

    async fn on_ice_connection_state_change(&self, state: RTCIceConnectionState) {
        self.manager
            .handle_ice_state(self.peer_id, self.session_id, state)
            .await;
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        self.manager
            .handle_connection_state(self.peer_id, self.session_id, state)
            .await;
    }

    async fn on_data_channel(&self, data_channel: Arc<dyn DataChannel>) {
        if let Ok(label) = data_channel.label().await
            && label != DATA_CHANNEL_LABEL
        {
            return;
        }
        self.manager
            .spawn_data_channel_driver(self.peer_id, self.session_id, data_channel);
    }
}

fn resolve_stun_urls() -> Vec<String> {
    if let Ok(raw) = std::env::var("ALTAIR_VEGA_WEBRTC_STUN_URLS") {
        let parsed: Vec<String> = raw
            .split(',')
            .map(str::trim)
            .filter(|url| url.starts_with("stun:"))
            .map(ToOwned::to_owned)
            .collect();
        if !parsed.is_empty() {
            return parsed;
        }
    }
    DEFAULT_STUN_URLS
        .iter()
        .map(|url| (*url).to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use altair_vega::webrtc_transport::{
        PreferWebRtcPathSelector, is_webrtc_transport_addr, peer_custom_addr,
    };
    use iroh::{
        Endpoint, EndpointAddr, SecretKey, TransportAddr,
        endpoint::{Connection, presets},
        protocol::{AcceptError, ProtocolHandler, Router},
    };

    const TEST_ALPN: &[u8] = b"altair-vega/test-native-webrtc/1";

    #[derive(Debug, Clone)]
    struct EchoProtocol;

    impl ProtocolHandler for EchoProtocol {
        async fn accept(&self, connection: Connection) -> std::result::Result<(), AcceptError> {
            let (mut send, mut recv) = connection.accept_bi().await?;
            tokio::io::copy(&mut recv, &mut send).await?;
            send.finish()?;
            connection.closed().await;
            Ok(())
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct TestRelayOut {
        to_endpoint_id: String,
        payload: WebRtcSignalPayload,
    }

    #[tokio::test]
    async fn native_webrtc_managers_establish_iroh_transfer_without_relay() {
        let key_a = SecretKey::generate();
        let key_b = SecretKey::generate();
        let id_a = key_a.public();
        let id_b = key_b.public();

        let sink_a = Arc::new(NativeDataChannelSink::new());
        let sink_b = Arc::new(NativeDataChannelSink::new());
        let transport_a = Arc::new(WebRtcTransport::new(id_a, sink_a));
        let transport_b = Arc::new(WebRtcTransport::new(id_b, sink_b));

        let (tx_a, mut rx_a) = mpsc::channel::<String>(128);
        let (tx_b, mut rx_b) = mpsc::channel::<String>(128);

        let mgr_a = NativeWebRtcManager::with_config(
            id_a,
            None,
            Arc::clone(&transport_a),
            tx_a,
            Vec::new(),
            vec!["127.0.0.1:0".to_string()],
        );
        let mgr_b = NativeWebRtcManager::with_config(
            id_b,
            None,
            Arc::clone(&transport_b),
            tx_b,
            Vec::new(),
            vec!["127.0.0.1:0".to_string()],
        );

        let ep_a = Endpoint::builder(presets::Minimal)
            .secret_key(key_a)
            .clear_ip_transports()
            .clear_relay_transports()
            .add_custom_transport(transport_a.clone())
            .path_selector(Arc::new(PreferWebRtcPathSelector))
            .bind()
            .await
            .expect("bind custom-only endpoint A");
        let ep_b = Endpoint::builder(presets::Minimal)
            .secret_key(key_b)
            .clear_ip_transports()
            .clear_relay_transports()
            .add_custom_transport(transport_b.clone())
            .path_selector(Arc::new(PreferWebRtcPathSelector))
            .alpns(vec![TEST_ALPN.to_vec()])
            .bind()
            .await
            .expect("bind custom-only endpoint B");
        let server = Router::builder(ep_b)
            .accept(TEST_ALPN, EchoProtocol)
            .spawn();

        // Wire in-memory signaling pump between A and B.
        let mgr_a_pump = Arc::clone(&mgr_a);
        let mgr_b_pump = Arc::clone(&mgr_b);
        let id_a_str = id_a.to_string();
        let id_b_str = id_b.to_string();
        let pump_ab = tokio::spawn(async move {
            while let Some(raw) = rx_a.recv().await {
                if let Ok(msg) = serde_json::from_str::<TestRelayOut>(&raw)
                    && msg.to_endpoint_id == id_b_str
                {
                    mgr_b_pump.handle_signal(&id_a_str, msg.payload).await;
                }
            }
        });
        let id_a_str2 = id_a.to_string();
        let id_b_str2 = id_b.to_string();
        let pump_ba = tokio::spawn(async move {
            while let Some(raw) = rx_b.recv().await {
                if let Ok(msg) = serde_json::from_str::<TestRelayOut>(&raw)
                    && msg.to_endpoint_id == id_a_str2
                {
                    mgr_a_pump.handle_signal(&id_b_str2, msg.payload).await;
                }
            }
        });

        // Notify both managers of each other's presence; deterministic tie-breaker picks offerer.
        mgr_a
            .handle_peer_present(&id_b.to_string(), Some("native-browser-peer"))
            .await;
        mgr_b
            .handle_peer_present(&id_a.to_string(), Some("native-browser-peer"))
            .await;

        // Wait for both WebRTC DataChannels to open.
        tokio::time::timeout(Duration::from_secs(10), async {
            while !transport_a.has_peer(id_b) || !transport_b.has_peer(id_a) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("native WebRTC DataChannels should open");

        let target =
            EndpointAddr::from_parts(id_b, [TransportAddr::Custom(peer_custom_addr(id_b))]);
        let conn = tokio::time::timeout(Duration::from_secs(10), ep_a.connect(target, TEST_ALPN))
            .await
            .expect("iroh connect over native WebRTC should not time out")
            .expect("iroh connect over native WebRTC should succeed");

        let selected = conn
            .paths()
            .iter()
            .find(|p| p.is_selected())
            .map(|p| p.remote_addr().clone());
        assert!(
            selected.as_ref().is_some_and(is_webrtc_transport_addr),
            "expected WebRTC custom path, got {selected:?}"
        );

        let payload: Vec<u8> = (0..(256 * 1024)).map(|i| (i % 251) as u8).collect();
        let (mut send, mut recv) = conn.open_bi().await.expect("open bi");
        send.write_all(&payload).await.expect("write");
        send.finish().expect("finish");
        let echoed = recv
            .read_to_end(payload.len() + 1024)
            .await
            .expect("read echo");
        assert_eq!(blake3::hash(&echoed), blake3::hash(&payload));

        conn.close(0u32.into(), b"done");
        ep_a.close().await;
        server.shutdown().await.expect("shutdown server");
        mgr_a.shutdown().await;
        mgr_b.shutdown().await;
        pump_ab.abort();
        pump_ba.abort();
    }
}
