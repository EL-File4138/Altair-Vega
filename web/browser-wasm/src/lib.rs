pub mod webrtc_transport;

#[cfg(target_arch = "wasm32")]
mod browser {
    use altair_vega::diagnostics::{
        Event as DiagnosticEvent, Outcome, Path as DiagnosticPath, Stage,
    };
    use altair_vega::{FileChunkRange, FileDescriptor, ShortCode};
    use anyhow::{Context, Result};
    use async_channel::Sender;
    use iroh::{
        Endpoint, EndpointAddr, EndpointId, RelayUrl, SecretKey, TransportAddr,
        endpoint::{Connection, QuicTransportConfig, VarInt},
        protocol::{AcceptError, ProtocolHandler, Router},
    };
    use n0_future::{Stream, StreamExt};
    use serde::{Deserialize, Serialize};
    use std::{
        collections::HashMap,
        sync::{
            Arc, Mutex,
            atomic::{AtomicU64, Ordering},
        },
    };
    use tracing::level_filters::LevelFilter;
    use tracing_subscriber_wasm::MakeConsoleWriter;
    use wasm_bindgen::{JsError, prelude::wasm_bindgen};
    use wasm_streams::{ReadableStream, readable::sys::ReadableStream as JsReadableStream};

    use crate::webrtc_transport::{
        PreferWebRtcPathSelector, WebRtcTransport, peer_custom_addr,
        wasm_bridge::WasmDataChannelSink,
    };

    const WEB_MESSAGE_ALPN: &[u8] = b"altair-vega/browser-message/1";
    const WEB_FILE_ALPN: &[u8] = b"altair-vega/browser-file/1";
    const MAX_MESSAGE_BYTES: usize = 256 * 1024;
    const FILE_CHUNK_SIZE_BYTES: u32 = 256 * 1024;
    const FILE_CHUNK_HEADER_BYTES: usize = 8 + 4 + 32;

    #[derive(Debug, Clone)]
    pub struct BrowserNode {
        router: Router,
        shared: Arc<BrowserSharedState>,
        webrtc_transport: Arc<WebRtcTransport<WasmDataChannelSink>>,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "camelCase")]
    pub enum BrowserEvent {
        Diagnostic {
            event: DiagnosticEvent,
        },
        Ready {
            endpoint_id: String,
        },
        ReceivedMessage {
            endpoint_id: String,
            body: String,
        },
        SentMessage {
            endpoint_id: String,
            body: String,
        },
        ReceivedFileCompleted {
            endpoint_id: String,
            transfer_id: u64,
            name: String,
            size_bytes: u64,
            hash_hex: String,
            mime_type: String,
        },
        SentFile {
            endpoint_id: String,
            transfer_id: u64,
            name: String,
            size_bytes: u64,
        },
        SentFileChunk {
            endpoint_id: String,
            transfer_id: u64,
            chunk_index: u64,
            name: String,
            size_bytes: u64,
            chunk_size_bytes: u32,
            chunk_bytes: u32,
            bytes_complete: u64,
            hash_hex: String,
            mime_type: String,
        },
        ReceivedFileChunk {
            endpoint_id: String,
            transfer_id: u64,
            chunk_index: u64,
            name: String,
            size_bytes: u64,
            chunk_size_bytes: u32,
            chunk_bytes: u32,
            bytes_complete: u64,
            hash_hex: String,
            mime_type: String,
        },
        Error {
            message: String,
        },
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    struct BrowserPacket {
        body: String,
    }

    #[derive(Debug, Clone, Serialize, Deserialize)]
    struct BrowserFileHeader {
        transfer_id: u64,
        descriptor: FileDescriptor,
        mime_type: String,
    }

    #[derive(Debug, Clone)]
    struct BrowserReceivedFile {
        bytes: Vec<u8>,
    }

    #[derive(Debug)]
    struct BrowserSharedState {
        event_sender: Sender<BrowserEvent>,
        next_transfer_id: AtomicU64,
        received_files: Mutex<HashMap<u64, BrowserReceivedFile>>,
        received_chunks: Mutex<HashMap<(u64, u64), Vec<u8>>>,
        peer_relay_urls: Mutex<HashMap<EndpointId, RelayUrl>>,
        last_peer_paths: Mutex<HashMap<EndpointId, &'static str>>,
    }

    #[derive(Debug, Clone)]
    struct BrowserMessageProtocol {
        shared: Arc<BrowserSharedState>,
    }

    #[derive(Debug, Clone)]
    struct BrowserFileProtocol {
        shared: Arc<BrowserSharedState>,
    }

    #[derive(Debug)]
    struct DiagnosticHooks {
        shared: Arc<BrowserSharedState>,
    }

    fn selected_path_label(connection: &Connection) -> &'static str {
        connection
            .paths()
            .iter()
            .find(|path| path.is_selected())
            .map(|path| DiagnosticPath::from_transport(path.remote_addr()).as_str())
            .unwrap_or("unknown")
    }

    fn record_selected_path(shared: &BrowserSharedState, connection: &Connection) -> &'static str {
        let label = selected_path_label(connection);
        shared
            .last_peer_paths
            .lock()
            .expect("last peer path mutex should not be poisoned")
            .insert(connection.remote_id(), label);
        label
    }

    impl iroh::endpoint::EndpointHooks for DiagnosticHooks {
        async fn before_connect<'a>(
            &'a self,
            _: &'a iroh::EndpointAddr,
            _: &'a [u8],
        ) -> iroh::endpoint::BeforeConnectOutcome {
            let _ = self.shared.event_sender.try_send(BrowserEvent::Diagnostic {
                event: DiagnosticEvent::new(Stage::Dial, Outcome::Start),
            });
            iroh::endpoint::BeforeConnectOutcome::Accept
        }
        async fn after_handshake<'a>(
            &'a self,
            connection: &'a Connection,
        ) -> iroh::endpoint::AfterHandshakeOutcome {
            let remote_id = connection.remote_id();
            let initial_path = record_selected_path(&self.shared, connection);
            tracing::info!(
                peer = %remote_id.fmt_short(),
                path = initial_path,
                "browser iroh handshake completed"
            );

            let _ = self.shared.event_sender.try_send(BrowserEvent::Diagnostic {
                event: DiagnosticEvent::new(Stage::Handshake, Outcome::Ok),
            });
            let mut changes = connection.path_events();
            let _ = self.shared.event_sender.try_send(BrowserEvent::Diagnostic {
                event: DiagnosticEvent::connection(connection),
            });
            let weak = connection.weak_handle();
            let closed = weak.closed();
            let close_sender = self.shared.event_sender.clone();
            wasm_bindgen_futures::spawn_local(async move {
                if let Some(closed) = closed.await {
                    let _ = close_sender.try_send(BrowserEvent::Diagnostic {
                        event: DiagnosticEvent::closed(&closed.reason),
                    });
                }
            });
            let shared = self.shared.clone();
            wasm_bindgen_futures::spawn_local(async move {
                use n0_future::StreamExt;

                while let Some(change) = changes.next().await {
                    if let iroh::endpoint::PathEvent::Selected {
                        ref remote_addr, ..
                    } = change
                    {
                        let label = DiagnosticPath::from_transport(remote_addr).as_str();
                        shared
                            .last_peer_paths
                            .lock()
                            .expect("last peer path mutex should not be poisoned")
                            .insert(remote_id, label);
                        tracing::info!(
                            peer = %remote_id.fmt_short(),
                            path = label,
                            "browser iroh selected path updated"
                        );
                    }
                    if let Some(event) = DiagnosticEvent::path_change(change, &weak) {
                        let _ = shared
                            .event_sender
                            .try_send(BrowserEvent::Diagnostic { event });
                    }
                }
            });
            iroh::endpoint::AfterHandshakeOutcome::accept()
        }
    }

    impl BrowserNode {
        async fn spawn_inner() -> Result<(Self, async_channel::Receiver<BrowserEvent>)> {
            let (event_sender, event_receiver) = async_channel::unbounded();
            let shared = Arc::new(BrowserSharedState {
                event_sender: event_sender.clone(),
                next_transfer_id: AtomicU64::new(1),
                received_files: Mutex::new(HashMap::new()),
                received_chunks: Mutex::new(HashMap::new()),
                peer_relay_urls: Mutex::new(HashMap::new()),
                last_peer_paths: Mutex::new(HashMap::new()),
            });
            let secret_key = SecretKey::generate();
            let sink = Arc::new(WasmDataChannelSink::new());
            let webrtc_transport = Arc::new(WebRtcTransport::new(secret_key.public(), sink));
            let transport_config = QuicTransportConfig::builder()
                .stream_receive_window(VarInt::from_u32(8 * 1024 * 1024))
                .send_window(16 * 1024 * 1024)
                .congestion_controller_factory(Arc::new(
                    crate::webrtc_transport::BrowserBbr3Config::default(),
                ))
                .build();
            let mut crypto_provider = (*iroh::tls::default_provider()).clone();
            crypto_provider.cipher_suites.sort_by_key(|suite| {
                u8::from(suite.suite() != rustls::CipherSuite::TLS13_CHACHA20_POLY1305_SHA256)
            });
            let endpoint = Endpoint::builder(iroh::endpoint::presets::N0)
                .crypto_provider(Arc::new(crypto_provider))
                .secret_key(secret_key)
                .transport_config(transport_config)
                .add_custom_transport(webrtc_transport.clone())
                .path_selector(Arc::new(PreferWebRtcPathSelector))
                .hooks(DiagnosticHooks {
                    shared: shared.clone(),
                })
                .alpns(vec![WEB_MESSAGE_ALPN.to_vec(), WEB_FILE_ALPN.to_vec()])
                .bind()
                .await
                .context("bind browser endpoint")?;
            event_sender
                .send(BrowserEvent::Ready {
                    endpoint_id: endpoint.id().to_string(),
                })
                .await
                .ok();
            let message_protocol = BrowserMessageProtocol {
                shared: shared.clone(),
            };
            let file_protocol = BrowserFileProtocol {
                shared: shared.clone(),
            };
            let router = Router::builder(endpoint)
                .accept(WEB_MESSAGE_ALPN, message_protocol)
                .accept(WEB_FILE_ALPN, file_protocol)
                .spawn();
            Ok((
                Self {
                    router,
                    shared,
                    webrtc_transport,
                },
                event_receiver,
            ))
        }

        fn peer_endpoint_addr(&self, endpoint_id: EndpointId) -> EndpointAddr {
            let mut addrs = Vec::new();
            if self.webrtc_transport.has_peer(endpoint_id) {
                addrs.push(TransportAddr::Custom(peer_custom_addr(endpoint_id)));
            } else if let Some(relay_url) = self
                .shared
                .peer_relay_urls
                .lock()
                .expect("peer relay mutex should not be poisoned")
                .get(&endpoint_id)
                .cloned()
            {
                addrs.push(TransportAddr::Relay(relay_url));
            }
            EndpointAddr::from_parts(endpoint_id, addrs)
        }

        async fn send_message_inner(&self, endpoint_id: EndpointId, body: String) -> Result<()> {
            let target = self.peer_endpoint_addr(endpoint_id);
            let connection = self
                .router
                .endpoint()
                .connect(target, WEB_MESSAGE_ALPN)
                .await
                .context("dial remote browser endpoint")?;

            let (mut send, mut recv) = connection.open_bi().await.context("open message stream")?;
            let payload = serde_json::to_vec(&BrowserPacket { body: body.clone() })
                .context("serialize browser packet")?;
            send.write_all(&payload)
                .await
                .context("write browser packet")?;
            send.finish().context("finish browser send stream")?;
            let _ = recv
                .read_to_end(MAX_MESSAGE_BYTES)
                .await
                .context("read browser ack")?;
            record_selected_path(&self.shared, &connection);
            connection.close(0u8.into(), b"done");
            self.shared
                .event_sender
                .send(BrowserEvent::SentMessage {
                    endpoint_id: endpoint_id.to_string(),
                    body,
                })
                .await
                .ok();
            Ok(())
        }

        async fn send_file_inner(
            &self,
            endpoint_id: EndpointId,
            name: String,
            mime_type: String,
            bytes: js_sys::Uint8Array,
            missing_ranges: Option<Vec<FileChunkRange>>,
            precomputed_hash: Option<[u8; 32]>,
        ) -> Result<()> {
            let transfer_id = self.shared.next_transfer_id.fetch_add(1, Ordering::Relaxed);
            let total_len = bytes.byte_length();
            let file_hash = match precomputed_hash {
                Some(hash) => hash,
                None => hash_js_bytes(&bytes),
            };
            let descriptor = FileDescriptor {
                name: name.clone(),
                size_bytes: u64::from(total_len),
                hash: file_hash,
                chunk_size_bytes: FILE_CHUNK_SIZE_BYTES,
            };
            let hash_hex = hex::encode(descriptor.hash);
            let header = BrowserFileHeader {
                transfer_id,
                descriptor: descriptor.clone(),
                mime_type,
            };
            let header_bytes =
                serde_json::to_vec(&header).context("serialize browser file header")?;
            let header_len =
                u32::try_from(header_bytes.len()).context("browser file header too large")?;
            let target = self.peer_endpoint_addr(endpoint_id);
            let connection = self
                .router
                .endpoint()
                .connect(target, WEB_FILE_ALPN)
                .await
                .context("dial remote browser file endpoint")?;
            let (mut send, mut recv) = connection.open_bi().await.context("open file stream")?;
            send.write_all(&header_len.to_be_bytes())
                .await
                .context("write file header length")?;
            send.write_all(&header_bytes)
                .await
                .context("write file header")?;

            let ranges = missing_ranges.unwrap_or_else(|| {
                vec![FileChunkRange {
                    start: 0,
                    end: chunk_count(&descriptor),
                }]
            });

            let mut chunk_buf = vec![0u8; (FILE_CHUNK_SIZE_BYTES as usize).min(total_len as usize)];
            let mut chunk_header = [0u8; FILE_CHUNK_HEADER_BYTES];
            let mut bytes_complete = 0u64;
            let endpoint_id_str = endpoint_id.to_string();
            for range in ranges {
                for chunk_index in range.start..range.end {
                    let (chunk_len, chunk_hash) =
                        copy_js_chunk(&bytes, &descriptor, chunk_index, &mut chunk_buf)?;
                    let chunk_len_u32 =
                        u32::try_from(chunk_len).context("browser file chunk too large")?;
                    chunk_header[..8].copy_from_slice(&chunk_index.to_be_bytes());
                    chunk_header[8..12].copy_from_slice(&chunk_len_u32.to_be_bytes());
                    chunk_header[12..].copy_from_slice(&chunk_hash);
                    send.write_all(&chunk_header)
                        .await
                        .context("write file chunk header")?;
                    send.write_all(&chunk_buf[..chunk_len])
                        .await
                        .context("write file chunk payload")?;
                    bytes_complete += u64::from(chunk_len_u32);
                    self.shared
                        .event_sender
                        .send(BrowserEvent::SentFileChunk {
                            endpoint_id: endpoint_id_str.clone(),
                            transfer_id,
                            chunk_index,
                            name: name.clone(),
                            size_bytes: descriptor.size_bytes,
                            chunk_size_bytes: descriptor.chunk_size_bytes,
                            chunk_bytes: chunk_len_u32,
                            bytes_complete,
                            hash_hex: hash_hex.clone(),
                            mime_type: header.mime_type.clone(),
                        })
                        .await
                        .ok();
                }
            }
            send.finish().context("finish browser file send stream")?;
            let _ = recv
                .read_to_end(1024)
                .await
                .context("read browser file ack")?;
            record_selected_path(&self.shared, &connection);
            connection.close(0u8.into(), b"done");

            self.shared
                .event_sender
                .send(BrowserEvent::SentFile {
                    endpoint_id: endpoint_id_str,
                    transfer_id,
                    name,
                    size_bytes: descriptor.size_bytes,
                })
                .await
                .ok();
            Ok(())
        }

        fn take_received_file_inner(&self, transfer_id: u64) -> Option<BrowserReceivedFile> {
            self.shared
                .received_files
                .lock()
                .expect("received file mutex should not be poisoned")
                .remove(&transfer_id)
        }

        fn endpoint_id_string(&self) -> String {
            self.router.endpoint().id().to_string()
        }

        fn home_relay_url_inner(&self) -> Option<String> {
            self.router
                .endpoint()
                .addr()
                .relay_urls()
                .next()
                .map(ToString::to_string)
        }
    }

    impl BrowserMessageProtocol {
        async fn handle_connection(
            self,
            connection: Connection,
        ) -> std::result::Result<(), AcceptError> {
            let endpoint_id = connection.remote_id().to_string();
            let res = self.handle_connection_0(&connection).await;
            if let Err(error) = &res {
                self.shared
                    .event_sender
                    .send(BrowserEvent::Error {
                        message: format!("browser connection error from {endpoint_id}: {error}"),
                    })
                    .await
                    .ok();
            }
            res
        }

        async fn handle_connection_0(
            &self,
            connection: &Connection,
        ) -> std::result::Result<(), AcceptError> {
            let endpoint_id = connection.remote_id().to_string();
            let (mut send, mut recv) = connection.accept_bi().await?;
            let bytes = recv
                .read_to_end(MAX_MESSAGE_BYTES)
                .await
                .map_err(map_accept_error)?;
            let packet: BrowserPacket = serde_json::from_slice(&bytes).map_err(map_accept_error)?;
            self.shared
                .event_sender
                .send(BrowserEvent::ReceivedMessage {
                    endpoint_id,
                    body: packet.body,
                })
                .await
                .ok();
            record_selected_path(&self.shared, connection);
            send.write_all(b"ok").await.map_err(map_accept_error)?;
            send.finish()?;
            connection.closed().await;
            Ok(())
        }
    }

    impl ProtocolHandler for BrowserMessageProtocol {
        async fn accept(&self, connection: Connection) -> std::result::Result<(), AcceptError> {
            self.clone().handle_connection(connection).await
        }
    }

    impl BrowserFileProtocol {
        async fn handle_connection(
            self,
            connection: Connection,
        ) -> std::result::Result<(), AcceptError> {
            let endpoint_id = connection.remote_id().to_string();
            let res = self.handle_connection_0(&connection).await;
            if let Err(error) = &res {
                self.shared
                    .event_sender
                    .send(BrowserEvent::Error {
                        message: format!(
                            "browser file connection error from {endpoint_id}: {error}"
                        ),
                    })
                    .await
                    .ok();
            }
            res
        }

        async fn handle_connection_0(
            &self,
            connection: &Connection,
        ) -> std::result::Result<(), AcceptError> {
            let endpoint_id = connection.remote_id().to_string();
            let (mut send, mut recv) = connection.accept_bi().await?;
            let mut header_len_buf = [0u8; 4];
            if !read_exact_or_eof(&mut recv, &mut header_len_buf)
                .await
                .map_err(map_accept_error)?
            {
                return Err(map_accept_error("missing browser file header length"));
            }

            let header_len = u32::from_be_bytes(header_len_buf) as usize;
            let mut header_bytes = vec![0u8; header_len];
            read_exact_or_error(&mut recv, &mut header_bytes)
                .await
                .map_err(map_accept_error)?;
            let header: BrowserFileHeader =
                serde_json::from_slice(&header_bytes).map_err(map_accept_error)?;
            let hash_hex = hex::encode(header.descriptor.hash);

            let mut bytes_complete = 0u64;

            loop {
                let mut chunk_header = [0u8; FILE_CHUNK_HEADER_BYTES];
                let has_chunk = read_exact_or_eof(&mut recv, &mut chunk_header)
                    .await
                    .map_err(map_accept_error)?;
                if !has_chunk {
                    break;
                }

                let chunk_index = u64::from_be_bytes(
                    chunk_header[..8]
                        .try_into()
                        .expect("chunk index header length is correct"),
                );
                let chunk_len = u32::from_be_bytes(
                    chunk_header[8..12]
                        .try_into()
                        .expect("chunk len header length is correct"),
                ) as usize;
                let chunk_hash: [u8; 32] = chunk_header[12..]
                    .try_into()
                    .expect("chunk hash header length is correct");

                let mut chunk = vec![0u8; chunk_len];
                read_exact_or_error(&mut recv, &mut chunk)
                    .await
                    .map_err(map_accept_error)?;
                let actual_chunk_hash = *blake3::hash(&chunk).as_bytes();
                if actual_chunk_hash != chunk_hash {
                    return Err(map_accept_error("browser file chunk hash mismatch"));
                }

                bytes_complete += chunk.len() as u64;
                self.shared
                    .received_chunks
                    .lock()
                    .expect("received chunk mutex should not be poisoned")
                    .insert((header.transfer_id, chunk_index), chunk);

                self.shared
                    .event_sender
                    .send(BrowserEvent::ReceivedFileChunk {
                        endpoint_id: endpoint_id.clone(),
                        transfer_id: header.transfer_id,
                        chunk_index,
                        name: header.descriptor.name.clone(),
                        size_bytes: header.descriptor.size_bytes,
                        chunk_size_bytes: header.descriptor.chunk_size_bytes,
                        chunk_bytes: chunk_len as u32,
                        bytes_complete,
                        hash_hex: hash_hex.clone(),
                        mime_type: header.mime_type.clone(),
                    })
                    .await
                    .ok();
            }

            record_selected_path(&self.shared, connection);
            send.write_all(b"ok").await.map_err(map_accept_error)?;
            send.finish()?;
            if bytes_complete >= header.descriptor.size_bytes {
                self.shared
                    .event_sender
                    .send(BrowserEvent::ReceivedFileCompleted {
                        endpoint_id,
                        transfer_id: header.transfer_id,
                        name: header.descriptor.name,
                        size_bytes: header.descriptor.size_bytes,
                        hash_hex,
                        mime_type: header.mime_type,
                    })
                    .await
                    .ok();
            }
            connection.closed().await;
            Ok(())
        }
    }

    impl ProtocolHandler for BrowserFileProtocol {
        async fn accept(&self, connection: Connection) -> std::result::Result<(), AcceptError> {
            self.clone().handle_connection(connection).await
        }
    }

    #[wasm_bindgen(start)]
    pub fn start() {
        console_error_panic_hook::set_once();

        tracing_subscriber::fmt()
            .with_max_level(LevelFilter::INFO)
            .with_writer(MakeConsoleWriter::default().map_trace_level_to(tracing::Level::DEBUG))
            .without_time()
            .with_ansi(false)
            .init();
    }

    #[wasm_bindgen]
    pub struct WasmBrowserNode {
        inner: BrowserNode,
        events: async_channel::Receiver<BrowserEvent>,
    }

    #[wasm_bindgen]
    impl WasmBrowserNode {
        pub async fn spawn() -> Result<WasmBrowserNode, JsError> {
            let (inner, events) = BrowserNode::spawn_inner().await.map_err(to_js_err)?;
            Ok(Self { inner, events })
        }

        pub fn endpoint_id(&self) -> String {
            self.inner.endpoint_id_string()
        }

        pub fn home_relay_url(&self) -> Option<String> {
            self.inner.home_relay_url_inner()
        }

        pub fn attach_webrtc_channel(
            &self,
            endpoint_id: String,
            channel: web_sys::RtcDataChannel,
        ) -> Result<(), JsError> {
            let endpoint_id: EndpointId = endpoint_id
                .parse()
                .context("parse endpoint id")
                .map_err(to_js_err)?;
            self.inner.webrtc_transport.sink().attach_channel(
                endpoint_id,
                channel,
                self.inner.webrtc_transport.inbound_sender(),
            );
            Ok(())
        }

        pub fn detach_webrtc_channel(
            &self,
            endpoint_id: String,
            channel: Option<web_sys::RtcDataChannel>,
        ) -> Result<(), JsError> {
            let endpoint_id: EndpointId = endpoint_id
                .parse()
                .context("parse endpoint id")
                .map_err(to_js_err)?;
            self.inner
                .webrtc_transport
                .sink()
                .detach_channel(endpoint_id, channel.as_ref());
            Ok(())
        }

        pub fn has_webrtc_channel(&self, endpoint_id: String) -> Result<bool, JsError> {
            let endpoint_id: EndpointId = endpoint_id
                .parse()
                .context("parse endpoint id")
                .map_err(to_js_err)?;
            Ok(self.inner.webrtc_transport.has_peer(endpoint_id))
        }

        pub fn set_peer_relay_url(
            &self,
            endpoint_id: String,
            relay_url: Option<String>,
        ) -> Result<(), JsError> {
            let endpoint_id: EndpointId = endpoint_id
                .parse()
                .context("parse endpoint id")
                .map_err(to_js_err)?;
            let mut map = self
                .inner
                .shared
                .peer_relay_urls
                .lock()
                .expect("peer relay mutex should not be poisoned");
            match relay_url {
                Some(raw) if !raw.trim().is_empty() => {
                    let parsed: RelayUrl = raw
                        .parse()
                        .context("parse peer relay url")
                        .map_err(to_js_err)?;
                    map.insert(endpoint_id, parsed);
                }
                _ => {
                    map.remove(&endpoint_id);
                }
            }
            Ok(())
        }

        pub fn last_peer_path(&self, endpoint_id: String) -> Result<Option<String>, JsError> {
            let endpoint_id: EndpointId = endpoint_id
                .parse()
                .context("parse endpoint id")
                .map_err(to_js_err)?;
            Ok(self
                .inner
                .shared
                .last_peer_paths
                .lock()
                .expect("last peer path mutex should not be poisoned")
                .get(&endpoint_id)
                .map(|path| (*path).to_string()))
        }

        pub fn events(&self) -> JsReadableStream {
            into_js_readable_stream(self.events.clone())
        }

        pub async fn send_message(&self, endpoint_id: String, body: String) -> Result<(), JsError> {
            let endpoint_id = endpoint_id
                .parse()
                .context("parse endpoint id")
                .map_err(to_js_err)?;
            self.inner
                .send_message_inner(endpoint_id, body.clone())
                .await
                .map_err(to_js_err)?;
            Ok(())
        }

        pub async fn send_file(
            &self,
            endpoint_id: String,
            name: String,
            mime_type: String,
            bytes: js_sys::Uint8Array,
        ) -> Result<(), JsError> {
            self.send_file_with_ranges(
                endpoint_id,
                name,
                mime_type,
                bytes,
                wasm_bindgen::JsValue::NULL,
                None,
            )
            .await
        }

        pub async fn send_file_with_ranges(
            &self,
            endpoint_id: String,
            name: String,
            mime_type: String,
            bytes: js_sys::Uint8Array,
            missing_ranges: wasm_bindgen::JsValue,
            hash_hex: Option<String>,
        ) -> Result<(), JsError> {
            let endpoint_id = endpoint_id
                .parse()
                .context("parse endpoint id")
                .map_err(to_js_err)?;
            let missing_ranges = if missing_ranges.is_null() || missing_ranges.is_undefined() {
                None
            } else {
                Some(
                    serde_wasm_bindgen::from_value::<Vec<FileChunkRange>>(missing_ranges)
                        .map_err(to_js_err)?,
                )
            };
            let precomputed_hash = match hash_hex {
                Some(hex_str) if !hex_str.is_empty() => {
                    let decoded = hex::decode(hex_str)
                        .context("decode precomputed file hash")
                        .map_err(to_js_err)?;
                    let arr: [u8; 32] = decoded
                        .try_into()
                        .map_err(|_| JsError::new("invalid precomputed file hash length"))?;
                    Some(arr)
                }
                _ => None,
            };
            self.inner
                .send_file_inner(
                    endpoint_id,
                    name,
                    mime_type,
                    bytes,
                    missing_ranges,
                    precomputed_hash,
                )
                .await
                .map_err(to_js_err)?;
            Ok(())
        }

        pub fn take_received_file(&self, transfer_id: u64) -> Result<js_sys::Uint8Array, JsError> {
            let file = self
                .inner
                .take_received_file_inner(transfer_id)
                .ok_or_else(|| JsError::new("received file not found"))?;
            Ok(js_sys::Uint8Array::from(file.bytes.as_slice()))
        }

        pub fn take_received_chunk(
            &self,
            transfer_id: u64,
            chunk_index: u64,
        ) -> Result<js_sys::Uint8Array, JsError> {
            let chunk = self
                .inner
                .shared
                .received_chunks
                .lock()
                .expect("received chunk mutex should not be poisoned")
                .remove(&(transfer_id, chunk_index))
                .ok_or_else(|| JsError::new("received chunk not found"))?;
            Ok(js_sys::Uint8Array::from(chunk.as_slice()))
        }

        pub async fn shutdown(self) -> Result<(), JsError> {
            self.inner.router.shutdown().await.map_err(to_js_err)?;
            Ok(())
        }
    }

    #[wasm_bindgen]
    pub fn generate_short_code() -> String {
        ShortCode::generate().to_string()
    }

    #[wasm_bindgen]
    pub fn normalize_short_code(value: String) -> Result<String, JsError> {
        let code = value.parse::<ShortCode>().map_err(to_js_err)?;
        Ok(code.normalized())
    }

    #[wasm_bindgen]
    pub fn hash_bytes_hex(bytes: js_sys::Uint8Array) -> String {
        hex::encode(hash_js_bytes(&bytes))
    }

    fn to_js_err(err: impl Into<anyhow::Error>) -> JsError {
        let err: anyhow::Error = err.into();
        JsError::new(&err.to_string())
    }

    fn map_accept_error(err: impl std::fmt::Display) -> AcceptError {
        std::io::Error::other(err.to_string()).into()
    }

    fn into_js_readable_stream<T>(stream: impl Stream<Item = T> + 'static) -> JsReadableStream
    where
        T: Serialize,
    {
        let stream = stream.map(|event| Ok(serde_wasm_bindgen::to_value(&event).unwrap()));
        ReadableStream::from_stream(stream).into_raw()
    }

    async fn read_exact_or_eof(
        recv: &mut iroh::endpoint::RecvStream,
        buf: &mut [u8],
    ) -> Result<bool> {
        let mut offset = 0;
        while offset < buf.len() {
            match recv
                .read(&mut buf[offset..])
                .await
                .context("read browser file stream bytes")?
            {
                Some(read) => offset += read,
                None if offset == 0 => return Ok(false),
                None => anyhow::bail!("browser file stream ended mid-frame"),
            }
        }
        Ok(true)
    }

    async fn read_exact_or_error(
        recv: &mut iroh::endpoint::RecvStream,
        buf: &mut [u8],
    ) -> Result<()> {
        if !read_exact_or_eof(recv, buf).await? {
            anyhow::bail!("browser file stream ended before expected payload completed");
        }
        Ok(())
    }

    fn chunk_count(descriptor: &FileDescriptor) -> u64 {
        if descriptor.size_bytes == 0 {
            0
        } else {
            descriptor
                .size_bytes
                .div_ceil(u64::from(descriptor.chunk_size_bytes))
        }
    }

    fn hash_js_bytes(bytes: &js_sys::Uint8Array) -> [u8; 32] {
        let total = bytes.byte_length();
        let mut hasher = blake3::Hasher::new();
        if total == 0 {
            return *hasher.finalize().as_bytes();
        }
        let step = FILE_CHUNK_SIZE_BYTES;
        let mut buf = vec![0u8; (step as usize).min(total as usize)];
        let mut offset = 0u32;
        while offset < total {
            let end = offset.saturating_add(step).min(total);
            let len = (end - offset) as usize;
            bytes.subarray(offset, end).copy_to(&mut buf[..len]);
            hasher.update(&buf[..len]);
            offset = end;
        }
        *hasher.finalize().as_bytes()
    }

    fn copy_js_chunk(
        bytes: &js_sys::Uint8Array,
        descriptor: &FileDescriptor,
        chunk_index: u64,
        buf: &mut [u8],
    ) -> Result<(usize, [u8; 32])> {
        let chunk_size = u64::from(descriptor.chunk_size_bytes);
        let start =
            u32::try_from(chunk_index * chunk_size).context("browser chunk start overflow")?;
        let end = u32::try_from(((chunk_index + 1) * chunk_size).min(descriptor.size_bytes))
            .context("browser chunk end overflow")?;
        let total = bytes.byte_length();
        if start > end || end > total {
            anyhow::bail!("browser chunk range out of bounds");
        }
        let len = (end - start) as usize;
        if len > buf.len() {
            anyhow::bail!("browser chunk exceeds buffer capacity");
        }
        bytes.subarray(start, end).copy_to(&mut buf[..len]);
        let hash = *blake3::hash(&buf[..len]).as_bytes();
        Ok((len, hash))
    }
}

#[cfg(target_arch = "wasm32")]
pub use browser::*;
