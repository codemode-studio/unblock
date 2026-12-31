use super::panel::{black_pages, recording, temp_file};
use super::terminal::until;
use super::*;

fn asked(rx: &Receiver<Value>) -> Vec<Value> {
    rx.try_iter()
        .filter(|call| call["params"]["id"] == "threads.file")
        .collect()
}

fn replied(rt: &mut Runtime<Window>, stream: &str, text: &str, streaming: bool) {
    deliver(
        rt,
        stream,
        json!({"kind":"snapshot","projection":{"thread":{"id":"t"},"runs":[],"visibleTurnItems":[
            {"item":{"id":"a","type":"assistant_message","messageId":"m","text":text,"streaming":streaming}}]}}),
    );
    rt.frame(0.3);
}

/// A thread whose agent answered with `text`, with every file in it where it says.
fn thread_with(text: &str) -> (Runtime<Window>, Receiver<Value>) {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    replied(&mut rt, &stream, text, false);
    for call in asked(&rx) {
        let path = call["params"]["input"]["path"].as_str().unwrap().to_owned();
        let mut file = json!({"path":path,"sizeBytes":9,"modifiedAt":1});
        if let Ok(head) = std::fs::read_to_string(&path)
            && !path.ends_with(".pdf")
        {
            file["head"] = json!(head);
        }
        reply(&mut rt, &call, file);
    }
    rt.frame(0.3);
    (rt, rx)
}

/// macOS reads neither WebM nor an AV1 picture this small, and Linux may have no H.264 decoder.
pub(super) const READABLE_FILMS: [&str; 2] = if cfg!(target_os = "macos") {
    ["turned.mp4", "turned.mp4"]
} else {
    ["av1.mp4", "vp8.webm"]
};

pub(super) fn film(name: &str) -> String {
    format!("{}/src/film/{name}", env!("CARGO_MANIFEST_DIR"))
}

fn label(rt: &Runtime<Window>, key: &str) -> String {
    element(rt, key).label.unwrap_or_default()
}

#[test]
fn a_reply_plays_its_videos_in_place_one_at_a_time_and_larger_from_the_same_moment() {
    let [before, after] = READABLE_FILMS;
    let copy = temp_file(
        &format!("reply-{after}"),
        std::fs::read(film(after)).unwrap(),
    );
    let text = format!(
        "![Before]({})\n\n![After]({})",
        film(before),
        copy.display()
    );
    let (mut rt, _rx) = thread_with(&text);
    let says = |key: &'static str, what: &'static str| {
        move |rt: &mut Runtime<Window>| label(rt, key) == what
    };
    assert_eq!(label(&rt, "media-a-0"), "Play Before");
    rt.click("media-a-0");
    until(
        &mut rt,
        "the first one playing",
        says("media-a-0", "Pause Before"),
    );
    rt.click("media-a-1");
    until(
        &mut rt,
        "the second one playing",
        says("media-a-1", "Pause After"),
    );
    assert_eq!(label(&rt, "media-a-0"), "Play Before");

    rt.click("player-larger");
    rt.frame(0.3);
    assert!(rt.find("file-preview").is_some());
    press(&mut rt, rune::Key::Left);
    rt.frame(0.3);
    let title = |rt: &Runtime<Window>| label(rt, "file-preview");
    assert_eq!(title(&rt), "Before", "the arrows go through the message");
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.6);
    assert!(rt.find("file-preview").is_none());
    std::fs::remove_file(copy).unwrap();
}

#[test]
fn a_reply_shows_the_files_on_lines_of_their_own_and_leaves_the_rest_as_links() {
    let tone = recording("reply-tone.wav", 20);
    let plan = temp_file("reply-plan.pdf", black_pages(3));
    let times = temp_file("reply-times.csv", "Frame,\"Time, ms\"\nfirst,5.8\n");
    let notes = temp_file(
        "reply-notes.md",
        "# Why it waits\n\nThe **queue** is `full`.\n",
    );
    let text = format!(
        "The notes are in [the folder]({notes}).\n\n```md\n![Not this]({plan})\n```\n\n\
         [Tone]({tone})\n\n![Plan]({plan})\n[Times]({times})\n\n[Notes]({notes})",
        tone = tone.display(),
        plan = plan.display(),
        times = times.display(),
        notes = notes.display(),
    );
    let (mut rt, rx) = thread_with(&text);
    rt.frame(0.1);
    assert!(rt.find("media-a-4").is_none(), "four files are shown");

    assert_eq!(element(&rt, "player-length").text.as_deref(), Some("0:20"));
    rt.click("player-toggle");
    rt.frame(0.3);
    assert_eq!(label(&rt, "player-toggle"), "Pause");

    assert_eq!(label(&rt, "media-a-1"), "Open Plan");
    let page = element(&rt, "pdf-page-1").rect;
    assert!(page[2] == 240. && rt.find("pdf-page-2").is_none());
    for words in ["Time, ms", "5.8", "Why it waits", "The queue is full."] {
        assert!(shows(&rt, words), "{words}");
    }

    rt.click("media-a-2");
    rt.frame(0.3);
    let read = rx
        .try_iter()
        .find(|call| call["params"]["id"] == "projects.readFile")
        .expect("a document opens over the thread");
    assert!(
        read["params"]["input"]["relativePath"]
            .as_str()
            .unwrap()
            .ends_with("reply-times.csv")
    );
    press(&mut rt, rune::Key::Right);
    rt.frame(0.3);
    assert_eq!(label(&rt, "file-preview"), "Notes");
    for path in [tone, plan, times, notes] {
        std::fs::remove_file(path).unwrap();
    }
}

#[test]
fn a_link_stays_in_its_sentence_while_the_reply_is_still_written() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    replied(&mut rt, &stream, "[Notes](/files/notes.md)", true);
    assert!(asked(&rx).is_empty(), "the sentence can go on");
    replied(&mut rt, &stream, "[Notes](/files/notes.md) says why.", true);
    assert!(asked(&rx).is_empty());
    replied(&mut rt, &stream, "[Notes](/files/notes.md)\n\nThat’s", true);
    assert_eq!(asked(&rx).len(), 1);
}

#[test]
fn a_message_with_many_files_shows_six_and_opens_the_rest_from_the_last() {
    let shots = (1..=8).map(|n| format!("![Shot {n}](/files/shot-{n}.png)"));
    let (mut rt, _rx) = thread_with(&shots.collect::<Vec<_>>().join("\n"));
    assert_eq!(label(&rt, "media-a-5"), "Open Shot 6 and 2 more");
    assert!(rt.find("media-a-6").is_none());
    rt.click("media-a-5");
    rt.frame(0.3);
    for _ in 0..3 {
        press(&mut rt, rune::Key::Right);
        rt.frame(0.1);
    }
    assert_eq!(label(&rt, "file-preview"), "Shot 8");
}

#[test]
fn models_stand_beside_each_other_and_one_that_cannot_be_shown_says_why() {
    let (mut rt, rx) = live_runtime();
    let stream = connect(&mut rt, &rx);
    let text = "![Crate](/tmp/crate.gltf)\n![Scene](/tmp/scene.blend)\n\n\
        - Or [this](/tmp/other.stl).\n- The boat: ![Boat](/tmp/boat.stl)";
    replied(&mut rt, &stream, text, false);
    let calls = asked(&rx);
    assert_eq!(calls.len(), 3, "a model a sentence links to stays a link");
    assert!(
        calls
            .iter()
            .all(|call| call["params"]["input"]["model"] == true)
    );
    let model = json!({"path":"/tmp/kept/crate.gltf","sizeBytes":9,"modifiedAt":1,
        "without":["wood.png","sail.png","mast.png"]});
    reply(&mut rt, &calls[0], model);
    let boat = json!({"path":"/tmp/boat.stl","sizeBytes":9,"modifiedAt":1});
    reply(&mut rt, &calls[2], boat);
    rt.frame(0.3);
    assert!(rt.find("html-page-frame-media-a~1~in-0").is_some());
    assert!(shows(&rt, "Shown without wood.png and 2 more"));
    let [x, _, width, _] = rect(&rt, "html-page-frame-media-a-0");
    let beside = rect(&rt, "model-media-a-1");
    assert_eq!(beside[0], x + width + 4.);
    assert_eq!(beside[2], width);

    let why = "Install Blender to see scene.blend.";
    receive(
        &mut rt,
        Data::from_json(&json!({"id":calls[1]["id"],"error":{"message":why}})),
    );
    rt.frame(0.3);
    assert!(shows(&rt, why));
    let alone = rect(&rt, "html-page-frame-media-a-0");
    assert!(alone[2] > width * 2. && alone[3] > 400.);
}

#[test]
fn an_opened_image_zooms_where_it_is() {
    let path = temp_file("reply-shot.png", {
        let pixels = [90, 120, 200, 255].repeat(1600 * 1000);
        rune::ClipboardImage::from_rgba(1600, 1000, &pixels)
            .unwrap()
            .png()
            .to_vec()
    });
    let (mut rt, _rx) = thread_with(&format!("![Shot]({})", path.display()));
    rt.click("media-a-0");
    let key = format!("image-zoom-gallery-preview-{}", path.display());
    let shown = format!("{key}-picture");
    until(&mut rt, "the picture", |rt| rt.find(&shown).is_some());
    rt.frame(0.5);
    let room = element(&rt, &key).rect;
    let fitted = element(&rt, &shown).rect;
    assert!(fitted[2] < room[2] && fitted[3] < room[3], "it fits: {fitted:?} in {room:?}");

    let at = [fitted[0] + fitted[2] * 0.25, fitted[1] + fitted[3] * 0.25];
    let under = |rt: &Runtime<Window>| {
        let [x, y, w, h] = element(rt, &shown).rect;
        [(at[0] - x) / w, (at[1] - y) / h]
    };
    let click = |rt: &mut Runtime<Window>| {
        rt.pointer_down(at[0], at[1]);
        rt.pointer_up(at[0], at[1]);
        rt.frame(0.016);
    };
    rt.pointer_move(at[0], at[1]);
    rt.frame(0.016);
    assert_eq!(rt.cursor(), rune::Cursor::ZoomIn);
    click(&mut rt);
    let started = element(&rt, &shown).rect[2];
    assert!(started < fitted[2] * 1.4, "it glides there: {started}");
    rt.frame(0.6);
    rt.frame(0.6);
    let near = element(&rt, &shown).rect;
    assert!((near[2] / fitted[2] - 1.5).abs() < 0.01, "a little closer: {near:?}");
    assert!(under(&rt).iter().all(|part| (part - 0.25).abs() < 0.01));
    assert_eq!(rt.cursor(), rune::Cursor::ZoomOut);
    assert!(rt.find("image-lightbox").is_none(), "no window opens over it");

    let mut width = near[2];
    for (gesture, precise) in [("a wheel", false), ("a trackpad", true)] {
        let mut event = rune::WheelEvent::new(0., 30.);
        [event.x, event.y] = at;
        event.precise = precise;
        rt.wheel_event(event);
        rt.frame(0.6);
        rt.frame(0.6);
        let now = element(&rt, &shown).rect[2];
        assert!(now > width * 1.3, "{gesture} goes on: {now}");
        width = now;
    }
    let mut pinch = rune::MagnifyEvent::new(0.2);
    [pinch.x, pinch.y] = at;
    rt.magnify_event(pinch);
    rt.frame(0.016);
    let closer = element(&rt, &shown).rect;
    assert!((closer[2] / width - 1.2).abs() < 0.01, "a pinch follows the fingers");
    assert!(under(&rt).iter().all(|part| (part - 0.25).abs() < 0.01));

    rt.pointer_down(at[0], at[1]);
    rt.pointer_move(at[0] - 60., at[1] - 40.);
    rt.frame(0.016);
    assert_eq!(rt.cursor(), rune::Cursor::Grabbing);
    rt.pointer_up(at[0] - 60., at[1] - 40.);
    rt.frame(0.3);
    let moved = element(&rt, &shown).rect;
    assert!((moved[0] - closer[0] + 60.).abs() < 1. && (moved[1] - closer[1] + 40.).abs() < 1.);
    assert_eq!(moved[2], closer[2], "a drag doesn't zoom");

    click(&mut rt);
    rt.frame(0.6);
    rt.frame(0.6);
    let back = element(&rt, &shown).rect;
    assert!(back.iter().zip(fitted).all(|(a, b)| (a - b).abs() < 0.5), "{back:?} {fitted:?}");
    press(&mut rt, rune::Key::Escape);
    rt.frame(0.6);
    assert!(rt.find("file-preview").is_none());
    std::fs::remove_file(path).unwrap();
}
