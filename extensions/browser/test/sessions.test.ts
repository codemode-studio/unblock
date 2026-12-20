import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import * as Sessions from "../src/sessions.ts";

describe("browser sessions", () => {
  it("normalizes http/https URLs and refuses unsafe schemes", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const bare = yield* Sessions.normalizeUrl("127.0.0.1:4123/demo");
        const https = yield* Sessions.normalizeUrl("  https://example.com/path?a=1  ");
        const js = yield* Sessions.normalizeUrl("javascript:alert(1)").pipe(Effect.flip);
        const file = yield* Sessions.normalizeUrl("file:///etc/passwd").pipe(Effect.flip);
        const blank = yield* Sessions.normalizeUrl("   ").pipe(Effect.flip);
        return { bare, https, js: js.reason, file: file.reason, blank: blank.reason };
      }),
    );

    expect(result.bare).toBe("http://127.0.0.1:4123/demo");
    expect(result.https).toBe("https://example.com/path?a=1");
    expect(result.js).toContain("Unsupported URL scheme");
    expect(result.file).toContain("Unsupported URL scheme");
    expect(result.blank).toContain("Enter a URL");
  });

  it("tracks history for back, forward, reload, and in-page link reports", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sessions = yield* Sessions.make;
          const opened = yield* sessions.open({
            threadId: "t1",
            url: "http://127.0.0.1:8080/one",
            openedBy: "person",
          });
          const nav = yield* sessions.navigate({
            threadId: "t1",
            tabId: opened.tabId,
            url: "http://127.0.0.1:8080/two",
          });
          const stale = yield* sessions.reportStatus({
            threadId: "t1",
            tabId: opened.tabId,
            revision: opened.revision,
            status: "ready",
            title: "Stale One",
          });
          const ready = yield* sessions.reportStatus({
            threadId: "t1",
            tabId: opened.tabId,
            revision: nav.revision,
            status: "ready",
            title: "Page Two",
          });
          const clicked = yield* sessions.reportStatus({
            threadId: "t1",
            tabId: opened.tabId,
            revision: nav.revision,
            status: "ready",
            url: "http://127.0.0.1:8080/three",
            title: "Page Three",
          });
          const back = yield* sessions.back("t1", opened.tabId);
          const forward = yield* sessions.forward("t1", opened.tabId);
          const reloaded = yield* sessions.reload("t1", opened.tabId);
          const failed = yield* sessions.reportStatus({
            threadId: "t1",
            tabId: opened.tabId,
            revision: reloaded.tab.revision,
            status: "error",
            error: "Connection refused",
          });
          return { opened, nav, stale, ready, clicked, back, forward, reloaded, failed };
        }),
      ),
    );

    expect(result.opened.status).toBe("loading");
    expect(result.opened.canGoBack).toBe(false);
    expect(result.nav.canGoBack).toBe(true);
    expect(result.stale).toBeNull();
    expect(result.ready?.status).toBe("ready");
    expect(result.ready?.title).toBe("Page Two");
    expect(result.clicked?.url).toBe("http://127.0.0.1:8080/three");
    expect(result.back.navigated).toBe(true);
    expect(result.back.tab.url).toBe("http://127.0.0.1:8080/two");
    expect(result.back.tab.canGoForward).toBe(true);
    expect(result.forward.tab.url).toBe("http://127.0.0.1:8080/three");
    expect(result.reloaded.reloaded).toBe(true);
    expect(result.reloaded.tab.revision).toBeGreaterThan(result.forward.tab.revision);
    expect(result.failed?.status).toBe("error");
    expect(result.failed?.error).toBe("Connection refused");
  });

  it("reuses agent tabs by default, sets revealSeq, and streams updates and resume", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sessions = yield* Sessions.make;
          const subscribed = yield* Deferred.make<void>();
          const streamFiber = yield* sessions.subscribe("t1", undefined).pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.take(3),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* Deferred.await(subscribed);

          const first = yield* sessions.open({
            threadId: "t1",
            url: "http://127.0.0.1:9000/a",
            openedBy: "agent",
          });
          const reused = yield* sessions.open({
            threadId: "t1",
            url: "http://127.0.0.1:9000/b",
            openedBy: "agent",
          });
          const received = yield* Fiber.join(streamFiber);
          const separate = yield* sessions.open({
            threadId: "t1",
            url: "http://127.0.0.1:9000/c",
            reuseExistingTab: false,
            openedBy: "agent",
          });
          const closed = yield* sessions.close("t1", separate.tabId);
          const resumed = yield* sessions
            .subscribe("t1", received[received.length - 1]!.sequence)
            .pipe(Stream.take(2), Stream.runCollect);
          return { first, reused, separate, closed, received, resumed };
        }),
      ),
    );

    expect(result.first.openedBy).toBe("agent");
    expect(result.first.reveal).toBe(true);
    expect(result.reused.tabId).toBe(result.first.tabId);
    expect(result.reused.revealSeq).toBeGreaterThan(result.first.revealSeq);
    expect(result.separate.tabId).not.toBe(result.first.tabId);
    expect(result.closed).toBe(true);
    expect(result.received.map((entry) => entry.item.type)).toEqual([
      "snapshot",
      "updated",
      "updated",
    ]);
    expect(result.resumed.map((entry) => entry.item.type)).toEqual(["updated", "closed"]);
  });
});
