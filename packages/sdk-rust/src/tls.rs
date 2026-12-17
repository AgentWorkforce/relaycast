//! The TLS client configuration every connection the SDK opens shares:
//! `wss://` connects and the HTTP clients the SDK builds itself.
//!
//! Trust comes from the platform's root certificates. Reading them walks the
//! keychain and evaluates each certificate's trust settings on macOS, so they
//! are read once per process and the configuration is handed to every connect
//! and reconnect, instead of tokio-tungstenite reading them again on each one.
//!
//! The configuration names its own crypto provider, so what the SDK offers
//! does not depend on a provider the host process may have installed.

use std::io;
use std::sync::Arc;

use rustls::{ClientConfig, RootCertStore};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::{handshake::client::Response, Error};
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream};
use tracing::warn;
use url::Url;

pub(crate) type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

static SHARED: SharedConfig = SharedConfig::new();

/// Opens a WebSocket; `wss://` uses the shared TLS configuration.
pub(crate) async fn connect(url: &Url) -> Result<(WsStream, Response), Box<Error>> {
    connect_with(&SHARED, native_roots, url).await
}

async fn connect_with(
    shared: &SharedConfig,
    roots: impl FnOnce() -> RootCertStore + Send + 'static,
    url: &Url,
) -> Result<(WsStream, Response), Box<Error>> {
    let connector = if url.scheme() == "wss" {
        let config = shared.config(roots).await.map_err(Error::Io)?;
        Some(Connector::Rustls(config))
    } else {
        None
    };
    Ok(
        tokio_tungstenite::connect_async_tls_with_config(url.as_str(), None, false, connector)
            .await?,
    )
}

/// An HTTP client the SDK owns, on the shared configuration.
///
/// `NoRoots` still builds. Plain `http://` can use it, and `https://` fails
/// the handshake because the store is empty. The shared configuration stays
/// unset. A caller that caches clients must not store `NoRoots`, or a later
/// request cannot load roots that appear after this one.
pub(crate) enum HttpClientSetup {
    Ready(reqwest::ClientBuilder),
    NoRoots(reqwest::ClientBuilder),
}

impl HttpClientSetup {
    pub(crate) fn into_builder(self) -> reqwest::ClientBuilder {
        match self {
            Self::Ready(builder) | Self::NoRoots(builder) => builder,
        }
    }

    /// A builder that does not read the platform. `roots_loaded` chooses
    /// whether a caching caller may store the resulting client.
    #[cfg(test)]
    pub(crate) fn for_test(roots_loaded: bool) -> Self {
        let builder =
            reqwest::Client::builder().tls_backend_preconfigured(client_config(RootCertStore::empty()));
        if roots_loaded {
            Self::Ready(builder)
        } else {
            Self::NoRoots(builder)
        }
    }
}

/// A builder for an HTTP client the SDK owns, on the shared configuration.
///
/// reqwest is linked without a crypto provider, so a client built any other
/// way panics unless the host installed a process-wide one.
pub(crate) async fn http_client_builder() -> HttpClientSetup {
    http_client_builder_with(&SHARED, native_roots).await
}

async fn http_client_builder_with(
    shared: &SharedConfig,
    roots: impl FnOnce() -> RootCertStore + Send + 'static,
) -> HttpClientSetup {
    match shared.config(roots).await {
        Ok(config) => HttpClientSetup::Ready(
            // reqwest takes its own copy and sets ALPN on it.
            reqwest::Client::builder().tls_backend_preconfigured(ClientConfig::clone(&config)),
        ),
        Err(error) => {
            warn!(%error, "HTTP client built without trusted root CA certificates");
            HttpClientSetup::NoRoots(
                reqwest::Client::builder()
                    .tls_backend_preconfigured(client_config(RootCertStore::empty())),
            )
        }
    }
}

/// aws-lc-rs library defaults, including group order and TLS 1.2, on this
/// configuration only. Do not install a process-wide CryptoProvider: the host
/// may install its own in main, and that can succeed only once.
fn client_config(roots: RootCertStore) -> ClientConfig {
    ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_protocol_versions(rustls::DEFAULT_VERSIONS)
        .expect("aws-lc-rs supports the default protocol versions")
        .with_root_certificates(roots)
        .with_no_client_auth()
}

fn native_roots() -> RootCertStore {
    let native = rustls_native_certs::load_native_certs();
    if !native.errors.is_empty() {
        warn!(errors = ?native.errors, "native root CA certificate loading errors");
    }
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(native.certs);
    roots
}

/// One configuration, built by the first connect while concurrent ones wait
/// for it. A platform that offers no roots fails that connect and is asked
/// again on the next one. Roots are read on the blocking pool, off the
/// runtime's workers.
struct SharedConfig(Mutex<Option<Arc<ClientConfig>>>);

impl SharedConfig {
    const fn new() -> Self {
        Self(Mutex::const_new(None))
    }

    async fn config(
        &self,
        roots: impl FnOnce() -> RootCertStore + Send + 'static,
    ) -> io::Result<Arc<ClientConfig>> {
        let mut shared = self.0.lock().await;
        if let Some(config) = &*shared {
            return Ok(config.clone());
        }
        let roots = tokio::task::spawn_blocking(roots).await?;
        if roots.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "no native root CA certificates found",
            ));
        }
        let config = Arc::new(client_config(roots));
        *shared = Some(config.clone());
        Ok(config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::pki_types::{Der, TrustAnchor};
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn counted(
        loads: &Arc<AtomicUsize>,
        roots: fn() -> RootCertStore,
    ) -> impl FnOnce() -> RootCertStore + Send + 'static {
        let loads = loads.clone();
        move || {
            loads.fetch_add(1, Ordering::SeqCst);
            roots()
        }
    }

    fn one_root() -> RootCertStore {
        RootCertStore {
            roots: vec![TrustAnchor {
                subject: Der::from_slice(b"subject"),
                subject_public_key_info: Der::from_slice(b"spki"),
                name_constraints: None,
            }],
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_first_connects_read_the_roots_once() {
        let shared = Arc::new(SharedConfig::new());
        let loads = Arc::new(AtomicUsize::new(0));
        let start = Arc::new(tokio::sync::Barrier::new(8));
        let connects: Vec<_> = (0..8)
            .map(|_| {
                let (shared, loads, start) = (shared.clone(), loads.clone(), start.clone());
                tokio::spawn(async move {
                    start.wait().await;
                    shared
                        .config(move || {
                            loads.fetch_add(1, Ordering::SeqCst);
                            std::thread::sleep(std::time::Duration::from_millis(20));
                            one_root()
                        })
                        .await
                        .unwrap()
                })
            })
            .collect();
        let mut configs = Vec::new();
        for connect in connects {
            configs.push(connect.await.unwrap());
        }
        assert_eq!(loads.load(Ordering::SeqCst), 1);
        assert!(configs
            .iter()
            .all(|config| Arc::ptr_eq(config, &configs[0])));
    }

    #[tokio::test]
    async fn no_roots_fail_the_connect_and_are_asked_for_again() {
        let shared = SharedConfig::new();
        let loads = Arc::new(AtomicUsize::new(0));
        let error = shared
            .config(counted(&loads, RootCertStore::empty))
            .await
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        let first = shared.config(counted(&loads, one_root)).await.unwrap();
        let second = shared.config(counted(&loads, one_root)).await.unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(loads.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn empty_roots_are_a_client_and_not_a_cached_configuration() {
        let shared = SharedConfig::new();
        let setup = http_client_builder_with(&shared, RootCertStore::empty).await;
        assert!(matches!(setup, HttpClientSetup::NoRoots(_)));
        assert!(shared.0.lock().await.is_none());
        let setup = http_client_builder_with(&shared, one_root).await;
        assert!(matches!(setup, HttpClientSetup::Ready(_)));
        assert!(shared.0.lock().await.is_some());
    }

    #[tokio::test]
    async fn reconnects_reuse_the_first_connects_configuration() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!("wss://{}/", listener.local_addr().unwrap())).unwrap();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                drop(socket);
            }
        });

        let shared = SharedConfig::new();
        let loads = Arc::new(AtomicUsize::new(0));
        let _ = connect_with(&shared, counted(&loads, one_root), &url).await;
        let first = shared
            .0
            .lock()
            .await
            .clone()
            .expect("a cached configuration");
        let _ = connect_with(&shared, counted(&loads, one_root), &url).await;
        let second = shared
            .0
            .lock()
            .await
            .clone()
            .expect("a cached configuration");
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(loads.load(Ordering::SeqCst), 1);
    }

    fn group_names(groups: &[&dyn rustls::crypto::SupportedKxGroup]) -> Vec<rustls::NamedGroup> {
        groups.iter().map(|group| group.name()).collect()
    }

    #[tokio::test]
    async fn advertised_groups_start_with_x25519mlkem768() {
        let config = SharedConfig::new().config(one_root).await.unwrap();
        let names = group_names(&config.crypto_provider().kx_groups);
        let library_defaults =
            group_names(&rustls::crypto::aws_lc_rs::default_provider().kx_groups);

        assert_eq!(names, library_defaults);
        assert_eq!(
            names.first().copied(),
            Some(rustls::NamedGroup::X25519MLKEM768)
        );
        assert!(
            rustls::crypto::CryptoProvider::get_default().is_none(),
            "building the SDK config must not claim the process-wide provider"
        );
        // Classical groups stay offered on purpose.
        assert!(names.contains(&rustls::NamedGroup::X25519));
        assert!(names.contains(&rustls::NamedGroup::secp256r1));
        assert!(names.contains(&rustls::NamedGroup::secp384r1));
        assert!(
            config
                .crypto_provider()
                .cipher_suites
                .iter()
                .any(|suite| suite.version().version == rustls::ProtocolVersion::TLSv1_2),
            "TLS 1.2 stays enabled"
        );
    }
}
