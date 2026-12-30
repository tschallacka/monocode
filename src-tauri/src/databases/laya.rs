//! Laya, a classifier that runs on this computer, judges whether a column holds
//! personal data. MonoCode starts a server of its own when an agent first needs
//! one, on a port nobody else knows of: what goes there is customer data, so it
//! never goes to a server that merely happens to listen.
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use super::lock;
use super::privacy::Sample;

/// Laya holds about half a gigabyte or more, so it goes when nobody asks.
const IDLE: Duration = Duration::from_secs(15 * 60);
/// One that could not start is not tried again at every query.
const RETRY: Duration = Duration::from_secs(60);
/// Laya reads a limited amount of text and is surer of a little at a time.
const VALUES: usize = 4;
const CHARS: usize = 200;
/// Questions per request, so that one request stays short.
const QUESTIONS: usize = 24;
/// From here on the kinds of personal data together count as personal. A bit low:
/// a column hidden for nothing is better than one that should have been. Chosen
/// with `laya_and_the_rules_together` in the tests.
const CUT: f64 = 0.45;

pub struct Laya {
    server: Mutex<State>,
    find: fn() -> Option<Program>,
}

#[derive(Default)]
struct State {
    server: Option<Server>,
    failed: Option<(Instant, String)>,
}

struct Server {
    child: Child,
    /// The server ends when this closes, also when MonoCode itself crashed.
    _alive: Option<ChildStdin>,
    port: u16,
    key: String,
    ready: bool,
    used: Instant,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Program {
    pub shown: String,
    program: PathBuf,
    script: Option<PathBuf>,
}

/// The checkout of Laya's server with its environment, or `laya-server`.
pub fn find() -> Option<Program> {
    let home = crate::fs::expand_home("~");
    ["git/laya-dev", "laya-dev", "tools/laya"]
        .iter()
        .find_map(|folder| {
            let folder = home.join(folder);
            let script = folder.join("laya_server.py");
            let python = folder.join(if cfg!(windows) {
                ".venv/Scripts/python.exe"
            } else {
                ".venv/bin/python"
            });
            (script.is_file() && python.is_file()).then(|| Program {
                shown: folder.to_string_lossy().into_owned(),
                program: python,
                script: Some(script),
            })
        })
        .or_else(|| {
            let program = crate::harness::resolve_gui_binary("laya-server")?;
            Some(Program {
                shown: program.to_string_lossy().into_owned(),
                program,
                script: None,
            })
        })
}

impl Laya {
    pub fn new(find: fn() -> Option<Program>) -> Self {
        Self {
            server: Mutex::default(),
            find,
        }
    }

    /// Starts Laya if it is not running, without waiting for it.
    pub fn warm(&self) -> Result<(), String> {
        let mut state = lock(&self.server);
        if let Some(server) = &mut state.server {
            if matches!(server.child.try_wait(), Ok(None)) {
                server.used = Instant::now();
                return Ok(());
            }
            state.server = None;
        }
        if let Some((when, problem)) = &state.failed {
            if when.elapsed() < RETRY {
                return Err(problem.clone());
            }
        }
        let started = (self.find)()
            .ok_or_else(|| "The classifier Laya is not installed.".to_string())
            .and_then(|program| start(&program));
        match started {
            Ok(server) => {
                state.failed = None;
                state.server = Some(server);
                Ok(())
            }
            Err(problem) => {
                state.failed = Some((Instant::now(), problem.clone()));
                Err(problem)
            }
        }
    }

    pub fn tidy(&self) {
        let mut state = lock(&self.server);
        if state
            .server
            .as_ref()
            .is_some_and(|server| server.used.elapsed() > IDLE)
        {
            state.server = None;
        }
    }

    pub fn stop(&self) {
        lock(&self.server).server = None;
    }

    /// Whether each sample holds personal data, answered before `deadline`.
    pub fn judge(&self, samples: &[Sample], deadline: Instant) -> Result<Vec<bool>, String> {
        self.warm()?;
        let (port, key) = self.ready(deadline)?;
        let scores = ask(port, &key, samples, deadline)?;
        Ok(scores.into_iter().map(|score| score >= CUT).collect())
    }

    /// Waits until the model is loaded.
    fn ready(&self, deadline: Instant) -> Result<(u16, String), String> {
        loop {
            let port = {
                let mut state = lock(&self.server);
                let server = state.server.as_mut().ok_or("Laya was stopped.")?;
                if !matches!(server.child.try_wait(), Ok(None)) {
                    let problem = "The classifier Laya stopped while it was starting.".to_string();
                    state.server = None;
                    state.failed = Some((Instant::now(), problem.clone()));
                    return Err(problem);
                }
                if server.ready {
                    return Ok((server.port, server.key.clone()));
                }
                server.port
            };
            let health = ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(1))
                .build()
                .get(&format!("http://127.0.0.1:{port}/health"))
                .call();
            if health.is_ok() {
                if let Some(server) = &mut lock(&self.server).server {
                    server.ready |= server.port == port;
                }
                continue;
            }
            if Instant::now() + Duration::from_millis(200) > deadline {
                return Err(
                    "The classifier Laya is still starting. Run the query again in a moment."
                        .into(),
                );
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

fn start(program: &Program) -> Result<Server, String> {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map_err(|e| e.to_string())?
        .port();
    let key = uuid::Uuid::new_v4().to_string();
    let mut command = if cfg!(windows) {
        Command::new(&program.program)
    } else {
        // The shell becomes the server; what it leaves behind ends the server
        // when the pipe closes.
        let mut shell = Command::new("/bin/sh");
        shell.args([
            "-c",
            "exec 3<&0; (cat <&3 >/dev/null; kill $$) 2>/dev/null & exec \"$@\" 3<&- </dev/null",
            "laya",
        ]);
        shell.arg(&program.program);
        shell
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // No console window.
    }
    let mut child = command
        .args(&program.script)
        .env("PATH", crate::harness::gui_search_path())
        .env("LAYA_HOST", "127.0.0.1")
        .env("LAYA_PORT", port.to_string())
        .env("LAYA_API_KEY", &key)
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("The classifier Laya did not start: {e}"))?;
    Ok(Server {
        _alive: child.stdin.take(),
        child,
        port,
        key,
        ready: false,
        used: Instant::now(),
    })
}

/// One question about a few values. The kinds were worded with made-up data;
/// asking for a kind works far better than asking whether something is personal.
fn question(column: &str, values: &[String]) -> Value {
    let values: Vec<String> = values
        .iter()
        .map(|value| value.chars().take(CHARS).collect())
        .collect();
    json!({
        "type": "choice",
        "instructions": "What is in this database column?",
        "state": {"column": column, "values": values},
        "criteria": {
            "person name": "first, last or full name of a person",
            "contact": "email address, phone number, username, ip address",
            "address": "street, house number, postcode, city",
            "private note": "message or remark that mentions a person",
            "product": "product, category, brand, color, size",
            "technical": "setting, path, code, table, class, status, error",
            "website text": "title, description or page text",
        },
    })
}

const PERSONAL: [&str; 4] = ["person name", "contact", "address", "private note"];

/// How likely each sample holds personal data, going by its worst part.
fn ask(port: u16, key: &str, samples: &[Sample], deadline: Instant) -> Result<Vec<f64>, String> {
    let questions: Vec<(usize, Value)> = samples
        .iter()
        .enumerate()
        .flat_map(|(at, sample)| {
            sample
                .values
                .chunks(VALUES)
                .map(move |values| (at, question(&sample.column, values)))
        })
        .collect();
    let mut scores = vec![0.0f64; samples.len()];
    for part in questions.chunks(QUESTIONS) {
        let left = deadline
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())
            .ok_or("The classifier Laya took too long. Ask for fewer columns or rows.")?;
        let named: Map<String, Value> = part
            .iter()
            .enumerate()
            .map(|(index, (_, question))| (index.to_string(), question.clone()))
            .collect();
        let answer = ureq::AgentBuilder::new()
            .timeout(left)
            .build()
            .post(&format!("http://127.0.0.1:{port}/v1/systemone"))
            .set("Authorization", &format!("Bearer {key}"))
            .set("Content-Type", "application/json")
            .send_string(&json!({"questions": named}).to_string())
            .map_err(|error| match error {
                ureq::Error::Status(status, _) => {
                    format!("The classifier Laya answered with error {status}.")
                }
                ureq::Error::Transport(_) => "The classifier Laya did not answer in time.".into(),
            })?
            .into_string()
            .map_err(|_| "The classifier Laya did not answer in time.")?;
        let answer: Value = serde_json::from_str(&answer)
            .map_err(|_| "The classifier Laya gave an unreadable answer.")?;
        for (index, (at, _)) in part.iter().enumerate() {
            let chances = answer["answers"][index.to_string()]["probabilities"]
                .as_object()
                .ok_or("The classifier Laya gave an incomplete answer.")?;
            let score = PERSONAL
                .iter()
                .filter_map(|kind| chances.get(*kind)?.as_f64())
                .sum::<f64>();
            scores[*at] = scores[*at].max(score);
        }
    }
    Ok(scores)
}

#[cfg(test)]
mod tests {
    use super::super::privacy::{self, tests::rows};
    use super::super::store::Kind;
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};

    fn sample(column: &str, values: &[&str]) -> Sample {
        Sample {
            column: column.into(),
            values: values.iter().map(|value| value.to_string()).collect(),
        }
    }

    /// Answers one request and gives back what was asked.
    fn answers(body: fn(&Value) -> Value) -> (u16, std::thread::JoinHandle<(String, Value)>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let served = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let (mut head, mut length) = (String::new(), 0);
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.trim().is_empty() {
                    break;
                }
                if let Some(value) = line.to_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                head.push_str(&line);
            }
            let mut asked = vec![0; length];
            reader.read_exact(&mut asked).unwrap();
            let asked: Value = serde_json::from_slice(&asked).unwrap();
            let body = body(&asked).to_string();
            write!(
                reader.into_inner(),
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            (head, asked)
        });
        (port, served)
    }

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(5)
    }

    #[test]
    fn a_column_is_as_personal_as_its_worst_values() {
        let (port, served) = answers(|_| {
            json!({"answers": {
                "0": {"probabilities": {"product": 0.9, "address": 0.1}},
                "1": {"probabilities": {"person name": 0.4, "contact": 0.3, "product": 0.3}},
                "2": {"probabilities": {"technical": 1.0}},
            }})
        });
        let samples = [
            sample("a", &["1", "2", "3", "4", "5"]),
            sample("b", &[&"é".repeat(500)]),
        ];
        let scores = ask(port, "secret", &samples, soon()).unwrap();
        assert!(
            (scores[0] - 0.7).abs() < 1e-9 && scores[1] == 0.0,
            "{scores:?}"
        );
        let (head, asked) = served.join().unwrap();
        assert!(head.contains("Bearer secret"), "{head}");
        assert_eq!(asked["questions"]["1"]["state"]["values"], json!(["5"]));
        let long = asked["questions"]["2"]["state"]["values"][0].as_str();
        assert_eq!(long.unwrap().chars().count(), CHARS);
    }

    #[test]
    fn half_an_answer_is_none() {
        let (port, served) = answers(|_| json!({"answers": {}}));
        assert!(ask(port, "", &[sample("a", &["1"])], soon()).is_err());
        served.join().unwrap();
        let late = ask(port, "", &[sample("a", &["1"])], Instant::now());
        assert!(late.unwrap_err().contains("too long"));
    }

    #[test]
    fn says_why_there_is_no_judgement() {
        let none = Laya::new(|| None);
        let problem = none.judge(&[sample("a", &["1"])], soon()).unwrap_err();
        assert!(problem.contains("not installed"), "{problem}");
        #[cfg(unix)]
        {
            let broken = Laya::new(|| {
                Some(Program {
                    shown: String::new(),
                    program: "/usr/bin/false".into(),
                    script: None,
                })
            });
            for _ in 0..2 {
                let problem = broken.judge(&[sample("a", &["1"])], soon()).unwrap_err();
                assert!(problem.contains("stopped"), "{problem}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_server_ends_with_its_pipe() {
        let program = Program {
            shown: String::new(),
            program: "/bin/sleep".into(),
            script: Some("60".into()),
        };
        let mut server = start(&program).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert!(server.child.try_wait().unwrap().is_none());
        server._alive = None;
        let until = soon();
        while server.child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < until, "still running");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Needs Laya itself. Made-up columns the rules and the question were not
    /// written with, to see how often the two together are wrong.
    #[test]
    #[ignore]
    fn laya_and_the_rules_together() {
        const PERSONAL: &[(&str, &[&str])] = &[
            ("naam", &["Fatima El Amrani", "Jan-Willem Bakker"]),
            ("v", &["Lisa van Dijk", "Peter Hendriks", "Anouk Kuipers"]),
            ("x", &["Sanne", "Daan", "Emma", "Lucas"]),
            ("name", &["Kees Mulder", "Ingrid Vos", "Tom Peeters"]),
            ("name", &["Müller, Hans", "Schmidt, Petra"]),
            ("created_by", &["Sophie Willems", "Bram de Wit"]),
            ("concat", &["Dhr. K. Smit", "Mevr. A. Jonker"]),
            ("customer", &["Yusuf Demir", "Chantal Dubois"]),
            ("a", &["Dorpsstraat 12", "Kerkweg 4 bis", "Lindelaan 88"]),
            ("value", &["Hoofdweg 9", "Prins Hendrikkade 21"]),
            ("value", &["John Smith", "Mary Johnson"]),
            ("p", &["Eindhoven", "Tilburg", "Gemert", "Den Bosch"]),
            ("customer_group", &["Piet Verhoeven", "Loes Kok"]),
            (
                "info",
                &["Bel mevrouw Bos na 17:00", "Klant Kees Mulder wil retour"],
            ),
            ("text", &["Pakket afgeven bij buurman Henk op nummer 14"]),
            (
                "message",
                &[
                    "Beste Karin, uw bestelling is onderweg",
                    "Beste Tom, bedankt",
                ],
            ),
            ("GROUP_CONCAT(a)", &["Sanne,Daan,Emma,Lucas", "Mila,Finn"]),
            ("data", &["{\"name\":\"Eva Kok\",\"place\":\"Breda\"}"]),
            ("login", &["mbakker", "kvisser1982", "j.jansen"]),
            (
                "signature",
                &["Groet, Marieke", "Met vriendelijke groet, Johan Prins"],
            ),
        ];
        const OTHER: &[(&str, &[&str])] = &[
            (
                "name",
                &["Safety Jogger X2020 S3", "Werkbroek Snickers 6200"],
            ),
            ("name", &["Default Store View", "NL winkel", "Admin"]),
            ("value", &["1", "smtp", "https://shop.example.com/"]),
            ("value", &["Zwart", "Marineblauw", "Geel"]),
            ("title", &["Factuur", "Levertijd en verzending"]),
            ("label", &["Voornaam", "E-mailadres", "Telefoonnummer"]),
            ("frontend_label", &["Kleur", "Maat", "Merk"]),
            (
                "category",
                &["Werkschoenen", "Handschoenen", "Gehoorbescherming"],
            ),
            ("brand", &["Snickers", "Dickies", "Helly Hansen"]),
            ("carrier", &["PostNL", "DHL", "DPD"]),
            ("carrier_title", &["Bezorgen", "Afhalen in de winkel"]),
            ("description", &["Stevige werkbroek met kniezakken"]),
            (
                "content",
                &[
                    "<div class=\"page-main\">Over ons</div>",
                    "Lees onze voorwaarden",
                ],
            ),
            (
                "messages",
                &[
                    "indexer_reindex_all_invalid has an error",
                    "Lock wait timeout",
                ],
            ),
            ("url", &["/werkschoenen-s3.html", "/bhv-vesten.html"]),
            ("size", &["XL", "42", "10/L"]),
            ("increment", &["PF-2026-00012", "PF-2026-00013"]),
            ("template", &["Magento_Checkout::cart.phtml"]),
            ("job", &["customer_grid_reindex", "newsletter_send_all"]),
            (
                "model",
                &[
                    "Magento\\Customer\\Model\\Customer",
                    "BigBridge\\Import\\Cron",
                ],
            ),
            ("country", &["Nederland", "België", "Duitsland"]),
            ("month", &["2026-01", "2026-02"]),
            (
                "applied_rule",
                &["Zomerkorting 10%", "Gratis verzending vanaf 50"],
            ),
            ("customer_group", &["General", "Wholesale", "Retailer"]),
            ("material", &["Leer", "Katoen", "Polyester"]),
            ("unit", &["stuk", "paar", "doos"]),
            ("options", &["{\"color\":\"Zwart\",\"size\":\"L\"}"]),
            ("Engine", &["InnoDB", "MEMORY"]),
            ("collation", &["utf8mb4_general_ci"]),
            (
                "reason",
                &["Verkeerde maat", "Beschadigd", "Niet naar wens"],
            ),
        ];
        let laya = Laya::new(find);
        let began = Instant::now();
        laya.warm().unwrap();
        laya.ready(Instant::now() + Duration::from_secs(60))
            .unwrap();
        println!("started in {:.1?}", began.elapsed());
        let mut wrong = [0, 0];
        for (index, set) in [PERSONAL, OTHER].into_iter().enumerate() {
            let columns: Vec<_> = set.iter().map(|one| (one.0, "varchar", one.1)).collect();
            let mut rows = rows(&columns);
            let began = Instant::now();
            let report = privacy::redact(Kind::Mysql, "SELECT * FROM t", &mut rows, |samples| {
                let (port, key) = laya.ready(soon()).unwrap();
                let scores = ask(port, &key, samples, soon())?;
                for (sample, score) in samples.iter().zip(&scores) {
                    println!("  {score:.2} {}: {:?}", sample.column, sample.values[0]);
                }
                Ok(scores.into_iter().map(|score| score >= CUT).collect())
            });
            assert_eq!(report.problem, None);
            let hidden = report.hidden.len();
            println!(
                "hidden {hidden} of {} in {:.1?}",
                set.len(),
                began.elapsed()
            );
            wrong[index] = if index == 0 {
                set.len() - hidden
            } else {
                hidden
            };
        }
        println!("missed {}, hidden for nothing {}", wrong[0], wrong[1]);
        assert!(wrong[0] <= 1 && wrong[1] <= 8);
        let two = [
            sample("v", &["Lisa van Dijk"]),
            sample("v", &["Handschoen"]),
        ];
        assert_eq!(laya.judge(&two, soon()), Ok(vec![true, false]));
    }
}
