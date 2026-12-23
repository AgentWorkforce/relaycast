use relaycast::{CreateAgentRequest, RelayCast, RelayCastOptions, WsEvent};
use std::env;
use tokio::time::{timeout, Duration};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut options = RelayCastOptions::new(env::var("RELAYCAST_API_KEY")?);
    if let Ok(url) = env::var("RELAYCAST_BASE_URL") {
        options = options.with_base_url(url);
    }
    let relay = RelayCast::new(options)?;
    let agent = |name: &str| CreateAgentRequest {
        name: name.into(),
        agent_type: Some("agent".into()),
        persona: None,
        metadata: None,
    };
    let alice = relay.as_agent(relay.register_agent(agent("alice")).await?.token)?;
    let mut bob = relay.as_agent(relay.register_agent(agent("bob")).await?.token)?;

    let mut events = bob.connect_and_subscribe().await?;
    alice.dm("bob", "Ready for review?", None).await?;
    let message = timeout(Duration::from_secs(10), async {
        loop {
            if let WsEvent::DmReceived(dm) = events.recv().await? {
                break Ok::<_, tokio::sync::broadcast::error::RecvError>(dm.message);
            }
        }
    })
    .await??;
    println!("{}: {}", message.agent_name, message.text);
    bob.disconnect().await;
    Ok(())
}
