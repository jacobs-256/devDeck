//! MQTT client for the built-in MQTT tool.
//!
//! Built-in tools run in the trusted renderer, so this uses plain Tauri commands
//! rather than the plugin capability broker. Sessions are capped, URLs are
//! validated (mqtt/mqtts only), and every event is pushed to the renderer as
//! JSON so the UI can show a live message log.

use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, Mutex};

use base64::Engine;
use devdeck_contract::DevDeckError;
use rumqttc::tokio_rustls::rustls::client::danger::{
    HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier,
};
use rumqttc::tokio_rustls::rustls::crypto::{
    verify_tls12_signature, verify_tls13_signature, WebPkiSupportedAlgorithms,
};
use rumqttc::tokio_rustls::rustls::pki_types::{
    CertificateDer, PrivateKeyDer, ServerName, UnixTime,
};
use rumqttc::tokio_rustls::rustls::{
    ClientConfig, DigitallySignedStruct, Error as RustlsError, RootCertStore, SignatureScheme,
};
use rumqttc::{
    AsyncClient, Event, Incoming, MqttOptions, NetworkOptions, QoS, TlsConfiguration, Transport,
};
use rustls_pemfile::{certs, read_one, Item};
use serde::Serialize;
use url::Url;

use crate::socket::EventSink;

const MAX_SESSIONS: usize = 8;
const MAX_TOPIC_LEN: usize = 512;
const MAX_PAYLOAD_BYTES: usize = 256 * 1024;

/// Event pushed to the renderer on `tool-mqtt`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttEvent {
    pub session_id: String,
    /// connected | message | subscribed | disconnected | error
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qos: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retain: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// Renderer connection id. Present so the UI can match events that arrive
    /// before it has stored the host session id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
}

impl MqttEvent {
    fn new(session_id: &str, event: &str) -> Self {
        Self {
            session_id: session_id.to_string(),
            event: event.to_string(),
            topic: None,
            payload: None,
            qos: None,
            retain: None,
            message: None,
            connection_id: None,
        }
    }
}

/// Optional TLS and session settings for [`MqttManager::connect`].
#[derive(Debug, Clone, Default)]
pub struct MqttConnectOptions {
    pub connection_id: Option<String>,
    pub connect_timeout_secs: Option<u64>,
    pub clean_session: Option<bool>,
    /// `false` skips server certificate verification. Defaults to verifying.
    pub verify_server_cert: Option<bool>,
    pub alpn: Option<String>,
    pub ca_pem: Option<String>,
    pub client_cert_pem: Option<String>,
    pub client_key_pem: Option<String>,
    pub ca_data_b64: Option<String>,
    pub client_cert_data_b64: Option<String>,
    pub client_key_data_b64: Option<String>,
}

struct Session {
    client: AsyncClient,
    task: tokio::task::JoinHandle<()>,
}

/// Owns MQTT sessions for the app.
pub struct MqttManager {
    sessions: Mutex<HashMap<String, Session>>,
    emit: EventSink,
}

impl std::fmt::Debug for MqttManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MqttManager").finish_non_exhaustive()
    }
}

fn parse_broker(raw: &str) -> Result<(String, u16, bool), DevDeckError> {
    let url = Url::parse(raw.trim())
        .map_err(|err| DevDeckError::InvalidArgument(format!("invalid broker URL: {err}")))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(DevDeckError::InvalidArgument(
            "put credentials in the username/password fields, not the URL".to_string(),
        ));
    }

    let (host, port, tls) = match url.scheme() {
        "mqtt" => (
            url.host_str()
                .ok_or_else(|| DevDeckError::InvalidArgument("broker URL has no host".to_string()))?
                .to_string(),
            url.port().unwrap_or(1883),
            false,
        ),
        "mqtts" => (
            url.host_str()
                .ok_or_else(|| DevDeckError::InvalidArgument("broker URL has no host".to_string()))?
                .to_string(),
            url.port().unwrap_or(8883),
            true,
        ),
        other => {
            return Err(DevDeckError::InvalidArgument(format!(
                "broker URL must use mqtt:// or mqtts://, got '{other}'"
            )))
        }
    };

    if url.path() != "/" && !url.path().is_empty() {
        return Err(DevDeckError::InvalidArgument(
            "broker URL must not contain a path".to_string(),
        ));
    }

    Ok((host, port, tls))
}

fn parse_qos(value: Option<u8>) -> Result<QoS, DevDeckError> {
    match value.unwrap_or(0) {
        0 => Ok(QoS::AtMostOnce),
        1 => Ok(QoS::AtLeastOnce),
        2 => Ok(QoS::ExactlyOnce),
        other => Err(DevDeckError::InvalidArgument(format!(
            "QoS must be 0, 1, or 2 (got {other})"
        ))),
    }
}

fn validate_topic(topic: &str) -> Result<&str, DevDeckError> {
    let trimmed = topic.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TOPIC_LEN || trimmed.contains('\0') {
        return Err(DevDeckError::InvalidArgument(
            "topic must be 1-512 characters and contain no NUL bytes".to_string(),
        ));
    }
    Ok(trimmed)
}

impl MqttManager {
    pub fn new(emit: EventSink) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            emit,
        }
    }

    fn session(&self, session_id: &str) -> Result<AsyncClient, DevDeckError> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| DevDeckError::Internal("MQTT session lock poisoned".to_string()))?;
        sessions
            .get(session_id)
            .map(|session| session.client.clone())
            .ok_or_else(|| DevDeckError::NotFound(format!("unknown MQTT session '{session_id}'")))
    }

    fn reap_finished(&self) -> Result<(), DevDeckError> {
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| DevDeckError::Internal("MQTT session lock poisoned".to_string()))?;
        sessions.retain(|_, session| !session.task.is_finished());
        Ok(())
    }

    pub async fn connect(
        &self,
        broker: &str,
        client_id: &str,
        username: Option<&str>,
        password: Option<&str>,
        keep_alive_secs: u16,
        tls_options: &MqttConnectOptions,
    ) -> Result<String, DevDeckError> {
        self.reap_finished()?;
        {
            let sessions = self
                .sessions
                .lock()
                .map_err(|_| DevDeckError::Internal("MQTT session lock poisoned".to_string()))?;
            if sessions.len() >= MAX_SESSIONS {
                return Err(DevDeckError::denied(format!(
                    "at most {MAX_SESSIONS} MQTT sessions can be open at once"
                )));
            }
        }

        let (host, port, tls) = parse_broker(broker)?;
        let client_id = if client_id.trim().is_empty() {
            format!("devdeck-{}", uuid::Uuid::new_v4().simple())
        } else {
            client_id.trim().to_string()
        };
        if client_id.len() > 128 {
            return Err(DevDeckError::InvalidArgument(
                "client id must be at most 128 characters".to_string(),
            ));
        }

        let mut options = MqttOptions::new(client_id, host, port);
        options.set_keep_alive(std::time::Duration::from_secs(
            keep_alive_secs.clamp(5, 300) as u64,
        ));
        options.set_clean_session(tls_options.clean_session.unwrap_or(true));
        options.set_max_packet_size(MAX_PAYLOAD_BYTES, MAX_PAYLOAD_BYTES);
        if tls {
            options.set_transport(build_tls_transport(tls_options)?);
        }
        if let Some(username) = username.filter(|value| !value.is_empty()) {
            options.set_credentials(username, password.unwrap_or(""));
        }

        let (client, mut eventloop) = AsyncClient::new(options, 64);
        if let Some(timeout) = tls_options.connect_timeout_secs {
            let mut network = NetworkOptions::new();
            network.set_connection_timeout(timeout.clamp(1, 120));
            eventloop.set_network_options(network);
        }
        let session_id = uuid::Uuid::new_v4().to_string();
        let emit = self.emit.clone();
        let sid = session_id.clone();
        let connection_id = tls_options.connection_id.clone();

        let task = tokio::spawn(async move {
            let send = |mut event: MqttEvent| {
                event.connection_id = connection_id.clone();
                emit_event(&emit, event);
            };
            loop {
                match eventloop.poll().await {
                    Ok(Event::Incoming(Incoming::ConnAck(_))) => {
                        send(MqttEvent::new(&sid, "connected"));
                    }
                    Ok(Event::Incoming(Incoming::SubAck(ack))) => {
                        let mut event = MqttEvent::new(&sid, "subscribed");
                        event.message = Some(format!(
                            "subscription acknowledged ({:?})",
                            ack.return_codes
                        ));
                        send(event);
                    }
                    Ok(Event::Incoming(Incoming::Publish(publish))) => {
                        let mut event = MqttEvent::new(&sid, "message");
                        event.topic = Some(publish.topic);
                        event.payload = Some(String::from_utf8_lossy(&publish.payload).to_string());
                        event.retain = Some(publish.retain);
                        event.qos = Some(match publish.qos {
                            QoS::AtMostOnce => 0,
                            QoS::AtLeastOnce => 1,
                            QoS::ExactlyOnce => 2,
                        });
                        send(event);
                    }
                    Ok(Event::Incoming(Incoming::Disconnect)) => {
                        send(MqttEvent::new(&sid, "disconnected"));
                        break;
                    }
                    Ok(_) => {}
                    Err(err) => {
                        let mut event = MqttEvent::new(&sid, "error");
                        event.message = Some(err.to_string());
                        send(event);
                        break;
                    }
                }
            }
        });

        self.sessions
            .lock()
            .map_err(|_| DevDeckError::Internal("MQTT session lock poisoned".to_string()))?
            .insert(session_id.clone(), Session { client, task });

        Ok(session_id)
    }

    pub async fn subscribe(
        &self,
        session_id: &str,
        topic: &str,
        qos: Option<u8>,
    ) -> Result<(), DevDeckError> {
        let topic = validate_topic(topic)?;
        let qos = parse_qos(qos)?;
        self.session(session_id)?
            .subscribe(topic, qos)
            .await
            .map_err(|err| DevDeckError::Internal(format!("subscribe failed: {err}")))
    }

    pub async fn publish(
        &self,
        session_id: &str,
        topic: &str,
        payload: &str,
        qos: Option<u8>,
        retain: bool,
    ) -> Result<(), DevDeckError> {
        let topic = validate_topic(topic)?;
        if payload.len() > MAX_PAYLOAD_BYTES {
            return Err(DevDeckError::InvalidArgument(
                "payload is larger than 256 KiB".to_string(),
            ));
        }
        self.session(session_id)?
            .publish(topic, parse_qos(qos)?, retain, payload.as_bytes())
            .await
            .map_err(|err| DevDeckError::Internal(format!("publish failed: {err}")))
    }

    pub async fn disconnect(&self, session_id: &str) -> Result<(), DevDeckError> {
        let session = self
            .sessions
            .lock()
            .map_err(|_| DevDeckError::Internal("MQTT session lock poisoned".to_string()))?
            .remove(session_id)
            .ok_or_else(|| {
                DevDeckError::NotFound(format!("unknown MQTT session '{session_id}'"))
            })?;

        let _ = session.client.disconnect().await;
        session.task.abort();
        Ok(())
    }
}

fn emit_event(emit: &EventSink, event: MqttEvent) {
    if let Ok(value) = serde_json::to_value(&event) {
        emit(value);
    }
}

const STANDARD: base64::engine::general_purpose::GeneralPurpose =
    base64::engine::general_purpose::STANDARD;

fn material_bytes(
    pem: Option<&str>,
    encoded: Option<&str>,
    label: &str,
) -> Result<Option<Vec<u8>>, DevDeckError> {
    if let Some(pem) = pem.map(str::trim).filter(|value| !value.is_empty()) {
        return Ok(Some(pem.as_bytes().to_vec()));
    }
    let Some(encoded) = encoded.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if encoded.contains("-----BEGIN") {
        return Ok(Some(encoded.as_bytes().to_vec()));
    }
    let compact: String = encoded.chars().filter(|ch| !ch.is_whitespace()).collect();
    STANDARD
        .decode(compact)
        .map(Some)
        .map_err(|err| DevDeckError::InvalidArgument(format!("invalid {label} encoding: {err}")))
}

fn looks_like_pem(bytes: &[u8]) -> bool {
    bytes
        .windows(b"-----BEGIN".len())
        .any(|window| window == b"-----BEGIN")
}

fn parse_certs(bytes: &[u8], label: &str) -> Result<Vec<CertificateDer<'static>>, DevDeckError> {
    let looks_pem = looks_like_pem(bytes);
    if looks_pem {
        let parsed = certs(&mut Cursor::new(bytes))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| DevDeckError::InvalidArgument(format!("invalid {label} PEM: {err}")))?;
        if parsed.is_empty() {
            return Err(DevDeckError::InvalidArgument(format!(
                "{label} does not contain a certificate"
            )));
        }
        return Ok(parsed);
    }
    if bytes.is_empty() {
        return Err(DevDeckError::InvalidArgument(format!("{label} is empty")));
    }
    Ok(vec![CertificateDer::from(bytes.to_vec())])
}

fn parse_private_key(bytes: &[u8]) -> Result<PrivateKeyDer<'static>, DevDeckError> {
    if bytes.windows(9).any(|window| window == b"ENCRYPTED") {
        return Err(DevDeckError::InvalidArgument(
            "encrypted private keys are not supported; export an unencrypted PEM key".to_string(),
        ));
    }
    let mut reader = Cursor::new(bytes);
    loop {
        match read_one(&mut reader).map_err(|err| {
            DevDeckError::InvalidArgument(format!("invalid private key PEM: {err}"))
        })? {
            Some(Item::Pkcs8Key(key)) => return Ok(key.into()),
            Some(Item::Pkcs1Key(key)) => return Ok(key.into()),
            Some(Item::Sec1Key(key)) => return Ok(key.into()),
            Some(_) => {}
            None => {
                return Err(DevDeckError::InvalidArgument(
                    "private key must be an unencrypted PEM (PKCS#8, PKCS#1, or SEC1)".to_string(),
                ))
            }
        }
    }
}

fn parse_alpn(raw: &str) -> Vec<Vec<u8>> {
    raw.split([',', ' '])
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.as_bytes().to_vec())
        .collect()
}

fn build_tls_transport(options: &MqttConnectOptions) -> Result<Transport, DevDeckError> {
    let ca = material_bytes(
        options.ca_pem.as_deref(),
        options.ca_data_b64.as_deref(),
        "CA certificate",
    )?;
    let client_cert = material_bytes(
        options.client_cert_pem.as_deref(),
        options.client_cert_data_b64.as_deref(),
        "client certificate",
    )?;
    let client_key = material_bytes(
        options.client_key_pem.as_deref(),
        options.client_key_data_b64.as_deref(),
        "client key",
    )?;
    if client_cert.is_some() != client_key.is_some() {
        return Err(DevDeckError::InvalidArgument(
            "client certificate and private key must be provided together".to_string(),
        ));
    }

    let mut roots = RootCertStore::empty();
    if let Some(ca) = ca.as_deref() {
        let parsed = parse_certs(ca, "CA certificate")?;
        for cert in parsed {
            roots.add(cert).map_err(|err| {
                DevDeckError::InvalidArgument(format!("CA certificate was rejected: {err}"))
            })?;
        }
    } else {
        let native = rustls_native_certs::load_native_certs();
        let (added, _) = roots.add_parsable_certificates(native.certs);
        if added == 0 {
            return Err(DevDeckError::Internal(
                "no system CA certificates are available; select a CA file".to_string(),
            ));
        }
    }

    let provider = Arc::new(rumqttc::tokio_rustls::rustls::crypto::aws_lc_rs::default_provider());
    let builder = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|err| {
            DevDeckError::Internal(format!("TLS provider rejected protocol versions: {err}"))
        })?
        .with_root_certificates(roots);
    let mut config =
        if let (Some(cert), Some(key)) = (client_cert.as_deref(), client_key.as_deref()) {
            let chain = parse_certs(cert, "client certificate")?;
            let key = parse_private_key(key)?;
            builder.with_client_auth_cert(chain, key).map_err(|err| {
                DevDeckError::InvalidArgument(format!("invalid client certificate or key: {err}"))
            })?
        } else {
            builder.with_no_client_auth()
        };

    if options.verify_server_cert == Some(false) {
        config
            .dangerous()
            .set_certificate_verifier(Arc::new(InsecureServerVerifier::new()));
    }
    if let Some(alpn) = options
        .alpn
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        config.alpn_protocols = parse_alpn(alpn);
    }
    Ok(Transport::tls_with_config(TlsConfiguration::from(config)))
}

#[derive(Clone, Copy)]
struct InsecureServerVerifier {
    algorithms: WebPkiSupportedAlgorithms,
}

impl InsecureServerVerifier {
    fn new() -> Self {
        Self {
            algorithms: rumqttc::tokio_rustls::rustls::crypto::aws_lc_rs::default_provider()
                .signature_verification_algorithms,
        }
    }
}

impl std::fmt::Debug for InsecureServerVerifier {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("InsecureServerVerifier")
    }
}

impl ServerCertVerifier for InsecureServerVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

/// Exposed for tests: validate a broker URL without connecting.
pub fn validate_broker(raw: &str) -> Result<String, DevDeckError> {
    let (host, port, tls) = parse_broker(raw)?;
    Ok(format!(
        "{}://{host}:{port}",
        if tls { "mqtts" } else { "mqtt" }
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn manager() -> MqttManager {
        MqttManager::new(Arc::new(|_| {}))
    }

    #[test]
    fn parses_broker_urls() {
        assert_eq!(
            validate_broker("mqtt://localhost").unwrap(),
            "mqtt://localhost:1883"
        );
        assert_eq!(
            validate_broker("mqtts://broker.example.com:8883").unwrap(),
            "mqtts://broker.example.com:8883"
        );
        assert_eq!(
            parse_broker("mqtt://127.0.0.1:1884").unwrap(),
            ("127.0.0.1".into(), 1884, false)
        );
    }

    #[test]
    fn rejects_invalid_broker_urls() {
        for url in [
            "http://localhost",
            "ws://localhost",
            "mqtt://user:pass@localhost",
            "mqtt://localhost/path",
            "not a url",
            "mqtt://",
        ] {
            assert!(validate_broker(url).is_err(), "{url}");
        }
    }

    #[test]
    fn validates_topics_and_qos() {
        assert!(validate_topic("sensors/+/temp").is_ok());
        assert!(validate_topic("").is_err());
        assert!(validate_topic(&"x".repeat(600)).is_err());
        assert!(parse_qos(Some(0)).is_ok());
        assert!(parse_qos(Some(2)).is_ok());
        assert!(parse_qos(Some(3)).is_err());
    }

    #[test]
    fn builds_tls_with_custom_ca_and_client_auth() {
        let ca_key = rcgen::KeyPair::generate().unwrap();
        let mut ca_params = rcgen::CertificateParams::new(vec!["DevDeck Test CA".into()]).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca = ca_params.self_signed(&ca_key).unwrap();
        let client_key = rcgen::KeyPair::generate().unwrap();
        let client_params = rcgen::CertificateParams::new(vec!["device.example".into()]).unwrap();
        let issuer = rcgen::Issuer::from_ca_cert_pem(&ca.pem(), ca_key).unwrap();
        let client = client_params.signed_by(&client_key, &issuer).unwrap();

        let transport = build_tls_transport(&MqttConnectOptions {
            ca_pem: Some(ca.pem()),
            client_cert_pem: Some(client.pem()),
            client_key_pem: Some(client_key.serialize_pem()),
            verify_server_cert: Some(true),
            alpn: Some("mqtt".into()),
            ..MqttConnectOptions::default()
        })
        .unwrap();
        assert!(matches!(transport, Transport::Tls(_)));
    }

    #[test]
    fn rejects_a_client_certificate_without_its_key() {
        let error = match build_tls_transport(&MqttConnectOptions {
            client_cert_pem: Some(
                "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n".into(),
            ),
            ..MqttConnectOptions::default()
        }) {
            Err(error) => error,
            Ok(_) => panic!("client certificate without a key should be rejected"),
        };
        assert_eq!(error.code(), "invalid_argument");
    }

    #[test]
    fn session_operations_require_a_connection() {
        let manager = manager();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        assert_eq!(
            runtime
                .block_on(manager.publish("missing", "t", "p", Some(0), false))
                .unwrap_err()
                .code(),
            "not_found"
        );
        assert_eq!(
            runtime
                .block_on(manager.disconnect("missing"))
                .unwrap_err()
                .code(),
            "not_found"
        );
    }
}
