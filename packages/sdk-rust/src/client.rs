//! HTTP client for the RelayCast API.

use reqwest::{header::HeaderMap, Client, Method, RequestBuilder};
use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::OnceCell;

use crate::error::{RelayError, Result};
use crate::origin_actor::{
    sanitize_agent_relay_distinct_id, sanitize_origin_actor, AGENT_RELAY_DISTINCT_ID_HEADER,
    ORIGIN_ACTOR_HEADER,
};
use crate::types::{ApiErrorInfo, Cursor};

use crate::DEFAULT_BASE_URL;

const SDK_VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_ORIGIN_CLIENT: &str = "@relaycast/sdk-rust";

// Keep payload presence separate from its value: the server's jsonSuccess
// helper returns `data: null`, while an absent data field is malformed.
// Decode T only after checking ok, so error envelopes never need a payload
// matching the successful response type.
#[derive(Deserialize)]
struct HttpResponse {
    ok: bool,
    #[serde(default, deserialize_with = "present_data")]
    data: Option<serde_json::Value>,
    error: Option<ApiErrorInfo>,
    cursor: Option<Cursor>,
}

/// Preserve a present payload, including null; serde's field default handles absent data.
fn present_data<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<serde_json::Value>, D::Error> {
    serde_json::Value::deserialize(deserializer).map(Some)
}

// One entry per attempt. The delay for the final attempt is never used —
// there is nothing left to wait for once retries are exhausted.
const RETRY_BACKOFFS_MS: [u64; 3] = [200, 400, 800];
// Upper bound on an *automatic* server-provided retry delay so a misconfigured
// response cannot stall a caller. The typed terminal error still exposes the
// unmodified authoritative value for durable exact-release reconciliation.
const MAX_RETRY_AFTER_MS: u64 = 5_000;
const MAX_ERROR_BODY_SUMMARY_CHARS: usize = 512;
const MAX_REQUEST_ID_CHARS: usize = 256;
const REQUEST_ID_HEADER_CANDIDATES: [&str; 2] = ["x-request-id", "x-correlation-id"];

/// Parse the authoritative retry delay (in milliseconds) from a response's
/// `Retry-After` header. Only the delay-seconds form is supported.
fn parse_retry_after_ms(headers: &HeaderMap) -> Option<u64> {
    let value = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    let seconds: u64 = value.trim().parse().ok()?;
    Some(seconds.saturating_mul(1000))
}

pub(crate) fn jitter_delay_ms(delay_ms: u64) -> u64 {
    if delay_ms <= 1 {
        return delay_ms;
    }
    use std::hash::{BuildHasher, Hasher};
    let rand = std::collections::hash_map::RandomState::new()
        .build_hasher()
        .finish();
    let half = delay_ms / 2;
    let spread = delay_ms - half;
    half + (rand % (spread + 1))
}

fn retry_delay_ms(headers: &HeaderMap, fallback_ms: u64) -> u64 {
    parse_retry_after_ms(headers)
        .map(|delay| delay.min(MAX_RETRY_AFTER_MS))
        .unwrap_or_else(|| jitter_delay_ms(fallback_ms))
}

fn request_is_retryable(method: &Method, options: &RequestOptions) -> bool {
    matches!(
        *method,
        Method::GET | Method::HEAD | Method::OPTIONS | Method::TRACE | Method::PUT | Method::DELETE
    ) || options.idempotency_key.is_some()
}

fn should_retry_status(
    method: &Method,
    options: &RequestOptions,
    status: u16,
    attempt: usize,
    last_attempt: usize,
) -> bool {
    request_is_retryable(method, options)
        && (status == 429 || (500..=599).contains(&status))
        && attempt < last_attempt
}

fn is_transient_reqwest_error(error: &reqwest::Error) -> bool {
    if error.is_connect() || error.is_timeout() || error.is_body() {
        return true;
    }
    let mut source = std::error::Error::source(error);
    while let Some(err) = source {
        if let Some(reqwest_err) = err.downcast_ref::<reqwest::Error>() {
            if reqwest_err.is_connect() || reqwest_err.is_timeout() || reqwest_err.is_body() {
                return true;
            }
        }
        source = err.source();
    }
    false
}

fn should_retry_transport_error(
    method: &Method,
    options: &RequestOptions,
    error: &reqwest::Error,
    attempt: usize,
    last_attempt: usize,
) -> bool {
    request_is_retryable(method, options)
        && attempt < last_attempt
        && is_transient_reqwest_error(error)
}

/// Workspace write admission decides before the engine handler runs, so a denial
/// leaves no partial write behind. That is what makes these codes safe to retry for
/// a non-idempotent POST, where an ordinary 5xx — which may have applied writes
/// before failing — is not.
const ADMISSION_DENIAL_CODES: [&str; 2] = ["workspace_busy", "workspace_admission_unavailable"];

fn is_admission_denial(code: &str) -> bool {
    ADMISSION_DENIAL_CODES.contains(&code)
}

/// Extract a correlation/request id from a response, if the server sent one.
fn extract_request_id(headers: &HeaderMap) -> Option<String> {
    REQUEST_ID_HEADER_CANDIDATES.iter().find_map(|name| {
        headers
            .get(*name)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| {
                let value = value.trim();
                let value: String = value
                    .chars()
                    .filter(|character| !character.is_control())
                    .take(MAX_REQUEST_ID_CHARS)
                    .collect();
                (!value.is_empty()).then_some(value)
            })
    })
}

/// Return a bounded, single-line, lossy summary suitable for an error message.
///
/// Gateway errors are often HTML or plain text. Keeping a small diagnostic
/// excerpt is materially more useful than a serde parse error, but response
/// bodies must not be allowed to create multi-line logs or unbounded errors.
fn error_body_summary(bytes: &[u8]) -> String {
    let decoded = String::from_utf8_lossy(bytes);
    let mut characters = decoded.chars().map(|character| {
        if character.is_control() || matches!(character, '\u{2028}' | '\u{2029}') {
            ' '
        } else {
            character
        }
    });
    let summary: String = characters
        .by_ref()
        .take(MAX_ERROR_BODY_SUMMARY_CHARS)
        .collect();
    let truncated = characters.next().is_some();
    let summary = summary.trim();

    if summary.is_empty() {
        "<empty>".to_string()
    } else if truncated {
        format!("{summary}…")
    } else {
        summary.to_string()
    }
}

/// Options for creating an HTTP client.
#[derive(Debug, Clone)]
pub struct ClientOptions {
    /// The API key for authentication.
    pub api_key: String,
    /// The base URL for the API (defaults to https://cast.agentrelay.com).
    pub base_url: Option<String>,
    /// SDK origin client metadata.
    pub origin_client: Option<String>,
    /// SDK origin version metadata.
    pub origin_version: Option<String>,
    /// User-Agent-style identifier for the origin_actor driving requests
    /// (e.g. `"claude-code/2.3 (model=opus-4.8)"`, `"codex"`, `"human"`). Sent as
    /// the `X-Relaycast-Origin-Actor` header; invalid values are dropped.
    pub origin_actor: Option<String>,
    /// Agent Relay distinct telemetry id. Sent as the
    /// `X-Agent-Relay-Distinct-Id` header; invalid values are dropped.
    pub agent_relay_distinct_id: Option<String>,
}

impl ClientOptions {
    /// Create new client options with the given API key.
    pub fn new(api_key: impl Into<String>) -> Self {
        Self {
            api_key: api_key.into(),
            base_url: None,
            origin_client: None,
            origin_version: None,
            origin_actor: None,
            agent_relay_distinct_id: None,
        }
    }

    /// Set a custom base URL.
    pub fn with_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.base_url = Some(base_url.into());
        self
    }

    /// Set origin metadata headers.
    pub fn with_origin(
        mut self,
        origin_client: impl Into<String>,
        origin_version: impl Into<String>,
    ) -> Self {
        self.origin_client = Some(origin_client.into());
        self.origin_version = Some(origin_version.into());
        self
    }

    /// Set the origin_actor identifier sent as the `X-Relaycast-Origin-Actor` header.
    pub fn with_origin_actor(mut self, origin_actor: impl Into<String>) -> Self {
        self.origin_actor = Some(origin_actor.into());
        self
    }

    /// Set Agent Relay's distinct telemetry id.
    pub fn with_agent_relay_distinct_id(mut self, id: impl Into<String>) -> Self {
        self.agent_relay_distinct_id = Some(id.into());
        self
    }
}

/// Options for individual requests.
#[derive(Debug, Clone, Default)]
pub struct RequestOptions {
    /// Additional headers to include.
    pub headers: Option<Vec<(String, String)>>,
    /// Idempotency key for the request.
    pub idempotency_key: Option<String>,
}

impl RequestOptions {
    /// Create request options with an idempotency key.
    pub fn with_idempotency_key(key: impl Into<String>) -> Self {
        Self {
            idempotency_key: Some(key.into()),
            ..Default::default()
        }
    }
}

/// The reqwest client requests go through.
#[derive(Debug, Clone)]
enum Transport {
    /// The application's client, with its own TLS.
    Supplied(Client),
    /// The SDK's client on the shared TLS configuration. Its platform roots
    /// are read off the runtime's workers. The first request that finds roots
    /// builds the client, and clones share it. A request that finds none still
    /// runs, so plain `http://` works, but that client is not stored.
    Built(Arc<BuiltTransport>),
}

#[derive(Debug)]
struct BuiltTransport {
    cell: OnceCell<Client>,
    /// When set, the next request takes this script instead of the platform.
    #[cfg(test)]
    script: Option<Arc<RootScript>>,
}

#[cfg(test)]
#[derive(Debug)]
struct RootScript {
    calls: std::sync::atomic::AtomicUsize,
}

impl Transport {
    async fn client(&self) -> Result<Client> {
        match self {
            Self::Supplied(client) => Ok(client.clone()),
            Self::Built(built) => match built.cell.get() {
                Some(ready) => Ok(ready.clone()),
                // Boxed so the client build, which holds a reqwest builder
                // across its awaits, is not carried inside every request
                // future. Inline it added 2.8 KB to each one.
                None => Box::pin(load_sdk_client(built)).await,
            },
        }
    }
}

async fn load_sdk_client(built: &BuiltTransport) -> Result<Client> {
    if let Some(ready) = built.cell.get() {
        return Ok(ready.clone());
    }
    match next_setup(built).await {
        crate::tls::HttpClientSetup::Ready(builder) => {
            let ready = built
                .cell
                .get_or_try_init(|| async { builder.timeout(Duration::from_secs(30)).build() })
                .await?;
            Ok(ready.clone())
        }
        crate::tls::HttpClientSetup::NoRoots(builder) => {
            Ok(builder.timeout(Duration::from_secs(30)).build()?)
        }
    }
}

async fn next_setup(built: &BuiltTransport) -> crate::tls::HttpClientSetup {
    let _ = &built.cell;
    #[cfg(test)]
    if let Some(script) = &built.script {
        let calls = script
            .calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        return crate::tls::HttpClientSetup::for_test(calls > 0);
    }
    crate::tls::http_client_builder().await
}

/// HTTP client for making requests to the RelayCast API.
#[derive(Debug, Clone)]
pub struct HttpClient {
    transport: Transport,
    api_key: String,
    base_url: String,
    origin_client: String,
    origin_version: String,
    origin_actor: Option<String>,
    agent_relay_distinct_id: Option<String>,
}

impl HttpClient {
    /// Create a new HTTP client with the given options.
    pub fn new(options: ClientOptions) -> Result<Self> {
        Ok(Self::with_transport(
            options,
            Transport::Built(Arc::new(BuiltTransport {
                cell: OnceCell::new(),
                #[cfg(test)]
                script: None,
            })),
        ))
    }

    /// First request sees no roots. The one after that sees roots.
    #[cfg(test)]
    fn with_root_script(options: ClientOptions, script: Arc<RootScript>) -> Self {
        Self::with_transport(
            options,
            Transport::Built(Arc::new(BuiltTransport {
                cell: OnceCell::new(),
                script: Some(script),
            })),
        )
    }

    /// Use an existing HTTP transport, retaining its TLS, redirect and timeout
    /// policies. Authentication and response/retry handling remain the SDK's.
    pub fn with_http_client(options: ClientOptions, client: Client) -> Self {
        Self::with_transport(options, Transport::Supplied(client))
    }

    fn with_transport(options: ClientOptions, transport: Transport) -> Self {
        Self {
            transport,
            api_key: options.api_key,
            base_url: options
                .base_url
                .unwrap_or_else(|| DEFAULT_BASE_URL.to_string())
                .trim()
                .trim_end_matches('/')
                .to_string(),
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
        }
    }

    /// Get the API key.
    pub fn api_key(&self) -> &str {
        &self.api_key
    }

    /// Get the base URL.
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Get the origin client metadata value.
    pub fn origin_client(&self) -> &str {
        &self.origin_client
    }

    /// Get the origin version metadata value.
    pub fn origin_version(&self) -> &str {
        &self.origin_version
    }

    /// Get the sanitized origin_actor identifier, if one was supplied.
    pub fn origin_actor(&self) -> Option<&str> {
        self.origin_actor.as_deref()
    }

    /// Get the sanitized Agent Relay distinct id, if one was supplied.
    pub fn agent_relay_distinct_id(&self) -> Option<&str> {
        self.agent_relay_distinct_id.as_deref()
    }

    /// Clone with a different API key, retaining transport policy and origin metadata.
    pub fn with_api_key(&self, api_key: impl Into<String>) -> Result<Self> {
        let mut client = self.clone();
        client.api_key = api_key.into();
        Ok(client)
    }

    /// Make a request to the API.
    async fn request_with_cursor<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<impl Serialize>,
        query: Option<&[(&str, &str)]>,
        options: Option<RequestOptions>,
    ) -> Result<(T, Option<crate::types::Cursor>)> {
        let url = format!("{}{}", self.base_url, path);
        let options = options.unwrap_or_default();
        let last_attempt = RETRY_BACKOFFS_MS.len() - 1;
        let client = self.transport.client().await?;

        for (attempt, backoff) in RETRY_BACKOFFS_MS.iter().enumerate() {
            let mut request = self.build_request(&client, method.clone(), &url, &options);

            if let Some(ref q) = query {
                request = request.query(q);
            }

            if let Some(ref b) = body {
                request = request.json(b);
            }

            let response = match request.send().await {
                Ok(response) => response,
                Err(err)
                    if should_retry_transport_error(&method, &options, &err, attempt, last_attempt) =>
                {
                    let delay_ms = jitter_delay_ms(*backoff);
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    continue;
                }
                Err(err) => return Err(err.into()),
            };
            let status = response.status().as_u16();
            let attempts = (attempt + 1) as u32;

            // Retry on 429 and 5xx errors, but never after the final attempt: there is
            // nothing left to wait for, and the caller needs this response's
            // real diagnostic instead of a swallowed "max retries exceeded".
            if should_retry_status(&method, &options, status, attempt, last_attempt) {
                let delay_ms = retry_delay_ms(response.headers(), *backoff);
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                continue;
            }

            let request_id = extract_request_id(response.headers());
            let retry_after_ms = parse_retry_after_ms(response.headers());
            // Captured before the body is consumed so an admission denial discovered
            // below can still honor the server's own pacing.
            let admission_delay_ms = retry_delay_ms(response.headers(), *backoff);

            // Handle 204 No Content
            if status == 204 {
                // Return default value for T (works for () and Option<T>)
                let empty_json = serde_json::from_str("null")?;
                return Ok((empty_json, None));
            }

            let bytes = match response.bytes().await {
                Ok(bytes) => bytes,
                Err(err)
                    if should_retry_transport_error(
                        &method,
                        &options,
                        &err,
                        attempt,
                        last_attempt,
                    ) =>
                {
                    let delay_ms = jitter_delay_ms(*backoff);
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    continue;
                }
                Err(err) => return Err(err.into()),
            };
            let json: HttpResponse = match serde_json::from_slice(&bytes) {
                Ok(json) => json,
                Err(err) => {
                    // A non-JSON body from an error status (e.g. a gateway's
                    // plain-text 502/503/504) still carries a real status; do
                    // not let a body-parse failure erase it.
                    if (400..=599).contains(&status) {
                        return Err(RelayError::Api {
                            code: "invalid_response_body".to_string(),
                            message: format!(
                                "Server returned a non-JSON {status} response: {err}; body: {}",
                                error_body_summary(&bytes)
                            ),
                            status,
                            request_id,
                            attempts,
                            retry_after_ms,
                            details: None,
                        });
                    }
                    return Err(err.into());
                }
            };

            if !json.ok {
                let error = json.error.unwrap_or_else(|| crate::types::ApiErrorInfo {
                    code: "unknown_error".to_string(),
                    message: "Unknown error".to_string(),
                });
                // Admission backpressure is explicitly transient and the server sends
                // the delay it wants. Without this, a momentary denial on a call like
                // agent/node binding is terminal and the agent stays unbound.
                if is_admission_denial(&error.code) && attempt < last_attempt {
                    tokio::time::sleep(Duration::from_millis(admission_delay_ms)).await;
                    continue;
                }
                // Keep the whole body: servers attach metadata beyond
                // code/message (e.g. plan and upgrade_available on admission
                // 429s) that callers need to make their own decisions.
                let details = serde_json::from_slice::<serde_json::Value>(&bytes).ok();
                return Err(RelayError::Api {
                    code: error.code,
                    message: error.message,
                    status,
                    request_id,
                    attempts,
                    retry_after_ms,
                    details,
                });
            }

            let data = json.data.ok_or_else(|| {
                RelayError::InvalidResponse("Response missing data field".to_string())
            })?;
            return Ok((serde_json::from_value(data)?, json.cursor));
        }

        unreachable!("the retry loop always returns on its final attempt")
    }

    /// Make a request to the API and return only its data payload.
    pub async fn request<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<impl Serialize>,
        query: Option<&[(&str, &str)]>,
        options: Option<RequestOptions>,
    ) -> Result<T> {
        self.request_with_cursor(method, path, body, query, options)
            .await
            .map(|(data, _cursor)| data)
    }

    fn build_request(
        &self,
        client: &Client,
        method: Method,
        url: &str,
        options: &RequestOptions,
    ) -> RequestBuilder {
        let mut request = client
            .request(method, url)
            .bearer_auth(&self.api_key)
            .header("X-SDK-Version", SDK_VERSION)
            .header("X-Relaycast-Origin-Client", &self.origin_client)
            .header("X-Relaycast-Origin-Version", &self.origin_version);

        if let Some(ref origin_actor) = self.origin_actor {
            request = request.header(ORIGIN_ACTOR_HEADER, origin_actor);
        }
        if let Some(ref id) = self.agent_relay_distinct_id {
            request = request.header(AGENT_RELAY_DISTINCT_ID_HEADER, id);
        }

        if let Some(ref key) = options.idempotency_key {
            request = request.header("Idempotency-Key", key);
        }

        if let Some(ref headers) = options.headers {
            for (name, value) in headers {
                request = request.header(name.as_str(), value.as_str());
            }
        }

        request
    }

    /// Make a GET request.
    pub async fn get<T: DeserializeOwned>(
        &self,
        path: &str,
        query: Option<&[(&str, &str)]>,
        options: Option<RequestOptions>,
    ) -> Result<T> {
        self.request::<T>(Method::GET, path, None::<()>, query, options)
            .await
    }

    pub(crate) async fn get_with_cursor<T: DeserializeOwned>(
        &self,
        path: &str,
        query: Option<&[(&str, &str)]>,
        options: Option<RequestOptions>,
    ) -> Result<(T, Option<crate::types::Cursor>)> {
        self.request_with_cursor::<T>(Method::GET, path, None::<()>, query, options)
            .await
    }

    /// Make a POST request.
    pub async fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Option<impl Serialize>,
        options: Option<RequestOptions>,
    ) -> Result<T> {
        self.request(Method::POST, path, body, None, options).await
    }

    /// Make a PATCH request.
    pub async fn patch<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Option<impl Serialize>,
        options: Option<RequestOptions>,
    ) -> Result<T> {
        self.request(Method::PATCH, path, body, None, options).await
    }

    /// Make a PUT request.
    pub async fn put<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Option<impl Serialize>,
        options: Option<RequestOptions>,
    ) -> Result<T> {
        self.request(Method::PUT, path, body, None, options).await
    }

    /// Make a DELETE request.
    pub async fn delete(&self, path: &str, options: Option<RequestOptions>) -> Result<()> {
        self.request::<()>(Method::DELETE, path, None::<()>, None, options)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::{
        error_body_summary, extract_request_id, parse_retry_after_ms, retry_delay_ms,
        should_retry_status, ClientOptions, HttpClient, RequestOptions, MAX_RETRY_AFTER_MS,
    };
    use reqwest::header::{HeaderMap, HeaderValue};
    use reqwest::Method;

    #[tokio::test]
    async fn sdk_http_client_offers_aws_lc_rs_groups() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        // The accept loop blocks, so it has to run off the test runtime.
        // Blocking this task would stall the current-thread runtime and the
        // request that is supposed to connect would never run.
        let reader = tokio::task::spawn_blocking(move || {
            read_offered_groups(listener, std::time::Duration::from_secs(5))
        });

        let http =
            HttpClient::new(ClientOptions::new("test").with_base_url(format!("https://{addr}")))
                .unwrap();
        let request = tokio::spawn(async move {
            let _ = http.get::<serde_json::Value>("/", None, None).await;
        });

        let groups = reader
            .await
            .expect("reader task")
            .expect("client did not connect");
        request.abort();
        let library_defaults: Vec<_> = rustls::crypto::aws_lc_rs::default_provider()
            .kx_groups
            .iter()
            .map(|group| group.name())
            .collect();
        assert_eq!(groups, library_defaults);
        assert_eq!(
            groups.first().copied(),
            Some(rustls::NamedGroup::X25519MLKEM768)
        );
        assert!(
            rustls::crypto::CryptoProvider::get_default().is_none(),
            "building the HTTP client must not claim the process-wide provider"
        );
    }

    #[test]
    fn offered_groups_reader_fails_when_no_client_connects() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let started = std::time::Instant::now();
        let error = read_offered_groups(listener, std::time::Duration::from_millis(200))
            .expect_err("reader should fail when no client connects");
        let elapsed = started.elapsed();
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "reader hung for {elapsed:?} instead of failing inside the deadline"
        );
        assert!(
            error.contains("did not connect"),
            "expected a deadline failure, got {error}"
        );
    }

    #[tokio::test]
    async fn failed_root_load_is_not_cached_for_the_client_or_a_clone() {
        let script = std::sync::Arc::new(super::RootScript {
            calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let http = HttpClient::with_root_script(
            ClientOptions::new("test").with_base_url("http://127.0.0.1:1"),
            std::sync::Arc::clone(&script),
        );
        let clone = http.clone();

        let first = http.get::<serde_json::Value>("/", None, None).await;
        assert!(
            matches!(&first, Err(crate::error::RelayError::Http(error)) if error.is_connect()),
            "plain http still attempts the request without roots, got {first:?}"
        );
        assert_eq!(script.calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        let recovered = clone.get::<serde_json::Value>("/", None, None).await;
        assert!(recovered.is_err());
        assert_eq!(
            script.calls.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "a clone must read roots again after the empty client was not stored"
        );

        let cached = http.get::<serde_json::Value>("/", None, None).await;
        assert!(cached.is_err());
        assert_eq!(
            script.calls.load(std::sync::atomic::Ordering::SeqCst),
            2,
            "the recovered client is shared by the original and the clone"
        );
    }

    fn read_offered_groups(
        listener: std::net::TcpListener,
        limit: std::time::Duration,
    ) -> Result<Vec<rustls::NamedGroup>, String> {
        listener
            .set_nonblocking(true)
            .map_err(|err| err.to_string())?;
        let deadline = std::time::Instant::now() + limit;
        let (mut stream, _) = loop {
            if std::time::Instant::now() >= deadline {
                return Err("client did not connect before the deadline".to_string());
            }
            match listener.accept() {
                Ok(pair) => break pair,
                Err(err)
                    if err.kind() == std::io::ErrorKind::WouldBlock
                        || err.kind() == std::io::ErrorKind::Interrupted =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                Err(err) => return Err(err.to_string()),
            }
        };
        stream
            .set_nonblocking(false)
            .map_err(|err| err.to_string())?;
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return Err("client did not connect before the deadline".to_string());
        }
        stream
            .set_read_timeout(Some(remaining))
            .map_err(|err| err.to_string())?;
        let mut acceptor = rustls::server::Acceptor::default();
        loop {
            let read = acceptor
                .read_tls(&mut stream)
                .map_err(|err| err.to_string())?;
            if read == 0 {
                return Err("client closed before ClientHello".to_string());
            }
            match acceptor.accept() {
                Ok(Some(accepted)) => {
                    return accepted
                        .client_hello()
                        .named_groups()
                        .map(|groups| groups.to_vec())
                        .ok_or_else(|| "client offered no named groups".to_string());
                }
                Ok(None) => continue,
                Err((err, _)) => return Err(format!("client hello rejected: {err}")),
            }
        }
    }

    #[test]
    fn retry_after_preserves_authoritative_value_while_auto_wait_is_bounded() {
        let mut headers = HeaderMap::new();
        headers.insert("retry-after", HeaderValue::from_static("3600"));
        assert_eq!(parse_retry_after_ms(&headers), Some(3_600_000));
        assert_eq!(retry_delay_ms(&headers, 200), MAX_RETRY_AFTER_MS);

        headers.insert("retry-after", HeaderValue::from_static("0"));
        assert_eq!(retry_delay_ms(&headers, 200), 0);

        assert!(should_retry_status(
            &Method::GET,
            &RequestOptions::default(),
            429,
            0,
            2
        ));
        assert!(!should_retry_status(
            &Method::POST,
            &RequestOptions::default(),
            429,
            0,
            2
        ));
        assert!(should_retry_status(
            &Method::GET,
            &RequestOptions::default(),
            503,
            1,
            2
        ));
        assert!(!should_retry_status(
            &Method::GET,
            &RequestOptions::default(),
            503,
            2,
            2
        ));
        assert!(!should_retry_status(
            &Method::POST,
            &RequestOptions::default(),
            503,
            0,
            2
        ));
        assert!(should_retry_status(
            &Method::POST,
            &RequestOptions::with_idempotency_key("retry-374"),
            503,
            0,
            2
        ));
    }

    #[test]
    fn base_url_trims_trailing_slashes_and_whitespace() {
        let client = HttpClient::new(
            ClientOptions::new("rk_test").with_base_url("  https://relay.test///  "),
        )
        .unwrap();
        assert_eq!(client.base_url(), "https://relay.test");
    }

    #[tokio::test]
    async fn retries_429_rate_limit_for_get_requests() {
        use serde_json::json;
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/v1/workspace"))
            .respond_with(
                ResponseTemplate::new(429)
                    .insert_header("Retry-After", "0")
                    .set_body_json(json!({
                        "ok": false,
                        "error": { "code": "rate_limited", "message": "slow down" }
                    })),
            )
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/v1/workspace"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "data": { "id": "ws_ok" }
            })))
            .expect(1)
            .mount(&server)
            .await;

        let client = HttpClient::new(
            ClientOptions::new("rk_test").with_base_url(format!("{}/", server.uri())),
        )
        .unwrap();
        let value: serde_json::Value = client.get("/v1/workspace", None, None).await.unwrap();
        assert_eq!(value, json!({ "id": "ws_ok" }));
    }

    #[tokio::test]
    async fn retries_transient_response_body_read_failure_for_get_requests() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            // Attempt 1: send headers claiming 100 bytes, truncate body, and drop socket.
            let (mut s1, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = s1.read(&mut buf).await;
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{\"ok\":true",
            )
            .await
            .unwrap();
            s1.shutdown().await.unwrap();
            drop(s1);

            // Attempt 2: return a valid complete response.
            let (mut s2, _) = listener.accept().await.unwrap();
            let _ = s2.read(&mut buf).await;
            let body = r#"{"ok":true,"data":{"id":"recovered"}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            s2.write_all(resp.as_bytes()).await.unwrap();
            s2.shutdown().await.unwrap();
        });

        let client =
            HttpClient::new(ClientOptions::new("rk_test").with_base_url(format!("http://{addr}")))
                .unwrap();
        let value: serde_json::Value = client.get("/v1/workspace", None, None).await.unwrap();
        assert_eq!(value, serde_json::json!({ "id": "recovered" }));
        server.await.unwrap();
    }

    #[test]
    fn response_metadata_is_trimmed_bounded_and_single_line() {
        let mut headers = HeaderMap::new();
        headers.insert("x-request-id", HeaderValue::from_static("  request-374  "));
        assert_eq!(extract_request_id(&headers).as_deref(), Some("request-374"));
        headers.remove("x-request-id");
        headers.insert(
            "x-correlation-id",
            HeaderValue::from_static(" correlation-374 "),
        );
        assert_eq!(
            extract_request_id(&headers).as_deref(),
            Some("correlation-374")
        );

        let summary = error_body_summary("gateway marker-374\nnext\u{2028}line\u{2029}".as_bytes());
        assert_eq!(summary, "gateway marker-374 next line");
    }
}
