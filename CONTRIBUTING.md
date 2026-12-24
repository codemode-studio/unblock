# Contributing

Unblock is early and changes fast. Review time is the limit, so a clear bug report helps more than a
pull request.

- **Bugs:** open an issue with your version, your system, what you did and what happened.
- **Ideas:** open an issue before writing code. Large pull requests nobody asked for get closed.
- **Pull requests:** fix one thing, explain the problem first and show that the fix works. Read
  [AGENTS.md](AGENTS.md) for how the project is built and checked. `vp run check` has to pass.

## Vouching

Pull requests carry a label that says whether their author is trusted. Collaborators are, and so is
everyone in [.github/VOUCHED.td](.github/VOUCHED.td). Anyone else starts as `vouch:unvouched`, which
is normal for a first contribution. A maintainer adds people after good work here. After being added,
comment `/recheck-vouch` on an open pull request to update its label.

Pull requests also get a `size:` label from the lines they change, not counting tests.

## Bans

Spamming the project, with automation or by hand, gets an account denounced in
[.github/VOUCHED.td](.github/VOUCHED.td). Its new issues are closed when they are opened and its pull
requests are not reviewed.
