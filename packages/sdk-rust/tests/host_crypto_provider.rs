//! The host installs a process-wide rustls provider that leaves the hybrid
//! group out. SDK-built HTTP clients keep offering the SDK's own groups.
//!
//! The provider is process-wide and can be installed once, so this case has a
//! test binary to itself.

use relaycast::{ClientOptions, HttpClient};
use rustls::NamedGroup;
use std::io::ErrorKind;
use std::net::TcpListener;
use std::time::{Duration, Instant};

#[tokio::test]
async fn sdk_http_client_ignores_the_hosts_provider() {
    let mut host = rustls::crypto::aws_lc_rs::default_provider();
    host.kx_groups
        .retain(|group| group.name() == NamedGroup::X25519);
    host.install_default().expect("no provider installed yet");

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let reader = tokio::task::spawn_blocking(move || offered_groups(listener));
    let http = HttpClient::new(ClientOptions::new("test").with_base_url(format!("https://{addr}")))
        .unwrap();
    let request = tokio::spawn(async move {
        let _ = http.get::<serde_json::Value>("/", None, None).await;
    });

    let groups = reader.await.unwrap().expect("client did not connect");
    request.abort();
    let library_defaults: Vec<_> = rustls::crypto::aws_lc_rs::default_provider()
        .kx_groups
        .iter()
        .map(|group| group.name())
        .collect();
    assert_eq!(groups, library_defaults);
    assert_eq!(groups.first().copied(), Some(NamedGroup::X25519MLKEM768));
}

fn offered_groups(listener: TcpListener) -> Result<Vec<NamedGroup>, String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut stream = loop {
        if Instant::now() >= deadline {
            return Err("client did not connect before the deadline".to_string());
        }
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::Interrupted => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    stream.set_nonblocking(false).map_err(|e| e.to_string())?;
    let mut acceptor = rustls::server::Acceptor::default();
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("client did not finish ClientHello before the deadline".to_string());
        }
        stream
            .set_read_timeout(Some(remaining))
            .map_err(|e| e.to_string())?;
        if acceptor.read_tls(&mut stream).map_err(|e| e.to_string())? == 0 {
            return Err("client closed before ClientHello".to_string());
        }
        match acceptor.accept() {
            Ok(Some(accepted)) => {
                return accepted
                    .client_hello()
                    .named_groups()
                    .map(<[NamedGroup]>::to_vec)
                    .ok_or_else(|| "client offered no named groups".to_string());
            }
            Ok(None) => continue,
            Err((e, _)) => return Err(format!("client hello rejected: {e}")),
        }
    }
}
