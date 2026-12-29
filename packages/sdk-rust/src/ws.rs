//! WebSocket client for real-time events.

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio::time::{Duration, MissedTickBehavior};
use tokio_tungstenite::tungstenite::Message;
use tracing::warn;
use url::Url;

use crate::error::{RelayError, Result};
use crate::origin_actor::{
    sanitize_agent_relay_distinct_id, sanitize_origin_actor, AGENT_RELAY_DISTINCT_ID_QUERY,
};
use crate::tls;
use crate::types::WsEvent;
use crate::{ws_base_from_http, DEFAULT_BASE_URL};

const SDK_VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_ORIGIN_CLIENT: &str = "@relaycast/sdk-rust";
const PING_INTERVAL_SECS: u64 = 30;
const DEFAULT_MAX_RECONNECT_ATTEMPTS: u32 = 10;
const DEFAULT_MAX_RECONNECT_DELAY_MS: u64 = 30_000;

/// Options for creating a WebSocket client.
#[derive(Debug, Clone)]
pub struct WsClientOptions {
    /// The agent token for authentication.
    pub token: String,
    /// The base URL for the API (defaults to https://cast.agentrelay.com).
    pub base_url: Option<String>,
    /// Enable debug logging for dropped/malformed messages.
    pub debug: bool,
    /// SDK origin client metadata.
    pub origin_client: Option<String>,
    /// SDK origin version metadata.
    pub origin_version: Option<String>,
    /// User-Agent-style origin_actor identifier, forwarded as the `origin_actor` query
    /// param (browsers can't set custom WS headers). Invalid values are dropped.
    pub origin_actor: Option<String>,
    /// Agent Relay distinct telemetry id, forwarded as the
    /// `agent_relay_distinct_id` query param. Invalid values are dropped.
    pub agent_relay_distinct_id: Option<String>,
    /// Maximum reconnect attempts before giving up (default: 10).
    pub max_reconnect_attempts: Option<u32>,
    /// Maximum reconnect delay in milliseconds (default: 30000).
    pub max_reconnect_delay_ms: Option<u64>,
    /// WebSocket path. Defaults to `/v1/ws` for workspace observer streams.
    pub path: Option<String>,
    /// Optional node registration sent after connecting to `/v1/node/ws`.
    pub node_registration: Option<NodeRegistration>,
}

#[derive(Debug, Clone)]
pub struct NodeRegistration {
    pub node_id: String,
    pub name: String,
    pub agent_name: String,
}

impl WsClientOptions {
    /// Create new WebSocket client options with the given token.
    pub fn new(token: impl Into<String>) -> Self {
        Self {
            token: token.into(),
            base_url: None,
            debug: false,
            origin_client: None,
            origin_version: None,
            origin_actor: None,
            agent_relay_distinct_id: None,
            max_reconnect_attempts: None,
            max_reconnect_delay_ms: None,
            path: None,
            node_registration: None,
        }
    }

    /// Set a custom base URL.
    pub fn with_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.base_url = Some(base_url.into());
        self
    }

    /// Enable debug logging.
    pub fn with_debug(mut self, debug: bool) -> Self {
        self.debug = debug;
        self
    }

    /// Set origin metadata query params for WebSocket handshake.
    pub fn with_origin(
        mut self,
        origin_client: impl Into<String>,
        origin_version: impl Into<String>,
    ) -> Self {
        self.origin_client = Some(origin_client.into());
        self.origin_version = Some(origin_version.into());
        self
    }

    /// Set the origin_actor identifier forwarded as the `origin_actor` query param.
    pub fn with_origin_actor(mut self, origin_actor: impl Into<String>) -> Self {
        self.origin_actor = Some(origin_actor.into());
        self
    }

    /// Set Agent Relay's distinct telemetry id for WebSocket handshakes.
    pub fn with_agent_relay_distinct_id(mut self, id: impl Into<String>) -> Self {
        self.agent_relay_distinct_id = Some(id.into());
        self
    }

    /// Set max reconnect attempts.
    pub fn with_max_reconnect_attempts(mut self, attempts: u32) -> Self {
        self.max_reconnect_attempts = Some(attempts);
        self
    }

    /// Set max reconnect delay in milliseconds.
    pub fn with_max_reconnect_delay_ms(mut self, delay_ms: u64) -> Self {
        self.max_reconnect_delay_ms = Some(delay_ms);
        self
    }

    /// Connect to the node-control WebSocket and register this node on open.
    pub fn with_node_registration(mut self, registration: NodeRegistration) -> Self {
        self.path = Some("/v1/node/ws".to_string());
        self.node_registration = Some(registration);
        self
    }
}

/// A handle for subscribing to WebSocket events.
pub type EventReceiver = broadcast::Receiver<WsEvent>;
/// A handle for subscribing to raw WebSocket JSON events.
pub type RawEventReceiver = broadcast::Receiver<serde_json::Value>;
/// A handle for subscribing to WebSocket lifecycle events.
pub type LifecycleReceiver = broadcast::Receiver<WsLifecycleEvent>;

/// Lifecycle events emitted by the WebSocket client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsLifecycleEvent {
    Open,
    Close,
    Error(String),
    Reconnecting { attempt: u32 },
}

/// WebSocket client for receiving real-time events.
pub struct WsClient {
    token: Arc<Mutex<String>>,
    base_url: String,
    debug: bool,
    origin_client: String,
    origin_version: String,
    origin_actor: Option<String>,
    agent_relay_distinct_id: Option<String>,
    max_reconnect_attempts: u32,
    max_reconnect_delay_ms: u64,
    path: String,
    node_registration: Option<NodeRegistration>,
    event_tx: broadcast::Sender<WsEvent>,
    raw_event_tx: broadcast::Sender<serde_json::Value>,
    lifecycle_tx: broadcast::Sender<WsLifecycleEvent>,
    command_tx: Option<mpsc::Sender<WsCommand>>,
    is_connected: Arc<Mutex<bool>>,
}

enum WsCommand {
    Subscribe(Vec<String>),
    Unsubscribe(Vec<String>),
    Disconnect,
}

impl WsClient {
    /// Create a new WebSocket client with the given options.
    pub fn new(options: WsClientOptions) -> Self {
        // Single source of truth for HTTP(S)->WS(S) normalization (trims
        // whitespace + trailing slashes); see `ws_base_from_http` in lib.rs.
        let base_url = ws_base_from_http(options.base_url.as_deref().unwrap_or(DEFAULT_BASE_URL));

        let (event_tx, _) = broadcast::channel(1024);
        let (raw_event_tx, _) = broadcast::channel(1024);
        let (lifecycle_tx, _) = broadcast::channel(128);

        Self {
            token: Arc::new(Mutex::new(options.token)),
            base_url,
            debug: options.debug,
            origin_client: options
                .origin_client
                .unwrap_or_else(|| DEFAULT_ORIGIN_CLIENT.to_string()),
            origin_version: options
                .origin_version
                .unwrap_or_else(|| SDK_VERSION.to_string()),
            origin_actor: sanitize_origin_actor(options.origin_actor),
            agent_relay_distinct_id: sanitize_agent_relay_distinct_id(
                options.agent_relay_distinct_id,
            ),
            max_reconnect_attempts: options
                .max_reconnect_attempts
                .unwrap_or(DEFAULT_MAX_RECONNECT_ATTEMPTS),
            max_reconnect_delay_ms: options
                .max_reconnect_delay_ms
                .unwrap_or(DEFAULT_MAX_RECONNECT_DELAY_MS),
            path: options.path.unwrap_or_else(|| "/v1/ws".to_string()),
            node_registration: options.node_registration,
            event_tx,
            raw_event_tx,
            lifecycle_tx,
            command_tx: None,
            is_connected: Arc::new(Mutex::new(false)),
        }
    }

    /// Check if the WebSocket is connected.
    pub async fn is_connected(&self) -> bool {
        *self.is_connected.lock().await
    }

    /// Subscribe to receive events.
    pub fn subscribe_events(&self) -> EventReceiver {
        self.event_tx.subscribe()
    }

    /// Subscribe to receive raw WebSocket JSON events.
    pub fn subscribe_raw_events(&self) -> RawEventReceiver {
        self.raw_event_tx.subscribe()
    }

    /// Subscribe to lifecycle events.
    pub fn subscribe_lifecycle(&self) -> LifecycleReceiver {
        self.lifecycle_tx.subscribe()
    }

    /// Update the token used for subsequent reconnect attempts.
    pub async fn set_token(&self, token: impl Into<String>) {
        *self.token.lock().await = token.into();
    }

    /// A node is ready only after the engine confirms individual delivery acknowledgements.
    pub async fn connect(&mut self) -> Result<()> {
        if self.command_tx.as_ref().is_some_and(|tx| !tx.is_closed()) {
            // One task owns automatic recovery. Its command queue stays open
            // during backoff, even though no socket is ready to receive.
            return if self.is_connected().await {
                Ok(())
            } else {
                Err(RelayError::NotConnected)
            };
        }

        let mut url = Url::parse(&format!("{}{}", self.base_url, self.path))?;
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("origin_client", &self.origin_client);
            query.append_pair("origin_version", &self.origin_version);
            if let Some(actor) = &self.origin_actor {
                query.append_pair("origin_actor", actor);
            }
            if let Some(id) = &self.agent_relay_distinct_id {
                query.append_pair(AGENT_RELAY_DISTINCT_ID_QUERY, id);
            }
        }

        let token = self.token.clone();
        let registration = self.node_registration.clone();
        let mut retries = 0;
        let initial = loop {
            match open_socket(&url, &token, registration.as_ref()).await {
                Ok(socket) => break socket,
                Err(err)
                    if registration.is_some()
                        && retries < self.max_reconnect_attempts
                        && retry_registration(&err) =>
                {
                    retries += 1;
                    let _ = self
                        .lifecycle_tx
                        .send(WsLifecycleEvent::Reconnecting { attempt: retries });
                    let delay = reconnect_delay_ms(retries, self.max_reconnect_delay_ms);
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
                Err(err) => return Err(err),
            }
        };
        let (command_tx, mut commands) = mpsc::channel(32);
        self.command_tx = Some(command_tx);
        let events = self.event_tx.clone();
        let raw_events = self.raw_event_tx.clone();
        let lifecycle = self.lifecycle_tx.clone();
        // An older task finishing disconnect must not clear the new socket's state.
        self.is_connected = Arc::new(Mutex::new(true));
        let connected = self.is_connected.clone();
        let debug = self.debug;
        let max_attempts = self.max_reconnect_attempts;
        let max_delay = self.max_reconnect_delay_ms;

        tokio::spawn(async move {
            let mut channels = HashSet::new();
            let mut next = Some(initial);
            let mut attempt = 0;
            let node = registration.is_some();

            'connections: loop {
                let (stream, pending) = if let Some(initial) = next.take() {
                    initial
                } else {
                    if attempt >= max_attempts {
                        break;
                    }
                    attempt += 1;
                    let _ = lifecycle.send(WsLifecycleEvent::Reconnecting { attempt });
                    let reconnect = async {
                        tokio::time::sleep(Duration::from_millis(reconnect_delay_ms(
                            attempt, max_delay,
                        )))
                        .await;
                        open_socket(&url, &token, registration.as_ref()).await
                    };
                    tokio::pin!(reconnect);
                    loop {
                        tokio::select! {
                            result = &mut reconnect => match result {
                                Ok(socket) => break socket,
                                Err(err) => {
                                    let _ = lifecycle.send(WsLifecycleEvent::Error(err.to_string()));
                                    if (node && err.is_socket_unauthorized())
                                        || matches!(err, RelayError::RegistrationRejected { retryable: false, .. }) {
                                        break 'connections;
                                    }
                                    continue 'connections;
                                }
                            },
                            cmd = commands.recv() => {
                                if update_subscriptions(&mut channels, cmd).is_none() {
                                    break 'connections;
                                }
                            }
                        }
                    }
                };

                let (mut write, read) = stream.split();
                let mut read = futures_util::stream::iter(pending.into_iter().map(Ok)).chain(read);
                if !node && !channels.is_empty() {
                    let msg = json!({"type": "subscribe", "channels": channels});
                    if let Err(err) = write.send(Message::text(msg.to_string())).await {
                        let _ = lifecycle.send(WsLifecycleEvent::Error(err.to_string()));
                        continue;
                    }
                }
                attempt = 0;
                *connected.lock().await = true;
                let _ = lifecycle.send(WsLifecycleEvent::Open);
                let mut ping = tokio::time::interval(Duration::from_secs(PING_INTERVAL_SECS));
                ping.set_missed_tick_behavior(MissedTickBehavior::Skip);

                loop {
                    let outgoing = tokio::select! {
                        msg = read.next() => match msg {
                            Some(Ok(Message::Text(text))) => dispatch(&text, node, &events, &raw_events, debug),
                            Some(Ok(Message::Close(_))) | None => break,
                            Some(Err(err)) => {
                                let _ = lifecycle.send(WsLifecycleEvent::Error(err.to_string()));
                                break;
                            }
                            _ => continue,
                        },
                        cmd = commands.recv() => match update_subscriptions(&mut channels, cmd) {
                            Some(frame) if !node => Some(frame),
                            Some(_) => continue,
                            None => {
                                let _ = write.send(Message::Close(None)).await;
                                let _ = lifecycle.send(WsLifecycleEvent::Close);
                                break 'connections;
                            }
                        },
                        _ = ping.tick() => Some(registration.as_ref().map(node_heartbeat)
                            .unwrap_or_else(|| json!({"type": "ping"}))),
                    };
                    if let Some(frame) = outgoing {
                        if let Err(err) = write.send(Message::text(frame.to_string())).await {
                            let _ = lifecycle.send(WsLifecycleEvent::Error(err.to_string()));
                            break;
                        }
                    }
                }
                *connected.lock().await = false;
                let _ = lifecycle.send(WsLifecycleEvent::Close);
            }
            *connected.lock().await = false;
        });
        Ok(())
    }

    /// Disconnect from the WebSocket server.
    pub async fn disconnect(&mut self) {
        if let Some(tx) = self.command_tx.take() {
            let _ = tx.send(WsCommand::Disconnect).await;
        }
        *self.is_connected.lock().await = false;
    }

    /// Subscribe to channels.
    pub async fn subscribe(&self, channels: Vec<String>) -> Result<()> {
        if let Some(ref tx) = self.command_tx {
            tx.send(WsCommand::Subscribe(channels))
                .await
                .map_err(|_| RelayError::NotConnected)?;
            Ok(())
        } else {
            Err(RelayError::NotConnected)
        }
    }

    /// Unsubscribe from channels.
    pub async fn unsubscribe(&self, channels: Vec<String>) -> Result<()> {
        if let Some(ref tx) = self.command_tx {
            tx.send(WsCommand::Unsubscribe(channels))
                .await
                .map_err(|_| RelayError::NotConnected)?;
            Ok(())
        } else {
            Err(RelayError::NotConnected)
        }
    }
}

fn reconnect_delay_ms(attempt: u32, max_delay_ms: u64) -> u64 {
    let exp = attempt.saturating_sub(1);
    let base = 1_000u64.saturating_mul(2u64.saturating_pow(exp));
    let capped = base.min(max_delay_ms.max(1_000));
    crate::client::jitter_delay_ms(capped)
}

fn node_heartbeat(registration: &NodeRegistration) -> serde_json::Value {
    serde_json::json!({
        "v": 1,
        "type": "node.heartbeat",
        "load": null,
        "active_agents": 1,
        "handlers_live": false,
        "node_id": registration.node_id,
        "name": registration.name,
        "capabilities": [],
        "max_agents": 1,
        "version": SDK_VERSION,
    })
}

fn update_subscriptions(channels: &mut HashSet<String>, cmd: Option<WsCommand>) -> Option<Value> {
    match cmd? {
        WsCommand::Subscribe(names) => {
            channels.extend(names.iter().cloned());
            Some(json!({"type": "subscribe", "channels": names}))
        }
        WsCommand::Unsubscribe(names) => {
            for name in &names {
                channels.remove(name);
            }
            Some(json!({"type": "unsubscribe", "channels": names}))
        }
        WsCommand::Disconnect => None,
    }
}

const DELIVERY_ACK_BY_ID: &str = "delivery.ack.delivery_id";

// An interrupted registration can be retried on a fresh socket. HTTP
// rejections (including 401) must reach the owner of the credentials.
fn retry_registration(error: &RelayError) -> bool {
    use std::io::ErrorKind;
    use tokio_tungstenite::tungstenite::{error::ProtocolError, Error};

    match error {
        RelayError::NotConnected => true,
        RelayError::WebSocket(source) => match source.as_ref() {
            Error::ConnectionClosed
            | Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => true,
            Error::Io(err) => matches!(
                err.kind(),
                ErrorKind::ConnectionReset
                    | ErrorKind::ConnectionAborted
                    | ErrorKind::BrokenPipe
                    | ErrorKind::UnexpectedEof
                    | ErrorKind::TimedOut
            ),
            _ => false,
        },
        _ => error.is_retryable(),
    }
}

async fn open_socket(
    base: &Url,
    token: &Mutex<String>,
    registration: Option<&NodeRegistration>,
) -> Result<(tls::WsStream, Vec<Message>)> {
    let mut url = base.clone();
    let token = token.lock().await.clone();
    url.query_pairs_mut().append_pair("token", &token);
    let (mut socket, _) = tls::connect(&url).await.map_err(RelayError::WebSocket)?;
    let Some(node) = registration else {
        return Ok((socket, Vec::new()));
    };

    let id = format!("register-{}", node.node_id);
    let register = json!({
        "v": 1, "type": "node.register", "id": id, "node_id": node.node_id,
        "name": node.name, "capabilities": [], "max_agents": 1,
        "tags": ["implicit", "direct", "sdk"], "version": SDK_VERSION, "resume_cursor": null,
    });
    socket.send(Message::text(register.to_string())).await?;

    // Keep early deliveries on this socket only. As in the TS client, an
    // overflow closes it without acknowledging anything, allowing replay.
    let mut pending = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let message = tokio::time::timeout_at(deadline, socket.next())
            .await
            .map_err(|_| RelayError::NotConnected)?
            .ok_or(RelayError::NotConnected)??;
        let Message::Text(text) = &message else {
            if message.is_close() {
                return Err(RelayError::NotConnected);
            }
            continue;
        };
        let Ok(frame) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        if frame["id"] == id {
            if frame["type"] != "reply" || frame["ok"] != true {
                let code = frame["code"].as_str().unwrap_or("registration_rejected");
                return Err(RelayError::RegistrationRejected {
                    code: code.to_owned(),
                    message: frame["message"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("The engine refused registration")
                        .to_owned(),
                    retryable: code == "node_control_failed" || frame["retryable"] == true,
                });
            }
            if !frame["data"]["capabilities"]
                .as_array()
                .is_some_and(|caps| caps.iter().any(|cap| cap == DELIVERY_ACK_BY_ID))
            {
                return Err(RelayError::RegistrationRejected {
                    code: "unsupported_engine_capability".into(),
                    message: format!(
                        "Requires {DELIVERY_ACK_BY_ID}. Upgrade the engine to 12.10.0 or later."
                    ),
                    retryable: false,
                });
            }
            return Ok((socket, pending));
        }
        if pending.len() >= 64 {
            return Err(RelayError::NotConnected);
        }
        pending.push(message);
    }
}

/// An automatic receipt is a handoff to a receiver, not proof of processing.
fn dispatch(
    text: &str,
    node: bool,
    events: &broadcast::Sender<WsEvent>,
    raw: &broadcast::Sender<Value>,
    debug: bool,
) -> Option<Value> {
    let Ok(frame) = serde_json::from_str::<Value>(text) else {
        if debug {
            warn!(
                "[relaycast] Dropped non-JSON WebSocket message: {}",
                truncate_str(text, 200)
            );
        }
        return None;
    };
    let delivery = node && frame["type"] == "deliver";
    let ack = if delivery && frame["seq"].as_u64()? > 0 {
        let agent = frame["agent"].as_str()?;
        let id = frame["delivery_id"].as_str()?;
        if agent.is_empty() || id.is_empty() {
            return None;
        }
        Some(json!({"v": 1, "type": "delivery.ack", "agent": agent, "delivery_id": id}))
    } else {
        None
    };
    let event = match normalize_node_message(&frame) {
        Some(event) => event,
        None if delivery => return None,
        None => frame,
    };
    let raw_sent = raw.receiver_count() > 0 && raw.send(event.clone()).is_ok();
    let typed_sent = match serde_json::from_value(event) {
        // Unknown carries no payload, so only a raw receiver can take it.
        Ok(WsEvent::Unknown) => {
            let _ = events.send(WsEvent::Unknown);
            false
        }
        Ok(event) => events.send(event).is_ok(),
        Err(err) => {
            if debug {
                warn!(
                    "[relaycast] Dropped typed WebSocket event: {}: {}",
                    err,
                    truncate_str(text, 200)
                );
            }
            false
        }
    };
    ack.filter(|_| raw_sent || typed_sent)
}

fn normalize_node_deliver(value: &Value) -> Option<Value> {
    if value.get("type")?.as_str()? != "deliver" {
        return None;
    }
    let payload = value.get("payload")?;
    let event_type = payload.get("type")?.as_str()?;
    let data_obj = payload.get("data")?.as_object()?;

    if event_type == "message.created" {
        return Some(serde_json::json!({
            "type": event_type,
            "channel": data_obj.get("channel_name").and_then(|v| v.as_str()).unwrap_or(""),
            "message": {
                "id": data_obj.get("id").cloned().unwrap_or(serde_json::Value::Null),
                "agent_id": data_obj.get("agent_id").cloned().unwrap_or(serde_json::Value::Null),
                "agent_name": data_obj
                    .get("agent_name")
                    .or_else(|| data_obj.get("from_name"))
                    .cloned()
                    .unwrap_or(serde_json::Value::String("unknown".to_string())),
                "text": data_obj.get("text").cloned().unwrap_or(serde_json::Value::String(String::new())),
                "attachments": data_obj.get("attachments").cloned().unwrap_or_else(|| serde_json::json!([])),
                "injection_mode": data_obj.get("injection_mode").cloned().unwrap_or(serde_json::Value::Null),
            }
        }));
    }

    if event_type == "thread.reply" {
        return Some(serde_json::json!({
            "type": event_type,
            "channel": data_obj.get("channel_name").and_then(|v| v.as_str()).unwrap_or(""),
            "parent_id": data_obj.get("thread_id").cloned().unwrap_or(serde_json::Value::Null),
            "message": {
                "id": data_obj.get("id").cloned().unwrap_or(serde_json::Value::Null),
                "agent_id": data_obj.get("agent_id").cloned().unwrap_or(serde_json::Value::Null),
                "agent_name": data_obj
                    .get("agent_name")
                    .or_else(|| data_obj.get("from_name"))
                    .cloned()
                    .unwrap_or(serde_json::Value::String("unknown".to_string())),
                "text": data_obj.get("text").cloned().unwrap_or(serde_json::Value::String(String::new())),
            }
        }));
    }

    if event_type == "message.updated" {
        let mut event = data_obj.clone();
        event.insert(
            "type".to_string(),
            serde_json::Value::String(event_type.to_string()),
        );
        if !event.contains_key("channel") || event["channel"].is_null() {
            let channel = data_obj
                .get("channel_name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            event.insert(
                "channel".to_string(),
                serde_json::Value::String(channel.to_string()),
            );
        }

        let mut message = data_obj
            .get("message")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if !message.contains_key("id") || message["id"].is_null() {
            let id = data_obj
                .get("id")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            message.insert("id".to_string(), id);
        }
        if !message.contains_key("agent_id") {
            if let Some(agent_id) = data_obj.get("agent_id") {
                message.insert("agent_id".to_string(), agent_id.clone());
            }
        }
        if !message.contains_key("agent_name") || message["agent_name"].is_null() {
            let agent_name = data_obj
                .get("agent_name")
                .or_else(|| data_obj.get("from_name"))
                .cloned()
                .unwrap_or_else(|| serde_json::Value::String("unknown".to_string()));
            message.insert("agent_name".to_string(), agent_name);
        }
        if !message.contains_key("text") || message["text"].is_null() {
            let text = data_obj
                .get("text")
                .cloned()
                .unwrap_or_else(|| serde_json::Value::String(String::new()));
            message.insert("text".to_string(), text);
        }
        for extra_key in [
            "blocks",
            "metadata",
            "reply_to_message_id",
            "has_owner_approval",
            "agent_address",
            "agent_device",
            "created_at",
        ] {
            if !message.contains_key(extra_key) {
                if let Some(value) = data_obj.get(extra_key) {
                    message.insert(extra_key.to_string(), value.clone());
                }
            }
        }

        event.insert("message".to_string(), serde_json::Value::Object(message));
        return Some(serde_json::Value::Object(event));
    }

    if event_type == "dm.received" || event_type == "group_dm.received" {
        let mut event = data_obj.clone();
        event.insert(
            "type".to_string(),
            serde_json::Value::String(event_type.to_string()),
        );
        if !event.contains_key("conversation_id") || event["conversation_id"].is_null() {
            event.insert(
                "conversation_id".to_string(),
                serde_json::Value::String(String::new()),
            );
        }

        let mut message = data_obj
            .get("message")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if !message.contains_key("id") || message["id"].is_null() {
            let id = data_obj
                .get("id")
                .cloned()
                .unwrap_or_else(|| serde_json::Value::String(String::new()));
            message.insert("id".to_string(), id);
        }
        if !message.contains_key("agent_id") || message["agent_id"].is_null() {
            let agent_id = data_obj
                .get("from_agent_id")
                .or_else(|| data_obj.get("agent_id"))
                .cloned()
                .unwrap_or_else(|| serde_json::Value::String(String::new()));
            message.insert("agent_id".to_string(), agent_id);
        }
        if !message.contains_key("agent_name") || message["agent_name"].is_null() {
            let agent_name = data_obj
                .get("agent_name")
                .or_else(|| data_obj.get("from_name"))
                .cloned()
                .unwrap_or_else(|| serde_json::Value::String("unknown".to_string()));
            message.insert("agent_name".to_string(), agent_name);
        }
        if !message.contains_key("text") || message["text"].is_null() {
            let text = data_obj
                .get("text")
                .cloned()
                .unwrap_or_else(|| serde_json::Value::String(String::new()));
            message.insert("text".to_string(), text);
        }
        for extra_key in [
            "attachments",
            "injection_mode",
            "blocks",
            "metadata",
            "reply_to_message_id",
            "has_owner_approval",
            "agent_address",
            "agent_device",
            "created_at",
            "to",
        ] {
            if !message.contains_key(extra_key) {
                if let Some(value) = data_obj.get(extra_key) {
                    message.insert(extra_key.to_string(), value.clone());
                }
            }
        }
        if !message.contains_key("attachments") {
            message.insert("attachments".to_string(), serde_json::json!([]));
        }

        event.insert("message".to_string(), serde_json::Value::Object(message));
        return Some(serde_json::Value::Object(event));
    }

    let mut event = data_obj.clone();
    event.insert(
        "type".to_string(),
        serde_json::Value::String(event_type.to_string()),
    );
    Some(serde_json::Value::Object(event))
}

fn normalize_node_message(value: &Value) -> Option<Value> {
    normalize_node_deliver(value)
        .or_else(|| normalize_node_context_update(value))
        .or_else(|| normalize_node_action_invoke(value))
}

fn normalize_node_action_invoke(value: &Value) -> Option<Value> {
    if value.get("type")?.as_str()? != "action.invoke" {
        return None;
    }
    Some(serde_json::json!({
        "type": "action.invoked",
        "invocation_id": value.get("invocation_id").cloned().unwrap_or(serde_json::Value::String(String::new())),
        "action_name": value.get("action").cloned().unwrap_or(serde_json::Value::String(String::new())),
        "caller_name": "node",
        "handler_agent_id": value.get("agent_id").cloned().unwrap_or(serde_json::Value::String(String::new())),
        "handler_agent_name": value.get("agent_name").cloned().unwrap_or(serde_json::Value::Null),
        "input": value.get("input").cloned().unwrap_or(serde_json::json!({})),
    }))
}

fn normalize_node_context_update(value: &Value) -> Option<Value> {
    if value.get("type")?.as_str()? != "context.update" {
        return None;
    }
    let event_type = value.get("event")?.as_str()?;
    let data = value.get("data")?.as_object()?;
    let mut event = data.clone();
    event.insert(
        "type".to_string(),
        serde_json::Value::String(event_type.to_string()),
    );
    Some(serde_json::Value::Object(event))
}

fn truncate_str(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        broadcast, dispatch, node_heartbeat, normalize_node_message, truncate_str,
        NodeRegistration, Value,
    };
    use crate::types::WsEvent;
    use serde_json::json;

    #[test]
    fn truncate_str_respects_utf8_boundaries() {
        let text = "😀".repeat(201);
        let truncated = truncate_str(&text, 200);

        assert_eq!(truncated.chars().count(), 200);
        assert!(truncated.is_char_boundary(truncated.len()));
    }

    #[test]
    fn truncate_str_returns_short_strings_unchanged() {
        assert_eq!(truncate_str("hello", 200), "hello");
    }

    #[test]
    fn direct_node_heartbeat_keeps_load_unreported() {
        let heartbeat = node_heartbeat(&NodeRegistration {
            node_id: "node_1".to_string(),
            name: "direct-alice".to_string(),
            agent_name: "alice".to_string(),
        });

        assert_eq!(heartbeat.get("load"), Some(&serde_json::Value::Null));
        assert!(heartbeat.get("load_reported").is_none());
    }

    #[test]
    fn normalizes_node_context_update_frames() {
        let normalized = normalize_node_message(&json!({
            "v": 1,
            "type": "context.update",
            "topic": "agent",
            "event": "delivery.failed",
            "agent_ids": ["agt_sender"],
            "data": {
                "delivery_id": null,
                "message_id": "msg_1",
                "reason": "depth_cap",
                "retryable": false
            }
        }))
        .expect("context.update should normalize");

        assert_eq!(normalized["type"], "delivery.failed");
        assert_eq!(normalized["delivery_id"], serde_json::Value::Null);
        let event: WsEvent = serde_json::from_value(normalized)
            .expect("normalized context update should deserialize as a websocket event");
        assert!(matches!(event, WsEvent::DeliveryFailed(_)));
    }

    #[tokio::test]
    async fn running_reconnect_task_is_not_a_registered_socket() {
        let mut client = super::WsClient::new(super::WsClientOptions::new("local"));
        let (tx, _rx) = super::mpsc::channel(1);
        client.command_tx = Some(tx);
        assert!(matches!(
            client.connect().await,
            Err(super::RelayError::NotConnected)
        ));
        *client.is_connected.lock().await = true;
        client.connect().await.unwrap();
    }

    #[tokio::test]
    async fn initial_registration_retries_an_interrupted_socket() {
        use super::{WsClient, WsClientOptions};
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::{accept_async, tungstenite::Message};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for attempt in 0..3 {
                let mut socket = accept_async(listener.accept().await.unwrap().0)
                    .await
                    .unwrap();
                let request = socket.next().await.unwrap().unwrap();
                let register: Value = serde_json::from_str(request.to_text().unwrap()).unwrap();
                assert_eq!(register["type"], "node.register");
                match attempt {
                    0 => socket.close(None).await.unwrap(),
                    1 => drop(socket), // TCP disconnect without a WebSocket close frame.
                    _ => {
                        let reply = json!({"type":"reply","id":register["id"],"ok":true,
                            "data":{"capabilities":["delivery.ack.delivery_id"]}});
                        socket.send(Message::text(reply.to_string())).await.unwrap();
                    }
                }
            }
        });
        let mut client = WsClient::new(
            WsClientOptions::new("local")
                .with_base_url(base)
                .with_max_reconnect_attempts(2)
                .with_max_reconnect_delay_ms(1_000)
                .with_node_registration(NodeRegistration {
                    node_id: "node".into(),
                    name: "node".into(),
                    agent_name: "bob".into(),
                }),
        );
        tokio::time::timeout(std::time::Duration::from_secs(6), client.connect())
            .await
            .unwrap()
            .unwrap();
        client.disconnect().await;
        server.await.unwrap();
    }

    #[tokio::test]
    async fn rejected_registration_keeps_early_work_pending() {
        let transient =
            json!({"type":"error","ok":false,"code":"node_control_failed","message":"try later"});
        let error = rejected_registration(transient, 2).await;
        assert!(error.to_string().contains("try later"));
        assert!(error.is_retryable());
        assert_eq!(error.code(), Some("node_control_failed"));
        let incompatible = json!({"type":"reply","ok":true,"data":{}});
        let error = rejected_registration(incompatible, 1).await;
        assert!(!error.is_retryable());
        assert_eq!(error.code(), Some("unsupported_engine_capability"));
        assert!(error.to_string().contains("delivery.ack.delivery_id"));
    }

    async fn rejected_registration(
        mut reply: Value,
        connections: usize,
    ) -> crate::error::RelayError {
        use super::{WsClient, WsClientOptions};
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::{accept_async, tungstenite::Message};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for _ in 0..connections {
                let mut socket = accept_async(listener.accept().await.unwrap().0)
                    .await
                    .unwrap();
                let request = socket.next().await.unwrap().unwrap();
                let register: Value = serde_json::from_str(request.to_text().unwrap()).unwrap();
                reply["id"] = register["id"].clone();
                for frame in [
                    json!({"type":"deliver","agent":"bob","delivery_id":"del_2","seq":2,
                       "payload":{"type":"message.created","data":{"id":"m2"}}}),
                    json!({"type":"reply","id":"other","ok":true,"data":{"capabilities":["delivery.ack.delivery_id"]}}),
                    reply.clone(),
                ] {
                    socket.send(Message::text(frame.to_string())).await.unwrap();
                }
                // Drain until the rejected socket closes, including an abrupt drop.
                tokio::time::timeout(std::time::Duration::from_secs(2), async {
                    while let Some(Ok(message)) = socket.next().await {
                        if let Message::Text(text) = message {
                            let frame: Value = serde_json::from_str(&text).unwrap();
                            assert_ne!(frame["type"], "delivery.ack");
                        }
                    }
                })
                .await
                .expect("rejected registration should close the socket");
            }
        });
        let mut client = WsClient::new(
            WsClientOptions::new("local")
                .with_max_reconnect_attempts(1)
                .with_base_url(base)
                .with_node_registration(NodeRegistration {
                    node_id: "node".into(),
                    name: "node".into(),
                    agent_name: "bob".into(),
                }),
        );
        let mut events = client.subscribe_events();
        let err = client.connect().await.unwrap_err();
        assert!(!client.is_connected().await);
        assert!(events.try_recv().is_err());
        tokio::time::timeout(std::time::Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
        err
    }

    #[test]
    fn normalizes_flat_dm_group_dm_and_message_updated_deliver_frames() {
        let dm = normalize_node_message(&json!({
            "type": "deliver",
            "agent": "bob",
            "delivery_id": "del_dm",
            "seq": 1,
            "payload": {
                "type": "dm.received",
                "data": {
                    "conversation_id": "dm_123",
                    "id": "msg_1",
                    "from_agent_id": "agt_alice",
                    "from_name": "alice",
                    "text": "hello dm"
                }
            }
        }))
        .expect("dm.received deliver should normalize");
        let dm_event: WsEvent = serde_json::from_value(dm).expect("dm.received should deserialize");
        match dm_event {
            WsEvent::DmReceived(e) => {
                assert_eq!(e.conversation_id, "dm_123");
                assert_eq!(e.message.id, "msg_1");
                assert_eq!(e.message.agent_id, "agt_alice");
                assert_eq!(e.message.agent_name, "alice");
                assert_eq!(e.message.text, "hello dm");
            }
            other => panic!("expected DmReceived, got {other:?}"),
        }

        let group_dm = normalize_node_message(&json!({
            "type": "deliver",
            "agent": "bob",
            "delivery_id": "del_gdm",
            "seq": 2,
            "payload": {
                "type": "group_dm.received",
                "data": {
                    "conversation_id": "gdm_456",
                    "id": "msg_2",
                    "agent_id": "agt_carol",
                    "from_name": "carol",
                    "text": "hello group"
                }
            }
        }))
        .expect("group_dm.received deliver should normalize");
        let group_event: WsEvent =
            serde_json::from_value(group_dm).expect("group_dm.received should deserialize");
        match group_event {
            WsEvent::GroupDmReceived(e) => {
                assert_eq!(e.conversation_id, "gdm_456");
                assert_eq!(e.message.id, "msg_2");
                assert_eq!(e.message.agent_id, "agt_carol");
                assert_eq!(e.message.agent_name, "carol");
                assert_eq!(e.message.text, "hello group");
            }
            other => panic!("expected GroupDmReceived, got {other:?}"),
        }

        let updated = normalize_node_message(&json!({
            "type": "deliver",
            "agent": "bob",
            "delivery_id": "del_upd",
            "seq": 3,
            "payload": {
                "type": "message.updated",
                "data": {
                    "channel_name": "general",
                    "id": "msg_3",
                    "agent_id": "agt_dave",
                    "from_name": "dave",
                    "text": "edited text"
                }
            }
        }))
        .expect("message.updated deliver should normalize");
        let updated_event: WsEvent =
            serde_json::from_value(updated).expect("message.updated should deserialize");
        match updated_event {
            WsEvent::MessageUpdated(e) => {
                assert_eq!(e.channel, "general");
                assert_eq!(e.message.id, "msg_3");
                assert_eq!(e.message.agent_id.as_deref(), Some("agt_dave"));
                assert_eq!(e.message.agent_name, "dave");
                assert_eq!(e.message.text, "edited text");
            }
            other => panic!("expected MessageUpdated, got {other:?}"),
        }
    }

    #[test]
    fn normalizes_deliver_frames_while_preserving_existing_fields() {
        let dm = normalize_node_message(&json!({
            "type": "deliver",
            "agent": "bob",
            "delivery_id": "del_dm_extra",
            "seq": 4,
            "payload": {
                "type": "dm.received",
                "data": {
                    "conversation_id": "dm_999",
                    "to": "bob",
                    "created_at": "2026-12-29T18:00:00.000Z",
                    "metadata": { "priority": "high" },
                    "reply_to_message_id": "msg_parent",
                    "has_owner_approval": true,
                    "id": "msg_99",
                    "from_agent_id": "agt_alice",
                    "from_name": "alice",
                    "text": "hello with fields"
                }
            }
        }))
        .expect("dm.received with extra fields should normalize");

        assert_eq!(dm["to"], "bob");
        assert_eq!(dm["created_at"], "2026-12-29T18:00:00.000Z");
        assert_eq!(dm["metadata"], json!({ "priority": "high" }));
        assert_eq!(dm["reply_to_message_id"], "msg_parent");
        assert_eq!(dm["has_owner_approval"], true);
        assert_eq!(dm["message"]["created_at"], "2026-12-29T18:00:00.000Z");
        assert_eq!(dm["message"]["metadata"], json!({ "priority": "high" }));
        assert_eq!(dm["message"]["reply_to_message_id"], "msg_parent");
        assert_eq!(dm["message"]["has_owner_approval"], true);
        assert_eq!(dm["message"]["to"], "bob");

        let nested_dm = normalize_node_message(&json!({
            "type": "deliver",
            "agent": "bob",
            "delivery_id": "del_dm_nested",
            "seq": 5,
            "payload": {
                "type": "group_dm.received",
                "data": {
                    "conversation_id": "gdm_999",
                    "to": "team",
                    "created_at": "2026-12-29T18:05:00.000Z",
                    "message": {
                        "id": "msg_nested",
                        "agent_id": "agt_carol",
                        "agent_name": "carol",
                        "text": "nested text",
                        "metadata": { "trace_id": "t-1" },
                        "reply_to_message_id": "msg_root",
                        "has_owner_approval": true
                    }
                }
            }
        }))
        .expect("nested group_dm.received should normalize");

        assert_eq!(nested_dm["to"], "team");
        assert_eq!(nested_dm["created_at"], "2026-12-29T18:05:00.000Z");
        assert_eq!(nested_dm["message"]["metadata"], json!({ "trace_id": "t-1" }));
        assert_eq!(nested_dm["message"]["reply_to_message_id"], "msg_root");
        assert_eq!(nested_dm["message"]["has_owner_approval"], true);
        let parsed: WsEvent = serde_json::from_value(nested_dm).unwrap();
        assert!(matches!(parsed, WsEvent::GroupDmReceived(_)));
    }

    #[test]
    fn reconnect_delay_is_jittered_and_bounded() {
        let samples: Vec<u64> = (0..32)
            .map(|_| super::reconnect_delay_ms(1, 1_000))
            .collect();
        assert!(samples.iter().all(|&d| (500..=1_000).contains(&d)));
        let max_samples: Vec<u64> = (0..16)
            .map(|_| super::reconnect_delay_ms(10, 5_000))
            .collect();
        assert!(max_samples.iter().all(|&d| (2_500..=5_000).contains(&d)));
    }

    #[test]
    fn only_receivers_of_valid_durable_messages_get_an_ack() {
        let (events, mut typed) = broadcast::channel(8);
        let (raw, _) = broadcast::channel(8);
        let mut frame = json!({
            "type": "deliver", "agent": "bob", "delivery_id": "del_2", "seq": 2,
            "payload": {"type": "message.created", "data": {"id": "m2", "text": "two"}}
        });
        let send = |frame: &Value| dispatch(&frame.to_string(), true, &events, &raw, false);
        let ack = json!({"v": 1, "type": "delivery.ack", "agent": "bob", "delivery_id": "del_2"});
        assert_eq!(send(&frame), Some(ack.clone()));
        assert!(matches!(typed.try_recv(), Ok(WsEvent::MessageCreated(_))));
        frame["seq"] = json!(0);
        assert_eq!(send(&frame), None);
        assert!(matches!(typed.try_recv(), Ok(WsEvent::MessageCreated(_))));
        frame["seq"] = json!(2);
        for missing in [json!(""), json!(null)] {
            frame["delivery_id"] = missing;
            assert_eq!(send(&frame), None);
            assert!(typed.try_recv().is_err());
        }
        frame["delivery_id"] = json!("del_2");
        frame["payload"]["type"] = json!("future.event");
        assert_eq!(send(&frame), None);
        assert!(matches!(typed.try_recv(), Ok(WsEvent::Unknown)));
        frame["payload"]["type"] = json!("message.created");
        drop(typed);
        assert_eq!(send(&frame), None);
        let mut receiver = raw.subscribe();
        assert_eq!(send(&frame), Some(ack));
        assert_eq!(receiver.try_recv().unwrap()["message"]["text"], "two");
    }
}
