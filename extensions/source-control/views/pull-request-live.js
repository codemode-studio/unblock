const rpc = require("./rpc");
const avatars = require("./avatars");
const pullRequest = require("./pull-request");
const { folderFor, sameRepository } = require("./review-items");

const numberIn = (url) => {
  const found = /\/(?:pull|pulls|merge_requests)\/(\d+)/.exec(url ?? "");
  return found ? Number(found[1]) : undefined;
};

const normalized = (url) =>
  String(url ?? "")
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();

const sameUrl = (a, b) => normalized(a) === normalized(b);

const blankDraft = () => ({ title: "", body: "", base: "", draft: false, revision: 0 });

const unconfirmed = "Couldn’t confirm the post. Check the pull request before posting again.";
const posts = new Map();
const diffs = new Map();
const requests = new Map();

function requestCacheKey(folder, number, named) {
  return folder + "\n" + number + "\n" + (named ?? "");
}

function cachedRequest(folder, number, named) {
  if (!folder || !number) return null;
  return requests.get(requestCacheKey(folder, number, named)) ?? null;
}

function rememberRequest(folder, number, named, value) {
  if (!folder || !number || !value) return;
  const key = requestCacheKey(folder, number, named);
  requests.delete(key);
  requests.set(key, value);
  if (requests.size > 64) requests.delete(requests.keys().next().value);
}

function receivePost(frame) {
  const post = posts.get(frame.id);
  if (!post) return false;
  posts.delete(frame.id);
  const { draft, text, done } = post;
  draft.posting = false;
  if (frame.error) {
    draft.error = rpc.reason(frame.error, unconfirmed);
    return true;
  }
  draft.error = null;
  if (draft.text === text) draft.text = "";
  done?.(frame.result);
  return true;
}

function offline() {
  for (const { draft } of posts.values()) {
    draft.posting = false;
    draft.error = unconfirmed;
  }
  posts.clear();
}

function session({ threadId, cwd, tab }, call, interrupt) {
  const named = tab.url ?? null;
  const viaIssue = tab.link?.viaIssue;
  let folder;
  const reference = { ...(named ? { url: named } : {}), ...(viaIssue ? { viaIssue } : {}) };
  let detached = false;
  let stream = null;
  let number = null;
  let created = null;
  let request = null;
  let unavailable = null;
  let mismatch = null;
  let failure = null;
  let busy = null;
  const pending = new Map();
  const logs = new Map();
  let logsHead = null;
  let artifactState = null;
  let artifactHead = null;
  const downloadedArtifacts = new Map();
  let form = null;
  let loadingDiff = null;
  let onUpdated = null;

  function invoke(command, input, done) {
    const id = call("command.invoke", command, input);
    pending.set(id, done);
    return id;
  }

  function requestInput(input = {}) {
    return { folder, number: request.number, ...reference, ...input };
  }

  const canAct = () => !!folder && !!request && !detached;

  function follow(next) {
    if (detached || next === number) return;
    if (stream) interrupt(stream);
    stream = null;
    number = next;
    request = next && folder ? cachedRequest(folder, next, named) : null;
    unavailable = null;
    mismatch = null;
    logs.clear();
    artifactState = null;
    artifactHead = null;
    if (next && folder)
      stream = call("stream.subscribe", "source-control.pullRequest", {
        folder,
        number: next,
        ...reference,
      });
  }

  function act(kind, command, input, done) {
    if (viaIssue || busy || !canAct()) return;
    busy = kind;
    failure = null;
    invoke(
      command,
      command.startsWith("threads.") ? input : requestInput(input),
      (result, error) => {
        busy = null;
        if (error) failure = rpc.reason(error, "The pull request action failed.");
        else done?.(result);
      },
    );
  }

  function post(draft, command, input, done) {
    if (viaIssue || !draft || draft.posting || !canAct()) return;
    draft.posting = true;
    draft.error = null;
    const id = call("command.invoke", command, requestInput(input));
    posts.set(id, { draft, text: draft.text, done });
  }

  const diffKey = () => folder + "\n" + request.url + "@" + (request.headSha ?? request.updatedAt);

  function loadDiff(more) {
    if (!canAct()) return;
    const key = diffKey();
    let entry = diffs.get(key);
    if (entry?.loading || entry?.error) return;
    if (more ? !entry?.nextCursor : entry?.loaded) return;
    if (!entry) {
      entry = { patch: "", truncated: false, nextCursor: null, loading: false, error: null };
      diffs.set(key, entry);
      if (diffs.size > 16) diffs.delete(diffs.keys().next().value);
    }
    const cursor = more ? entry.nextCursor : null;
    entry.loading = true;
    loadingDiff = entry;
    invoke("source-control.diff", requestInput(cursor ? { cursor } : {}), (result, error) => {
      entry.loading = false;
      loadingDiff = null;
      if (error) {
        entry.error = rpc.reason(error, "Could not read the changes.");
        return;
      }
      entry.patch = cursor && entry.patch ? entry.patch + "\n" + result.patch : result.patch;
      entry.loaded = true;
      entry.truncated = !!result.truncated;
      entry.nextCursor = result.nextCursor ?? null;
      entry.parsed = null;
    });
  }

  function currentDiff() {
    if (!request) return undefined;
    return diffs.get(diffKey());
  }

  function readGit() {
    invoke("git.refresh", { folder, omitFiles: true }, (result, error) => {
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
        { folder, ...(base ? { base } : {}) },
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
      formStep("push the branch", "git.push", { folder }, () => readGit());
    },
    submit() {
      const title = form?.draft.title.trim();
      if (!title) return;
      const { body, base, draft } = form.draft;
      formStep(
        "create the pull request",
        "source-control.create",
        {
          folder,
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
        const next = item.pullRequest;
        if (named && !sameUrl(next.url, named)) {
          request = null;
          mismatch = named;
          unavailable = "Unblock read " + next.url + " for this tab, so nothing is shown here.";
          continue;
        }
        const head = next.headSha ?? next.updatedAt;
        if (head !== logsHead) logs.clear();
        if (head !== artifactHead) artifactState = null;
        logsHead = head;
        artifactHead = head;
        request = next;
        rememberRequest(folder, number, named, next);
        onUpdated?.(next);
        unavailable = null;
        mismatch = null;
      } else if (item?._tag === "unavailable") {
        unavailable = item.reason;
      }
    }
  }

  function review(currentThread) {
    const permissions = request?.viewerPermissions;
    const open = !viaIssue && request?.state === "open";
    const primary = !named && !!threadId;
    const linked =
      primary ||
      (!!named &&
        !viaIssue &&
        (currentThread?.pullRequests?.some(
          (item) => item.source !== "stack-dismissed" && sameUrl(item.url, named),
        ) ||
          sameUrl(currentThread?.linkedPullRequest?.url, named)));
    const watch = currentThread?.pullRequests?.find((item) =>
      sameUrl(item.url, request?.url),
    )?.watch;
    const watchWith = (input) =>
      act("watch", "threads.watchPullRequest", { threadId, pullRequest: request.url, ...input });
    const retry = () => {
      const again = number;
      number = null;
      follow(again);
    };
    return {
      live: true,
      loading: !!number && !request && !unavailable,
      request: request ?? undefined,
      mismatch,
      primary,
      linked,
      readOnly: !!viaIssue,
      issues: [],
      related: [],
      error: failure ?? unavailable,
      dismissError: failure
        ? () => {
            failure = null;
          }
        : null,
      retry,
      busy,
      blocked: request?.mergeBlocked,
      logs: Array.from(logs.values()),
      loadCheckLog(name) {
        const existing = logs.get(name);
        if (viaIssue || (existing && !existing.error) || !canAct()) return;
        logs.set(name, { name, loading: true });
        invoke("source-control.checkLogs", requestInput({ check: name }), (result, error) => {
          if (error) logs.set(name, { name, error: rpc.reason(error, "Could not read the log.") });
          else for (const entry of result) logs.set(entry.name, entry);
        });
      },
      rerunCheck: viaIssue
        ? null
        : (check) =>
            act("rerun", "source-control.rerunChecks", { check: check.name }, (outcomes) => {
              const refused = Array.isArray(outcomes)
                ? outcomes.find((entry) => entry && entry.rerun === false)
                : null;
              if (refused) {
                failure = refused.detail || "Could not re-run " + refused.name + ".";
              }
            }),
      rerunFailedChecks: viaIssue
        ? null
        : () =>
            act("rerun", "source-control.rerunChecks", {}, (outcomes) => {
              const refused = Array.isArray(outcomes)
                ? outcomes.filter((entry) => entry && entry.rerun === false)
                : [];
              if (refused.length) {
                failure =
                  refused[0].detail ||
                  "Could not re-run " + refused.map((entry) => entry.name).join(", ") + ".";
              }
            }),
      artifacts: artifactState,
      downloadedArtifacts,
      loadArtifacts(force = false) {
        if (!canAct()) return;
        if (!force && (artifactState?.loading || artifactState?.loaded)) return;
        const headSha = request.headSha;
        artifactState = {
          items: artifactState?.items ?? [],
          loading: true,
          loaded: false,
          supported: true,
          error: null,
        };
        invoke(
          "source-control.artifacts",
          requestInput(headSha ? { headSha } : {}),
          (result, error) => {
            if (error) {
              artifactState = {
                items: [],
                loading: false,
                loaded: false,
                supported: true,
                error: rpc.reason(error, "Could not load workflow artifacts."),
              };
              return;
            }
            artifactState = {
              items: Array.isArray(result?.artifacts) ? result.artifacts : [],
              loading: false,
              loaded: true,
              supported: result?.supported !== false,
              error: null,
            };
          },
        );
      },
      downloadArtifact: (artifact) => {
        if (!canAct() || !artifact?.id || downloadedArtifacts.get(artifact.id)?.loading) return;
        downloadedArtifacts.set(artifact.id, { loading: true });
        invoke(
          "source-control.downloadArtifact",
          requestInput({ artifactId: artifact.id, name: artifact.name }),
          (result, error) => {
            if (error) {
              downloadedArtifacts.set(artifact.id, {
                error: rpc.reason(error, "Could not download artifact."),
              });
              return;
            }
            downloadedArtifacts.set(artifact.id, {
              path: result?.path ?? "",
              sizeBytes: result?.sizeBytes ?? artifact.sizeBytes,
            });
          },
        );
      },
      canReady: open && request.isDraft && permissions?.actions?.includes("ready") !== false,
      canDraft: open && !request.isDraft && permissions?.actions?.includes("draft") !== false,
      canEdit:
        open &&
        permissions?.editChangeRequest !== false &&
        permissions?.actions?.includes("ready") !== false,
      verdicts: open ? (permissions?.verdicts ?? ["comment"]) : [],
      canComment: !viaIssue && !!request && permissions?.comment !== false,
      canResolve: !viaIssue && permissions?.resolve !== false,
      refresh() {
        artifactState = null;
        if (viaIssue) retry();
        else act("refresh", "source-control.refresh", { force: true });
      },
      update: viaIssue
        ? null
        : (changes, done) => act("update", "source-control.update", changes, done),
      link:
        !linked && !viaIssue && threadId && request?.url
          ? () => act("link", "threads.linkPullRequest", { threadId, pullRequest: request.url })
          : null,
      unlink: linked
        ? () =>
            act(
              "unlink",
              "threads.unlinkPullRequest",
              { threadId, pullRequest: request.url },
              () => {
                created = null;
              },
            )
        : null,
      watch:
        threadId && open
          ? {
              until: watch ? (watch.until ?? "checks") : null,
              start: (until) => watchWith({ until }),
              stop: () => watchWith({ watching: false }),
            }
          : null,
      checkout:
        !primary && open && request.headBranch
          ? () => act("checkout", "source-control.checkout", {})
          : null,
      reply: (thread, body, done, draft) =>
        draft
          ? post(draft, "source-control.respond", { reviewThreadId: thread.id, body }, done)
          : act("reply", "source-control.respond", { reviewThreadId: thread.id, body }, done),
      resolve: (thread) =>
        act("resolve", "source-control.respond", {
          reviewThreadId: thread.id,
          resolved: !thread.isResolved,
        }),
      comment: (body, done, draft) => post(draft, "source-control.respond", { body }, done),
      submitReview: ({ verdict, body, comments }, done, draft) => {
        const inline = Array.isArray(comments)
          ? comments.map(({ path, line, startLine, side, body: text }) => ({
              path,
              line,
              ...(startLine ? { startLine } : {}),
              ...(side ? { side } : {}),
              body: text,
            }))
          : [];
        const expectedHeadSha =
          comments?.[0]?.headSha ?? (verdict === "approve" ? request.headSha : undefined);
        const input = {
          verdict,
          ...(expectedHeadSha ? { expectedHeadSha } : {}),
          ...(body.trim() ? { body: body.trim() } : {}),
          ...(inline.length ? { comments: inline } : {}),
        };
        if (draft) post(draft, "source-control.review", input, done);
        else act("review", "source-control.review", input, done);
      },
      setReady: (ready) => act("ready", "source-control.update", { ready }),
      preferMergeMethod: (value) =>
        invoke("settings.set", { id: "source-control.mergeMethod", value }, (_, error) => {
          if (error) failure = rpc.reason(error, "The merge method could not be saved.");
        }),
      merge: (method) =>
        act("merge", "source-control.merge", {
          expectedHeadSha: request.headSha,
          ...(method ? { method } : {}),
        }),
      diff: currentDiff(),
      loadDiff: () => loadDiff(false),
      loadMoreDiff: () => loadDiff(true),
      retryDiff() {
        const entry = currentDiff();
        if (!entry) return loadDiff(false);
        entry.error = null;
        if (entry.loaded) return loadDiff(true);
        diffs.delete(diffKey());
        loadDiff(false);
      },
      create: threadId && !named ? { ...create, ...form, open: !!form } : undefined,
    };
  }

  return {
    threadId,
    cwd,
    id: tab.id,
    viaIssue,
    projectId: tab.link?.projectId,
    detach() {
      detached = true;
      if (stream) interrupt(stream);
      stream = null;
      pending.clear();
      if (loadingDiff) loadingDiff.loading = false;
      loadingDiff = null;
    },
    receive(frame) {
      if (receivePost(frame)) return true;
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
      onUpdated = input.onPullRequestUpdated ?? null;
      const next = folderFor(tab.link?.projectId, input, cwd);
      if (next !== folder) {
        follow(null);
        folder = next;
      }
      follow(
        named ? (numberIn(named) ?? tab.link?.number) : (input.pullRequest?.number ?? created),
      );
      if (!folder) unavailable = "No checkout for this pull request.";
      return pullRequest({
        ...input,
        now: new Date().toISOString(),
        review: review(input.thread),
        picture: (person) => avatars.pictureAt(call, person?.avatarUrl),
        open(target) {
          if (target?.link) {
            if (tab.link?.projectId) target.link.projectId = tab.link.projectId;
            if (!input.standalone && (viaIssue || !sameRepository(target.url, request?.url))) {
              const issue = input.thread?.issues?.find((item) => sameUrl(item.url, target.url));
              if (!issue && target.follows) delete target.link.projectId;
              else if (!issue) return open({ kind: "browser", url: target.url });
              else target.link.projectId = issue.projectId;
            }
          }
          open(target);
        },
      });
    },
  };
}

module.exports = session;
module.exports.receivePost = receivePost;
module.exports.offline = offline;
