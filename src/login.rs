use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header, jwk::JwkSet};
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
const RESOURCE: &str = "https://api.openai.com/v1";
const TOKEN: &str = "https://auth.openai.com/api/accounts/oauth/token";
const DIRECT: &str = "chatgpt.tokens.use.direct";
static AUTH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn registration(a: &App) -> Result<V> {
    Ok(a.rows("select * from chatgpt where slot=1", &[])?.remove(0))
}
fn service(reg: &V) -> Result<String> {
    Ok(format!("paper.aero.chatgpt.{}", field(reg, "host")?))
}
fn saved(reg: &V) -> Result<V> {
    ensure!(reg["active"] == 1, "Connect ChatGPT in Providers");
    let bytes =
        get_generic_password(&service(reg)?, "oauth").context("Reconnect ChatGPT in Providers")?;
    Ok(serde_json::from_slice(&bytes)?)
}
fn store(reg: &V, token: &mut V) -> Result<()> {
    ensure!(
        field(token, "scope")?
            .split_whitespace()
            .any(|s| s == DIRECT),
        "ChatGPT plan usage was not authorized"
    );
    field(token, "access_token")?;
    field(token, "refresh_token")?;
    token["expires"] = json!(
        now()
            + token["expires_in"]
                .as_u64()
                .context("Missing token expiry")?
    );
    set_generic_password(&service(reg)?, "oauth", &serde_json::to_vec(token)?)?;
    Ok(())
}
pub async fn access(a: &App) -> Result<String> {
    let _lock = AUTH.lock().await;
    let reg = registration(a)?;
    let old = saved(&reg)?;
    if old["expires"].as_u64().unwrap_or(0) > now() + 90 {
        return Ok(field(&old, "access_token")?.to_owned());
    }
    let mut fresh: V = a
        .client
        .post(TOKEN)
        .form(&[
            ("grant_type", "refresh_token"),
            ("client_id", field(&reg, "client")?),
            ("refresh_token", field(&old, "refresh_token")?),
            ("resource", RESOURCE),
        ])
        .send()
        .await?
        .error_for_status()
        .context("Reconnect ChatGPT in Providers")?
        .json()
        .await?;
    for key in ["scope", "refresh_token", "id_token"] {
        if fresh[key].is_null() {
            fresh[key] = old[key].clone()
        }
    }
    store(&reg, &mut fresh)?;
    Ok(field(&fresh, "access_token")?.into())
}
pub async fn disconnect(a: &App) -> Result<()> {
    let _lock = AUTH.try_lock().context("Sign-in or renewal in progress")?;
    let reg = registration(a)?;
    let tokens = saved(&reg)?;
    a.client
        .post("https://auth.openai.com/api/accounts/oauth/revoke")
        .form(&[
            ("token", field(&tokens, "refresh_token")?),
            ("token_type_hint", "refresh_token"),
            ("client_id", field(&reg, "client")?),
        ])
        .send()
        .await?
        .error_for_status()?;
    delete_generic_password(&service(&reg)?, "oauth")?;
    a.change("update chatgpt set active=0 where slot=1", [])?;
    Ok(())
}
async fn callback(
    listener: tokio::net::TcpListener,
    state: &str,
) -> Result<HashMap<String, String>> {
    loop {
        let (mut socket, _) = listener.accept().await?;
        let mut line = String::new();
        use tokio::io::AsyncReadExt;
        if !matches!(
            timeout(
                Duration::from_secs(3),
                BufReader::new((&mut socket).take(16384)).read_line(&mut line)
            )
            .await,
            Ok(Ok(_))
        ) {
            continue;
        }
        let Some(path) = line
            .strip_prefix("GET ")
            .and_then(|v| v.split_whitespace().next())
            .filter(|s| s.starts_with("/auth/callback?"))
        else {
            continue;
        };
        let url = reqwest::Url::parse(&format!("http://127.0.0.1{path}"))?;
        let fields: HashMap<_, _> = url.query_pairs().into_owned().collect();
        if fields.get("state").map(String::as_str) != Some(state) {
            continue;
        }
        let _=socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nConnection: close\r\n\r\nReturn to Paper Aero to check the connection.").await;
        return Ok(fields);
    }
}
pub async fn connect(a: &App) -> Result<()> {
    let _lock = AUTH
        .try_lock()
        .context("An authorization is already in progress")?;
    let reg = registration(a)?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let redirect = format!("http://{}/auth/callback", listener.local_addr()?);
    let state = id();
    let nonce = id();
    let verifier = format!("{}{}", id(), id());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = reqwest::Url::parse("https://auth.openai.com/api/accounts/authorize")?;
    let prior = reg["client"].as_str();
    url.query_pairs_mut().extend_pairs([
        ("client_id", prior.unwrap_or("dynamic_agent_client")),
        ("ext_agent_host_id", field(&reg, "host")?),
        ("response_type", "code"),
        ("redirect_uri", &redirect),
        (
            "scope",
            "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        ),
        ("resource", RESOURCE),
        ("state", &state),
        ("nonce", &nonce),
        ("code_challenge_method", "S256"),
        ("code_challenge", &challenge),
    ]);
    if prior.is_none() {
        url.query_pairs_mut()
            .append_pair("agent_name_hint", "Paper Aero");
    }
    ensure!(
        Command::new("/usr/bin/open")
            .arg(url.as_str())
            .status()
            .await?
            .success(),
        "Cannot open browser"
    );
    let response = timeout(Duration::from_secs(300), callback(listener, &state))
        .await
        .context("Sign-in expired")??;
    ensure!(
        !response.contains_key("error"),
        "ChatGPT sign-in was declined"
    );
    let issued = response
        .get("client_id")
        .map(String::as_str)
        .or(prior)
        .context("Registration incomplete")?;
    ensure!(
        !issued.is_empty() && issued != "dynamic_agent_client" && prior.is_none_or(|c| c == issued),
        "Unexpected client"
    );
    let mut tokens: V = a
        .client
        .post(TOKEN)
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", issued),
            ("code", response.get("code").context("No code")?),
            ("code_verifier", &verifier),
            ("redirect_uri", &redirect),
            ("resource", RESOURCE),
        ])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let jwt = field(&tokens, "id_token")?;
    let header = decode_header(jwt)?;
    let keys: JwkSet = a
        .client
        .get("https://auth.openai.com/.well-known/jwks.json")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let key = keys
        .find(&header.kid.context("Missing signing key")?)
        .context("Unknown signing key")?;
    let mut rules = Validation::new(Algorithm::RS256);
    rules.set_issuer(&["https://auth.openai.com"]);
    rules.set_audience(&[issued]);
    rules.set_required_spec_claims(&["exp", "iss", "sub", "aud"]);
    let claims = decode::<V>(jwt, &DecodingKey::from_jwk(key)?, &rules)?.claims;
    let subject = field(&claims, "sub")?;
    ensure!(
        claims["nonce"] == nonce && reg["subject"].as_str().is_none_or(|s| s == subject),
        "Unexpected ChatGPT identity"
    );
    store(&reg, &mut tokens)?;
    a.change(
        "update chatgpt set active=1,client=?,subject=? where slot=1",
        [issued, subject],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn ignores_mismatched_state() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = tokio::spawn(callback(listener, "expected"));
        for state in ["invalid", "expected"] {
            let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
            s.write_all(
                format!("GET /auth/callback?state={state}&code={state} HTTP/1.1\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        }
        let response = timeout(Duration::from_secs(2), handler)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(response["code"], "expected");
    }
    #[test]
    fn identity_only_does_not_enable_inference() {
        let mut grant = json!({"scope":"openid profile email"});
        assert!(
            store(&V::Null, &mut grant)
                .unwrap_err()
                .to_string()
                .contains("not authorized")
        );
    }
}
