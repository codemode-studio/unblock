use std::path::PathBuf;
use unblock_app::window::Launch;

fn options(args: impl Iterator<Item = String>) -> Result<(Launch, Vec<String>), &'static str> {
    let mut args = args;
    let mut rune_args = Vec::new();
    let mut launch = None;
    while let Some(arg) = args.next() {
        let (name, value) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(n, v)| (n, Some(v.to_owned())));
        let required = || {
            value
                .or_else(|| args.next())
                .filter(|s| !s.is_empty() && !s.starts_with('-'))
                .ok_or("Expected --kernel-socket PATH or --space ID.")
        };
        let choice = match name {
            "--kernel-socket" => Launch::Socket(PathBuf::from(required()?)),
            "--space" => Launch::Persistent(Some(required()?)),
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
    Ok((launch.unwrap_or(Launch::Persistent(None)), rune_args))
}

fn main() {
    let (launch, args) = options(std::env::args().skip(1)).unwrap_or_else(|reason| {
        eprintln!("{reason}");
        std::process::exit(2);
    });
    unblock_app::window::app(launch).args(args).run();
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
            matches!(parse("--kernel-socket s --inspect-socket i"), Ok((Launch::Socket(p), args)) if p == std::path::Path::new("s") && args == ["--inspect-socket", "i"])
        );
        for invalid in [
            "--kernel-socket",
            "--kernel-socket=",
            "--space --fixture",
            "--fixture --space a",
            "--space a --kernel-socket b",
        ] {
            assert!(parse(invalid).is_err());
        }
    }
}
