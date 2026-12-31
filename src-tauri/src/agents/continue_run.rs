//! continue_run: an ended run goes on with its own command, backend and settings. For every rule (approval,
//! permission, budget, CPU only) it is the launch that it starts, so it is turned into those arguments first.
//! Also: a launch that only says it continues something, and would start at step 0, is sent back once.
use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use regex::Regex;
use serde_json::{json, Value};

use crate::compute::{self, LaunchInput, Run};
use crate::db::Project;
use crate::resume;
use crate::state::SharedState;

/// The launch_run arguments that a continue_run call stands for. Blocking.
pub(crate) fn launch_args(st: &SharedState, project: &Project, args: &Value) -> Result<Value, String> {
    let named = args.get("run_id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or("run_id is required: the run to continue")?;
    let run = super::research::resolve_run(st, &project.id, named).map_err(|e| super::builtin::capital(&e))?;
    let input = LaunchInput { project_id: project.id.clone(), ..Default::default() };
    let (next, _) = compute::continue_input(st, &input, &run.id).map_err(|e| super::builtin::capital(&format!("{e:#}")))?;
    let mut out = json!({
        "continue_from": run.id,
        "backend": next.backend,
        "command": next.command,
        "gpu": next.gpu,
        "datasets": next.datasets,
    });
    for (k, v) in [("accelerator", next.accelerator), ("shell", next.shell), ("note", next.note)] {
        if let Some(v) = v {
            out[k] = json!(v);
        }
    }
    if let Some(c) = args.get("changed") {
        out["changed"] = c.clone();
    }
    Ok(out)
}

/// A continue_run call as the launch it stands for; any other call, or one that cannot be read, as it is.
pub(crate) fn as_launch(st: &SharedState, project: &Project, name: String, args: Value) -> (String, Value) {
    if name != "continue_run" {
        return (name, args);
    }
    match launch_args(st, project, &args) {
        Ok(a) => ("launch_run".into(), a),
        Err(_) => (name, args),
    }
}

static WORDS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[^a-z])(resum(?:e|es|ed|ing)|continu(?:e|es|ed|ing|ation)|carr(?:y|ies|ying) on|pick(?:s|ing)? up|go(?:es|ing)? on from)(?:[^a-z]|$)").unwrap()
});
static NOT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\b(?:no|not|without|never|instead of|don't|doesn't)\W+(?:\w+\W+){0,2}$").unwrap());
/// Options that load earlier weights, with their value.
static OLD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(?:^|\s)-{0,2}(?:[\w.]+\.)?(init[_-]?from|init[_-]?(?:ckpt|checkpoint|weights)|resume(?:[_-]?from)?(?:[_-]?checkpoint)?|load[_-]?(?:from|ckpt|checkpoint|weights)|restore[_-]?from|ckpt[_-]?path|warm[_-]?start)(?:=|\s+|$)("[^"]*"|'[^']*'|[^\s-]\S*)?"#,
    )
    .unwrap()
});

/// Whether the words say that this run goes on from an earlier one.
fn says_so(text: &str) -> bool {
    WORDS.captures_iter(text).any(|c| c.get(1).is_some_and(|m| !NOT.is_match(&text[..m.start()])))
}

/// Whether the command loads what an earlier run saved. A public model's name is a normal start.
fn loads_old(command: &str) -> bool {
    OLD.captures_iter(command).any(|c| {
        let option = c[1].to_lowercase();
        let value = c.get(2).map(|v| v.as_str().trim_matches(['"', '\'']).to_lowercase()).unwrap_or_default();
        match value.as_str() {
            "false" | "0" | "no" | "none" | "null" | "scratch" => false,
            "resume" | "true" | "1" | "yes" | "auto" | "latest" | "last" | "best" => true,
            "" => option.starts_with("resume"),
            v => [".pt", ".pth", ".ckpt", ".safetensors", ".bin", ".npz", "checkpoint", "ckpt", "runs/", "run_"].iter().any(|w| v.contains(w)) || v.starts_with("out") || v.contains('\\'),
        }
    })
}

/// The run that is meant: the one whose id or name is in the text, else the latest that can go on.
fn meant<'a>(runs: &'a [Run], text: &str) -> Option<&'a Run> {
    let low = text.to_lowercase();
    let named = |r: &&Run| low.contains(&r.id.to_lowercase()) || compute::run_name(&r.command).is_some_and(|n| n.len() >= 3 && low.contains(&n.to_lowercase()));
    runs.iter().find(named).or(runs.first())
}

/// Launches that were sent back: said again, they are meant.
static SENT_BACK: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// Why a launch is sent back: it says it continues, but Labmoss would start it as a new run. Blocking.
pub(crate) fn only_says_so(st: &SharedState, project: &Project, chat_id: &str, input: &LaunchInput) -> Option<String> {
    if input.resume_from.is_some() || input.continue_from.is_some() {
        return None;
    }
    let command = input.command.as_deref().unwrap_or(&project.run_command);
    let note = input.note.as_deref().unwrap_or("");
    let name = compute::run_name(command).unwrap_or_default();
    let loads = loads_old(command);
    if !(loads || says_so(note) || says_so(&name.replace(['_', '-'], " "))) {
        return None;
    }
    let script = resume::script(command)?;
    let runs: Vec<Run> = compute::list_runs(st, Some(&project.id))
        .ok()?
        .into_iter()
        .filter(|r| r.is_terminal() && resume::script(&r.command).as_deref() == Some(&script))
        .filter(|r| resume::plan(st, r).is_ok())
        .take(20)
        .collect();
    // A script's own resume option, in the run it belongs to, really goes on.
    if loads && (name.is_empty() || runs.iter().any(|r| compute::run_name(&r.command).as_deref() == Some(&name))) {
        return None;
    }
    let run = meant(&runs, &format!("{note} {command}"))?;
    let key = format!("{chat_id}|{}", command.split_whitespace().collect::<Vec<_>>().join(" "));
    if !SENT_BACK.lock().unwrap_or_else(|e| e.into_inner()).insert(key) {
        return None;
    }
    let label = compute::run_label(run).map(|l| format!(" (\"{l}\")")).unwrap_or_default();
    let at = resume::last_step(run).map(|s| format!(", which got to step {}", crate::run_facts::step(s))).unwrap_or_default();
    Some(format!(
        "Not launched: this says it continues an earlier run, but it would be a new run that starts at step 0. To continue run {}{label}{at}, \
         call continue_run with run_id \"{}\": it uses the same command and settings and goes on from the last checkpoint. \
         If you really want a new run, send this launch again and do not call it a continuation.",
        run.id, run.id
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn a_claim_is_told_from_a_plain_launch() {
        for t in ["Resume S3-S6 from step 32k", "continue training", "Continuation of ladder G", "picks up where run_1 stopped"] {
            assert!(says_so(t), "{t}");
        }
        for t in ["baseline", "continuous actions", "Train from scratch, not resuming", "a new run instead of continuing", "resumption", ""] {
            assert!(!says_so(t), "{t}");
        }
    }

    #[test]
    fn old_weights_in_a_command() {
        for c in [
            "python train.py --init_from=resume --out_dir=out2",
            "python train.py init_from=out/ladder_G/ckpt.pt run_name=ladder_G2",
            "python train.py --resume",
            "python train.py --resume_from_checkpoint runs/a/checkpoint-900 --name b",
            "python train.py --load-checkpoint \"old one/last.pt\"",
        ] {
            assert!(loads_old(c), "{c}");
        }
        for c in [
            "python train.py --init_from=gpt2-xl",
            "python train.py --init_from scratch",
            "python train.py --resume=false --lr 1",
            "python train.py --lr 3e-4 --out_dir out",
            "python train.py --init_from --lr 1",
            "python resume.py --epochs 3",
        ] {
            assert!(!loads_old(c), "{c}");
        }
    }

    fn setup() -> (SharedState, Project, String) {
        let st = crate::llm::tests::test_state();
        let dir = st.data_dir.join("proj");
        std::fs::create_dir_all(&dir).unwrap();
        let project: Project = serde_json::from_value(json!({
            "id": "p1", "name": "P", "path": dir.display().to_string(), "runCommand": "python train.py", "defaultBackend": "local", "createdAt": 1
        }))
        .unwrap();
        st.db
            .lock()
            .unwrap()
            .execute("INSERT INTO projects(id,name,path,run_command,default_backend,created_at) VALUES('p1','P',?1,'python train.py','local',1)", [&project.path])
            .unwrap();
        st.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO runs(id,project_id,backend,command,status,handle_json,metrics_json,gpu,created_at,started_at,ended_at) \
                 VALUES('run_old1','p1','local','python train.py run_name=ladder_G','cancelled','{\"label\":\"Ladder G\"}','{\"step\":32000,\"loss\":2.1}',0,1,1,2)",
                [],
            )
            .unwrap();
        (st, project, "run_old1".into())
    }

    #[test]
    fn a_false_continue_is_sent_back_once_with_the_run_to_continue() {
        let (st, project, id) = setup();
        let input = |command: &str, note: &str| LaunchInput {
            project_id: "p1".into(),
            command: Some(command.into()),
            note: Some(note.into()),
            ..Default::default()
        };
        let claim = input("python train.py init_from=out/ladder_G/ckpt.pt run_name=ladder_G2", "more steps");
        let why = only_says_so(&st, &project, "c1", &claim).unwrap();
        assert!(why.contains(&id) && why.contains("32,000") && why.contains("continue_run") && why.contains("Ladder G"), "{why}");
        assert!(only_says_so(&st, &project, "c1", &claim).is_none(), "said again, it is meant");
        assert!(only_says_so(&st, &project, "c1", &input("python train.py run_name=x", "Resume from 32k")).is_some());
        assert!(only_says_so(&st, &project, "c1", &input("python train.py run_name=y", "baseline")).is_none());
        // The script's own way to go on, under the same name.
        assert!(only_says_so(&st, &project, "c1", &input("python train.py run_name=ladder_G --resume", "Resume")).is_none());
        // Another script has nothing to go on from.
        assert!(only_says_so(&st, &project, "c1", &input("python eval.py", "continue the evaluation")).is_none());
        let real = LaunchInput { continue_from: Some(id), ..input("python train.py", "Resume") };
        assert!(only_says_so(&st, &project, "c1", &real).is_none());
    }

    #[test]
    fn a_checkpoint_in_the_project_folder_is_named_for_the_question() {
        let (st, project, id) = setup();
        let ckpt = Path::new(&project.path).join("ckpt");
        std::fs::create_dir_all(&ckpt).unwrap();
        // Saved while the run was going.
        let now = crate::db::now_ms();
        st.db.lock().unwrap().execute("UPDATE runs SET started_at=?1, ended_at=?2", [now - 60_000, now + 60_000]).unwrap();
        std::fs::write(ckpt.join("step_1000.pt"), vec![1u8; 1000]).unwrap();
        // Its script cannot load what Labmoss names: the command only runs again, and nothing is loaded for it.
        std::fs::write(Path::new(&project.path).join("train.py"), "print(1)").unwrap();
        assert!(resume::foreign_continue(&st, &id).is_none());
        std::fs::write(Path::new(&project.path).join("train.py"), "import os\nos.environ.get('LF_RESUME_FROM'); os.environ.get('LF_RESUME_STEP')").unwrap();
        let file = resume::foreign_continue(&st, &id).expect("it has to be confirmed");
        assert!(file.ends_with("step_1000.pt"));
        // Confirmed, the launch it stands for is accepted; not confirmed, it is refused.
        let go = |ok: Option<&str>| resume::prepare(&st, &project, &id, "local", "python train.py run_name=ladder_G", ok);
        assert!(go(None).unwrap_err().to_string().contains("confirm"));
        assert_eq!(go(Some(&file.display().to_string())).unwrap()["step"], 1000);
        let _ = std::fs::remove_dir_all(&st.data_dir);
    }

    #[test]
    fn continue_run_is_the_launch_it_starts() {
        let (st, project, id) = setup();
        // By the name the script gave it, too.
        for named in [id.as_str(), "ladder_G", "Ladder G"] {
            let a = launch_args(&st, &project, &json!({"run_id": named})).unwrap();
            assert_eq!(a["continue_from"], "run_old1", "{named}");
            assert_eq!((a["command"].as_str(), a["backend"].as_str(), a["gpu"].as_bool()), (Some("python train.py run_name=ladder_G"), Some("local"), Some(false)));
        }
        let (name, args) = as_launch(&st, &project, "continue_run".into(), json!({"run_id": id}));
        assert_eq!((name.as_str(), args["note"].as_str()), ("launch_run", Some("Ladder G")));
        let e = launch_args(&st, &project, &json!({"run_id": "nothing_like_it"})).unwrap_err();
        assert!(e.starts_with("Run nothing_like_it not found") && e.contains("run_old1"), "{e}");
        assert!(launch_args(&st, &project, &json!({})).is_err());
        let _ = std::fs::remove_dir_all(&st.data_dir);
    }
}
