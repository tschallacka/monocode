//! A saved conversation as text files an agent can read a part of.
//!
//! A provider can drop a conversation MonoCode still shows: Claude Code
//! deletes its transcripts after a month. The new conversation that replaces
//! it is given these files, and reads back as much as it needs.
//!
//! `conversation.md` holds the messages, with every tool call on one line.
//! `tool-output.md` holds what those calls returned, under the same number:
//! output is nearly all of a transcript's bytes and seldom worth reading.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use crate::session_store::{self, SessionStore};

const CONVERSATION: &str = "conversation.md";
const TOOL_OUTPUT: &str = "tool-output.md";

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFile {
    path: String,
    lines: usize,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistory {
    /// The folder of this conversation's files, which holds nothing else.
    dir: String,
    conversation: HistoryFile,
    tool_output: Option<HistoryFile>,
}

#[derive(Default)]
struct Rendered {
    messages: usize,
    conversation: String,
    tool_output: String,
}

fn text<'a>(value: &'a Value, pointer: &str) -> &'a str {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
}

fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `2026-11-04 13:22 UTC`, or `None` for a time no calendar holds.
fn date(epoch_ms: i64) -> Option<String> {
    let at = time::OffsetDateTime::from_unix_timestamp(epoch_ms / 1000).ok()?;
    Some(format!(
        "{:04}-{:02}-{:02} {:02}:{:02} UTC",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute()
    ))
}

impl Rendered {
    fn message(&mut self, who: &str, at: Option<i64>, body: &str) {
        self.messages += 1;
        let when = at
            .and_then(date)
            .map(|at| format!(" · {at}"))
            .unwrap_or_default();
        let _ = write!(
            self.conversation,
            "\n## {}. {who}{when}\n\n{body}\n",
            self.messages
        );
    }

    fn output(&mut self, call: usize, title: &str, body: &str) {
        if !body.is_empty() {
            let _ = write!(self.tool_output, "\n## T{call}. {title}\n\n{body}\n");
        }
    }
}

/// What a call returned, then the lines an edit changed.
fn call_output(call: &Value) -> String {
    let mut parts = Vec::new();
    let detail = text(call, "/detail");
    let output = text(call, "/preview/output");
    if !detail.is_empty() {
        parts.push(detail.to_owned());
    } else if !output.is_empty() {
        parts.push(output.to_owned());
    }
    let changed: Vec<String> = call
        .pointer("/preview/lines")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|line| {
            let mark = match text(line, "/kind") {
                "add" => '+',
                "del" => '-',
                _ => ' ',
            };
            // Not `text()`: indentation is part of a code line.
            let code = line.get("text").and_then(Value::as_str).unwrap_or("");
            format!("{mark}{code}")
        })
        .collect();
    if !changed.is_empty() {
        parts.push(changed.join("\n"));
    }
    parts.join("\n\n")
}

fn render(title: &str, cwd: &str, blocks: &[Value]) -> Rendered {
    let mut out = Rendered::default();
    let mut calls = 0;
    let mut in_calls = false;
    for block in blocks {
        let role = text(block, "/role");
        let body = text(block, "/text");
        if role == "tool" || role == "approval" {
            calls += 1;
            let tool = block.get("tool").unwrap_or(&Value::Null);
            let label = if body.is_empty() {
                text(tool, "/title")
            } else {
                body
            };
            let label = one_line(label);
            let path = text(tool, "/preview/path");
            let path = if path.is_empty() || label.contains(path) {
                String::new()
            } else {
                format!(" ({path})")
            };
            let failed = if text(tool, "/status") == "failed" {
                " — failed"
            } else {
                ""
            };
            let mut output = call_output(tool);
            for step in block
                .pointer("/agentRun/steps")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                // A subagent's own trail: what it said and ran, not every output.
                if text(step, "/kind") != "reasoning" {
                    let _ = write!(output, "\n\n[subagent] {}", text(step, "/text"));
                }
            }
            if !in_calls {
                out.conversation.push('\n');
            }
            in_calls = true;
            let _ = writeln!(out.conversation, "- T{calls}: {label}{path}{failed}");
            out.output(calls, &label, output.trim());
            continue;
        }
        let at = ["/sentAt", "/startedAt"]
            .iter()
            .find_map(|key| block.pointer(key).and_then(Value::as_i64));
        let flag = |key: &str| block.get(key).and_then(Value::as_bool) == Some(true);
        let who = match role {
            "user" if flag("draft") => continue,
            // Text MonoCode wrote, such as the results of started sessions.
            "user" if flag("internal") => "MonoCode",
            "user" => "User",
            "assistant" => "Assistant",
            "plan" => "Plan",
            "tasks" => "Task list",
            "handoff" => "Handoff from another agent",
            "bash" => "Command the user ran",
            "image" => "Image",
            // Thinking and MonoCode's own notices say nothing of the work.
            _ => continue,
        };
        let mut body = body.to_owned();
        match role {
            "bash" => {
                calls += 1;
                let command = text(block, "/bash/command");
                body = format!("T{calls}: {command}");
                let output = [text(block, "/bash/stdout"), text(block, "/bash/stderr")]
                    .into_iter()
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n");
                out.output(calls, &one_line(command), &output);
            }
            "image" => body = text(block, "/image/path").to_owned(),
            _ => {}
        }
        for attachment in block
            .get("attachments")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let path = text(attachment, "/path");
            let name = if path.is_empty() {
                text(attachment, "/name")
            } else {
                path
            };
            let _ = write!(body, "\n\n[attached: {name}]");
        }
        let body = body.trim();
        if !body.is_empty() {
            in_calls = false;
            out.message(who, at, body);
        }
    }
    let heading = one_line(title);
    out.conversation = format!(
        "# {heading}\n\nFolder: {cwd}\nOldest first. T numbers are tool calls; {TOOL_OUTPUT} has what each returned.\n{}",
        out.conversation
    );
    if !out.tool_output.is_empty() {
        out.tool_output = format!("# Tool output: {heading}\n{}", out.tool_output);
    }
    out
}

fn stored_blocks(conn: &Connection, session_id: &str) -> rusqlite::Result<Option<Value>> {
    if crate::mono_transcript::is_indexed(conn, session_id)? {
        return crate::mono_transcript::all_blocks(conn, session_id).map(Some);
    }
    Ok(session_store::get_session(conn, session_id)?.map(|record| record.blocks))
}

fn history_dir(app: &AppHandle, session_id: &str) -> Result<PathBuf, String> {
    // The id names a folder, so it must not be able to name another one.
    session_store::validate_id(session_id, "session")?;
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(data.join("history").join(session_id))
}

fn write_file(dir: &Path, name: &str, contents: &str) -> Result<HistoryFile, String> {
    let path = dir.join(name);
    std::fs::write(&path, contents).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(HistoryFile {
        path: path.to_string_lossy().into_owned(),
        lines: contents.lines().count(),
    })
}

fn write_history(dir: &Path, rendered: &Rendered) -> Result<SessionHistory, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Command output can hold secrets; other accounts have no use for it.
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let conversation = write_file(dir, CONVERSATION, &rendered.conversation)?;
    let tool_output = if rendered.tool_output.is_empty() {
        remove_if_present(std::fs::remove_file(dir.join(TOOL_OUTPUT)))?;
        None
    } else {
        Some(write_file(dir, TOOL_OUTPUT, &rendered.tool_output)?)
    };
    Ok(SessionHistory {
        dir: dir.to_string_lossy().into_owned(),
        conversation,
        tool_output,
    })
}

fn remove_if_present(result: std::io::Result<()>) -> Result<(), String> {
    match result {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.to_string()),
        _ => Ok(()),
    }
}

/// Writes the saved conversation out, or answers `None` when none is saved.
#[tauri::command(async)]
pub fn session_history_export(
    app: AppHandle,
    store: State<'_, SessionStore>,
    session_id: String,
) -> Result<Option<SessionHistory>, String> {
    let dir = history_dir(&app, &session_id)?;
    let (record, blocks) = {
        let conn = store.lock_conn()?;
        let record =
            session_store::get_session_metadata(&conn, &session_id).map_err(|e| e.to_string())?;
        let blocks = stored_blocks(&conn, &session_id).map_err(|e| e.to_string())?;
        (record, blocks)
    };
    let (Some(record), Some(Value::Array(blocks))) = (record, blocks) else {
        return Ok(None);
    };
    let rendered = render(&record.title, &record.cwd, &blocks);
    if rendered.messages == 0 {
        return Ok(None);
    }
    write_history(&dir, &rendered).map(Some)
}

/// The folder an earlier export left for this conversation, if there is one.
#[tauri::command(async)]
pub fn session_history_dir(app: AppHandle, session_id: String) -> Result<Option<String>, String> {
    let dir = history_dir(&app, &session_id)?;
    Ok(dir.is_dir().then(|| dir.to_string_lossy().into_owned()))
}

/// A deleted conversation takes its exported copy with it.
pub(crate) fn remove(app: &AppHandle, session_id: &str) -> Result<(), String> {
    remove_if_present(std::fs::remove_dir_all(history_dir(app, session_id)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn blocks() -> Value {
        json!([
            { "id": "1", "role": "user", "text": "fix the build", "startedAt": 1_793_798_520_000_i64,
              "attachments": [{ "id": "a", "name": "shot.png", "path": "/tmp/shot.png" }] },
            { "id": "2", "role": "reasoning", "text": "hmm" },
            { "id": "3", "role": "tool", "text": "npm run\n build",
              "tool": { "kind": "execute", "status": "failed", "detail": "error: line one\nline two" } },
            { "id": "4", "role": "tool", "text": "",
              "tool": { "kind": "edit", "title": "Edit", "status": "completed", "preview": {
                "kind": "write", "path": "src/a.ts", "lines": [
                  { "kind": "del", "text": "  old" }, { "kind": "add", "text": "  new" } ] } } },
            { "id": "5", "role": "system", "text": "Session started" },
            { "id": "6", "role": "assistant", "text": "Fixed it." },
            { "id": "7", "role": "user", "text": "not sent yet", "draft": true }
        ])
    }

    fn rendered() -> Rendered {
        render("Build  fix", "/repo", blocks().as_array().unwrap())
    }

    #[test]
    fn messages_stay_whole_and_calls_take_one_line() {
        assert_eq!(
            rendered().conversation,
            "# Build fix\n\nFolder: /repo\nOldest first. T numbers are tool calls; tool-output.md has what each returned.\n\
             \n## 1. User · 2026-11-04 13:22 UTC\n\nfix the build\n\n[attached: /tmp/shot.png]\n\
             \n- T1: npm run build — failed\n- T2: Edit (src/a.ts)\n\
             \n## 2. Assistant\n\nFixed it.\n"
        );
    }

    #[test]
    fn output_is_filed_under_the_number_of_its_call() {
        assert_eq!(
            rendered().tool_output,
            "# Tool output: Build fix\n\
             \n## T1. npm run build\n\nerror: line one\nline two\n\
             \n## T2. Edit\n\n-  old\n+  new\n"
        );
    }

    #[test]
    fn a_users_own_command_and_a_subagents_trail_are_kept() {
        let blocks = json!([
            { "id": "1", "role": "bash", "text": "",
              "bash": { "command": "ls", "stdout": "a\n", "stderr": "warned", "status": "done" } },
            { "id": "2", "role": "tool", "text": "Review", "tool": { "detail": "Looks good" },
              "agentRun": { "name": "review", "steps": [
                { "id": "s1", "kind": "reasoning", "text": "secret thought" },
                { "id": "s2", "kind": "tool", "text": "Read a.ts", "detail": "contents" } ] } }
        ]);
        let out = render("t", "/repo", blocks.as_array().unwrap());
        assert!(out
            .conversation
            .contains("Command the user ran\n\nT1: ls\n"));
        assert!(out.conversation.contains("- T2: Review\n"));
        assert!(out.tool_output.contains("## T1. ls\n\na\nwarned\n"));
        assert!(out
            .tool_output
            .contains("## T2. Review\n\nLooks good\n\n[subagent] Read a.ts\n"));
        assert!(!out.tool_output.contains("secret thought"));
    }

    #[test]
    fn a_monos_blocks_are_found_in_their_own_table() {
        let store = SessionStore::open_in_memory().unwrap();
        let conn = store.lock_conn().unwrap();
        conn.execute(
            "INSERT INTO sessions (id, cwd, harness, model, runtime_mode, title, blocks_json, created_at, updated_at)
             VALUES ('m', '/repo', 'claude', 'x', 'auto', 'Mono', ?1, 1, 1)",
            [blocks().to_string()],
        )
        .unwrap();
        assert_eq!(stored_blocks(&conn, "m").unwrap(), Some(blocks()));
        crate::mono_transcript::migrate_transcript(&conn, "m").unwrap();
        assert_eq!(stored_blocks(&conn, "m").unwrap(), Some(blocks()));
        assert_eq!(stored_blocks(&conn, "unknown").unwrap(), None);
    }

    #[test]
    fn writing_again_replaces_the_files_and_drops_a_stale_one() {
        let dir = std::env::temp_dir().join(format!("history-{}", uuid::Uuid::new_v4()));
        let first = write_history(&dir, &rendered()).unwrap();
        assert_eq!(
            first.conversation.lines,
            rendered().conversation.lines().count()
        );
        assert!(dir.join(TOOL_OUTPUT).is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&dir).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }

        let blocks = json!([{ "id": "1", "role": "user", "text": "hi" }]);
        let plain = render("t", "/repo", blocks.as_array().unwrap());
        let second = write_history(&dir, &plain).unwrap();
        assert_eq!(second.tool_output, None);
        assert!(!dir.join(TOOL_OUTPUT).exists());
        let saved = std::fs::read_to_string(&second.conversation.path).unwrap();
        assert_eq!(saved, plain.conversation);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
