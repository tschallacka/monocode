use std::sync::Arc;
use std::time::Duration;

use postgres::config::SslMode;
use postgres::types::Type;
use postgres::{CancelToken, Config, Error, NoTls, SimpleQueryMessage};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{ring, verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use rustls_platform_verifier::BuilderVerifierExt;
use tokio_postgres_rustls::MakeRustlsConnect;

use super::client::{text_cell, Cancel, Cell, Client, Column, Failure, Limits, Rows, Target};
use super::sql;
use super::store::{Kind, Tls};

pub struct PostgresClient {
    client: postgres::Client,
    cancel: CancelToken,
    tls: Option<MakeRustlsConnect>,
    version: String,
}

fn failure(error: Error) -> Failure {
    match error.as_db_error() {
        Some(db) => {
            let mut text = format!("{} ({})", db.message(), db.code().code());
            for extra in [db.detail(), db.hint()].into_iter().flatten() {
                text += &format!("\n{extra}");
            }
            Failure::Refused(text)
        }
        None if error.is_closed() => Failure::Lost("The connection was closed.".into()),
        None => {
            let cause = std::error::Error::source(&error).map(|e| format!(": {e}"));
            Failure::Lost(format!("{error}{}", cause.unwrap_or_default()))
        }
    }
}

impl PostgresClient {
    pub fn open(target: &Target) -> Result<Self, String> {
        let details = &target.details;
        let socket = details
            .socket
            .as_deref()
            .filter(|_| target.tunnel_port.is_none());
        let (host, port) = match socket {
            // PostgreSQL names the folder; the file in it follows the port.
            Some(socket) => match socket.rsplit_once("/.s.PGSQL.") {
                Some((folder, port)) => (
                    folder.to_string(),
                    port.parse().unwrap_or_else(|_| details.port()),
                ),
                None => (socket.to_string(), details.port()),
            },
            None => target.address(),
        };
        let private = socket.is_some() || target.tunnel_port.is_some();
        let mut config = Config::new();
        config
            .host(&host)
            .port(port)
            .connect_timeout(Duration::from_secs(10))
            .application_name("MonoCode")
            .options("-c default_transaction_read_only=on");
        if !details.user.is_empty() {
            config.user(&details.user);
        }
        if let Some(password) = &target.password {
            config.password(password);
        }
        if let Some(database) = &details.database {
            config.dbname(database);
        }
        let tls = match details.tls {
            _ if private => None,
            Tls::Off => None,
            Tls::Prefer => Some(MakeRustlsConnect::new(unverified()?)),
            Tls::Verify => {
                config.ssl_mode(SslMode::Require);
                Some(MakeRustlsConnect::new(verified()?))
            }
        };
        let connected = match &tls {
            Some(tls) => config.connect(tls.clone()),
            None => {
                config.ssl_mode(SslMode::Disable);
                config.connect(NoTls)
            }
        };
        let mut client = connected.map_err(|e| failure(e).text())?;
        let version: String = client
            .query_one("SELECT current_setting('server_version')", &[])
            .and_then(|row| row.try_get(0))
            .map_err(|e| failure(e).text())?;
        Ok(Self {
            cancel: client.cancel_token(),
            client,
            tls,
            version: format!(
                "PostgreSQL {}",
                version.split_whitespace().next().unwrap_or_default()
            ),
        })
    }

    fn rows(&mut self, schema: Option<&str>, query: &str, limits: &Limits) -> Result<Rows, Error> {
        self.client.batch_execute(&format!(
            "BEGIN READ ONLY; SET LOCAL statement_timeout = {}",
            limits.time.as_millis()
        ))?;
        if let Some(schema) = schema {
            let path = sql::name(Kind::Postgres, schema);
            self.client
                .batch_execute(&format!("SET LOCAL search_path = {path}, public"))?;
        }
        // Only a single statement can be prepared, so what follows is one too.
        // The text protocol then gives every type the way the server writes it.
        let statement = self.client.prepare(query)?;
        let columns = statement
            .columns()
            .iter()
            .map(|column| Column {
                name: column.name().to_string(),
                kind: column.type_().name().to_string(),
                numeric: numeric(column.type_()),
            })
            .collect();
        let messages = if sql::has_cursor(query) {
            self.client
                .batch_execute(&format!("DECLARE monocode NO SCROLL CURSOR FOR {query}\n"))?;
            self.client
                .simple_query(&format!("FETCH {} FROM monocode", limits.rows + 1))?
        } else {
            self.client.simple_query(query)?
        };
        let mut rows = Rows::new(columns);
        for message in messages {
            if let SimpleQueryMessage::Row(row) = message {
                let cells = (0..row.len())
                    .map(|index| match row.get(index) {
                        Some(text) => text_cell(text.to_string(), limits),
                        None => Cell::Null,
                    })
                    .collect();
                if !rows.push(cells, limits) {
                    break;
                }
            }
        }
        Ok(rows)
    }
}

impl Client for PostgresClient {
    fn version(&self) -> &str {
        &self.version
    }

    fn run(&mut self, schema: Option<&str>, sql: &str, limits: &Limits) -> Result<Rows, Failure> {
        let rows = self.rows(schema, sql, limits);
        let _ = self.client.batch_execute("ROLLBACK");
        rows.map_err(failure)
    }

    fn canceller(&self) -> Cancel {
        let token = self.cancel.clone();
        let tls = self.tls.clone();
        Arc::new(move || {
            let _ = match &tls {
                Some(tls) => token.cancel_query(tls.clone()),
                None => token.cancel_query(NoTls),
            };
        })
    }

    fn spent(&self) -> bool {
        self.client.is_closed()
    }
}

fn numeric(kind: &Type) -> bool {
    [
        Type::INT2,
        Type::INT4,
        Type::INT8,
        Type::FLOAT4,
        Type::FLOAT8,
        Type::NUMERIC,
        Type::OID,
        Type::MONEY,
    ]
    .contains(kind)
}

fn config() -> Result<rustls::ConfigBuilder<ClientConfig, rustls::WantsVerifier>, String> {
    ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())
}

fn verified() -> Result<ClientConfig, String> {
    Ok(config()?
        .with_platform_verifier()
        .map_err(|e| e.to_string())?
        .with_no_client_auth())
}

fn unverified() -> Result<ClientConfig, String> {
    Ok(config()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AnyCertificate(ring::default_provider())))
        .with_no_client_auth())
}

/// Encryption without knowing the server, like every client's default mode.
#[derive(Debug)]
struct AnyCertificate(CryptoProvider);

impl ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signed: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            cert,
            signed,
            &self.0.signature_verification_algorithms,
        )
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signed: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            signed,
            &self.0.signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}
