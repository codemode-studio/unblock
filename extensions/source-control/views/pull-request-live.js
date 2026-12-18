const rpc = require("./rpc");
const pullRequest = require("./pull-request");

const numberIn = (url) => {
  const found = /\/pull\/(\d+)/.exec(url ?? "");
  return found ? Number(found[1]) : undefined;
};

const blankDraft = () => ({ title: "", body: "", base: "", draft: false, revision: 0 });

module.exports = function session({ threadId, cwd, tab }, call, interrupt) {
  let detached = false;
  let stream = null;
  let number = null;
  let created = null;
  let request = null;
  let unavailable = null;
  let failure = null;
  let busy = null;
  const pending = new Map();
  const logs = new Map();
  let logsHead = null;
  let form = null;

  function invoke(command, input, done) {
    const id = call("command.invoke", command, input);
    pending.set(id, done);
    return id;
  }

  function follow(next) {
    if (detached || next === number) return;
    if (stream) interrupt(stream);
    stream = null;
    number = next;
    request = null;
    unavailable = null;
    logs.clear();
    if (next)
      stream = call("stream.subscribe", "source-control.pullRequest", {
        folder: cwd,
        number: next,
      });
  }

  function act(kind, command, input, done) {
    if (busy || !request) return;
    busy = kind;
    failure = null;
    const target = command.startsWith("threads.")
      ? input
      : { folder: cwd, number: request.number, ...input };
    invoke(command, target, (result, error) => {
      busy = null;
      if (error) failure = rpc.reason(error, "The pull request action failed.");
      else done?.(result);
    });
  }

  function readGit() {
    invoke("git.refresh", { folder: cwd, omitFiles: true }, (result, error) => {
      if (!form) return;
      if (error) form.error = rpc.reason(error, "Could not read the branch.");
      else
        form.git = {
          branch: result.refName,
          unpushed: !result.hasUpstream || result.aheadCount > 0,
        };
    });
  }

  function formStep(kind, command, input, done) {
    if (!form || form.busy) return;
    form.busy = kind;
    form.error = null;
    invoke(command, input, (result, error) => {
      if (!form) return;
      form.busy = null;
      if (error) form.error = rpc.reason(error, "Could not " + kind + ".");
      else done(result);
    });
  }

  const create = {
    start() {
      form = { draft: blankDraft(), git: null, busy: null, error: null };
      readGit();
    },
    cancel() {
      form = null;
    },
    setField(name, value) {
      form.draft[name] = value;
    },
    dismissError() {
      form.error = null;
    },
    generate() {
      const base = form.draft.base.trim();
      formStep(
        "write the pull request",
        "source-control.writePullRequest",
        { folder: cwd, ...(base ? { base } : {}) },
        (result) => {
          form.draft = {
            ...form.draft,
            title: result.title,
            body: result.body,
            base: result.baseBranch,
            revision: form.draft.revision + 1,
          };
        },
      );
    },
    push() {
      formStep("push the branch", "git.push", { folder: cwd }, () => readGit());
    },
    submit() {
      const title = form?.draft.title.trim();
      if (!title) return;
      const { body, base, draft } = form.draft;
      formStep(
        "create the pull request",
        "source-control.create",
        {
          folder: cwd,
          title,
          threadId,
          ...(body ? { body } : {}),
          ...(base.trim() ? { base: base.trim() } : {}),
          ...(draft ? { draft: true } : {}),
        },
        (result) => {
          form = null;
          created = result.pullRequest.number;
          failure = result.linkError ?? null;
        },
      );
    },
  };

  function receiveItems(items) {
    for (const { item } of items ?? []) {
      if (item?._tag === "pullRequest") {
        const head = item.pullRequest.headSha ?? item.pullRequest.updatedAt;
        if (head !== logsHead) logs.clear();
        logsHead = head;
        request = item.pullRequest;
        unavailable = null;
      } else if (item?._tag === "unavailable") {
        unavailable = item.reason;
      }
    }
  }

  function review() {
    const permissions = request?.viewerPermissions;
    const open = request?.state === "open";
    return {
      live: true,
      loading: !!number && !request && !unavailable,
      request: request ?? undefined,
      primary: !tab.url,
      linked: !tab.url,
      issues: [],
      related: [],
      error: failure ?? unavailable,
      dismissError: failure
        ? () => {
            failure = null;
          }
        : null,
      retry: () => {
        const again = number;
        number = null;
        follow(again);
      },
      busy,
      blocked: request?.mergeBlocked,
      logs: Array.from(logs.values()),
      loadCheckLog(name) {
        if (logs.has(name) || !request) return;
        logs.set(name, { name, loading: true });
        invoke(
          "source-control.checkLogs",
          { folder: cwd, number: request.number, check: name },
          (result, error) => {
            if (error)
              logs.set(name, { name, error: rpc.reason(error, "Could not read the log.") });
            else for (const entry of result) logs.set(entry.name, entry);
          },
        );
      },
      rerunCheck: (check) => act("rerun", "source-control.rerunChecks", { check: check.name }),
      canReady: open && request.isDraft && permissions?.actions?.includes("ready") !== false,
      canDraft: open && !request.isDraft && permissions?.actions?.includes("draft") !== false,
      verdicts: open ? (permissions?.verdicts ?? ["comment"]) : [],
      canResolve: permissions?.resolve !== false,
      refresh: () => act("refresh", "source-control.refresh", { force: true }),
      unlink: () =>
        act("unlink", "threads.unlinkPullRequest", { threadId, pullRequest: request.url }, () => {
          created = null;
        }),
      reply: (thread, body, done) =>
        act("reply", "source-control.respond", { reviewThreadId: thread.id, body }, done),
      resolve: (thread) =>
        act("resolve", "source-control.respond", {
          reviewThreadId: thread.id,
          resolved: !thread.isResolved,
        }),
      submitReview: ({ verdict, body }, done) =>
        act(
          "review",
          "source-control.review",
          {
            verdict,
            ...(verdict === "approve" ? { expectedHeadSha: request.headSha } : {}),
            ...(body.trim() ? { body: body.trim() } : {}),
          },
          done,
        ),
      setReady: (ready) => act("ready", "source-control.update", { ready }),
      merge: () => act("merge", "source-control.merge", { expectedHeadSha: request.headSha }),
      create: { ...create, ...form, open: !!form },
    };
  }

  return {
    threadId,
    cwd,
    id: tab.id,
    detach() {
      detached = true;
      if (stream) interrupt(stream);
      stream = null;
      pending.clear();
    },
    receive(frame) {
      if (pending.has(frame.id)) {
        const done = pending.get(frame.id);
        pending.delete(frame.id);
        done(frame.result, frame.error);
        return true;
      }
      if (!stream || frame.id !== stream) return false;
      if (frame.chunk) receiveItems(frame.result);
      else {
        stream = null;
        if (!rpc.interrupted(frame.error))
          unavailable = rpc.reason(frame.error, "Pull request updates stopped.");
      }
      return true;
    },
    render(input, open) {
      follow(numberIn(tab.url) ?? input.pullRequest?.number ?? created);
      return pullRequest({ ...input, now: new Date().toISOString(), review: review(), open });
    },
  };
};
