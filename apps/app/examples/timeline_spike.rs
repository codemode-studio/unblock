use rune::{Cx, El, Env, Ime, Runtime, ScrollSpec, TextEdit, TextStyle, col, text, text_input};
use std::time::Instant;

struct Session {
    rows: Vec<String>,
    draft: TextEdit,
}

fn view(s: &Session, _: &mut Cx<Session>) -> El {
    let list = col()
        .key("rows")
        .growth(rune::GrowthSpec::default())
        .w_full()
        .virtual_rows(
            s.rows.len(),
            44.,
            |_: &Session, i| format!("message-{i}").into(),
            |s: &Session, i| {
                text(&s.rows[i])
                    .key(format!("message-{i}"))
                    .w_full()
                    .py(8.)
                    .wrap()
            },
        )
        .virtual_rows_version(1)
        .virtual_rows_append_only();
    col()
        .w_full()
        .h_full()
        .child(
            col()
                .w_full()
                .grow(1.)
                .scroll(ScrollSpec { stick_bottom: true })
                .child(list),
        )
        .child(
            text_input(&s.draft, TextStyle::new(14., 400.))
                .key("draft")
                .label("Message")
                .w_full()
                .h(100.)
                .on_edit(|s: &mut Session| &mut s.draft),
        )
}

fn main() {
    for n in [500, 10000] {
        let rows = (0..n)
            .map(|i| {
                format!(
                    "{i} {}",
                    "Release the cart when the session expires. ".repeat(i % 7 + 1)
                )
            })
            .collect();
        let start = Instant::now();
        let mut rt = Runtime::new(
            Session {
                rows,
                draft: TextEdit::new(""),
            },
            view,
            (744., 800.),
            Env::new(true, 1.),
        );
        rt.frame(0.);
        let first = start.elapsed();
        for _ in 0..10 {
            rt.frame(1. / 60.);
        }
        let (x, y) = rt.find("draft").unwrap();
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(0.);
        rt.paste("Check the cart\n@checkout ");
        rt.frame(0.);
        rt.ime(Ime::Preedit("かな".into(), None, Vec::new()));
        rt.frame(0.);
        rt.ime(Ime::Commit("かな".into()));
        rt.frame(0.);
        let mut samples = vec![];
        for i in 0..300 {
            let start = Instant::now();
            rt.update(|s, _| {
                if i % 30 == 0 {
                    s.rows.push(format!("Answer {i}"))
                } else {
                    s.rows.last_mut().unwrap().push_str(" more text")
                }
            });
            rt.frame(1. / 60.);
            samples.push(start.elapsed());
        }
        assert_eq!(rt.state.draft.text, "Check the cart\n@checkout かな");
        let last = format!("message-{}", n + 9);
        let (_, tail) = rt.find(&last).expect("last message");
        assert!(tail < 700. && tail > 0., "tail y {tail}");
        rt.wheel(240., 300., 1200.);
        for _ in 0..90 {
            rt.frame(1. / 60.);
        }
        let (anchor, y) = (n - 60..n + 10)
            .find_map(|i| {
                let key = format!("message-{i}");
                let (_, y) = rt.find(&key)?;
                (100.0..500.0).contains(&y).then_some((key, y))
            })
            .expect("visible message");
        println!("anchor {anchor} y {y}");
        rt.update(|s, _| s.rows.push("Another reply".into()));
        for _ in 0..10 {
            rt.frame(1. / 60.);
        }
        assert!((rt.find(&anchor).unwrap().1 - y).abs() < 1.);
        samples.sort();
        println!(
            "{n} rows, first {first:?}, mutation median {:?}, p95 {:?}, last y {tail}",
            samples[150], samples[285]
        );
    }
}
