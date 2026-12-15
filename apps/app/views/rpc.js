function interrupted(error) {
  return (
    Array.isArray(error?.data) &&
    error.data.length > 0 &&
    error.data.every((cause) => cause._tag === "Interrupt")
  );
}

function reason(error, fallback) {
  const failure = Array.isArray(error?.data)
    ? error.data.find((cause) => cause._tag === "Fail")?.error
    : null;
  if (failure?._tag === "CommandNotAllowed" || failure?._tag === "StreamNotAllowed")
    return "Requires " + failure.needs + " access.";
  if (failure?._tag === "ConnectionBusy") return "The kernel is busy. Try again shortly.";
  const message =
    failure?.reason ??
    failure?.issue ??
    failure?.message ??
    (error?._tag || Array.isArray(error?.data) ? null : error?.message);
  return typeof message === "string" && message.trim() ? message : fallback;
}

module.exports = { interrupted, reason };
