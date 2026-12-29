//! Credential storage and session bootstrapping for persistent agent identity.
//!
//! Provides file-based credential caching so agents can persist their identity
//! across restarts without re-registering each time.
//!
//! # Example
//!
//! ```rust,no_run
//! use relaycast::credentials::{CredentialStore, BootstrapConfig};
//! use relaycast::RelayCast;
//!
//! #[tokio::main]
//! async fn main() -> Result<(), Box<dyn std::error::Error>> {
//!     let store = CredentialStore::new("/tmp/relaycast.json");
//!     let config = BootstrapConfig {
//!         preferred_name: Some("my-agent".into()),
//!         ..Default::default()
//!     };
//!
//!     let session = relaycast::credentials::bootstrap_session(
//!         &store,
//!         config,
//!     ).await?;
//!
//!     println!("Agent token: {}", session.token);
//!     Ok(())
//! }
//! ```

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{RelayError, Result};
use crate::{
    CreateAgentRequest, RelayCast, RelayCastOptions, WorkspaceCreationSource, WorkspaceProvenance,
};

/// Cached agent credentials persisted to disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentCredentials {
    /// The workspace ID this agent belongs to.
    pub workspace_id: String,
    /// The agent's unique ID.
    pub agent_id: String,
    /// The workspace API key (rk_live_...).
    pub api_key: String,
    /// The agent's registered name.
    pub agent_name: Option<String>,
    /// The agent's bearer token for API calls.
    pub agent_token: Option<String>,
    /// ISO 8601 timestamp of when credentials were last updated.
    pub updated_at: String,
}

/// A successfully bootstrapped agent session.
#[derive(Debug, Clone)]
pub struct AgentSession {
    /// The persisted credentials.
    pub credentials: AgentCredentials,
    /// The active bearer token for this session.
    pub token: String,
}

/// Behavior when the preferred agent name already exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum NameConflictStrategy {
    /// Rotate the existing agent token and keep the same name.
    #[default]
    RotateExisting,
    /// Retry registration once with a random name suffix.
    RetryWithSuffixOnce,
    /// Return a conflict error without rotating or retrying.
    Fail,
}

/// Configuration for session bootstrapping.
#[derive(Debug, Clone, Default)]
pub struct BootstrapConfig {
    /// Preferred agent name. If not set, the server assigns one.
    pub preferred_name: Option<String>,
    /// Agent type (e.g. "agent", "human", "system"). Defaults to "agent".
    pub agent_type: Option<String>,
    /// Custom base URL. Defaults to https://cast.agentrelay.com.
    pub base_url: Option<String>,
    /// Workspace API key from environment or config.
    /// If not set, a new workspace is created.
    pub api_key: Option<String>,
    /// How to resolve name conflicts when preferred_name is already taken.
    pub conflict_strategy: NameConflictStrategy,
}

/// File-based credential store with atomic writes and Unix permissions.
pub struct CredentialStore {
    path: PathBuf,
}

impl CredentialStore {
    /// Create a new credential store at the given path.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// Get the file path for this store.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Load cached credentials from disk.
    /// Returns `None` if the file doesn't exist or can't be parsed.
    pub fn load(&self) -> Option<AgentCredentials> {
        let data = fs::read(&self.path).ok()?;
        serde_json::from_slice(&data).ok()
    }

    /// Save credentials to disk atomically with 0600 permissions from creation on Unix.
    /// Creates parent directories if needed.
    pub fn save(&self, creds: &AgentCredentials) -> Result<()> {
        let dir = match self.path.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => {
                fs::create_dir_all(parent).map_err(|e| {
                    RelayError::InvalidResponse(format!(
                        "failed to create credential directory: {e}"
                    ))
                })?;
                parent
            }
            _ => Path::new("."),
        };

        let data = serde_json::to_vec_pretty(creds)?;
        let (mut file, tmp_path) = create_temp_credential_file(dir, &self.path)?;

        let write_result = (|| -> std::io::Result<()> {
            use std::io::Write;
            file.write_all(&data)?;
            file.sync_all()?;
            Ok(())
        })();

        if let Err(e) = write_result {
            drop(file);
            let _ = fs::remove_file(&tmp_path);
            return Err(RelayError::InvalidResponse(format!(
                "failed to write credentials: {e}"
            )));
        }

        drop(file);

        if let Err(e) = fs::rename(&tmp_path, &self.path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(RelayError::InvalidResponse(format!(
                "failed to replace credentials file: {e}"
            )));
        }

        Ok(())
    }
}

fn create_temp_credential_file(dir: &Path, target: &Path) -> Result<(fs::File, PathBuf)> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("credentials.json");
    let pid = std::process::id();

    for _ in 0..16 {
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_path = dir.join(format!(".{file_name}.tmp.{pid}.{seq}"));

        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }

        match options.open(&tmp_path) {
            Ok(file) => return Ok((file, tmp_path)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(RelayError::InvalidResponse(format!(
                    "failed to create temporary credential file: {e}"
                )));
            }
        }
    }

    Err(RelayError::InvalidResponse(
        "failed to allocate unique temporary credential file".to_string(),
    ))
}

fn now_iso8601() -> String {
    // Simple UTC timestamp without chrono dependency.
    // Uses SystemTime which is always available.
    let duration = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = duration.as_secs();
    // Format as simplified ISO 8601
    let days_since_epoch = secs / 86400;
    let time_of_day = secs % 86400;
    let hours = time_of_day / 3600;
    let minutes = (time_of_day % 3600) / 60;
    let seconds = time_of_day % 60;

    // Approximate date calculation (good enough for a timestamp)
    let mut year = 1970i64;
    let mut remaining_days = days_since_epoch as i64;
    loop {
        let days_in_year = if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) {
            366
        } else {
            365
        };
        if remaining_days < days_in_year {
            break;
        }
        remaining_days -= days_in_year;
        year += 1;
    }
    let is_leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in_months: [i64; 12] = [
        31,
        if is_leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut month = 1u32;
    for &dim in &days_in_months {
        if remaining_days < dim {
            break;
        }
        remaining_days -= dim;
        month += 1;
    }
    let day = remaining_days + 1;

    format!("{year:04}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}Z")
}

/// Bootstrap an agent session using cached credentials or fresh registration.
///
/// Tries these strategies in order:
/// 1. If cached credentials exist with matching name → rotate token
/// 2. If an API key is available (config or cache) → register a new agent
/// 3. If no API key → create a new workspace, then register
///
/// Saves credentials to the store on success.
pub async fn bootstrap_session(
    store: &CredentialStore,
    config: BootstrapConfig,
) -> Result<AgentSession> {
    let cached = store.load();
    let base_url = config.base_url.as_deref();
    let has_explicit_api_key = config.api_key.is_some();

    // Strategy 1: rotate existing token if we have matching cached creds
    if let Some(ref creds) = cached {
        let key_matches = config
            .api_key
            .as_deref()
            .is_none_or(|explicit| explicit == creds.api_key);
        if key_matches {
            if let Some(ref cached_name) = creds.agent_name {
                let preferred = config.preferred_name.as_deref().unwrap_or(cached_name);
                if cached_name == preferred {
                    let api_key = config.api_key.as_deref().unwrap_or(&creds.api_key);
                    let relay = build_relay(api_key, base_url)?;
                    // Self-rollover: rotate is authenticated as the agent itself
                    // (engine 8.2.0, #349), so it needs the cached agent token, not
                    // the workspace key. Without one there is nothing to roll over
                    // and we fall through to registration below.
                    let cached_agent_token = creds.agent_token.clone();
                    match match cached_agent_token {
                        Some(agent_token) => relay.rotate_agent_token(cached_name, agent_token).await,
                        None => Err(RelayError::Api {
                            status: 401,
                            message: "no cached agent token for self-rollover".to_string(),
                            code: "agent_token_required".to_string(),
                            request_id: None,
                            attempts: 1,
                            retry_after_ms: None,
                            details: None,
                        }),
                    } {
                        Ok(result) => {
                            let session = finish_session(
                                store,
                                creds.workspace_id.clone(),
                                creds.agent_id.clone(),
                                api_key.to_string(),
                                Some(cached_name.clone()),
                                result.token,
                            )?;
                            return Ok(session);
                        }
                        Err(e) if e.is_not_found() || e.is_auth_rejection() => {
                            // Fall through to registration
                        }
                        Err(e) if e.is_rate_limited() => {
                            // If we have a cached token, use it
                            if let Some(ref token) = creds.agent_token {
                                return Ok(AgentSession {
                                    credentials: creds.clone(),
                                    token: token.clone(),
                                });
                            }
                            return Err(e);
                        }
                        Err(e) => return Err(e),
                    }
                }
            }
        }
    }

    // Determine API key: config > cached > create workspace
    let (api_key, workspace_id) = if let Some(ref key) = config.api_key {
        let matching_ws = cached
            .as_ref()
            .filter(|c| c.api_key == *key)
            .map(|c| c.workspace_id.clone());
        (key.clone(), matching_ws)
    } else if let Some(ref creds) = cached {
        if is_workspace_key(&creds.api_key) {
            (creds.api_key.clone(), Some(creds.workspace_id.clone()))
        } else {
            create_fresh_workspace(base_url).await?
        }
    } else {
        create_fresh_workspace(base_url).await?
    };

    // Strategy 2: register agent with the API key
    let relay = build_relay(&api_key, base_url)?;
    let cached_name = cached.as_ref().and_then(|c| c.agent_name.clone());
    let cached_agent_id = cached
        .as_ref()
        .map(|c| c.agent_id.clone())
        .unwrap_or_default();

    let name = config
        .preferred_name
        .or(cached_name)
        .unwrap_or_else(|| format!("agent-{}", uuid_v4_short()));

    let agent_type = config.agent_type.unwrap_or_else(|| "agent".into());
    let conflict_strategy = config.conflict_strategy;

    match relay
        .register_agent(CreateAgentRequest {
            name: name.clone(),
            agent_type: Some(agent_type.clone()),
            persona: None,
            metadata: None,
        })
        .await
    {
        Ok(result) => {
            let ws_id = workspace_id.unwrap_or_default();
            finish_session(
                store,
                ws_id,
                result.id,
                api_key,
                Some(result.name),
                result.token,
            )
        }
        Err(e) if e.is_conflict() => match conflict_strategy {
            NameConflictStrategy::RotateExisting => {
                // Only legitimate when we hold the existing agent's own token:
                // rotate is self-rollover only since engine 8.2.0 (#349), and
                // taking over an identity we cannot authenticate as is the
                // explicit, audited `takeover` operation, never a silent
                // fallback inside registration.
                let existing_agent_token = cached
                    .as_ref()
                    .filter(|c| {
                        c.api_key == api_key && c.agent_name.as_deref() == Some(name.as_str())
                    })
                    .and_then(|c| c.agent_token.clone())
                    .ok_or_else(|| RelayError::Api {
                        status: 409,
                        message: format!(
                            "agent '{name}' already exists and registration is create-only; \
                             rotate requires that agent's own token. Use takeover (workspace \
                             owner, audited) or register under a unique name"
                        ),
                        code: "agent_already_exists".to_string(),
                        request_id: None,
                        attempts: 1,
                        retry_after_ms: None,
                        details: None,
                    })?;
                let rotate_result = relay
                    .rotate_agent_token(&name, existing_agent_token)
                    .await?;
                let ws_id = workspace_id.unwrap_or_default();
                finish_session(
                    store,
                    ws_id,
                    cached_agent_id,
                    api_key,
                    Some(name),
                    rotate_result.token,
                )
            }
            NameConflictStrategy::RetryWithSuffixOnce => {
                let suffix_name = format!("{}-{}", name, uuid_v4_short());
                let retried = relay
                    .register_agent(CreateAgentRequest {
                        name: suffix_name.clone(),
                        agent_type: Some(agent_type),
                        persona: None,
                        metadata: None,
                    })
                    .await;

                match retried {
                    Ok(result) => {
                        let ws_id = workspace_id.unwrap_or_default();
                        finish_session(
                            store,
                            ws_id,
                            result.id,
                            api_key,
                            Some(result.name),
                            result.token,
                        )
                    }
                    Err(err) if err.is_conflict() => Err(RelayError::api(
                        "agent_already_exists",
                        format!("agent name '{}' already exists after retry", suffix_name),
                        409,
                    )),
                    Err(err) => Err(err),
                }
            }
            NameConflictStrategy::Fail => Err(RelayError::api(
                "agent_already_exists",
                format!("agent name '{}' already exists", name),
                409,
            )),
        },
        Err(e) if e.is_auth_rejection() && !has_explicit_api_key => {
            // Cached key is stale — create fresh workspace
            let (fresh_key, fresh_ws_id) = create_fresh_workspace(base_url).await?;
            let fresh_relay = build_relay(&fresh_key, base_url)?;
            let result = fresh_relay
                .register_agent(CreateAgentRequest {
                    name: name.clone(),
                    agent_type: Some("agent".into()),
                    persona: None,
                    metadata: None,
                })
                .await?;
            let ws_id = fresh_ws_id.unwrap_or_default();
            finish_session(
                store,
                ws_id,
                result.id,
                fresh_key,
                Some(result.name),
                result.token,
            )
        }
        Err(e) => Err(e),
    }
}

/// Whether a cached key is a workspace key: `rk_...` or
/// `ar_ws_<wsid>_<tag>_<secret><crc>`. Every deployment accepts both.
fn is_workspace_key(key: &str) -> bool {
    key.starts_with("rk_") || key.starts_with("ar_ws_")
}

async fn create_fresh_workspace(base_url: Option<&str>) -> Result<(String, Option<String>)> {
    let ws_name = format!("relay-{}", uuid_v4_short());
    let result = RelayCast::create_workspace(
        &ws_name,
        base_url,
        WorkspaceProvenance {
            source: WorkspaceCreationSource::Cli,
            origin_id: None,
            classification: None,
        },
    )
    .await?;
    Ok((result.api_key, Some(result.workspace_id)))
}

fn build_relay(api_key: &str, base_url: Option<&str>) -> Result<RelayCast> {
    let mut opts = RelayCastOptions::new(api_key);
    if let Some(url) = base_url {
        opts = opts.with_base_url(url);
    }
    RelayCast::new(opts)
}

fn finish_session(
    store: &CredentialStore,
    workspace_id: String,
    agent_id: String,
    api_key: String,
    agent_name: Option<String>,
    token: String,
) -> Result<AgentSession> {
    let creds = AgentCredentials {
        workspace_id,
        agent_id,
        api_key,
        agent_name,
        agent_token: Some(token.clone()),
        updated_at: now_iso8601(),
    };
    store.save(&creds)?;
    Ok(AgentSession {
        credentials: creds,
        token,
    })
}

/// Generate a short random hex string (8 chars) for unique naming.
fn uuid_v4_short() -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
        .hash(&mut hasher);
    std::thread::current().id().hash(&mut hasher);
    format!("{:016x}", hasher.finish())[..8].to_string()
}

#[cfg(test)]
mod tests {
    #[test]
    fn workspace_keys_of_both_families_are_reused() {
        assert!(is_workspace_key("rk_live_abc"));
        assert!(is_workspace_key(&format!(
            "ar_ws_0kjXyHTqxRe_aKa5vcb1XTi_{}",
            "a".repeat(49)
        )));
        assert!(!is_workspace_key(&format!(
            "ar_ag_0kjXyHTqxRe_aKa5vcb1XTi_{}",
            "a".repeat(49)
        )));
        assert!(!is_workspace_key("at_live_abc"));
    }

    use super::*;
    use serde_json::json;
    use wiremock::matchers::{body_string_contains, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn ok(data: serde_json::Value) -> ResponseTemplate {
        ResponseTemplate::new(200).set_body_json(json!({ "ok": true, "data": data }))
    }

    fn api_error(status: u16, code: &str, message: &str) -> ResponseTemplate {
        ResponseTemplate::new(status).set_body_json(json!({
            "ok": false,
            "error": {
                "code": code,
                "message": message
            }
        }))
    }

    #[test]
    fn credential_store_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let store = CredentialStore::new(dir.path().join("creds.json"));

        let creds = AgentCredentials {
            workspace_id: "ws_123".into(),
            agent_id: "a_456".into(),
            api_key: "rk_live_test".into(),
            agent_name: Some("test-agent".into()),
            agent_token: Some("at_live_token".into()),
            updated_at: "2025-01-01T00:00:00Z".into(),
        };

        store.save(&creds).unwrap();
        let loaded = store.load().unwrap();

        assert_eq!(loaded.workspace_id, "ws_123");
        assert_eq!(loaded.agent_id, "a_456");
        assert_eq!(loaded.api_key, "rk_live_test");
        assert_eq!(loaded.agent_name.as_deref(), Some("test-agent"));
        assert_eq!(loaded.agent_token.as_deref(), Some("at_live_token"));
    }

    #[test]
    fn load_missing_file_returns_none() {
        let store = CredentialStore::new("/tmp/nonexistent-relaycast-test.json");
        assert!(store.load().is_none());
    }

    #[test]
    fn load_corrupt_file_returns_none() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bad.json");
        fs::write(&path, "not-json").unwrap();

        let store = CredentialStore::new(path);
        assert!(store.load().is_none());
    }

    #[test]
    fn now_iso8601_produces_valid_format() {
        let ts = now_iso8601();
        assert!(ts.contains('T'));
        assert!(ts.ends_with('Z'));
        assert_eq!(ts.len(), 20); // "2025-01-01T00:00:00Z"
    }

    #[cfg(unix)]
    #[test]
    fn saved_file_has_restricted_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let store = CredentialStore::new(dir.path().join("creds.json"));

        let creds = AgentCredentials {
            workspace_id: "ws".into(),
            agent_id: "a".into(),
            api_key: "rk".into(),
            agent_name: None,
            agent_token: None,
            updated_at: "2025-01-01T00:00:00Z".into(),
        };
        store.save(&creds).unwrap();

        let perms = fs::metadata(store.path()).unwrap().permissions();
        assert_eq!(perms.mode() & 0o777, 0o600);
    }

    #[tokio::test]
    async fn conflict_strategy_fail_returns_conflict_error() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/agents"))
            .and(body_string_contains("\"name\":\"lead\""))
            .respond_with(api_error(409, "agent_already_exists", "name taken"))
            .expect(1)
            .mount(&server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let store = CredentialStore::new(dir.path().join("creds.json"));
        let result = bootstrap_session(
            &store,
            BootstrapConfig {
                preferred_name: Some("lead".to_string()),
                api_key: Some("rk_live_test".to_string()),
                base_url: Some(server.uri()),
                conflict_strategy: NameConflictStrategy::Fail,
                ..Default::default()
            },
        )
        .await;

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.is_conflict());
    }

    #[tokio::test]
    async fn fresh_workspace_declares_cli_provenance() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/workspaces"))
            .and(body_string_contains("\"source\":\"cli\""))
            .respond_with(ok(json!({
                "workspace_id": "ws_cli",
                "api_key": "rk_live_cli",
                "created_at": "2026-01-01T00:00:00.000Z"
            })))
            .expect(1)
            .mount(&server)
            .await;

        let result = create_fresh_workspace(Some(&server.uri()))
            .await
            .expect("fresh workspace creation should succeed");

        assert_eq!(
            result,
            ("rk_live_cli".to_string(), Some("ws_cli".to_string()))
        );
    }

    #[tokio::test]
    async fn explicit_api_key_auth_rejection_returns_error_without_creating_workspace() {
        for status in [401u16, 403u16] {
            let server = MockServer::start().await;
            Mock::given(method("POST"))
                .and(path("/v1/agents"))
                .respond_with(api_error(status, "unauthorized", "bad api key"))
                .expect(1)
                .mount(&server)
                .await;
            Mock::given(method("POST"))
                .and(path("/v1/workspaces"))
                .respond_with(ok(json!({
                    "workspace_id": "ws_should_not_exist",
                    "api_key": "rk_live_unexpected",
                    "created_at": "2026-01-01T00:00:00.000Z"
                })))
                .expect(0)
                .mount(&server)
                .await;

            let dir = tempfile::tempdir().unwrap();
            let store = CredentialStore::new(dir.path().join("creds.json"));
            let err = bootstrap_session(
                &store,
                BootstrapConfig {
                    preferred_name: Some("worker".to_string()),
                    api_key: Some("rk_live_explicit_bad".to_string()),
                    base_url: Some(server.uri()),
                    ..Default::default()
                },
            )
            .await
            .expect_err("explicit api_key auth rejection must return an error");

            assert!(err.is_auth_rejection());
            assert_eq!(err.status(), Some(status));
        }
    }

    #[tokio::test]
    async fn explicit_api_key_ignores_stale_cached_key_for_rotation() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/agents"))
            .and(wiremock::matchers::header(
                "authorization",
                "Bearer rk_live_explicit",
            ))
            .respond_with(api_error(401, "unauthorized", "invalid explicit key"))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/v1/workspaces"))
            .respond_with(ok(json!({
                "workspace_id": "ws_should_not_exist",
                "api_key": "rk_live_unexpected",
                "created_at": "2026-01-01T00:00:00.000Z"
            })))
            .expect(0)
            .mount(&server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let store = CredentialStore::new(dir.path().join("creds.json"));
        store
            .save(&AgentCredentials {
                workspace_id: "ws_cached".into(),
                agent_id: "a_cached".into(),
                api_key: "rk_live_cached".into(),
                agent_name: Some("worker".into()),
                agent_token: Some("at_live_cached".into()),
                updated_at: "2025-01-01T00:00:00Z".into(),
            })
            .unwrap();

        let err = bootstrap_session(
            &store,
            BootstrapConfig {
                preferred_name: Some("worker".to_string()),
                api_key: Some("rk_live_explicit".to_string()),
                base_url: Some(server.uri()),
                ..Default::default()
            },
        )
        .await
        .expect_err("explicit api_key 401 must fail rather than rotate or create workspace");

        assert!(err.is_auth_rejection());
        assert_eq!(err.status(), Some(401));
    }

    #[cfg(unix)]
    #[test]
    fn save_replaces_existing_file_atomically_with_0600_and_no_temp_leftovers() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("creds.json");
        fs::write(&path, "old-content").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();

        let store = CredentialStore::new(&path);
        let creds = AgentCredentials {
            workspace_id: "ws_new".into(),
            agent_id: "a_new".into(),
            api_key: "rk_new".into(),
            agent_name: Some("agent".into()),
            agent_token: Some("at_new".into()),
            updated_at: "2026-01-01T00:00:00Z".into(),
        };
        store.save(&creds).unwrap();

        let perms = fs::metadata(&path).unwrap().permissions();
        assert_eq!(perms.mode() & 0o777, 0o600);
        let loaded = store.load().unwrap();
        assert_eq!(loaded.workspace_id, "ws_new");

        let entries: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["creds.json".to_string()]);
    }

    #[tokio::test]
    async fn conflict_rotate_existing_refuses_cached_token_from_different_workspace() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/agents"))
            .and(wiremock::matchers::header(
                "authorization",
                "Bearer rk_live_explicit",
            ))
            .respond_with(api_error(409, "agent_already_exists", "name taken"))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path(format!("/v1/agents/{}/rotate-token", "lead")))
            .respond_with(ok(json!({ "token": "at_should_not_rotate" })))
            .expect(0)
            .mount(&server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let store = CredentialStore::new(dir.path().join("creds.json"));
        store
            .save(&AgentCredentials {
                workspace_id: "ws_other".into(),
                agent_id: "a_other".into(),
                api_key: "rk_live_other".into(),
                agent_name: Some("lead".into()),
                agent_token: Some("at_live_other".into()),
                updated_at: "2025-01-01T00:00:00Z".into(),
            })
            .unwrap();

        let err = bootstrap_session(
            &store,
            BootstrapConfig {
                preferred_name: Some("lead".to_string()),
                api_key: Some("rk_live_explicit".to_string()),
                base_url: Some(server.uri()),
                conflict_strategy: NameConflictStrategy::RotateExisting,
                ..Default::default()
            },
        )
        .await
        .expect_err("must not rotate using cached token from a different workspace");

        assert!(err.is_conflict());
        assert_eq!(err.code(), Some("agent_already_exists"));
    }

    #[tokio::test]
    async fn conflict_strategy_retry_with_suffix_registers_new_name() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/agents"))
            .and(body_string_contains("\"name\":\"lead\""))
            .respond_with(api_error(409, "agent_already_exists", "name taken"))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("POST"))
            .and(path("/v1/agents"))
            .and(body_string_contains("\"name\":\"lead-"))
            .respond_with(ok(json!({
                "id": "a_retry",
                "name": "lead-suffixed",
                "token": "at_live_retry",
                "status": "online",
                "created_at": "2026-01-01T00:00:00.000Z"
            })))
            .expect(1)
            .mount(&server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let store = CredentialStore::new(dir.path().join("creds.json"));
        let session = bootstrap_session(
            &store,
            BootstrapConfig {
                preferred_name: Some("lead".to_string()),
                api_key: Some("rk_live_test".to_string()),
                base_url: Some(server.uri()),
                conflict_strategy: NameConflictStrategy::RetryWithSuffixOnce,
                ..Default::default()
            },
        )
        .await
        .expect("bootstrap with suffix retry should succeed");

        assert_eq!(session.token, "at_live_retry");
        assert_eq!(
            session.credentials.agent_name.as_deref(),
            Some("lead-suffixed")
        );
    }
}
