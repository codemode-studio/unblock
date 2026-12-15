fn main() {
    let mut args = std::env::args().skip(1);
    let mut rune_args = Vec::new();
    let mut socket = None;
    while let Some(arg) = args.next() {
        if arg == "--kernel-socket" || arg.starts_with("--kernel-socket=") {
            let path = arg
                .strip_prefix("--kernel-socket=")
                .map(str::to_owned)
                .or_else(|| args.next());
            if socket.is_some()
                || path
                    .as_deref()
                    .is_none_or(|s| s.is_empty() || s.starts_with('-'))
            {
                eprintln!("Pass --kernel-socket PATH once with a scratch kernel socket.");
                std::process::exit(2);
            }
            socket = path;
        } else {
            rune_args.push(arg);
        }
    }
    let app = rune::App::new(unblock_app::window::spec())
        .chrome(unblock_app::window::CHROME)
        .args(rune_args);
    if let Some(path) = socket {
        app.on_modifiers(unblock_app::window::modifiers)
            .init(move || unblock_app::window::live(path.into()))
            .run();
    } else {
        app.run();
    }
}
