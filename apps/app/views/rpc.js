function interrupted(error) {
  return (
    Array.isArray(error?.data) &&
    error.data.length > 0 &&
    error.data.every((cause) => cause._tag === "Interrupt")
  );
}

function failure(error) {
  return Array.isArray(error?.data)
    ? (error.data.find((cause) => cause._tag === "Fail")?.error ?? null)
    : null;
}

function reason(error, fallback) {
  const fail = failure(error);
  if (fail?._tag === "CommandNotAllowed" || fail?._tag === "StreamNotAllowed")
    return "Requires " + fail.needs + " access.";
  if (fail?._tag === "ConnectionBusy") return "The kernel is busy. Try again shortly.";
  if (fail?._tag === "KernelStopping") return "The kernel is stopping.";
  const message =
    fail?.reason ??
    fail?.issue ??
    fail?.message ??
    (error?._tag || Array.isArray(error?.data) ? null : error?.message);
  return typeof message === "string" && message.trim() ? message : fallback;
}

module.exports = { interrupted, reason };
