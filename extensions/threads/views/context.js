module.exports = function context(projection, runs) {
  let thread = projection.thread;
  const providers = new Map((projection.providerThreads ?? []).map((p) => [p.id, p]));
  const attempts = new Map((projection.attempts ?? []).map((a) => [a.id, a]));
  const turns = new Map();
  const compacted = new Map();

  function report(turn) {
    if (!turn.tokenUsage) return;
    const time = Date.parse(turn.tokenUsage.updatedAt);
    if (time < turns.get(turn.id)?.time) return;
    turns.set(turn.id, { turn, time });
  }

  function compact(item) {
    if (item.status !== "completed") return;
    const provider = item.providerThreadId ?? thread?.activeProviderThreadId;
    const time = Date.parse(item.completedAt ?? item.updatedAt);
    if (time < compacted.get(provider)?.time) return;
    compacted.set(provider, { time, usedTokens: item.afterTokenCount });
  }

  function read() {
    const provider = providers.get(thread?.activeProviderThreadId);
    if (
      !provider ||
      provider.appThreadId !== thread.id ||
      provider.providerInstanceId !== thread.providerInstanceId
    )
      return null;
    let latest;
    for (const entry of turns.values()) {
      const { turn, time } = entry;
      if (turn.providerThreadId !== provider.id || time < latest?.time) continue;
      const attempt = attempts.get(turn.runAttemptId);
      if (
        !attempt ||
        attempt.providerThreadId !== provider.id ||
        attempt.rootNodeId !== turn.nodeId
      )
        continue;
      const run = runs.get(attempt.runId);
      if (!run || run.status === "rolled_back" || run.activeAttemptId !== attempt.id) continue;
      const nativeId = turn.nativeThreadRef?.nativeId ?? attempt.nativeThreadId;
      if (nativeId && nativeId !== provider.nativeThreadRef?.nativeId) continue;
      latest = entry;
    }
    const usage = latest?.turn.tokenUsage ?? provider.contextUsage;
    if (!usage) return null;
    const time = latest?.time ?? Date.parse(provider.updatedAt);
    const reset = compacted.get(provider.id);
    if (reset && !(time >= reset.time))
      return { usedTokens: reset.usedTokens, maxTokens: usage.maxTokens };
    return usage;
  }

  for (const turn of projection.providerTurns ?? []) report(turn);
  for (const { item } of projection.visibleTurnItems) if (item.type === "compaction") compact(item);

  return {
    usage: read(),
    update(type, payload) {
      if (
        type.startsWith("thread.") &&
        payload.id === thread?.id &&
        "activeProviderThreadId" in payload
      ) {
        thread = payload;
      } else if (type === "provider-thread.updated") {
        if (payload.appThreadId !== thread?.id) return;
        if (
          payload.status === "not_loaded" &&
          !payload.firstRunOrdinal &&
          !payload.nativeThreadRef &&
          !payload.providerSessionId
        )
          return;
        providers.set(payload.id, payload);
        thread = { ...thread, activeProviderThreadId: payload.id };
      } else if (type === "run-attempt.created" || type === "run-attempt.updated") {
        attempts.set(payload.id, payload);
      } else if (type === "provider-turn.updated" && payload.tokenUsage) {
        report(payload);
      } else if (type === "turn-item.updated" && payload.type === "compaction") {
        compact(payload);
      } else if (type !== "run.updated" && type !== "run.created") return;
      this.usage = read();
    },
  };
};
