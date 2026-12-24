//! Draws an extension's own views, each in a VM of its own with little time and memory, and
//! carries what they ask for back to the shell's script.

use crate::{theme::Theme, window::Window};
use rune::{TextStyle, el};
use rune_psychoscript::{
    Data, ENTRY, Host, HostNode, Record, RoutedEvent, Script, ScriptOptions, Sources, Val,
};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, HashMap, VecDeque},
    rc::Rc,
    time::Duration,
};

const KEPT: usize = 8;
const FRAME: Duration = Duration::from_millis(20);
const MEMORY: usize = 4 * 1024 * 1024;
const REASON: usize = 1_000;

/// What extension views asked for since the shell last drew, and a count that moves when one of
/// them ran, since the shell's own script did not.
#[derive(Default)]
pub(crate) struct ExtensionViews {
    asked: RefCell<Vec<Data>>,
    /// The revision of each view that last failed to draw, by id.
    failing: RefCell<HashMap<String, String>>,
    /// Each view that began or stopped failing and has not been reported.
    news: RefCell<Vec<Data>>,
    revision: Cell<u64>,
}

struct Drawn {
    id: String,
    source: String,
    script: Script,
}

impl ExtensionViews {
    pub(crate) fn revision(&self) -> u64 {
        self.revision.get()
    }

    /// `require("@unblock/extensionCalls")()` in the shell: the commands views asked to run, each once.
    pub(crate) fn register(self: &Rc<Self>, host: &mut Host<'_>) {
        let views = self.clone();
        let take = host.ctx().new_local_fn("extensionCalls", move |ctx, _| {
            Ok(Data::List(views.asked.take()).to_val(ctx))
        });
        host.register_module("@unblock/extensionCalls", take);
        let views = self.clone();
        let take = host.ctx().new_local_fn("extensionFailures", move |ctx, _| {
            Ok(match views.news.take() {
                news if news.is_empty() => Val::UNDEFINED,
                news => Data::List(news).to_val(ctx),
            })
        });
        host.register_module("@unblock/extensionFailures", take);
    }

    /// Keeps a view's first failure at a revision, and that it drew again after one.
    fn note(&self, id: &str, revision: &str, failure: Option<&str>) {
        let mut failing = self.failing.borrow_mut();
        let changed = match failure {
            Some(_) if failing.get(id).is_some_and(|known| known == revision) => false,
            Some(_) => {
                failing.insert(id.to_owned(), revision.to_owned());
                true
            }
            None => failing.remove(id).is_some(),
        };
        if changed {
            let reason = failure.map(|text| Data::String(text.chars().take(REASON).collect()));
            self.news.borrow_mut().push(Data::Map(BTreeMap::from([
                ("view".to_owned(), Data::String(id.to_owned())),
                ("revision".to_owned(), Data::String(revision.to_owned())),
                ("error".to_owned(), reason.unwrap_or_default()),
            ])));
        }
    }

    fn load(self: &Rc<Self>, id: &str, source: &str) -> Drawn {
        let acting = Rc::new(Cell::new(false));
        let (views, name, allowed) = (self.clone(), id.to_owned(), acting.clone());
        let options = ScriptOptions::new()
            .setup(move |host| {
                let (views, name, allowed) = (views.clone(), name.clone(), allowed.clone());
                let run = host.ctx().new_local_fn("run", move |ctx, args| {
                    if !allowed.get() {
                        return Err(ctx.error("Call run from an event, not while drawing."));
                    }
                    let command = Data::from_val(ctx, args.get(0));
                    let input = Data::from_val(ctx, args.get(1));
                    views.asked.borrow_mut().push(Data::Map(BTreeMap::from([
                        ("view".to_owned(), Data::String(name.clone())),
                        ("command".to_owned(), command),
                        ("input".to_owned(), input),
                    ])));
                    Ok(Val::UNDEFINED)
                });
                let module = Record::build(host.ctx(), 1, |module| {
                    module.val("run", run);
                });
                host.register_module("@unblock/extension", module);
                Ok(())
            })
            .time_limit(FRAME)
            .memory_limit(MEMORY);
        let script = Script::with_options("extension", Sources::single(source.to_owned()), options);
        let views = self.clone();
        script.set_event_router(Some(Rc::new(move |_, event: RoutedEvent, tx| {
            acting.set(true);
            let ran = event.run(tx);
            acting.set(false);
            views.revision.set(views.revision.get().wrapping_add(1));
            ran
        })));
        Drawn {
            id: id.to_owned(),
            source: source.to_owned(),
            script,
        }
    }
}

pub(crate) fn node(views: Rc<ExtensionViews>) -> HostNode {
    let kept = RefCell::new(VecDeque::<Drawn>::new());
    HostNode::new("extensionView", move |args| {
        let fallback = std::mem::take(&mut args.children)
            .into_iter()
            .next()
            .unwrap_or_else(el);
        let Some(source) = args.string("source") else {
            return Ok(fallback);
        };
        let id = args.string("id").unwrap_or_default();
        let mut kept = kept.borrow_mut();
        let found = kept
            .iter()
            .position(|old| old.id == id && old.source == source);
        let drawn = match found.and_then(|at| kept.remove(at)) {
            Some(drawn) => drawn,
            None => views.load(id, source),
        };
        kept.push_front(drawn);
        kept.truncate(KEPT);
        let drawn = kept.front().expect("just added");
        let colors: HashMap<_, _> = Theme::fixture()
            .colors
            .keys()
            .filter_map(|key| args.palette(key).map(|color| (key.clone(), color)))
            .collect();
        let script = &drawn.script;
        script.set_palette(Rc::new(move |key, _| colors.get(key).copied()));
        script.set_reduced_motion(args.reduced_motion());
        let render = script.module().and_then(|module| {
            script
                .with_ctx(|ctx| module.get_fn(ctx, "render"))
                .flatten()
        });
        let result = match (render, script.error()) {
            (_, Some(error)) => Err(error.message),
            (None, None) => Err("The view exports no render function.".to_owned()),
            (Some(render), None) => script
                .with_event_tag(0, || {
                    let input = args.data("input").unwrap_or_default();
                    script.try_render_fn::<Window>(args.dark(), &render, &[input])
                })
                .map_err(|error| error.message),
        }
        .map_err(|message| match args.string("file") {
            Some(file) => message.replace(ENTRY, file),
            None => message,
        });
        if let Some(revision) = args.string("revision") {
            views.note(&drawn.id, revision, result.as_ref().err().map(String::as_str));
        }
        Ok(match result {
            Ok(Some(shown)) => shown,
            Err(message) if args.flag("explain") => {
                let color = args.palette("status-danger").unwrap_or_default();
                rune::col().w_full().gap(4.).children([
                    fallback,
                    rune::text(message)
                        .font(TextStyle::new(12., 400.).lh(16.))
                        .color(color),
                ])
            }
            Ok(None) if args.flag("explain") => el(),
            _ => fallback,
        })
    })
    .props(|key| matches!(key, "id" | "source" | "revision" | "input" | "explain" | "file"))
}
