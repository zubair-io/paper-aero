//! The way into a home: its connection, and the key that says this computer may use it.
use crate::homes::Home;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    CertificateError, ClientConfig, ClientConnection, DigitallySignedStruct, SignatureScheme,
    StreamOwned,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use ureq::http::{Request, Response};
use ureq::tls::{RootCerts, TlsConfig};
use ureq::unversioned::resolver::DefaultResolver;
use ureq::unversioned::transport::{
    Buffers, ConnectionDetails, Connector, Either, LazyBuffers, NextTimeout, TcpConnector,
    Transport, TransportAdapter,
};
use ureq::{AsSendBody, Body};

/// The home sends something at least every 15 seconds while the app follows it. Quiet for longer
/// than this, the connection is gone, as after the computer slept.
const QUIET: Duration = Duration::from_secs(45);

/// What went wrong with a request.
#[derive(Debug)]
pub enum Trouble {
    /// The home doesn't know this computer, or no longer.
    SignedOut,
    /// The home said no, with a status and sometimes a sentence.
    Refused(u16, Option<String>),
    Unreachable(String),
}

/// What a home gave this computer to be let in with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Key {
    /// Nothing: the home is open to this computer, or it has yet to sign in.
    None,
    /// Good until the home takes it back.
    Lasting(String),
    /// Trades for a pass that runs out, and for the next key each time.
    Renewing(String),
}

const LASTING: &str = "lasting ";
const RENEWING: &str = "renewing ";

impl Key {
    /// How it is written in the system's keychain.
    pub fn written(&self) -> Option<String> {
        match self {
            Key::None => None,
            Key::Lasting(key) => Some(format!("{LASTING}{key}")),
            Key::Renewing(key) => Some(format!("{RENEWING}{key}")),
        }
    }

    pub fn from_written(words: &str) -> Self {
        if let Some(key) = words.strip_prefix(RENEWING) {
            return Key::Renewing(key.into());
        }
        words
            .strip_prefix(LASTING)
            .map_or(Key::None, |key| Key::Lasting(key.into()))
    }
}

/// What a home answers when it lets this computer in, or goes on doing so.
#[derive(Deserialize)]
pub struct Given {
    token: String,
    refresh: Option<String>,
}

impl Given {
    pub fn key(self) -> Key {
        self.refresh.map_or(Key::Lasting(self.token), Key::Renewing)
    }
}

pub struct Access {
    pub home: Home,
    agent: ureq::Agent,
    held: Mutex<Held>,
    /// Takes each new key, to be kept in the system's keychain.
    keep: Box<dyn Fn(&Key) + Send + Sync>,
    turned_away: AtomicBool,
}

struct Held {
    key: Key,
    pass: Option<String>,
}

impl Access {
    pub fn new(home: Home, key: Key, keep: impl Fn(&Key) + Send + Sync + 'static) -> Self {
        let agent = agent(home.print.as_deref());
        Self {
            home,
            agent,
            held: Mutex::new(Held { key, pass: None }),
            keep: Box::new(keep),
            turned_away: AtomicBool::new(false),
        }
    }

    /// Sends a request to the home's API, signed in. `path` starts after the API's own.
    pub fn send<B: AsSendBody + Clone>(
        &self,
        request: ureq::http::request::Builder,
        path: &str,
        body: B,
        wait: Wait,
    ) -> Result<Response<Body>, Trouble> {
        let url = format!("{}{path}", self.home.url(&self.home.paths.api));
        let answer = self.send_signed(request, &url, body, wait);
        if let Err(Trouble::SignedOut) = answer {
            self.turned_away.store(true, Ordering::Relaxed);
        }
        answer
    }

    /// Whether the home has said it doesn't know this computer. A stream that was already open
    /// goes on regardless.
    pub fn is_turned_away(&self) -> bool {
        self.turned_away.load(Ordering::Relaxed)
    }

    /// Has the home forget this computer, if it can.
    pub fn leave(&self) -> Result<(), Trouble> {
        let Some(leave) = &self.home.paths.leave else {
            return Ok(());
        };
        let request = Request::builder().method("POST");
        self.send_signed(request, &self.home.url(leave), (), Wait::AMinute)
            .map(|_| ())
    }

    fn send_signed<B: AsSendBody + Clone>(
        &self,
        request: ureq::http::request::Builder,
        url: &str,
        body: B,
        wait: Wait,
    ) -> Result<Response<Body>, Trouble> {
        let request = request
            .uri(url)
            .header("origin", &self.home.address)
            .body(())
            .map_err(|error| Trouble::Unreachable(error.to_string()))?;
        let pass = self.pass(None)?;
        let answer = self.send_with(&request, body.clone(), wait, pass.as_deref());
        match (answer, pass) {
            (Err(Trouble::SignedOut), Some(old)) => {
                let pass = self.pass(Some(&old))?;
                self.send_with(&request, body, wait, pass.as_deref())
            }
            (answer, _) => answer,
        }
    }

    fn send_with(
        &self,
        request: &Request<()>,
        body: impl AsSendBody,
        wait: Wait,
        pass: Option<&str>,
    ) -> Result<Response<Body>, Trouble> {
        let mut signed = Request::builder()
            .method(request.method())
            .uri(request.uri());
        for (name, value) in request.headers() {
            signed = signed.header(name, value);
        }
        if let Some(pass) = pass {
            signed = signed.header("authorization", format!("Bearer {pass}"));
        }
        let signed = signed
            .body(body)
            .map_err(|error| Trouble::Unreachable(error.to_string()))?;
        ask(&self.agent, signed, wait)
    }

    /// What to show the home. `refused` is one it didn't take, so a new one is needed.
    fn pass(&self, refused: Option<&str>) -> Result<Option<String>, Trouble> {
        // Held while a key is traded in: a key works once, so two threads must not both use it.
        let mut held = self.held();
        let refresh = match &held.key {
            Key::None => return Ok(None),
            Key::Lasting(_) if refused.is_some() => return Err(Trouble::SignedOut),
            Key::Lasting(token) => return Ok(Some(token.clone())),
            Key::Renewing(refresh) => refresh.clone(),
        };
        if held.pass.is_some() && held.pass.as_deref() != refused {
            return Ok(held.pass.clone());
        }
        let given = renew(&self.agent, &self.home, &refresh)?;
        held.pass = Some(given.token.clone());
        held.key = given.key();
        (self.keep)(&held.key);
        Ok(held.pass.clone())
    }

    fn held(&self) -> MutexGuard<'_, Held> {
        self.held.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn renew(agent: &ureq::Agent, home: &Home, refresh: &str) -> Result<Given, Trouble> {
    let request = Request::post(home.url(&home.paths.pair))
        .header("origin", &home.address)
        .header("content-type", "application/json")
        .body(serde_json::json!({ "refresh": refresh }).to_string())
        .map_err(|error| Trouble::Unreachable(error.to_string()))?;
    read(&mut ask(agent, request, Wait::AMinute)?)
}

/// How long to wait for the end of an answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wait {
    AMinute,
    /// For as long as the home keeps talking.
    WhileItTalks,
}

/// Sends one request. An answer that isn't a success is trouble.
pub fn ask(
    agent: &ureq::Agent,
    request: Request<impl AsSendBody>,
    wait: Wait,
) -> Result<Response<Body>, Trouble> {
    let configured = agent.configure_request(request).http_status_as_error(false);
    let request = match wait {
        Wait::AMinute => configured.timeout_global(Some(Duration::from_secs(60))),
        Wait::WhileItTalks => configured.timeout_per_read(Some(QUIET)),
    }
    .build();
    let mut answer = agent
        .run(request)
        .map_err(|error| Trouble::Unreachable(error.to_string()))?;
    #[derive(Deserialize)]
    struct Refusal {
        error: String,
    }
    match answer.status().as_u16() {
        200..=299 => Ok(answer),
        401 => Err(Trouble::SignedOut),
        status => {
            let refusal = answer.body_mut().read_json::<Refusal>();
            Err(Trouble::Refused(status, refusal.ok().map(|it| it.error)))
        }
    }
}

pub fn read<T: serde::de::DeserializeOwned>(answer: &mut Response<Body>) -> Result<T, Trouble> {
    answer
        .body_mut()
        .read_json()
        .map_err(|error| Trouble::Unreachable(error.to_string()))
}

/// `print` is the SHA-256 of the one certificate to accept. Without it, the system decides which
/// certificates are good.
pub fn agent(print: Option<&str>) -> ureq::Agent {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(10)))
        // A key goes to the home it is for and nowhere else.
        .max_redirects(0)
        .max_redirects_will_error(false)
        .user_agent(user_agent())
        .tls_config(
            TlsConfig::builder()
                .root_certs(RootCerts::PlatformVerifier)
                .unversioned_rustls_crypto_provider(provider.clone())
                .build(),
        );
    match print {
        None => config.build().new_agent(),
        Some(print) => ureq::Agent::with_parts(
            config.proxy(None).build(),
            ().chain(TcpConnector::default())
                .chain(Pinned::new(print, provider)),
            DefaultResolver::default(),
        ),
    }
}

pub fn computer() -> &'static str {
    match std::env::consts::OS {
        "macos" => "Mac",
        "windows" => "Windows",
        "ios" => "iPhone",
        _ => "Linux",
    }
}

fn user_agent() -> String {
    let system = match computer() {
        "Mac" => "Macintosh",
        other => other,
    };
    format!("PaperAero/{} ({system})", env!("CARGO_PKG_VERSION"))
}

/// Makes encrypted connections to a home that signed its own certificate, by knowing which one
/// that is.
#[derive(Debug)]
struct Pinned(Arc<ClientConfig>);

impl Pinned {
    fn new(print: &str, provider: Arc<CryptoProvider>) -> Self {
        let verifier = OnlyThisOne {
            print: print.to_ascii_lowercase(),
            provider: provider.clone(),
        };
        let config = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("the provider speaks TLS 1.2 and 1.3")
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(verifier))
            .with_no_client_auth();
        Self(Arc::new(config))
    }
}

impl<In: Transport> Connector<In> for Pinned {
    type Out = Either<In, Encrypted>;

    fn connect(
        &self,
        details: &ConnectionDetails,
        chained: Option<In>,
    ) -> Result<Option<Self::Out>, ureq::Error> {
        let Some(transport) = chained else {
            return Ok(None);
        };
        if !details.needs_tls() {
            return Err(ureq::Error::RequireHttpsOnly(details.uri.to_string()));
        }
        let host = details.uri.host().unwrap_or_default();
        let name = ServerName::try_from(host.trim_matches(['[', ']']).to_string())
            .map_err(|_| ureq::Error::HostNotFound)?;
        let mut conn = ClientConnection::new(self.0.clone(), name)?;
        let mut sock = TransportAdapter::new(transport.boxed(), details.current_time.clone());
        sock.set_timeout(details.timeout);
        conn.complete_io(&mut sock)?;
        Ok(Some(Either::B(Encrypted {
            buffers: LazyBuffers::new(
                details.config.input_buffer_size(),
                details.config.output_buffer_size(),
            ),
            stream: StreamOwned { conn, sock },
        })))
    }
}

struct Encrypted {
    buffers: LazyBuffers,
    stream: StreamOwned<ClientConnection, TransportAdapter>,
}

impl std::fmt::Debug for Encrypted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Encrypted")
    }
}

impl Transport for Encrypted {
    fn buffers(&mut self) -> &mut dyn Buffers {
        &mut self.buffers
    }

    fn transmit_output(&mut self, amount: usize, timeout: NextTimeout) -> Result<(), ureq::Error> {
        self.stream.get_mut().set_timeout(timeout);
        self.stream.write_all(&self.buffers.output()[..amount])?;
        Ok(())
    }

    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, ureq::Error> {
        self.stream.get_mut().set_timeout(timeout);
        let amount = self.stream.read(self.buffers.input_append_buf())?;
        self.buffers.input_appended(amount);
        Ok(amount > 0)
    }

    fn is_open(&mut self) -> bool {
        self.stream.get_mut().get_mut().is_open()
    }

    fn is_tls(&self) -> bool {
        true
    }
}

/// Accepts the certificate with this print, whoever signed it and whatever address it names.
#[derive(Debug)]
struct OnlyThisOne {
    print: String,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for OnlyThisOne {
    fn verify_server_cert(
        &self,
        certificate: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if print_of(certificate) == self.print {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(CertificateError::ApplicationVerificationFailure.into())
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.provider.signature_verification_algorithms;
        verify_tls12_signature(message, certificate, signature, algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let algorithms = &self.provider.signature_verification_algorithms;
        verify_tls13_signature(message, certificate, signature, algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn print_of(certificate: &[u8]) -> String {
    Sha256::digest(certificate)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::homes::Paths;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    /// Reads one request's head and body from a stream.
    pub fn hear(stream: &mut impl Read) -> String {
        let mut reader = BufReader::new(stream);
        let mut heard = String::new();
        while !heard.ends_with("\r\n\r\n") {
            if reader.read_line(&mut heard).unwrap_or(0) == 0 {
                return heard;
            }
        }
        let length = heard
            .lines()
            .find_map(|line| line.strip_prefix("content-length: "))
            .and_then(|length| length.parse().ok())
            .unwrap_or(0);
        let mut body = vec![0; length];
        reader.read_exact(&mut body).unwrap();
        heard + &String::from_utf8(body).unwrap()
    }

    pub fn answer(status: &str, body: &str) -> String {
        let length = body.len();
        format!("HTTP/1.1 {status}\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n{body}")
    }

    /// A home in small: a key works once and gives the next one, and only the newest pass gets in.
    fn renewing_home() -> Home {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let turn = Arc::new(Mutex::new(1));
        thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let turn = turn.clone();
                thread::spawn(move || {
                    let heard = hear(&mut stream);
                    let mut turn = turn.lock().unwrap();
                    let says = if heard.starts_with("POST /pair ") {
                        if heard.ends_with(&format!(r#"{{"refresh":"key{turn}"}}"#)) {
                            *turn += 1;
                            let pair = format!(r#"{{"token":"pass{turn}","refresh":"key{turn}"}}"#);
                            answer("200 OK", &pair)
                        } else {
                            answer("401 Unauthorized", "{}")
                        }
                    } else if heard.starts_with("GET /chat/open")
                        && heard.contains(&format!("authorization: Bearer pass{turn}\r\n"))
                    {
                        answer("200 OK", "7")
                    } else {
                        answer("401 Unauthorized", "{}")
                    };
                    stream.write_all(says.as_bytes()).unwrap();
                });
            }
        });
        Home {
            paths: Paths {
                api: "/chat".into(),
                pair: "/pair".into(),
                ..Paths::default()
            },
            ..Home::at(&address)
        }
    }

    fn open(access: &Access) -> Result<i64, Trouble> {
        read(&mut access.send(Request::builder(), "/open", (), Wait::AMinute)?)
    }

    #[test]
    fn a_key_is_used_once_however_many_ask_and_the_next_is_kept() {
        let (kept, keys) = mpsc::channel();
        let access = Access::new(renewing_home(), Key::Renewing("key1".into()), move |key| {
            kept.send(key.clone()).unwrap();
        });
        thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| assert_eq!(open(&access).unwrap(), 7));
            }
        });
        assert_eq!(
            keys.try_iter().collect::<Vec<_>>(),
            [Key::Renewing("key2".into())]
        );
        // The pass ran out: the home takes no more of it, and a new one is fetched.
        access.held().pass = Some("pass1".into());
        assert_eq!(open(&access).unwrap(), 7);
        assert_eq!(
            keys.try_iter().collect::<Vec<_>>(),
            [Key::Renewing("key3".into())]
        );
    }

    #[test]
    fn a_key_is_read_back_from_the_keychain_as_what_it_was() {
        for key in [Key::Lasting("a b".into()), Key::Renewing("c".into())] {
            assert_eq!(Key::from_written(&key.written().unwrap()), key);
        }
        assert_eq!(Key::from_written("something else"), Key::None);
    }

    #[test]
    fn a_home_that_took_the_key_back_signs_you_out() {
        let access = Access::new(renewing_home(), Key::Renewing("old".into()), |_| {});
        assert!(!access.is_turned_away());
        assert!(matches!(open(&access), Err(Trouble::SignedOut)));
        assert!(access.is_turned_away());
        let access = Access::new(renewing_home(), Key::None, |_| {});
        assert!(matches!(open(&access), Err(Trouble::SignedOut)));
    }

    #[test]
    fn only_the_certificate_from_the_link_is_accepted() {
        let made = rcgen::generate_simple_self_signed(["studio.local".into()]).unwrap();
        let print = print_of(made.cert.der());
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let key = made.signing_key.serialize_der().try_into().unwrap();
        let config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![made.cert.der().clone()], key)
            .unwrap();
        let config = Arc::new(config);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("https://{}", listener.local_addr().unwrap());
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let conn = rustls::ServerConnection::new(config.clone()).unwrap();
                let mut stream = StreamOwned::new(conn, stream);
                if hear(&mut stream).contains("authorization: Bearer key\r\n") {
                    let _ = stream.write_all(answer("200 OK", "7").as_bytes());
                    stream.conn.send_close_notify();
                    let _ = stream.flush();
                }
            }
        });
        let at = |address: &str, print: Option<String>| {
            let mut home = Home::at(address);
            home.print = print;
            open(&Access::new(home, Key::Lasting("key".into()), |_| {}))
        };
        assert_eq!(at(&address, Some(print.clone())).unwrap(), 7);
        let other = print_of(b"another");
        assert!(matches!(
            at(&address, Some(other)),
            Err(Trouble::Unreachable(_))
        ));
        assert!(matches!(at(&address, None), Err(Trouble::Unreachable(_))));
        let open = address.replace("https", "http");
        assert!(matches!(
            at(&open, Some(print)),
            Err(Trouble::Unreachable(_))
        ));
    }
}
