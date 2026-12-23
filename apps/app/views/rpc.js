function interrupted(error) {
  return (
    Array.isArray(error?.data) &&
    error.data.length > 0 &&
    error.data.every((cause) => cause._tag === "Interrupt")
  );
}

function parseCauses(message) {
  if (typeof message !== "string" || !message.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(message);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function failure(error) {
  const causes = Array.isArray(error?.data) ? error.data : parseCauses(error?.message);
  return Array.isArray(causes)
    ? (causes.find((cause) => cause._tag === "Fail")?.error ?? null)
    : null;
}

function unwrapMessage(text) {
  let current = text;
  for (let i = 0; i < 3; i++) {
    const causes = parseCauses(current);
    const inner = causes?.find((cause) => cause._tag === "Fail")?.error;
    const next = inner?.reason ?? inner?.issue ?? inner?.message;
    if (typeof next !== "string" || !next.trim()) break;
    current = next;
  }
  return current;
}

function reason(error, fallback) {
  const fail = failure(error);
  if (fail?._tag === "CommandNotAllowed" || fail?._tag === "StreamNotAllowed")
    return "Requires " + fail.needs + " access.";
  if (fail?._tag === "ConnectionBusy") return "The kernel is busy. Try again shortly.";
  if (fail?._tag === "KernelStopping") return "The kernel is stopping.";
  const raw =
    fail?.reason ??
    fail?.issue ??
    fail?.message ??
    (error?._tag || Array.isArray(error?.data) ? null : error?.message);
  const message = typeof raw === "string" ? unwrapMessage(raw) : null;
  return typeof message === "string" && message.trim() ? message : fallback;
}

module.exports = { failure, interrupted, reason };
