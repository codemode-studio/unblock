import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import * as Devices from "../src/devices.ts";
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

  it("takes the page's own reports, and none from before the tab moved on", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sessions = yield* Sessions.make;
          const opened = yield* sessions.open({
            threadId: "t1",
            url: "http://127.0.0.1:8080/one",
            openedBy: "person",
          });
          const { threadId, tabId } = opened;
          const nav = yield* sessions.navigate({
            threadId,
            tabId,
            url: "http://127.0.0.1:8080/two",
          });
          const stale = yield* sessions.reportStatus({
            threadId,
            tabId,
            revision: opened.revision,
            status: "ready",
            title: "Stale One",
          });
          const clicked = yield* sessions.reportStatus({
            threadId,
            tabId,
            revision: nav.revision,
            status: "ready",
            url: "http://127.0.0.1:8080/three",
            title: "Page Three",
            canGoBack: true,
          });
          const reloaded = yield* sessions.reload(threadId, tabId);
          const failed = yield* sessions.reportStatus({
            threadId,
            tabId,
            revision: reloaded.tab.revision,
            status: "error",
            error: "Connection refused",
          });
          return { opened, nav, stale, clicked, reloaded, failed };
        }),
      ),
    );

    expect(result.opened).toMatchObject({ status: "loading", canGoBack: false });
    expect(result.stale).toBeNull();
    expect(result.clicked).toMatchObject({
      url: "http://127.0.0.1:8080/three",
      title: "Page Three",
      status: "ready",
      canGoBack: true,
    });
    expect(result.reloaded.tab).toMatchObject({
      url: "http://127.0.0.1:8080/three",
      status: "loading",
      revision: result.nav.revision + 1,
    });
    expect(result.failed).toMatchObject({ status: "error", error: "Connection refused" });
  });

  it("keeps the size a page was given while it moves on, and after a restart", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const before = yield* Sessions.make;
          const url = "http://127.0.0.1:8080/";
          const { threadId, tabId } = yield* before.open({
            threadId: "t1",
            url,
            openedBy: "person",
            size: Devices.sizeOf("pixel-7"),
          });
          const turned = Devices.sizeOf("ipad-mini", true);
          yield* before.resize(threadId, tabId, turned);
          const moved = yield* before.navigate({ threadId, tabId, url: url + "two" });
          const after = yield* Sessions.make;
          const kept = { ...moved, url: url + "two" };
          const { size: _, ...older } = kept;
          yield* after.restore("window", kept);
          yield* after.restore("window", { ...older, tabId: "older" });
          return { moved, turned, restored: after.list(threadId) };
        }),
      ),
    );
    expect(result.turned).toMatchObject({ width: 1024, height: 768, kind: "tablet" });
    expect(result.moved.size).toEqual(result.turned);
    expect(result.restored.map(({ size }) => size)).toEqual([result.turned, null]);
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
