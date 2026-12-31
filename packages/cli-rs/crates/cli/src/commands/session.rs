use opencode_util::path::Flavor;
use opencode_util::{bail, err, error, json_object, time::Zone};
use std::io::{IsTerminal, Write};
use std::process::{Command, Stdio};

use opencode_api::client::Client;
use opencode_api::error::Error as ApiError;
use opencode_api::generated::types::{
    AbsolutePath, ExperimentalSessionExportInput, LocationGetInput, LocationQueryInput, ProjectID, SessionListInput,
    SessionListInputOrder, SessionRemoveInput,
};
use serde_json::Value;

use super::Context;
use super::client::{block_on, connect, pretty};
use crate::args::{
    SessionArgs, SessionCommand, SessionDeleteArgs, SessionExportArgs, SessionImportArgs, SessionListArgs,
    SessionListFormat,
};
use crate::output::{Exit, print};
use crate::prompt::{self, Choice, Output};

pub fn run(context: &Context, args: &SessionArgs) -> error::Result<()> {
    match &args.command {
        None => crate::help::print(&["session"]),
        Some(SessionCommand::List(args)) => caught(list(context, args)),
        Some(SessionCommand::Delete(args)) => caught(delete(context, args)),
        Some(SessionCommand::Export(args)) => caught(export(context, args)),
        Some(SessionCommand::Import(args)) => import(context, args),
    }
}

// List, delete and export print the bare failure message; import propagates the handler error.
fn caught(result: error::Result<()>) -> error::Result<()> {
    let Err(error) = result else { return Ok(()) };
    if error.is::<Exit>() {
        return Err(error);
    }
    eprintln!("{}", opencode_tui_ui::terminal_text(&message(&error)));
    Err(Exit(1).into())
}

fn list(context: &Context, args: &SessionListArgs) -> error::Result<()> {
    let sessions = block_on(async {
        let server = connect(context).await?;
        let location = location(&server.client, &cwd()?).await?;
        let input = SessionListInput {
            limit: Some(args.max_count.map_or(100, i64::from)),
            order: Some(SessionListInputOrder::Desc),
            parent_id: Some(None),
            project: location["project"]["id"].as_str().map(ProjectID::from),
            ..Default::default()
        };
        Ok::<_, error::Error>(data(server.client.json(Client::session_list_call(&input)?).await?))
    })??;
    if args.format == SessionListFormat::Table && sessions.is_empty() {
        return Ok(());
    }
    let output = match args.format {
        SessionListFormat::Json => pretty(&Value::Array(sessions.iter().map(summary).collect::<Vec<_>>()))?,
        SessionListFormat::Table => table(&sessions) + "\n",
    };
    if !std::io::stdout().is_terminal() || args.max_count.is_some() || args.format == SessionListFormat::Json {
        return print(&output);
    }
    page(&output)
}

// `less -R -S` (the system `more.com` on Windows) reads the list on stdin and draws on the terminal; without it, the
// list is printed.
fn page(output: &str) -> error::Result<()> {
    let system_root = std::env::var("SYSTEMROOT").or_else(|_| std::env::var("windir")).ok();
    let (program, args) = pager(std::env::consts::OS, system_root.as_deref());
    let Ok(mut pager) = Command::new(program).args(args).stdin(Stdio::piped()).spawn() else {
        return print(output);
    };
    // Quitting `less` before it read everything closes the pipe; that is not an error.
    if let Some(mut stdin) = pager.stdin.take() {
        let _ = stdin.write_all(output.as_bytes());
    }
    crate::signals::wait_child("stop pager", pager, true)?;
    Ok(())
}

// Use the system pager's absolute path: `cmd /c more` also searches the project directory.
fn pager(os: &str, system_root: Option<&str>) -> (String, &'static [&'static str]) {
    match os {
        "windows" => (format!(r"{}\System32\more.com", system_root.unwrap_or(r"C:\Windows")), &[]),
        _ => ("less".to_owned(), &["-R", "-S"]),
    }
}

// The JSON format's fields; a missing one stays missing, as `JSON.stringify` drops `undefined`.
fn summary(session: &Value) -> Value {
    json_object! {
        "id"?: session.get("id"),
        "title"?: session.get("title"),
        "updated"?: session.pointer("/time/updated"),
        "created"?: session.pointer("/time/created"),
        "projectId"?: session.get("projectID"),
        "directory"?: session.pointer("/location/directory"),
    }
}

fn table(sessions: &[Value]) -> String {
    sessions
        .iter()
        .map(|session| {
            let title = session["title"].as_str().unwrap_or("Untitled session").replace(['\r', '\n', '\t'], " ");
            let title = opencode_tui_ui::terminal_text(&title);
            format!("{}\t{title}\t{}", text(&session["id"]), locale_string(&session["time"]["updated"]))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn delete(context: &Context, args: &SessionDeleteArgs) -> error::Result<()> {
    block_on(async {
        let server = connect(context).await?;
        Ok::<_, error::Error>(
            server.client.session_remove(&SessionRemoveInput { session_id: args.session_id.clone().into() }).await?,
        )
    })??;
    print(&format!("Session {} deleted\n", args.session_id))
}

fn export(context: &Context, args: &SessionExportArgs) -> error::Result<()> {
    if args.session.is_none() && !std::io::stdin().is_terminal() {
        bail!("Pass a session ID when running without an interactive terminal");
    }
    let data = block_on(async {
        let server = connect(context).await?;
        let session = match &args.session {
            Some(session) => session.clone(),
            None => match pick(&server.client).await? {
                Some(session) => session,
                None => return Ok::<_, error::Error>(None),
            },
        };
        let input = ExperimentalSessionExportInput { session_id: session.into(), sanitize: Some(args.sanitize) };
        let mut response: Value = server.client.json(Client::experimental_session_export_call(&input)?).await?;
        Ok::<_, error::Error>(Some(response["data"].take()))
    })??;
    match data {
        Some(data) => print(&pretty(&data)?),
        None => Ok(()),
    }
}

// The picker of the 50 newest top-level sessions in this directory, drawn on stderr. `None` ends the
// command quietly: no sessions, or no option matched the search.
async fn pick(client: &Client) -> error::Result<Option<String>> {
    let output = Output::Stderr;
    output.intro("Export session");
    let location = location(client, &cwd()?).await?;
    let input = SessionListInput {
        limit: Some(50),
        order: Some(SessionListInputOrder::Desc),
        parent_id: Some(None),
        directory: location["directory"].as_str().map(AbsolutePath::from),
        ..Default::default()
    };
    let sessions = data(client.json(Client::session_list_call(&input)?).await?);
    if sessions.is_empty() {
        output.log("No sessions found", &prompt::red(prompt::S_ERROR()));
        output.outro("Done");
        return Ok(None);
    }
    let choices = sessions
        .iter()
        .map(|session| {
            let id = text(&session["id"]);
            let label = session["title"].as_str().map_or(id.clone(), str::to_owned);
            let tail = id.chars().rev().take(8).collect::<Vec<_>>();
            let hint = format!(
                "{} - {}",
                locale_string(&session["time"]["updated"]),
                tail.into_iter().rev().collect::<String>()
            );
            Choice::new(id, label).hint(hint)
        })
        .collect();
    let selected = prompt::autocomplete("Select session to export", choices).max_items(10).output(output).prompt();
    let Ok(selected) = selected else {
        output.cancel("Cancelled");
        return Err(Exit(130).into());
    };
    output.outro("Exporting session...");
    Ok(selected)
}

fn import(context: &Context, args: &SessionImportArgs) -> error::Result<()> {
    let text = block_on(read(&args.file))?.map_err(|error| err!("Failed to read session data: {error:#}"))?;
    let Value::Object(mut body) = serde_json::from_str::<Value>(&text)? else {
        bail!("Expected an object, got {}", text.trim());
    };
    let directory = match &args.directory {
        Some(directory) => import_directory(Flavor::NATIVE, directory, cwd)?,
        None => cwd()?,
    };
    let imported = block_on(async {
        let server = connect(context).await?;
        let location = location(&server.client, &directory).await?;
        // A `location` in the file keeps its place and takes the new value, as the TS spread does.
        body.insert("location".to_owned(), serde_json::json!({ "directory": location["directory"] }));
        // The file goes as it is, unknown fields included.
        let mut call = Client::experimental_session_import_call(&Default::default())?;
        call.json(&body)?;
        // TS reads the raw response, so a declared error prints its status text, as an undeclared one does.
        let status = match server.client.json::<Value>(call).await {
            Ok(response) => return Ok::<_, error::Error>(Some(text_of(&response["data"]["id"])?)),
            Err(ApiError::UnexpectedStatus { status }) => status,
            Err(ApiError::Declared(error)) => error.status,
            Err(error) => return Err(error.into()),
        };
        if status == 409 {
            return Ok(None);
        }
        bail!(
            "Failed to import session: {}",
            reqwest::StatusCode::from_u16(status).ok().and_then(|status| status.canonical_reason()).unwrap_or_default()
        )
    })??;
    match imported {
        Some(id) => print(&format!("Imported session: {id}\n")),
        None => {
            eprintln!("Session already exists");
            Ok(())
        }
    }
}

// 256 MiB, aligned with the TypeScript CLI's MAX_SESSION_TRANSFER_BYTES
// (packages/cli/src/commands/handlers/session/import.ts), which was sized from
// real session exports: 97.9% are under it, and a lower cap would reject
// legitimate imports while an unbounded read fails opaquely near the string
// ceiling just above it.
pub const MAX_SESSION_IMPORT_BYTES: u64 = 256 * 1024 * 1024;

fn too_large_file(maximum: u64) -> error::Error {
    err!("Session data too large: file exceeds the {maximum}-byte limit")
}

fn too_large_body(maximum: u64) -> error::Error {
    err!("Session data too large: response body exceeds the {maximum}-byte limit")
}

// Accumulates a body in bounded pieces: the running total is checked as each
// piece arrives, so an over-limit body fails as soon as it passes the cap
// instead of after it has been buffered whole.
struct BoundedBody {
    maximum: u64,
    bytes: Vec<u8>,
}

impl BoundedBody {
    fn new(maximum: u64) -> Self {
        Self { maximum, bytes: Vec::new() }
    }

    // A declared length over the cap fails before any bytes are read.
    fn check_declared(&self, declared: Option<u64>) -> error::Result<()> {
        if declared.is_some_and(|declared| declared > self.maximum) {
            return Err(too_large_body(self.maximum));
        }
        Ok(())
    }

    fn push(&mut self, chunk: &[u8]) -> error::Result<()> {
        if (self.bytes.len() as u64) + (chunk.len() as u64) > self.maximum {
            return Err(too_large_body(self.maximum));
        }
        self.bytes.extend_from_slice(chunk);
        Ok(())
    }

    fn into_string(self) -> error::Result<String> {
        Ok(String::from_utf8_lossy(&self.bytes).into_owned())
    }
}

// Reads a local import file under the byte cap: the file's size is checked
// before it is opened, and the read itself is capped so a file that grows
// between the check and the read still cannot allocate past the limit.
fn read_local(file: &str, maximum: u64) -> error::Result<String> {
    use std::io::Read;
    // Bun's wording for the common failures; others keep the OS message.
    let metadata = std::fs::metadata(file).map_err(|error| map_read_error(file, error))?;
    if metadata.len() > maximum {
        return Err(too_large_file(maximum));
    }
    let mut body = BoundedBody::new(maximum);
    let mut source = std::fs::File::open(file).map_err(|error| map_read_error(file, error))?;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = source.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        body.push(&buffer[..read]).map_err(|_| too_large_file(maximum))?;
    }
    body.into_string()
}

fn map_read_error(file: &str, error: std::io::Error) -> error::Error {
    match error.kind() {
        std::io::ErrorKind::NotFound => err!("ENOENT: no such file or directory, open '{file}'"),
        std::io::ErrorKind::PermissionDenied => err!("EACCES: permission denied, open '{file}'"),
        _ => error.into(),
    }
}

async fn read(file: &str) -> error::Result<String> {
    if !file.starts_with("http://") && !file.starts_with("https://") {
        return read_local(file, MAX_SESSION_IMPORT_BYTES);
    }
    // reqwest parses the URL too; other parse errors keep its wording.
    if let Err(error @ opencode_api::js::UrlError::NonAsciiHost(_)) = opencode_api::js::parse_url(file) {
        return Err(error.into());
    }
    let mut response = opencode_api::transport::fetch(opencode_api::transport::http_client().get(file)).await?;
    if !response.status().is_success() {
        bail!("Failed to fetch session data: {}", response.status().canonical_reason().unwrap_or_default());
    }
    let mut body = BoundedBody::new(MAX_SESSION_IMPORT_BYTES);
    body.check_declared(response.content_length())?;
    while let Some(chunk) = response.chunk().await? {
        body.push(&chunk)?;
    }
    body.into_string()
}

fn text_of(value: &Value) -> error::Result<String> {
    value.as_str().map(str::to_owned).ok_or_else(|| err!("The server answered the import without a session ID"))
}

async fn location(client: &Client, directory: &str) -> Result<Value, ApiError> {
    let input = LocationGetInput { location: Some(LocationQueryInput { directory: Some(directory.to_owned()) }) };
    client.json(Client::location_get_call(&input)?).await
}

fn data(mut response: Value) -> Vec<Value> {
    match response["data"].take() {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
}

// `path.resolve(directory)`, which reads the working directory only when `directory` names no complete root: a
// relative path, or on Windows `\x`, which takes the working directory's drive.
fn import_directory(
    flavor: Flavor,
    directory: &str,
    cwd: impl FnOnce() -> error::Result<String>,
) -> error::Result<String> {
    if flavor.is_absolute(directory) && flavor.root(directory) != "\\" {
        return Ok(flavor.resolve(&[directory]));
    }
    Ok(flavor.resolve(&[&cwd()?, directory]))
}

fn cwd() -> error::Result<String> {
    Ok(std::env::current_dir()?.to_string_lossy().into_owned())
}

// `errorMessage`: a declared error's message, else the `ClientError` message (`reason: detail`).
fn message(error: &error::Error) -> String {
    match error.downcast_ref::<ApiError>().and_then(ApiError::declared) {
        Some(declared) => declared.message.clone().unwrap_or_default(),
        None => format!("{error:#}"),
    }
}

// A value in a template string: a string as it is, a missing field as `undefined`.
fn text(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Null => "undefined".to_owned(),
        value => value.to_string(),
    }
}

/// `new Date(ms).toLocaleString()` as Bun writes it: `en-US` in the local time zone, whatever `LANG`
/// says, for example `11/4/2025, 4:04:05 PM`.
fn locale_string(value: &Value) -> String {
    let Some(time) = value.as_f64().and_then(|ms| Zone::Local.at(ms as i64)) else { return "Invalid Date".to_owned() };
    time.locale_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn import_rejects_a_non_ascii_host_before_fetching() {
        for url in ["https://Bücher.example/s.json", "https://%42%C3%BCcher.example/s.json"] {
            assert_eq!(
                block_on(read(url)).unwrap().unwrap_err().to_string(),
                format!("{url}: a host name must be ASCII; write an international name in its punycode (xn--) form")
            );
        }
    }

    #[test]
    fn import_rejects_a_local_file_over_the_limit_before_reading() {
        let path = std::env::temp_dir().join(format!("opencode-import-too-large-{}", std::process::id()));
        std::fs::write(&path, b"123456789").unwrap();
        let error = read_local(path.to_str().unwrap(), 8).unwrap_err();
        assert_eq!(error.to_string(), "Session data too large: file exceeds the 8-byte limit");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn import_reads_a_local_file_at_the_limit() {
        let path = std::env::temp_dir().join(format!("opencode-import-at-limit-{}", std::process::id()));
        std::fs::write(&path, b"{\"id\":1}").unwrap();
        assert_eq!(read_local(path.to_str().unwrap(), 8).unwrap(), "{\"id\":1}");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn import_rejects_a_declared_remote_length_over_the_limit() {
        let body = BoundedBody::new(8);
        let error = body.check_declared(Some(9)).unwrap_err();
        assert_eq!(error.to_string(), "Session data too large: response body exceeds the 8-byte limit");
        assert!(body.check_declared(Some(8)).is_ok());
        assert!(body.check_declared(None).is_ok());
    }

    #[test]
    fn import_rejects_a_streamed_remote_body_as_soon_as_it_passes_the_limit() {
        let mut body = BoundedBody::new(8);
        body.push(b"1234").unwrap();
        body.push(b"5678").unwrap();
        let error = body.push(b"9").unwrap_err();
        assert_eq!(error.to_string(), "Session data too large: response body exceeds the 8-byte limit");
    }

    #[test]
    fn an_import_directory_reads_the_working_directory_only_when_path_resolve_does() {
        let gone = || -> error::Result<String> { bail!("the working directory was deleted") };
        let p = Flavor::Posix;
        assert_eq!(import_directory(p, "/w/x/../y", gone).unwrap(), "/w/y");
        assert!(import_directory(p, "y", gone).is_err());
        assert_eq!(import_directory(p, "y", || Ok("/w".to_owned())).unwrap(), "/w/y");
        let w = Flavor::Windows;
        assert_eq!(import_directory(w, "C:/x", gone).unwrap(), "C:\\x");
        assert_eq!(import_directory(w, "//srv/share/x", gone).unwrap(), "\\\\srv\\share\\x");
        assert!(import_directory(w, "\\x", gone).is_err());
        assert_eq!(import_directory(w, "C:x", || Ok("C:\\w".to_owned())).unwrap(), "C:\\w\\x");
        assert_eq!(import_directory(w, "\\x", || Ok("D:\\w".to_owned())).unwrap(), "D:\\x");
    }

    #[test]
    fn the_windows_pager_is_the_system_more() {
        assert_eq!(pager("windows", Some(r"D:\Win")), (r"D:\Win\System32\more.com".to_owned(), &[][..]));
        assert_eq!(pager("windows", None).0, r"C:\Windows\System32\more.com");
        assert_eq!(pager("linux", None), ("less".to_owned(), &["-R", "-S"][..]));
    }

    #[test]
    fn summary_drops_missing_fields_and_keeps_order() {
        let session = json!({
            "id": "ses_a", "projectID": "prj_1",
            "time": { "created": 1, "updated": 2 },
            "location": { "directory": "/w" },
        });
        assert_eq!(
            serde_json::to_string(&summary(&session)).unwrap(),
            r#"{"id":"ses_a","updated":2,"created":1,"projectId":"prj_1","directory":"/w"}"#
        );
    }

    #[test]
    fn locale_string_is_en_us() {
        let text = locale_string(&json!(1_762_268_645_123_u64));
        let pattern = regex::Regex::new(r"^\d{1,2}/\d{1,2}/2025, \d{1,2}:\d{2}:\d{2} (AM|PM)$");
        assert!(pattern.unwrap().is_match(&text), "{text}");
    }
}
