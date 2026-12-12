use crate::{theme::Theme, view::View};
use rune::{AppSpec, Cx, El, memo::memo};
use rune_psychoscript::{Data, HostNode};
use std::rc::Rc;

pub struct Window {
    shell: View,
    rows: Rc<View>,
    sidebar: Data,
}

fn init() -> Window {
    let theme = Theme::fixture();
    let rows = Rc::new(View::load(
        "threads",
        include_str!("../fixtures/threads/views/row.js"),
        &theme,
        None,
    ));
    let renderer = rows.clone();
    let slot = HostNode::new("slot", move |args| {
        if args.string("name") != Some("sidebar.thread-row") {
            return Err("Unknown slot".into());
        }
        let key = args
            .string("id")
            .filter(|id| !id.is_empty())
            .ok_or("Missing slot id")?;
        let Some(input @ Data::Map(_)) = args.data("input") else {
            return Err("Expected a slot input object".into());
        };
        Ok(renderer.draw(key, &[input]))
    })
    .props(|p| matches!(p, "name" | "id" | "input"));
    let shell = View::load(
        "shell",
        include_str!("../fixtures/shell/views/window.js"),
        &theme,
        Some(slot),
    );
    let sidebar = Data::from_json(
        &serde_json::from_str(include_str!("../fixtures/threads.sidebar.json"))
            .expect("threads.sidebar"),
    );
    Window {
        shell,
        rows,
        sidebar,
    }
}

fn view(state: &Window, cx: &mut Cx<Window>) -> El {
    let reduced = cx.is_reduced_motion();
    state.shell.script.set_reduced_motion(reduced);
    state.rows.script.set_reduced_motion(reduced);
    memo(
        "window",
        (
            state.shell.script.version(),
            state.rows.script.version(),
            reduced,
        ),
        || {
            state
                .shell
                .draw("window", std::slice::from_ref(&state.sidebar))
        },
    )
}

pub fn spec() -> AppSpec<Window> {
    let mut spec = AppSpec::new("Unblock", (1000., 700.), init, view);
    spec.min_size = Some((820., 480.));
    spec.poll = Some(|s, t, tx| s.shell.script.poll(t, tx) | s.rows.script.poll(t, tx));
    spec.setup = Some(|s, w| {
        s.shell.script.set_waker(w.clone());
        s.rows.script.set_waker(w);
    });
    spec
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime};
    use rune_psychoscript::Sources;

    fn gallery() -> Runtime<Window> {
        let spec = spec();
        let mut rt = Runtime::new((spec.init)(), spec.view, spec.size, Env::new(true, 1.));
        rt.poll = spec.poll;
        rt.frame(0.);
        rt
    }

    #[test]
    fn shell_selection_survives_collapsing_the_threads_view() {
        let mut rt = gallery();
        assert!(rt.find("content-thread-002").is_some());
        rt.click("thread-002");
        assert!(rt.find("selected-thread-002").is_some());
        rt.click("active");
        assert!(rt.find("content-thread-002").is_none());
        rt.click("active");
        assert!(rt.find("content-thread-002").is_some());
        assert!(rt.find("selected-thread-002").is_some());
        rt.click("collapse");
        assert!(rt.find("thread-002").is_none());
        assert!(rt.find("thread-006").is_none());
        rt.click("expand");
        assert!(rt.find("thread-006").is_some());
        assert!(rt.find("thread-008").is_some());
        rt.click("toggle");
        assert!(rt.find("thread-002").is_none());
        rt.click("toggle");
        assert!(rt.find("thread-002").is_some());
    }

    #[test]
    fn unchanged_frame_skips_both_scripts() {
        let mut rt = gallery();
        let calls = |window: &Window| {
            (
                window.shell.script.metrics().vm_calls,
                window.rows.script.metrics().vm_calls,
            )
        };
        let initial = calls(&rt.state);
        assert!(initial.0 > 0 && initial.1 > 0);
        rt.update(|_, _| {});
        rt.frame(1. / 60.);
        assert_eq!(initial, calls(&rt.state));
    }

    #[test]
    fn broken_row_renderer_preserves_each_row_and_shell_input() {
        let mut rt = gallery();
        rt.state
            .rows
            .script
            .reload(Sources::single(
                "module.exports={render(){throw new Error('broken row')}}",
            ))
            .unwrap();
        rt.click("thread-002");
        assert!(rt.find("content-thread-001").is_some());
        assert!(rt.find("content-thread-002").is_some());
        assert!(rt.find("selected-thread-002").is_some());
    }
}
