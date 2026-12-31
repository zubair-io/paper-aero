//! Lets the home use this computer for projects. A program that comes with the app does the work
//! and has a key of its own; this starts it, stops it and keeps what it says.
use crate::home::encoded;
use crate::homes::Home;
use crate::pages::{Look, Taker};
use crate::sign_in::{self, Approval};
use futures::StreamExt;
use futures::channel::mpsc::{UnboundedSender, unbounded};
use gpui::{Context, Task, prelude::*};
use serde::Deserialize;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use std::{env, thread};

/// It isn't packed for Windows, where it can't shut a worker's commands in.
const NAME: &str = "paper-aero-computer";

const LOOK_AGAIN: Duration = Duration::from_millis(300);

/// The program, with what it keeps for one home.
#[derive(Clone, Debug, PartialEq)]
pub struct Program {
    path: PathBuf,
    data: PathBuf,
}

/// Which folders someone picked here, and the home that may use them.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Lent {
    pub home: Option<String>,
    pub folders: Vec<Folder>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Folder {
    pub folder: String,
    pub name: String,
    /// Why it can't be worked in, when it can't.
    pub why: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// It waits for a yes at the home.
    Asking,
    In,
    /// The home can't be reached. It tries again by itself.
    Away,
    Ended,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Standing {
    pub state: State,
    pub why: Option<String>,
    /// What the home knows this computer as.
    pub computer: Option<String>,
}

impl Program {
    /// The one next to this app, or the one named in `PAPER_AERO_COMPUTER`. `settings` is where the
    /// app keeps its own.
    pub fn find(settings: &Path, home: &Home) -> Option<Self> {
        let path = match env::var_os("PAPER_AERO_COMPUTER") {
            Some(path) => PathBuf::from(path),
            None => env::current_exe()
                .ok()?
                .canonicalize()
                .ok()?
                .with_file_name(NAME),
        };
        path.is_file().then(|| Self {
            path,
            data: settings.join("computer").join(encoded(&home.address)),
        })
    }

    fn command(&self, words: &[&str]) -> Command {
        let mut command = Command::new(&self.path);
        command.args(words).env("DATA", &self.data);
        command
    }

    /// Runs it to its end. A failure is what it says about it.
    fn ask(&self, words: &[&str], told: &str) -> Result<String, String> {
        let failed =
            |error: std::io::Error| format!("This computer’s part didn’t start. ({error})");
        let mut child = self
            .command(words)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(failed)?;
        if let Some(mut stdin) = child.stdin.take() {
            // One that doesn't read what it's told says itself what is wrong.
            let _ = stdin.write_all(told.as_bytes());
        }
        let output = child.wait_with_output().map_err(failed)?;
        if output.status.success() {
            return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
        }
        let said = String::from_utf8_lossy(&output.stderr);
        Err(match said.lines().find(|line| !line.trim().is_empty()) {
            Some(line) => line.to_string(),
            None => "That didn’t work. Try once more.".into(),
        })
    }

    pub fn list(&self) -> Result<Lent, String> {
        let said = self.ask(&["list", "--json"], "")?;
        serde_json::from_str(&said).map_err(|error| format!("Its folders can’t be read. ({error})"))
    }

    /// The link goes in by stdin, because other programs can read arguments.
    pub fn connect(&self, link: &str) -> Result<(), String> {
        self.ask(&["connect", "-"], link).map(|_| ())
    }

    /// Ends its sign-in at the home. The folders are back when it connects there again. It says
    /// what is left to do.
    pub fn disconnect(&self) -> Result<String, String> {
        self.ask(&["disconnect"], "")
    }

    fn start(&self, tell: UnboundedSender<Standing>) -> std::io::Result<Running> {
        let mut child = self
            .command(&["start", "--json"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let said = child.stdout.take();
        thread::spawn(move || {
            for line in BufReader::new(said?).lines().map_while(Result::ok) {
                if let Ok(standing) = serde_json::from_str(&line)
                    && tell.unbounded_send(standing).is_err()
                {
                    break;
                }
            }
            Some(())
        });
        Ok(Running::new(child))
    }
}

impl Taker for Program {
    fn look(&self, folder: &str, bring: &[String]) -> Result<Look, String> {
        let said = self.ask(&["look", "--json", "--bring", folder], &bring.join("\n"))?;
        serde_json::from_str(&said)
            .map_err(|error| format!("What’s in that folder can’t be read. ({error})"))
    }

    fn add(&self, folder: &str, bring: &[String]) -> Result<(), String> {
        self.ask(&["add", "--bring", folder], &bring.join("\n"))
            .map(|_| ())
    }
}

/// The program while it stays connected. It ends when this goes.
pub struct Running(Option<Child>);

impl Running {
    pub fn new(child: Child) -> Self {
        Self(Some(child))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let Some(mut child) = self.0.take() else {
            return;
        };
        // Closing its stdin tells it to end, and gives it a moment to stop what it's doing.
        drop(child.stdin.take());
        thread::spawn(move || {
            for _ in 0..100 {
                if !matches!(child.try_wait(), Ok(None)) {
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
        });
    }
}

/// What this computer lends to the home that is open.
pub struct Lending {
    program: Option<Program>,
    pub lent: Lent,
    pub standing: Option<Standing>,
    pub problem: Option<String>,
    /// What the program said when it was disconnected.
    pub left: Option<String>,
    running: Option<(Running, Task<()>)>,
    /// Waits for a yes in the browser.
    approving: Option<Task<()>>,
    /// How often something was asked of the program. Only the last answer counts.
    asked: usize,
}

impl Lending {
    pub fn new(program: Option<Program>, cx: &mut Context<Self>) -> Self {
        let mut lending = Self {
            program,
            lent: Lent::default(),
            standing: None,
            problem: None,
            left: None,
            running: None,
            approving: None,
            asked: 0,
        };
        lending.ask(cx, |_| Ok(None));
        lending
    }

    /// Whether this computer can be lent at all.
    pub fn can(&self) -> bool {
        self.program.is_some()
    }

    pub fn is_approving(&self) -> bool {
        self.approving.is_some()
    }

    pub fn is_on(&self) -> bool {
        self.lent.home.is_some()
    }

    /// What the home knows this computer as, once it said so.
    pub fn known_as(&self) -> Option<&str> {
        self.standing.as_ref()?.computer.as_deref()
    }

    pub fn program(&self) -> Option<Program> {
        self.program.clone()
    }

    pub fn look_again(&mut self, cx: &mut Context<Self>) {
        self.ask(cx, |_| Ok(None));
    }

    pub fn remove(&mut self, folder: String, cx: &mut Context<Self>) {
        self.ask(cx, move |program| {
            program.ask(&["remove", &folder], "").map(|_| None)
        });
    }

    /// Gets the program its own key, with a yes on the home's page in the browser.
    pub fn approve(&mut self, home: &Home, cx: &mut Context<Self>) {
        let Some(program) = self.program.clone() else {
            return;
        };
        let approval =
            Approval::to_lend(home, &sign_in::this_device(), move |home, code, proof| {
                program.connect(&sign_in::link(home, code, proof))
            });
        let approval = match approval {
            Ok(approval) => Arc::new(approval),
            Err(error) => {
                self.problem = Some(format!(
                    "This computer couldn’t wait for your browser. ({error})"
                ));
                return cx.notify();
            }
        };
        self.problem = None;
        self.left = None;
        cx.open_url(&approval.page);
        self.approving = Some(cx.spawn(async move |lending, cx| {
            let over = loop {
                cx.background_executor().timer(LOOK_AGAIN).await;
                let approval = approval.clone();
                match cx.background_spawn(async move { approval.check() }).await {
                    sign_in::Standing::Waiting => {}
                    sign_in::Standing::Approved(()) => break Ok(()),
                    sign_in::Standing::Over(why) => break Err(why),
                }
            };
            let _ = lending.update(cx, |lending, cx| {
                lending.approving = None;
                match over {
                    Ok(()) => lending.connected(cx),
                    Err(why) => lending.problem = Some(why),
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    /// Gets the program its own key from a link the home made.
    pub fn use_link(&mut self, link: String, cx: &mut Context<Self>) {
        self.stop();
        self.ask(cx, move |program| program.connect(&link).map(|()| None));
    }

    pub fn cancel(&mut self, cx: &mut Context<Self>) {
        self.approving = None;
        cx.notify();
    }

    /// The program has a key now, or a new one.
    fn connected(&mut self, cx: &mut Context<Self>) {
        self.stop();
        self.ask(cx, |_| Ok(None));
    }

    pub fn disconnect(&mut self, cx: &mut Context<Self>) {
        self.stop();
        self.ask(cx, |program| program.disconnect().map(Some));
    }

    /// Has the program do something, then reads how things are. It may leave something to say.
    fn ask(
        &mut self,
        cx: &mut Context<Self>,
        what: impl FnOnce(&Program) -> Result<Option<String>, String> + Send + 'static,
    ) {
        let Some(program) = self.program.clone() else {
            return;
        };
        self.asked += 1;
        let asked = self.asked;
        cx.spawn(async move |lending, cx| {
            let (did, lent) = cx
                .background_spawn(async move { (what(&program), program.list()) })
                .await;
            let _ = lending.update(cx, |lending, cx| {
                if asked != lending.asked {
                    return;
                }
                let (left, problem) = match did {
                    Ok(left) => (left, None),
                    Err(problem) => (None, Some(problem)),
                };
                lending.left = left;
                lending.problem = problem.or(lent.as_ref().err().cloned());
                if let Ok(lent) = lent {
                    lending.lent = lent;
                }
                lending.keep_up(cx);
                cx.notify();
            });
        })
        .detach();
    }

    /// Has the program running when it has a home, and only then.
    fn keep_up(&mut self, cx: &mut Context<Self>) {
        if !self.is_on() {
            return self.stop();
        }
        let Some(program) = self.program.as_ref().filter(|_| self.running.is_none()) else {
            return;
        };
        let (tell, mut told) = unbounded();
        match program.start(tell) {
            Err(error) => {
                self.problem = Some(format!("This computer’s part didn’t start. ({error})"));
            }
            Ok(running) => {
                let listening = cx.spawn(async move |lending, cx| {
                    while let Some(standing) = told.next().await {
                        let _ = lending.update(cx, |lending, cx| {
                            lending.standing = Some(standing);
                            cx.notify();
                        });
                    }
                    let _ = lending.update(cx, |lending, cx| lending.stopped(cx));
                });
                self.running = Some((running, listening));
            }
        }
    }

    /// It ended by itself.
    fn stopped(&mut self, cx: &mut Context<Self>) {
        let ended = |standing: &Standing| standing.state == State::Ended;
        if !self.standing.as_ref().is_some_and(ended) {
            self.standing = Some(Standing {
                state: State::Ended,
                why: Some("It stopped by itself.".into()),
                computer: None,
            });
        }
        cx.notify();
    }

    fn stop(&mut self) {
        self.running = None;
        self.standing = None;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    /// The program in small, as a script that keeps its things in files.
    const SCRIPT: &str = r#"#!/bin/sh
mkdir -p "$DATA"; cd "$DATA"
case "$1" in
  connect) read -r link; case "$link" in *code=good*) echo > home;; *) echo "That code is no good." >&2; exit 1;; esac;;
  add) echo "$3" > folder; cat > brought;;
  look) echo "{\"folder\":\"$4\",\"name\":\"$(cat)\",\"repository\":null,\"files\":1,\"bytes\":2,\"leftOut\":[],\"more\":0,\"inside\":[]}";;
  disconnect) rm -f home folder;;
  list)
    home=null; [ -e home ] && home='"https://home.example"'
    folders=; [ -e folder ] && folders="{\"folder\":\"$(cat folder)\",\"name\":\"greeter\",\"why\":null}"
    echo "{\"home\":$home,\"folders\":[$folders]}";;
  start) echo '{"state":"asking","why":null}'; cat > /dev/null; echo gone > ended;;
esac
"#;

    fn program() -> Program {
        let folder = env::temp_dir().join(format!("paper-aero-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&folder).unwrap();
        let path = folder.join("program");
        fs::write(&path, SCRIPT).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        Program {
            path,
            data: folder.join("data"),
        }
    }

    #[test]
    fn a_failure_is_what_the_program_says() {
        let program = program();
        assert_eq!(
            program.connect("paperaero://pair?code=bad\n"),
            Err("That code is no good.".into())
        );
        assert_eq!(program.list(), Ok(Lent::default()));
        program.connect("paperaero://pair?code=good\n").unwrap();
        assert!(program.list().unwrap().home.is_some());
    }

    #[test]
    fn a_folder_goes_with_what_comes_along() {
        let program = program();
        let look = program.look("/work", &[".env".into()]).unwrap();
        assert_eq!(
            (look.folder.as_str(), look.name.as_str()),
            ("/work", ".env")
        );
        program
            .add("/work", &[".env".into(), "old/".into()])
            .unwrap();
        assert_eq!(program.list().unwrap().folders[0].folder, "/work");
        let brought = fs::read_to_string(program.data.join("brought")).unwrap();
        assert_eq!(brought, ".env\nold/");
    }

    #[test]
    fn it_ends_when_nobody_holds_it() {
        let program = program();
        let (tell, mut told) = unbounded();
        let running = program.start(tell).unwrap();
        let first = futures::executor::block_on(told.next()).unwrap();
        assert_eq!(first.state, State::Asking);
        drop(running);
        assert_eq!(futures::executor::block_on(told.next()), None);
        let until = Instant::now() + Duration::from_secs(5);
        while !program.data.join("ended").exists() {
            assert!(Instant::now() < until, "it should have ended");
            thread::sleep(Duration::from_millis(20));
        }
    }
}
