use std::path::PathBuf;
use unblock_app::{APP_ID, window::Launch};

const EXPECTED: &str = "Expected --kernel-socket PATH, --session FILE or --space ID.";

fn options(args: impl Iterator<Item = String>) -> Result<(Launch, Vec<String>), &'static str> {
    let mut args = args;
    let mut rune_args = Vec::new();
    let mut launch = None;
    let mut session = None;
    while let Some(arg) = args.next() {
        let (name, value) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(n, v)| (n, Some(v.to_owned())));
        let required = || {
            value
                .or_else(|| args.next())
                .filter(|s| !s.is_empty() && !s.starts_with('-'))
                .ok_or(EXPECTED)
        };
        let choice = match name {
            "--kernel-socket" => Launch::Socket(PathBuf::from(required()?), None),
            "--space" => Launch::Persistent(Some(required()?)),
            "--session" => {
                if session.replace(PathBuf::from(required()?)).is_some() {
                    return Err("Use --session FILE once.");
                }
                continue;
            }
            "--fixture" if arg == name => Launch::Fixture,
            "--fixture" => return Err("Use --fixture without a value."),
            _ => {
                rune_args.push(arg);
                continue;
            }
        };
        if launch.replace(choice).is_some() {
            return Err("Use only one of --fixture, --space ID or --kernel-socket PATH.");
        }
    }
    let launch = match (launch.unwrap_or(Launch::Persistent(None)), session) {
        (Launch::Socket(path, _), session) => Launch::Socket(path, session),
        (launch, None) => launch,
        (_, Some(_)) => return Err("Use --session FILE with --kernel-socket PATH."),
    };
    Ok((launch, rune_args))
}

/// The repository to read views from, which only a debug build honors.
fn checkout() -> Option<PathBuf> {
    let folder = std::env::var_os("UNBLOCK_DEV_VIEWS").filter(|folder| !folder.is_empty())?;
    cfg!(debug_assertions).then(|| PathBuf::from(folder))
}

/// The class of the app's windows on Linux, which its launcher entry names too. Omarchy raises the
/// window a clicked notification came from only when this is the app's name.
const WINDOW_CLASS: &str = "unblock";

/// Whether a test drives this window, which then keeps its notifications and sounds to itself.
fn is_inspected(args: &[String]) -> bool {
    args.iter().any(|arg| arg.starts_with("--inspect-socket"))
}

fn main() {
    let (launch, args) = options(std::env::args().skip(1)).unwrap_or_else(|reason| {
        eprintln!("{reason}");
        std::process::exit(2);
    });
    rune::set_app_id(WINDOW_CLASS);
    rune::url_schemes(["unblock"]);
    if matches!(launch, Launch::Persistent(None))
        && unblock_app::is_installed()
        && !rune::single_instance(APP_ID)
    {
        return;
    }
    if !is_inspected(&args) {
        unblock_app::notifications::register();
    }
    unblock_app::window::app(launch, checkout())
        .args(args)
        .run();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_targets_never_fall_through_to_the_default_home() {
        let parse = |s: &str| options(s.split_whitespace().map(String::from));
        assert!(matches!(parse(""), Ok((Launch::Persistent(None), _))));
        assert!(matches!(parse("--fixture"), Ok((Launch::Fixture, _))));
        assert!(
            matches!(parse("--space=lab"), Ok((Launch::Persistent(Some(id)), _)) if id == "lab")
        );
        assert!(
            matches!(parse("--kernel-socket s --inspect-socket i"), Ok((Launch::Socket(p, None), args)) if p == std::path::Path::new("s") && args == ["--inspect-socket", "i"])
        );
        assert!(
            matches!(parse("--session f --kernel-socket s"), Ok((Launch::Socket(p, Some(f)), _)) if p == std::path::Path::new("s") && f == std::path::Path::new("f"))
        );
        for invalid in [
            "--kernel-socket",
            "--kernel-socket=",
            "--space --fixture",
            "--fixture --space a",
            "--space a --kernel-socket b",
            "--session f",
            "--session f --space a",
            "--session f --fixture",
            "--session",
        ] {
            assert!(parse(invalid).is_err());
        }
    }
}
