use super::media::{READABLE_FILMS, film};
use super::*;

/// The draft window with the linked machine `studio` running, and the stream of its sidebar.
fn linked() -> (Runtime<Window>, Receiver<Value>, String) {
    linked_beside(json!({"id":"p","title":"Project","workspaceRoot":"/repo"}))
}

fn linked_beside(project: Value) -> (Runtime<Window>, Receiver<Value>, String) {
    let (rt, rx, sidebar, _) = linked_with_bots(project);
    (rt, rx, sidebar)
}

/// The same, with the stream of the bots on `studio` and the read of the links beside its sidebar's.
pub(super) const HERE: &str = "ed25519:here";

pub(super) fn linked_with_bots(
    project: Value,
) -> (Runtime<Window>, Receiver<Value>, String, [Value; 3]) {
    let (mut rt, rx) = live_runtime();
    let stream = connect_thread(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}),
    );
    let mut calls: Vec<Value> = rx.try_iter().collect();
    let settings = calls
        .iter()
        .find(|f| f["params"]["id"] == "settings.changes")
        .expect("watch settings")
        .clone();
    deliver(
        &mut rt,
        settings["id"].as_str().unwrap(),
        json!({"_tag":"Snapshot","settings":[
            {"id":"threads.projectOrder","layer":"user","value":"name"}
        ]}),
    );
    calls.extend(rx.try_iter());
    let extensions = calls
        .iter()
        .find(|f| f["method"] == "extension.watch")
        .expect("watch extensions")
        .clone();
    receive(
        &mut rt,
        Data::from_json(&json!({"id":extensions["id"],"chunk":true,"result":[
            {"_tag":"Snapshot","extensions":[
                {"id":"threads","state":"active"},{"id":"machines","state":"active"}
            ]}
        ]})),
    );
    calls.extend(rx.try_iter());
    let mut linked = Value::Null;
    for call in calls {
        if call["params"]["id"] == "projects.list" {
            reply(&mut rt, &call, json!({"projects":[project]}));
        } else if call["params"]["id"] == "machines.linked" {
            deliver(
                &mut rt,
                call["id"].as_str().unwrap(),
                json!({"links":[
                    {"name":"studio","label":"Studio","level":"full-access","ended":false},
                    {"name":"gone","label":"Gone","level":"full-access","ended":true}
                ]}),
            );
            linked = call;
        } else if call["params"]["id"] == "machines.status" {
            reply(&mut rt, &call, json!({"machine": HERE, "name": "Desk"}));
        }
    }
    let watch = |id: &str| {
        rx.try_iter()
            .find(|f| f["params"]["input"]["stream"] == id || f["params"]["id"] == id)
            .unwrap_or_else(|| panic!("no {id} once studio is linked"))
    };
    let [bots, links] = ["bots.all", "machines.links"].map(watch);
    let follow = watch("threads.sidebar");
    assert_eq!(
        follow["params"]["input"],
        json!({"machine":"studio","stream":"threads.sidebar","input":{"activityFor":"bots"}})
    );
    let id = follow["id"].as_str().unwrap().to_owned();
    deliver(
        &mut rt,
        &id,
        json!({"item":{"kind":"snapshot","projects":[
            {"id":"p","title":"Project","workspaceRoot":"/there/repo"}
        ],"rows":[
            {"threadId":"far","projectId":"p","title":"Far away","section":"active","orderKey":"b",
             "updatedAt":"2026-12-15T10:10:00Z","providerInstanceId":"scripted",
             "modelSelection":{"instanceId":"scripted","model":"scripted-model"}}
        ],"olderSettled":[]}}),
    );
    rt.frame(0.5);
    (rt, rx, id, [bots, links, linked])
}

pub(super) fn there(rx: &Receiver<Value>, command: &str) -> Value {
    let calls: Vec<Value> = rx.try_iter().collect();
    calls
        .iter()
        .find(|f| {
            f["params"]["input"]["command"] == command || f["params"]["input"]["stream"] == command
        })
        .unwrap_or_else(|| panic!("{command} went nowhere near studio: {calls:?}"))
        .clone()
}

/// Opens the thread on `studio` with one message in it, returning its stream.
fn open_far(rt: &mut Runtime<Window>, rx: &Receiver<Value>) -> String {
    rt.click("far");
    rt.frame(0.3);
    let opened = there(rx, "threads.thread");
    assert_eq!(opened["params"]["id"], "machines.watch");
    assert_eq!(opened["params"]["input"]["machine"], "studio");
    assert_eq!(opened["params"]["input"]["input"]["threadId"], "far");
    let stream = opened["id"].as_str().unwrap().to_owned();
    deliver(
        rt,
        &stream,
        json!({"item":{"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[{"item":{
            "id":"a","type":"assistant_message","text":"Hello from the studio\n\n![Demo](/files/demo.mp4)","messageId":"m"
        }}]}}}),
    );
    stream
}

#[test]
fn threads_of_a_linked_machine_are_listed_and_everything_they_ask_goes_there() {
    let (mut rt, rx, sidebar) = linked();
    assert!(rt.find("t").is_some() && rt.find("far").is_some());

    let stream = open_far(&mut rt, &rx);
    let stream = stream.as_str();
    assert!(shows(&rt, "Hello from the studio"));

    rt.click("composer-far");
    rt.paste("Go on");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let send = there(&rx, "threads.send");
    assert_eq!(send["params"]["id"], "machines.call");
    assert_eq!(send["params"]["input"]["machine"], "studio");
    assert_eq!(send["params"]["input"]["input"]["threadId"], "far");
    assert_eq!(send["params"]["input"]["input"]["text"], "Go on");
    reply(
        &mut rt,
        &send,
        json!({"machine":"key","output":{"delivery":"started","runId":"r","messageId":"n"}}),
    );

    chord(&mut rt, 'k', rune::Mods::default());
    let listing = rx
        .try_iter()
        .find(|f| f["method"] == "command.list")
        .expect("list kernel commands");
    reply(&mut rt, &listing, json!([]));
    rt.frame(0.3);
    assert!(
        rt.find("palette-threads.handoff").is_none() && rt.find("palette-panel.browser").is_some()
    );
    rt.paste("Pin thread");
    rt.frame(0.3);
    rt.click("palette-threads.pin");
    rt.frame(0.2);
    let pin = there(&rx, "threads.pin");
    assert_eq!(pin["params"]["id"], "machines.call");
    assert_eq!(pin["params"]["input"]["machine"], "studio");
    reply(&mut rt, &pin, json!({"machine":"key","output":{}}));
    rt.frame(0.3);

    deliver(&mut rt, stream, json!({"away":"The connection ended."}));
    assert!(shows(&rt, "Studio isn’t answering"));
    assert!(shows(&rt, "Hello from the studio"));
    deliver(&mut rt, stream, json!({"item":{"kind":"synchronized"}}));
    assert!(rt.find("machine-away").is_none());

    rt.click("t");
    rt.frame(0.3);
    let _ = rx.try_iter().count();
    deliver(
        &mut rt,
        &sidebar,
        json!({"item":{"kind":"row.removed","threadId":"far"}}),
    );
    rt.frame(0.5);
    assert!(rt.find("far").is_none() && rt.find("t").is_some());
}

#[test]
fn a_linked_machine_goes_by_its_own_name_in_the_hover_card_and_the_details() {
    let (mut rt, rx, _, [.., linked]) =
        linked_with_bots(json!({"id":"p","title":"Project","workspaceRoot":"/repo"}));
    assert!(!shows(&rt, "Studio"));
    toasts::hover(&mut rt, "far");
    assert!(rt.find("preview-far").is_some() && shows(&rt, "Studio"));

    open_far(&mut rt, &rx);
    rt.click("thread-details");
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "details-machine").label.as_deref(),
        Some("Studio")
    );
    deliver(
        &mut rt,
        linked["id"].as_str().unwrap(),
        json!({"links":[{"name":"studio","label":"Render box","level":"full-access","ended":false}]}),
    );
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "details-machine").label.as_deref(),
        Some("Render box")
    );
}

#[test]
fn a_machine_that_reaches_this_one_shows_reachable_only_while_it_answers_too() {
    let (mut rt, rx, sidebar) = linked();
    workspace_action(&mut rt, "open-machines");
    rt.frame(0.2);
    let calls: Vec<Value> = rx.try_iter().collect();
    let of = |id: &str| calls.iter().find(|f| f["params"]["id"] == id);
    let access = of("machines.access").expect("follow devices")["id"].clone();
    let links = of("machines.links").expect("list links").clone();
    reply(
        &mut rt,
        &links,
        json!({"links":[{"machine":"studio-id","name":"studio","label":"Studio","level":"full-access","addresses":[]}]}),
    );
    deliver(
        &mut rt,
        access.as_str().unwrap(),
        json!({"_tag":"Snapshot","devices":[
            {"name":"Studio","id":"studio-id","kind":"link","level":"full-access","pairedBy":"code","connections":1,"status":"active"}
        ],"requests":[]}),
    );
    let status = |rt: &mut Runtime<Window>| {
        rt.pointer_move(1., 1.);
        rt.frame(0.4);
        let [x, y, w, h] = rect(rt, "machine-link-0-status");
        rt.pointer_move(x + w * 0.5, y + h * 0.5);
        rt.frame(0.);
        rt.frame(0.4);
        rt.help_tooltip().unwrap().0.to_owned()
    };

    deliver(&mut rt, &sidebar, json!({"away":"It didn’t answer."}));
    assert_eq!(status(&mut rt), "Unreachable");
    deliver(
        &mut rt,
        &sidebar,
        json!({"item":{"kind":"snapshot","projects":[],"rows":[],"olderSettled":[]}}),
    );
    assert_eq!(status(&mut rt), "Reachable");
}

#[test]
fn a_review_on_another_machine_follows_its_edits_and_waits_while_it_is_away() {
    let (mut rt, rx, _) = linked();
    open_far(&mut rt, &rx);
    open_surface(&mut rt, "surface-diff");
    let calls: Vec<Value> = rx.try_iter().collect();
    let of = |calls: &[Value], id: &str| {
        let sent = calls.iter().map(|call| (call, &call["params"]["input"]));
        sent.filter(|(_, to)| to["command"] == id || to["stream"] == id)
            .map(|(call, _)| call.clone())
            .collect::<Vec<_>>()
    };
    let source = |files: &[(&str, &str)]| json!({"machine":"key","output":commit::sources(files)});
    let edits = of(&calls, "git.edits");
    assert_eq!(edits[0]["params"]["id"], "machines.watch");
    assert_eq!(edits[0]["params"]["input"]["machine"], "studio");
    let edits = edits[0]["id"].as_str().unwrap();
    reply(
        &mut rt,
        &of(&calls, "git.diff")[0],
        source(&[("a.ts", "aaaaaaa")]),
    );
    deliver(&mut rt, edits, json!({"item":{"coverage":"full"}}));
    reply(
        &mut rt,
        &there(&rx, "git.diff"),
        source(&[("a.ts", "aaaaaaa"), ("b.ts", "bbbbbbb")]),
    );
    rt.click("commit-message-far\n/there/repo");
    rt.paste("fix: b");
    rt.frame(0.3);
    assert!(shows(&rt, "bbbbbbb") && element(&rt, "commit").focusable);

    deliver(&mut rt, edits, json!({"away":"The connection ended."}));
    rt.frame(0.3);
    assert!(shows(&rt, "bbbbbbb") && !element(&rt, "commit").focusable);
    assert!(rt.find("diff-refresh").is_none());
    assert!(of(&rx.try_iter().collect::<Vec<_>>(), "git.diff").is_empty());

    deliver(&mut rt, edits, json!({"item":{"coverage":"full"}}));
    let again = of(&rx.try_iter().collect::<Vec<_>>(), "git.diff");
    assert_eq!(again.len(), 1);
    assert!(!element(&rt, "commit").focusable);
    reply(&mut rt, &again[0], source(&[("a.ts", "a2a2a2a")]));
    rt.frame(0.3);
    assert!(shows(&rt, "a2a2a2a") && !shows(&rt, "bbbbbbb"));
}

#[test]
fn a_subagent_on_another_machine_opens_its_own_files_in_the_main_view() {
    let (mut rt, rx, _) = linked();
    let stream = open_far(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"item":{"kind":"event","event":{"type":"turn-item.updated","payload":{
            "id":"task","type":"subagent","subagentId":"audit","childThreadId":"far-child",
            "title":"Audit the parser","status":"running","driver":"codex","startedAt":"2026-12-15T10:10:00Z"
        }}}}),
    );
    rt.frame(0.3);
    deliver(
        &mut rt,
        &stream,
        json!({"item":{"kind":"event","event":{"type":"subagent.updated","payload":{
            "id":"audit","threadId":"far","childThreadId":"far-child","title":"Audit the parser",
            "status":"running","driver":"codex","startedAt":"2026-12-15T10:10:00Z","updatedAt":"2026-12-15T10:10:00Z"
        }}}}),
    );
    let family = there(&rx, "threads.subagents");
    deliver(
        &mut rt,
        family["id"].as_str().unwrap(),
        json!({"item":{"subagents":[{
            "id":"lexer","threadId":"far-child","childThreadId":"far-lexer","title":"Check the lexer",
            "status":"running","stoppable":true,"driver":"codex","startedAt":"2026-12-15T10:10:00Z","updatedAt":"2026-12-15T10:10:00Z"
        }]}}),
    );
    rt.click("subagent-task");
    rt.frame(0.5);
    rt.click("subagent-back");
    rt.frame(0.5);
    let _ = rx.try_iter().count();
    rt.click("subagents-lexer-stop");
    let stop = there(&rx, "threads.stopBackground");
    assert_eq!(stop["params"]["input"]["machine"], "studio");
    assert_eq!(
        stop["params"]["input"]["input"],
        json!({"threadId":"far-child","taskId":"lexer"})
    );
    rt.click("subagents-audit");
    rt.frame(0.5);
    let _ = rx.try_iter().count();
    rt.click("subagent-open-main");
    rt.frame(0.5);
    let opened = there(&rx, "threads.thread");
    assert_eq!(opened["params"]["input"]["machine"], "studio");
    deliver(
        &mut rt,
        opened["id"].as_str().unwrap(),
        json!({"item":{"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[],"thread":{
            "id":"far-child","projectId":"p","title":"Audit the parser","providerInstanceId":"codex",
            "lineage":{"parentThreadId":"far","relationshipToParent":"subagent"}
        }}}}),
    );
    rt.frame(0.5);
    assert!(rt.find("header-parent").is_some());
    let _ = rx.try_iter().count();
    rt.click("right-panel");
    rt.frame(0.3);
    rt.click("surface-folder");
    rt.frame(0.5);
    let calls: Vec<Value> = rx.try_iter().collect();
    assert!(
        calls
            .iter()
            .any(|call| call["params"]["input"]["machine"] == "studio"
                && call["params"]["input"]["input"]["cwd"] == "/there/repo"),
        "{calls:?}"
    );
}

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures");
const ICON: &str = "project-icons/monodrive.png";

/// The text in the row of the thread on `studio`, where a letter stands for a missing icon.
fn far_says(rt: &Runtime<Window>, text: &str) -> bool {
    let [_, top, _, height] = rect(rt, "far");
    rt.elements()
        .iter()
        .any(|e| e.text.as_deref() == Some(text) && (top..top + height).contains(&e.rect[1]))
}

fn draw_icon(rt: &mut Runtime<Window>) {
    draw_image(rt, ICON, FIXTURES);
}

fn draw_image(rt: &mut Runtime<Window>, src: &str, folder: &str) {
    rt.frame(0.1);
    let image = crate::images::resolve_image(src, Some(folder)).expect("an image source");
    while !image.is_ready() {
        std::thread::yield_now();
    }
    assert!(image.error().is_none(), "{:?}", image.error());
    rt.frame(0.1);
    rt.frame(0.1);
}

fn project_there(rt: &mut Runtime<Window>, sidebar: &str, icon: Value) {
    let mut project = json!({"id":"p","title":"Project","workspaceRoot":"/there/repo"});
    project
        .as_object_mut()
        .unwrap()
        .extend(icon.as_object().unwrap().clone());
    deliver(
        rt,
        sidebar,
        json!({"item":{"kind":"project.updated","project":project}}),
    );
}

#[test]
fn a_project_on_two_machines_shows_its_own_icon_or_the_one_it_has_here() {
    let repository = json!({"canonicalKey":"github.com/example/monodrive"});
    let (mut rt, rx, sidebar) = linked_beside(json!({
        "id":"p","title":"Project","workspaceRoot":FIXTURES,"faviconPath":ICON,
        "repositoryIdentity":repository
    }));
    assert!(
        far_says(&rt, "P"),
        "nothing says yet which repository it is"
    );

    let list = there(&rx, "projects.list");
    assert_eq!(list["params"]["input"]["machine"], "studio");
    reply(
        &mut rt,
        &list,
        json!({"machine":"key","output":{"projects":[
            {"id":"p","title":"Project","workspaceRoot":"/there/repo","repositoryIdentity":repository}
        ]}}),
    );
    draw_icon(&mut rt);
    assert!(!far_says(&rt, "P"));

    project_there(
        &mut rt,
        &sidebar,
        json!({"projectIcon":{"kind":"emoji","emoji":"🌿"}}),
    );
    rt.frame(0.1);
    assert!(far_says(&rt, "🌿"));
}

fn sidebar_says(rt: &Runtime<Window>, text: &str) -> usize {
    rt.elements()
        .iter()
        .filter(|e| e.text.as_deref() == Some(text) && e.rect[0] < 280.)
        .count()
}

#[test]
fn grouped_by_project_a_repository_is_one_project_whichever_machines_its_threads_are_on() {
    let repository = json!({"canonicalKey":"github.com/example/monodrive"});
    let (mut rt, rx, sidebar) = linked_beside(json!({
        "id":"p","title":"Project","workspaceRoot":"/repo","repositoryIdentity":repository
    }));
    let loose = |id: &str| {
        json!({"kind":"row.updated","row":{
            "threadId":id,"projectId":"project:scratch","noProject":true,"title":id,
            "section":"active","orderKey":"c","updatedAt":"2026-12-15T10:10:00Z",
            "providerInstanceId":"scripted",
            "modelSelection":{"instanceId":"scripted","model":"scripted-model"}
        }})
    };
    sidebar_change(&mut rt, loose("loose-here"));
    deliver(&mut rt, &sidebar, json!({"item":loose("loose-there")}));
    workspace_action(&mut rt, "by-project");
    rt.frame(0.5);
    assert_eq!(
        sidebar_says(&rt, "Project"),
        2,
        "nothing says yet they are one repository"
    );
    assert_eq!(sidebar_says(&rt, "Studio"), 1);

    reply(
        &mut rt,
        &there(&rx, "projects.list"),
        json!({"machine":"key","output":{"projects":[
            {"id":"p","title":"Project","workspaceRoot":"/there/repo","repositoryIdentity":repository}
        ]}}),
    );
    rt.frame(0.5);
    assert_eq!(sidebar_says(&rt, "Project"), 1);
    assert_eq!(
        sidebar_says(&rt, "Studio"),
        0,
        "the project is on both machines"
    );
    assert_eq!(sidebar_says(&rt, "No project"), 1);
    let [project, here, far] = ["p", "t", "far"].map(|id| rect(&rt, id)[1]);
    assert!(project < here && here < far);

    rt.click("p");
    rt.frame(0.5);
    assert!(rt.find("t").is_none() && rt.find("far").is_none());

    workspace_action(&mut rt, "by-status");
    rt.frame(0.5);
    rt.click("far");
    workspace_action(&mut rt, "by-project");
    rt.frame(0.5);
    assert!(
        rt.find("far").is_some(),
        "the open thread is shown under its project"
    );

    let mut shown = Data::Nil;
    rt.update(|s, _| {
        if let Some(Ok(Data::String(saved))) = s.shell.eval("remember", &[]) {
            shown = Data::from_json(&serde_json::from_str(&saved).unwrap());
        }
    });
    let (mut rt, _rx) = live_runtime();
    rt.update(|s, _| s.shell.script.call("recall", [shown.clone()]).unwrap());
    rt.frame(0.5);
    assert_eq!(
        sidebar_says(&rt, "Project"),
        1,
        "the next window opens on it"
    );
}

#[test]
fn an_image_only_another_machine_has_is_fetched_and_kept_for_when_it_is_away() {
    let (mut rt, rx, sidebar) = linked();
    let _ = rx.try_iter().count();
    project_there(&mut rt, &sidebar, json!({"faviconPath":"public/icon.png"}));
    let asked = files_asked(&rx);
    assert_eq!(asked.len(), 1);
    assert_eq!(
        asked[0]["params"]["input"],
        json!({"threadId":"far","path":"/there/repo/public/icon.png","machine":"studio"})
    );
    rt.frame(0.1);
    assert!(far_says(&rt, "P"));
    reply(
        &mut rt,
        &asked[0],
        json!({"path":format!("{FIXTURES}/{ICON}"),"sizeBytes":9,"modifiedAt":1}),
    );
    draw_icon(&mut rt);
    assert!(!far_says(&rt, "P"));

    let mut saved = Data::Nil;
    rt.update(|s, _| {
        if let Some(Ok(Data::String(session))) = s.shell.eval("session", &[]) {
            saved = Data::from_json(&serde_json::from_str(&session).unwrap());
        }
    });
    drop(rt);
    let (mut rt, rx, sidebar) = linked();
    rt.update(|s, _| s.shell.script.call("restore", [saved.clone()]).unwrap());
    let _ = rx.try_iter().count();
    project_there(&mut rt, &sidebar, json!({"faviconPath":"public/icon.png"}));
    receive(&mut rt, interrupted_there(&files_asked(&rx)[0]));
    draw_icon(&mut rt);
    assert!(!far_says(&rt, "P"), "the copy outlives the window");

    project_there(&mut rt, &sidebar, json!({"faviconPath":"public/new.png"}));
    rt.frame(0.1);
    assert!(far_says(&rt, "P"), "the old image is not the new one");
}

#[test]
fn a_project_without_a_chosen_icon_shows_the_one_found_in_its_folder() {
    let folder = std::env::temp_dir().join(format!("unblock-found-icon-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let png = std::fs::read(format!("{FIXTURES}/{ICON}")).unwrap();
    let mut ico = vec![0, 0, 1, 0, 1, 0, png[19], png[23], 0, 0, 1, 0, 32, 0];
    ico.extend((png.len() as u32).to_le_bytes());
    ico.extend(22u32.to_le_bytes());
    ico.extend(png);
    std::fs::write(folder.join("favicon.ico"), ico).unwrap();
    let here = folder.to_str().unwrap();
    let repository = json!({"canonicalKey":"github.com/example/monodrive"});
    let (mut rt, rx, _) = linked_beside(json!({
        "id":"p","title":"Project","workspaceRoot":here,"automaticIconPath":"favicon.ico",
        "repositoryIdentity":repository
    }));
    reply(
        &mut rt,
        &there(&rx, "projects.list"),
        json!({"machine":"key","output":{"projects":[
            {"id":"p","title":"Project","workspaceRoot":"/there/repo","automaticIconPath":null,
             "repositoryIdentity":repository}
        ]}}),
    );
    draw_image(&mut rt, "favicon.ico", here);
    std::fs::remove_dir_all(&folder).unwrap();
    assert!(!far_says(&rt, "P"), "the one found here stands for both");
}

#[test]
fn an_icon_found_on_another_machine_is_fetched_until_somebody_chooses_one() {
    let (mut rt, rx, sidebar) = linked();
    reply(
        &mut rt,
        &there(&rx, "projects.list"),
        json!({"machine":"key","output":{"projects":[
            {"id":"p","title":"Project","workspaceRoot":"/there/repo","automaticIconPath":"app/icon.svg"}
        ]}}),
    );
    let asked = files_asked(&rx);
    assert_eq!(
        asked[0]["params"]["input"]["path"],
        "/there/repo/app/icon.svg"
    );
    reply(
        &mut rt,
        &asked[0],
        json!({"path":format!("{FIXTURES}/{ICON}"),"sizeBytes":9,"modifiedAt":1}),
    );
    draw_icon(&mut rt);
    assert!(!far_says(&rt, "P"));

    project_there(
        &mut rt,
        &sidebar,
        json!({"projectIcon":{"kind":"emoji","emoji":"🌿"}}),
    );
    rt.frame(0.1);
    assert!(far_says(&rt, "🌿"));
}

#[test]
fn an_image_in_a_reply_from_elsewhere_is_never_read_from_the_same_path_here() {
    let (mut rt, rx, _) = linked();
    let stream = open_far(&mut rt, &rx);
    let _ = rx.try_iter().count();
    let here = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/fixtures/project-icons/monodrive.png"
    );
    deliver(
        &mut rt,
        &stream,
        json!({"item":{"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[{"item":{
            "id":"a","type":"assistant_message","text":format!("![Chart]({here})"),"messageId":"m"
        }}]}}}),
    );
    rt.frame(0.3);
    let asked = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "threads.file")
        .expect("this machine brings the image over");
    assert_eq!(
        asked["params"]["input"],
        json!({"threadId":"far","path":here,"machine":"studio","glance":true})
    );
    assert!(shows(&rt, "Chart"));

    let folder = crate::scratch_path("linked-image");
    std::fs::create_dir_all(&folder).unwrap();
    let copy = folder.join("copy.png");
    std::fs::copy(here, &copy).unwrap();
    reply(
        &mut rt,
        &asked,
        json!({"path":copy,"sizeBytes":9,"modifiedAt":1}),
    );
    rt.frame(0.1);
    let image = crate::images::resolve_image(&format!("{}?1", copy.display()), folder.to_str())
        .expect("an image source");
    while !image.is_ready() {
        std::thread::yield_now();
    }
    rt.frame(0.1);
    rt.frame(0.1);
    assert_eq!(
        element(&rt, "media-a-0").label.as_deref(),
        Some("Open Chart"),
        "the copy is what it shows"
    );
    std::fs::remove_dir_all(&folder).unwrap();
}

fn files_asked(rx: &Receiver<Value>) -> Vec<Value> {
    rx.try_iter()
        .filter(|call| call["params"]["id"] == "threads.file")
        .collect()
}

#[test]
fn a_large_video_on_another_machine_comes_over_once_it_is_opened_and_says_why_when_none_came() {
    let (mut rt, rx, _) = linked();
    open_far(&mut rt, &rx);
    rt.frame(0.3);
    let asked = files_asked(&rx);
    assert_eq!(asked.len(), 1);
    assert_eq!(
        asked[0]["params"]["input"],
        json!({"threadId":"far","path":"/files/demo.mp4","machine":"studio","glance":true})
    );
    reply(
        &mut rt,
        &asked[0],
        json!({"path":"/files/demo.mp4","sizeBytes":99_000_000,"modifiedAt":1,"held":true}),
    );
    rt.frame(0.3);
    rt.click("media-a-0");
    rt.frame(0.3);
    let asked = files_asked(&rx);
    assert_eq!(asked.len(), 1);
    assert_eq!(
        asked[0]["params"]["input"],
        json!({"threadId":"far","path":"/files/demo.mp4","machine":"studio"})
    );
    assert!(shows(&rt, "Copying from Studio…") && rt.find("file-preview-open").is_none());
    receive(
        &mut rt,
        Data::from_json(&json!({"id":asked[0]["id"],"error":{"message":"It is too large"}})),
    );
    rt.frame(0.1);
    assert!(shows(&rt, "It is too large"));
    rt.click("file-again");
    rt.frame(0.1);
    let asked = files_asked(&rx);
    assert_eq!(asked.len(), 1);
    reply(
        &mut rt,
        &asked[0],
        json!({"path":"/copies/demo.mp4","sizeBytes":9,"modifiedAt":1}),
    );
    rt.frame(0.3);
    rt.click("file-preview-open");
    assert_eq!(
        rt.take_path_requests()[0].path,
        std::path::Path::new("/copies/demo.mp4")
    );
}

#[test]
fn a_link_to_a_file_on_another_machine_never_opens_the_same_path_here() {
    let (mut rt, rx, _) = linked();
    let stream = open_far(&mut rt, &rx);
    let _ = rx.try_iter().count();
    let here = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/fixtures/project-icons/monodrive.png"
    );
    deliver(
        &mut rt,
        &stream,
        json!({"item":{"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[{"item":{
            "id":"a","type":"assistant_message","text":format!("See [The icon]({here})"),"messageId":"m"
        }}]}}}),
    );
    rt.frame(0.3);
    click_words(&mut rt, "The icon");
    rt.frame(0.3);
    assert!(rt.take_path_requests().is_empty());
    let asked = files_asked(&rx);
    assert_eq!(asked.len(), 1);
    assert_eq!(
        asked[0]["params"]["input"],
        json!({"threadId":"far","path":here,"machine":"studio"})
    );
    assert!(shows(&rt, "Copying from Studio…"));
}

#[test]
fn a_text_file_outside_the_folder_of_a_thread_elsewhere_reads_from_its_copy() {
    let (mut rt, rx, _) = linked();
    let stream = open_far(&mut rt, &rx);
    let _ = rx.try_iter().count();
    deliver(
        &mut rt,
        &stream,
        json!({"item":{"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[{"item":{
            "id":"a","type":"assistant_message","text":"See [The notes](/elsewhere/notes.txt)","messageId":"m"
        }}]}}}),
    );
    rt.frame(0.3);
    click_words(&mut rt, "The notes");
    rt.frame(0.3);
    let asked = files_asked(&rx);
    assert_eq!(asked[0]["params"]["input"]["path"], "/elsewhere/notes.txt");
    reply(
        &mut rt,
        &asked[0],
        json!({"path":"/copies/notes.txt","sizeBytes":9,"modifiedAt":1}),
    );
    rt.frame(0.1);
    let read = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.readFile")
        .expect("the copy is on this machine");
    assert_eq!(
        read["params"]["input"],
        json!({"cwd":"/copies","relativePath":"notes.txt"})
    );
    reply(
        &mut rt,
        &read,
        json!({"relativePath":"notes.txt","contents":"written there","byteLength":13,"truncated":false}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "written there"));
}

#[test]
fn the_gallery_of_a_thread_elsewhere_draws_copies_of_its_images() {
    let (mut rt, rx, _) = linked();
    open_far(&mut rt, &rx);
    let _ = rx.try_iter().count();
    rt.click("right-panel");
    rt.frame(0.4);
    rt.click("surface-image");
    rt.frame(0.4);
    let lists: Vec<Value> = rx
        .try_iter()
        .filter(|call| call["params"]["input"]["command"] == "threads.media")
        .collect();
    let here = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/fixtures/project-icons/monodrive.png"
    );
    let entry = |path: &str, kind: &str| {
        json!({"name":path.rsplit('/').next(),"kind":kind,"path":path,"from":"agent","itemId":"a",
            "at":"2026-12-18T10:00:00.000Z","sizeBytes":9,"modifiedAt":1})
    };
    for list in lists {
        let media = if list["params"]["input"]["input"]["only"] == "media" {
            json!([entry(here, "image"), entry("/files/demo.mp4", "video")])
        } else {
            json!([])
        };
        reply(
            &mut rt,
            &list,
            json!({"machine":"key","output":{"media":media,"hasMore":false}}),
        );
    }
    rt.frame(0.3);
    let asked = files_asked(&rx);
    assert_eq!(
        asked.len(),
        1,
        "a video waits until it is opened: {asked:?}"
    );
    assert_eq!(
        asked[0]["params"]["input"],
        json!({"threadId":"far","path":here,"machine":"studio"})
    );
    rt.click(&format!("gallery-{here}"));
    rt.frame(0.3);
    assert!(shows(&rt, "Copying from Studio…"));
    assert!(rt.find("gallery-copy").is_some() && !shows(&rt, "Show in thread"));
}

#[test]
fn a_video_attached_to_a_thread_elsewhere_shows_a_still_from_its_copy() {
    let (mut rt, rx, _) = linked();
    open_far(&mut rt, &rx);
    let _ = rx.try_iter().count();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(std::sync::Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    let video = std::path::PathBuf::from(film(READABLE_FILMS[1]));
    rt.click("attach");
    rt.frame(0.1);
    rt.resolve_file_dialog_files(Some(vec![video.clone()]))
        .unwrap();
    rt.frame(0.1);
    loop {
        let Ok(call) = rx.try_recv() else {
            ready
                .recv_timeout(std::time::Duration::from_secs(3))
                .expect("the file worker did not wake Rune");
            rt.frame(0.1);
            continue;
        };
        let output = match call["params"]["input"]["command"].as_str() {
            Some("threads.attachmentBegin") => json!({"attachmentId":"demo","missing":[]}),
            Some("threads.attachmentFinish") => json!({"path":"/files/attached.mp4",
                "attachment":{"id":"demo","name":"attached.mp4","type":"file","mimeType":"video/mp4"}}),
            _ => continue,
        };
        reply(&mut rt, &call, json!({"machine":"key","output":output}));
        if call["params"]["input"]["command"] == "threads.attachmentFinish" {
            break;
        }
        rt.frame(0.1);
    }
    rt.frame(0.1);
    let asked = files_asked(&rx);
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(
        asked[0]["params"]["input"],
        json!({"threadId":"far","path":"/files/attached.mp4","machine":"studio","glance":true})
    );
    assert!(rt.find("attachment-preview-0-play").is_none());
    reply(
        &mut rt,
        &asked[0],
        json!({"path":video,"sizeBytes":9,"modifiedAt":1}),
    );
    rt.frame(0.1);
    assert!(rt.find("attachment-preview-0-play").is_some());
}

#[test]
fn a_file_attached_to_a_thread_elsewhere_is_uploaded_there() {
    let (mut rt, rx, _) = linked();
    open_far(&mut rt, &rx);
    let _ = rx.try_iter().count();
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(std::sync::Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    rt.click("attach");
    rt.frame(0.1);
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/brands/github.svg");
    rt.resolve_file_dialog_files(Some(vec![file.parent().unwrap().into(), file.clone()]))
        .unwrap();
    rt.frame(0.1);
    let begin = loop {
        if let Ok(request) = rx.try_recv() {
            break request;
        }
        ready
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("the file worker did not wake Rune");
        rt.frame(0.1);
    };
    assert_eq!(
        begin["params"]["input"]["command"],
        "threads.attachmentBegin"
    );
    assert_eq!(begin["params"]["input"]["machine"], "studio");
}

#[test]
fn files_attached_to_a_draft_go_along_to_the_machine_it_starts_on() {
    let (mut rt, rx, _) = linked();
    rt.click("new-thread");
    rt.frame(0.5);
    for call in rx.try_iter().collect::<Vec<_>>() {
        if call["params"]["id"] == "projects.list" {
            reply(
                &mut rt,
                &call,
                json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo",
                    "defaultModelSelection":{"instanceId":"agent","model":"demo"}}]}),
            );
        }
    }
    rt.frame(0.1);
    let look = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "threads.placeOptions")
        .last()
        .expect("ask where it could run");
    reply(
        &mut rt,
        &look,
        json!({"auto":"studio","candidates":[
            {"machine":"here","label":"PC","weight":"normal","eligible":true,"reason":"3 of 16 busy"},
            {"machine":"studio","label":"Studio","weight":"normal","eligible":true,"reason":"1 of 8 busy"}
        ]}),
    );
    let (wake, ready) = channel();
    rt.update(|s, _| {
        s.rows.script.set_waker(std::sync::Arc::new(move || {
            let _ = wake.send(());
        }))
    });
    rt.click("attach");
    rt.frame(0.1);
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/brands/github.svg");
    rt.resolve_file_dialog_files(Some(vec![file.parent().unwrap().into(), file.clone()]))
        .unwrap();
    rt.frame(0.1);
    let begin = loop {
        if let Ok(request) = rx.try_recv() {
            break request;
        }
        ready
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("the file worker did not wake Rune");
        rt.frame(0.1);
    };
    assert_eq!(begin["params"]["id"], "threads.attachmentBegin");
    reply(
        &mut rt,
        &begin,
        json!({"attachment":{"name":"github.svg","id":"kept-here","type":"file"}}),
    );
    rt.frame(0.1);

    rt.click("draft-machine");
    rt.frame(0.3);
    assert!(!element(&rt, "draft-machine-auto").disabled);
    assert!(!element(&rt, "draft-machine-studio").disabled);
    rt.click("draft-machine-auto");
    rt.frame(0.3);
    assert_eq!(element(&rt, "draft-machine").label.as_deref(), Some("Auto"));
    rt.click("composer-new");
    rt.paste("Look at this");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let place = past_checkout(&rx).expect("place the thread");
    assert_eq!(place["params"]["id"], "threads.place");
    assert_eq!(place["params"]["input"]["machine"], "auto");
    assert_eq!(
        place["params"]["input"]["attachments"],
        json!(["kept-here"])
    );
    reply(
        &mut rt,
        &place,
        json!({"threadId":"made","machine":"studio","reason":"chosen by Auto",
            "attachments":[{"name":"github.svg","id":"copied-there","type":"file"}]}),
    );
    rt.frame(0.3);
    let send = there(&rx, "threads.send");
    assert_eq!(send["params"]["input"]["machine"], "studio");
    assert_eq!(
        send["params"]["input"]["input"]["attachments"],
        json!(["copied-there"])
    );
}

#[test]
fn a_new_thread_starts_on_the_machine_picked_under_the_composer() {
    let (mut rt, rx, _) = linked();
    rt.click("new-thread");
    rt.frame(0.5);
    for call in rx.try_iter().collect::<Vec<_>>() {
        if call["params"]["id"] == "projects.list" {
            reply(
                &mut rt,
                &call,
                json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo",
                    "defaultModelSelection":{"instanceId":"agent","model":"demo"}}]}),
            );
        }
    }
    rt.frame(0.1);
    let look = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "threads.placeOptions")
        .last()
        .expect("ask where it could run before the menu opens");
    assert_eq!(look["params"]["input"]["folder"], "/repo");
    assert_eq!(
        element(&rt, "draft-machine").label.as_deref(),
        Some("This machine")
    );
    rt.click("draft-machine");
    rt.frame(0.3);
    assert!(rx.try_recv().is_err(), "opening the menu asks nothing");
    let height = rect(&rt, "draft-machine-menu")[3];
    reply(
        &mut rt,
        &look,
        json!({"auto":"studio","candidates":[
            {"machine":"here","label":"PC","weight":"normal","eligible":true,"reason":"3 of 16 busy"},
            {"machine":"studio","label":"Studio","weight":"chosen","eligible":true,"reason":"1 of 8 busy","folder":"/there"}
        ]}),
    );
    assert!(shows(&rt, "1 of 8 busy") && shows(&rt, "3 of 16 busy"));
    assert_eq!(rect(&rt, "draft-machine-menu")[3], height);
    rt.key(rune::Key::Escape.into());
    rt.frame(0.3);
    rt.click("draft-machine");
    rt.frame(0.3);
    assert!(shows(&rt, "1 of 8 busy") && rx.try_recv().is_err());
    rt.click("draft-machine-studio");
    rt.frame(0.3);
    assert_eq!(
        element(&rt, "draft-machine").label.as_deref(),
        Some("Studio")
    );
    let branch = there(&rx, "git.status");
    assert_eq!(branch["params"]["input"]["machine"], "studio");
    assert_eq!(branch["params"]["input"]["input"]["folder"], "/there");
    deliver(
        &mut rt,
        branch["id"].as_str().unwrap(),
        json!({"item":{"_tag":"snapshot","remote":null,"local":{"isRepo":true,"isDefaultRef":false,
            "refName":"on-studio","hasWorkingTreeChanges":false,
            "workingTree":{"files":[],"insertions":0,"deletions":0}}}}),
    );
    rt.frame(0.3);
    assert!(
        element(&rt, "draft-workspace")
            .label
            .unwrap()
            .ends_with("on-studio")
    );

    rt.click("composer-new");
    rt.paste("Build it there");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.2);
    let place = past_checkout(&rx).expect("place the thread");
    assert_eq!(place["params"]["id"], "threads.place");
    assert_eq!(place["params"]["input"]["machine"], "studio");
    receive(&mut rt, interrupted_there(&place));
    rt.frame(0.1);
    let again = rx.try_recv().expect("a lost answer asks again");
    assert_eq!(
        again["params"], place["params"],
        "the same request, so one thread"
    );
    reply(
        &mut rt,
        &again,
        json!({"threadId":"made","machine":"studio","reason":"chosen by name"}),
    );
    rt.frame(0.3);
    let send = there(&rx, "threads.send");
    assert_eq!(send["params"]["input"]["machine"], "studio");
    assert_eq!(send["params"]["input"]["input"]["threadId"], "made");
    assert_eq!(send["params"]["input"]["input"]["text"], "Build it there");
}

#[test]
fn auto_shows_the_branches_of_the_machine_it_would_choose_and_picking_one_settles_on_it() {
    let (mut rt, rx, _) = linked();
    rt.click("new-thread");
    rt.frame(0.5);
    let sent: Vec<Value> = rx.try_iter().collect();
    reply(
        &mut rt,
        sent.iter()
            .rfind(|call| call["params"]["id"] == "projects.list")
            .unwrap(),
        json!({"projects":[{"id":"p","title":"Project","workspaceRoot":"/repo",
            "defaultModelSelection":{"instanceId":"agent","model":"demo"}}]}),
    );
    rt.frame(0.1);
    let look = rx
        .try_iter()
        .filter(|call| call["params"]["id"] == "threads.placeOptions")
        .last()
        .unwrap();
    reply(
        &mut rt,
        &look,
        json!({"auto":"studio","candidates":[
            {"machine":"here","label":"PC","weight":"normal","eligible":true,"reason":"3 of 16 busy"},
            {"machine":"studio","label":"Studio","weight":"normal","eligible":true,"reason":"1 of 8 busy","folder":"/there"}
        ]}),
    );
    rt.click("draft-machine");
    rt.frame(0.3);
    rt.click("draft-machine-auto");
    rt.frame(0.3);
    let status = there(&rx, "git.status");
    assert_eq!(status["params"]["input"]["input"]["folder"], "/there");
    deliver(
        &mut rt,
        status["id"].as_str().unwrap(),
        json!({"item":{"_tag":"snapshot","remote":null,"local":{"isRepo":true,"isDefaultRef":false,
            "refName":"on-studio","hasWorkingTreeChanges":false,
            "workingTree":{"files":[],"insertions":0,"deletions":0}}}}),
    );
    rt.click("draft-workspace");
    rt.frame(0.3);
    rt.click("draft-folder");
    rt.frame(0.3);
    let refs = there(&rx, "git.refs");
    reply(
        &mut rt,
        &refs,
        json!({"machine":"key","output":{"isRepo":true,"refs":[
            {"name":"on-studio","current":true,"isDefault":false,"worktreePath":null},
            {"name":"main","current":false,"isDefault":true,"worktreePath":null}
        ]}}),
    );
    rt.frame(0.3);
    let label = |rt: &Runtime<Window>, key: &str| element(rt, key).label.unwrap();
    assert_eq!(label(&rt, "draft-workspace"), "Current checkout, on-studio");
    assert_eq!(label(&rt, "draft-machine"), "Auto", "looking keeps Auto");

    rt.click("branch-main");
    rt.frame(0.3);
    assert_eq!(label(&rt, "draft-machine"), "Studio");
    let switch = there(&rx, "git.switch");
    assert_eq!(switch["params"]["input"]["machine"], "studio");
    assert_eq!(
        switch["params"]["input"]["input"],
        json!({"folder":"/there","name":"main"})
    );
}

fn interrupted_there(call: &Value) -> Data {
    Data::from_json(
        &json!({"id":call["id"],"error":{"_tag":"Cause","data":[{"_tag":"Fail","error":{
            "_tag":"CommandFailed","id":"threads.place","reason":"studio stopped answering","mayHaveRun":true
        }}]}}),
    )
}

#[test]
fn text_typed_before_a_thread_elsewhere_loads_stays_and_goes_on() {
    let (mut rt, rx, _) = linked();
    rt.click("far");
    rt.frame(0.3);
    let opened = there(&rx, "threads.thread");
    rt.click("composer-far");
    rt.paste("Where is the time");
    press(&mut rt, rune::Key::Enter);
    rt.frame(0.1);
    assert!(
        rx.try_iter()
            .all(|f| !f.to_string().contains("threads.send"))
    );
    deliver(
        &mut rt,
        opened["id"].as_str().unwrap(),
        json!({"item":{"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[]}}}),
    );
    rt.paste(" going?");
    rt.frame(0.5);
    assert!(shows(&rt, "Where is the time going?"));
    rt.click("send");
    rt.frame(0.3);
    let send = there(&rx, "threads.send");
    assert_eq!(
        send["params"]["input"]["input"]["text"],
        "Where is the time going?"
    );
}

#[test]
fn a_thread_elsewhere_alerts_here_and_opens_from_its_alert() {
    let sink = Rc::new(crate::notifications::RecordingSink::default());
    let (mut rt, rx, _) = linked();
    rt.state.notifications = sink.clone();
    let alerts = there(&rx, "threads.notifications");
    assert_eq!(alerts["params"]["id"], "machines.watch");
    let alerts = alerts["id"].as_str().unwrap();
    let approval = json!({"item":{"kind":"notify","id":"approval:far","category":"approval",
        "threadId":"far","title":"Far away","body":"Waiting for your approval",
        "urgency":"time-sensitive","sound":true,"tone":"wilt","onlyWhenUnfocused":false}});

    rt.window_focus(true);
    rt.frame(0.1);
    deliver(&mut rt, alerts, approval.clone());
    rt.frame(0.1);
    assert!(
        sink.posted.borrow().is_empty(),
        "that machine's settings decided for this one"
    );

    rt.window_focus(false);
    rt.frame(0.1);
    deliver(&mut rt, alerts, approval);
    rt.frame(0.1);
    let posted = sink.posted.borrow()[0].clone();
    assert_eq!(posted.body, "Waiting for your approval · Studio");
    assert_eq!(
        posted.sound.as_deref(),
        Some("felt"),
        "that machine's settings chose the sound here"
    );

    sink.push_click(posted.thread_id);
    rt.frame(0.1);
    let opened = there(&rx, "threads.thread");
    assert_eq!(opened["params"]["input"]["machine"], "studio");
    deliver(
        &mut rt,
        alerts,
        json!({"item":{"kind":"dismiss","id":"approval:far","threadId":"far"}}),
    );
    rt.frame(0.1);
    assert_eq!(sink.dismissed.borrow().as_slice(), &["approval:far"]);
}

#[test]
fn a_window_left_in_front_alerts_once_nobody_uses_it() {
    let sink = Rc::new(crate::notifications::RecordingSink::default());
    let (mut rt, rx, _) = linked();
    rt.state.notifications = sink.clone();
    let alerts = there(&rx, "threads.notifications");
    let alerts = alerts["id"].as_str().unwrap();
    let finished = |run: &str| {
        json!({"item":{"kind":"notify","id":run,"category":"completed",
            "threadId":"far","title":"Far away","body":"Finished working",
            "urgency":"normal","sound":true,"tone":"felt","onlyWhenUnfocused":true}})
    };
    rt.window_focus(true);
    rt.frame(0.1);
    deliver(&mut rt, alerts, finished("run:1"));
    rt.frame(0.1);
    assert!(sink.posted.borrow().is_empty(), "someone is at this window");

    let long_ago = std::time::Instant::now() - 2 * crate::window::WATCHED_AFTER_USE;
    rt.state.focused_at.set(Some(long_ago));
    deliver(&mut rt, alerts, finished("run:2"));
    rt.frame(0.1);
    assert_eq!(sink.posted.borrow().len(), 1);
    assert_eq!(sink.posted.borrow()[0].id, "run:2");
}

#[test]
fn a_skill_outside_the_project_of_a_linked_thread_is_brought_over_to_read() {
    let (mut rt, rx, _) = linked();
    let stream = open_far(&mut rt, &rx);
    deliver(
        &mut rt,
        &stream,
        json!({"item":{"kind":"snapshot","projection":{"runs":[],"visibleTurnItems":[{"item":{
            "id":"a","type":"user_message","text":"$release it","messageId":"m"
        }}]}}}),
    );
    rt.frame(0.3);
    let path = "/home/ada/.claude/skills/release/SKILL.md";
    reply(
        &mut rt,
        &there(&rx, "threads.skills"),
        json!({"machine":"key","output":{"commands":[],"skills":[{"name":"release","path":path}]}}),
    );
    rt.frame(0.3);
    click_words(&mut rt, "\u{2068}release\u{2069} it");
    rt.frame(0.5);
    let asked = files_asked(&rx);
    assert_eq!(asked.len(), 1);
    assert_eq!(
        asked[0]["params"]["input"],
        json!({"threadId":"far","path":path,"machine":"studio"})
    );
}

#[test]
fn the_menu_at_the_caret_of_a_thread_elsewhere_lists_the_threads_there() {
    let (mut rt, rx, _) = linked();
    open_far(&mut rt, &rx);
    rt.click("composer-far");
    super::terminal::types(&mut rt, "Is @oth");
    let watch = there(&rx, "threads.sidebar");
    assert_eq!(watch["params"]["input"]["machine"], "studio");
    deliver(
        &mut rt,
        watch["id"].as_str().unwrap(),
        json!({"item":{"kind":"snapshot","projects":[
            {"id":"p","title":"Project","workspaceRoot":"/there/repo"}
        ],"rows":[
            {"threadId":"other","projectId":"p","title":"Other work","section":"active",
             "orderKey":"a","waitingSince":"2026-12-15T10:10:00Z","updatedAt":"2026-12-15T10:10:00Z"}
        ],"olderSettled":[]}}),
    );
    super::terminal::until(&mut rt, "the thread there", |rt| {
        rt.elements()
            .iter()
            .any(|e| e.label.as_deref() == Some("Other work, Waiting on background work"))
    });
}

#[test]
fn settled_threads_of_a_linked_machine_count_and_page_with_the_ones_here() {
    let (mut rt, rx, sidebar) = linked();
    let settled = |id: &str, at: &str| {
        json!({"threadId":id,"projectId":"p","title":id,"section":"settled","orderKey":id,
            "settledAt":at,"updatedAt":at,"providerInstanceId":"scripted"})
    };
    let counts = |count: u32| json!([{"projectId":"p","count":count}]);
    let there_shows = |rows: Value, count: u32| {
        json!({"item":{"kind":"snapshot","projects":[
            {"id":"p","title":"Project","workspaceRoot":"/there/repo"}
        ],"rows":rows,"olderSettled":counts(count)}})
    };
    let recent = settled("recent", "2026-12-14T10:00:00Z");
    deliver(&mut rt, &sidebar, there_shows(json!([recent]), 40));
    sidebar_change(
        &mut rt,
        json!({"kind":"olderSettled","olderSettled":counts(3)}),
    );
    rt.frame(0.3);
    assert!(
        shows(&rt, "44"),
        "one listed, 40 older there and 3 older here"
    );
    deliver(
        &mut rt,
        &sidebar,
        json!({"item":{"kind":"olderSettled","olderSettled":counts(41)}}),
    );
    sidebar_change(&mut rt, json!({"kind":"olderSettled","olderSettled":[]}));
    rt.frame(0.3);
    assert!(shows(&rt, "42"), "the count follows the other machine");

    rt.click("settled");
    rt.frame(0.5);
    let _ = rx.try_iter().count();
    rt.click("settled-more");
    rt.frame(0.2);
    let next = there(&rx, "threads.sidebar");
    assert_eq!(
        next["params"]["input"],
        json!({"machine":"studio","stream":"threads.sidebar","input":{
            "activityFor":"bots","olderSettledLimit":25,"settledSince":"2026-12-14T10:00:00Z"
        }})
    );
    let earlier = settled("earlier", "2026-11-01T10:00:00Z");
    let next = next["id"].as_str().unwrap();
    deliver(&mut rt, next, there_shows(json!([recent, earlier]), 0));
    rt.frame(0.5);
    assert!(rt.find("recent").is_some() && rt.find("earlier").is_some());
    assert!(rt.find("settled-more").is_none());
    assert!(
        rx.try_iter()
            .any(|f| f["method"] == "@effect/rpc/Interrupt" && f["params"]["requestId"] == *sidebar),
        "the shorter list is let go"
    );
}

#[test]
fn older_threads_of_a_machine_that_is_away_count_without_offering_them() {
    let (mut rt, _rx, sidebar) = linked();
    deliver(
        &mut rt,
        &sidebar,
        json!({"item":{"kind":"olderSettled","olderSettled":[{"projectId":"p","count":7}]}}),
    );
    rt.click("settled");
    rt.frame(0.5);
    assert!(rt.find("settled-more").is_some());
    deliver(&mut rt, &sidebar, json!({"away":"offline"}));
    rt.frame(0.5);
    assert!(shows(&rt, "7") && rt.find("settled-more").is_none());
}
