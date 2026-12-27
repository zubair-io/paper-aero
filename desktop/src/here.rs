//! The Paper Aero that runs on this computer, inside the app. This starts its server, starts it
//! again when it stops, and ends it with the app.
use crate::access::Key;
use crate::lending::Running;
use futures::StreamExt;
use futures::channel::mpsc::{UnboundedSender, unbounded};
use gpui::{Context, EventEmitter, Task};
use serde::Deserialize;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use std::{env, io, thread};

const NAME: &str = "paper-aero-server";
const RETRY: [Duration; 5] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(30),
];
/// One that ran this long didn't fail to start.
const STEADY: Duration = Duration::from_secs(60);
const FULL_LOG: u64 = 5_000_000;

/// The server and what comes with it.
#[derive(Clone, Debug, PartialEq)]
pub struct Program {
    path: PathBuf,
    /// The pages for a browser.
    web: PathBuf,
    /// What runs models, if it came along.
    engine: Option<PathBuf>,
    data: PathBuf,
    pub log: PathBuf,
}

/// The first thing the server says.
#[derive(Deserialize)]
struct Said {
    at: String,
}

impl Program {
    /// The one in this app, or in the folder named in `PAPER_AERO_HERE`. `settings` is where the
    /// app keeps its own.
    pub fn find(settings: &Path) -> Option<Self> {
        let (programs, resources) = match env::var_os("PAPER_AERO_HERE") {
            Some(folder) => (PathBuf::from(&folder), PathBuf::from(folder)),
            None => {
                let programs = env::current_exe().ok()?.canonicalize().ok()?;
                let programs = programs.parent()?.to_path_buf();
                let resources = programs.parent()?.join("Resources");
                (programs, resources)
            }
        };
        Self::among(&programs, &resources, settings)
    }

    fn among(programs: &Path, resources: &Path, settings: &Path) -> Option<Self> {
        let path = programs.join(NAME);
        let web = resources.join("web");
        let engine = resources.join("engine/ollama");
        (path.is_file() && web.is_dir()).then(|| Self {
            path,
            web,
            engine: engine.is_file().then_some(engine),
            data: settings.join("home"),
            log: settings.join("server.log"),
        })
    }

    fn start(&self, key: &str, tell: UnboundedSender<String>) -> io::Result<Running> {
        let mut command = Command::new(&self.path);
        command.env("DATA", &self.data).env("WEB", &self.web);
        if let Some(engine) = &self.engine {
            command.env("ENGINE", engine);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(self.open_log()?)
            .spawn()?;
        // Other programs can read arguments and settings, so the key goes in this way.
        if let Some(stdin) = &mut child.stdin {
            // One that doesn't read it ends, which is heard below.
            let _ = writeln!(stdin, "{key}").and_then(|()| stdin.flush());
        }
        let said = child.stdout.take();
        thread::spawn(move || {
            for line in BufReader::new(said?).lines().map_while(Result::ok) {
                if let Ok(Said { at }) = serde_json::from_str(&line)
                    && tell.unbounded_send(at).is_err()
                {
                    break;
                }
            }
            Some(())
        });
        Ok(Running::new(child))
    }

    fn open_log(&self) -> io::Result<File> {
        if let Some(folder) = self.log.parent() {
            fs::create_dir_all(folder)?;
        }
        if fs::metadata(&self.log).is_ok_and(|log| log.len() > FULL_LOG) {
            fs::rename(&self.log, self.log.with_extension("old.log"))?;
        }
        File::options().create(true).append(true).open(&self.log)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum State {
    Starting,
    /// With its address.
    Up(String),
    /// It stopped again and again. This is why, as far as that is known.
    Down(String),
}

pub struct Here {
    program: Program,
    key: String,
    pub state: State,
    keeping: Option<Task<()>>,
}

/// The state is another one.
pub struct Changed;

impl EventEmitter<Changed> for Here {}

impl Here {
    pub fn new(program: Program, cx: &mut Context<Self>) -> Self {
        let mut here = Self {
            program,
            key: format!("{}-{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4()),
            state: State::Starting,
            keeping: None,
        };
        here.keep_up(cx);
        here
    }

    /// Only this app and the server know it, and only for as long as the app is open.
    pub fn key(&self) -> Key {
        Key::Lasting(self.key.clone())
    }

    pub fn log(&self) -> &Path {
        &self.program.log
    }

    pub fn try_again(&mut self, cx: &mut Context<Self>) {
        self.keep_up(cx);
    }

    fn turn(&mut self, state: State, cx: &mut Context<Self>) {
        if self.state != state {
            self.state = state;
            cx.emit(Changed);
            cx.notify();
        }
    }

    fn keep_up(&mut self, cx: &mut Context<Self>) {
        self.turn(State::Starting, cx);
        let (program, key) = (self.program.clone(), self.key.clone());
        self.keeping = Some(cx.spawn(async move |here, cx| {
            let mut failures = 0;
            loop {
                let (tell, mut told) = unbounded();
                let began = Instant::now();
                let why = match program.start(&key, tell) {
                    Err(error) => format!("Paper Aero’s server didn’t start. ({error})"),
                    // It runs for as long as this holds it.
                    Ok(_running) => {
                        while let Some(at) = told.next().await {
                            let _ = here.update(cx, |here, cx| here.turn(State::Up(at), cx));
                        }
                        "Paper Aero’s server stops as soon as it starts.".into()
                    }
                };
                if began.elapsed() > STEADY {
                    failures = 0;
                }
                let Some(wait) = RETRY.get(failures) else {
                    let _ = here.update(cx, |here, cx| here.turn(State::Down(why), cx));
                    return;
                };
                failures += 1;
                if here
                    .update(cx, |here, cx| here.turn(State::Starting, cx))
                    .is_err()
                {
                    return;
                }
                cx.background_executor().timer(*wait).await;
            }
        }));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use futures::executor::block_on;
    use std::os::unix::fs::PermissionsExt;

    /// The server in small: it keeps the key it was given and says when it ended.
    const SCRIPT: &str = r#"#!/bin/sh
mkdir -p "$DATA"; read -r key; echo "$key $ENGINE" > "$DATA/told"
echo starting >&2; echo '{"at":"http://127.0.0.1:4000"}'
cat > /dev/null; echo gone > "$DATA/ended"
"#;

    fn folder() -> PathBuf {
        let folder = env::temp_dir().join(format!("paper-aero-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(folder.join("web")).unwrap();
        folder
    }

    #[test]
    fn it_is_only_there_with_its_pages() {
        let folder = folder();
        assert_eq!(Program::among(&folder, &folder, &folder), None);
        fs::write(folder.join(NAME), SCRIPT).unwrap();
        let program = Program::among(&folder, &folder, &folder).unwrap();
        assert_eq!(program.engine, None);
        fs::create_dir(folder.join("engine")).unwrap();
        fs::write(folder.join("engine/ollama"), "").unwrap();
        let program = Program::among(&folder, &folder, &folder).unwrap();
        assert_eq!(program.engine, Some(folder.join("engine/ollama")));
        fs::remove_dir(folder.join("web")).unwrap();
        assert_eq!(Program::among(&folder, &folder, &folder), None);
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn it_gets_the_key_and_ends_when_nobody_holds_it() {
        let folder = folder();
        fs::write(folder.join(NAME), SCRIPT).unwrap();
        fs::set_permissions(folder.join(NAME), fs::Permissions::from_mode(0o755)).unwrap();
        let program = Program::among(&folder, &folder, &folder.join("settings")).unwrap();
        let (tell, mut told) = unbounded();
        let running = program.start("the-key", tell).unwrap();
        assert_eq!(
            block_on(told.next()).as_deref(),
            Some("http://127.0.0.1:4000")
        );
        let kept = |name: &str| fs::read_to_string(program.data.join(name));
        assert_eq!(kept("told").unwrap(), "the-key \n");
        assert_eq!(fs::read_to_string(&program.log).unwrap(), "starting\n");
        drop(running);
        assert_eq!(block_on(told.next()), None);
        let until = Instant::now() + Duration::from_secs(5);
        while kept("ended").is_err() {
            assert!(Instant::now() < until, "it should have ended");
            thread::sleep(Duration::from_millis(20));
        }
        fs::remove_dir_all(folder).unwrap();
    }
}
