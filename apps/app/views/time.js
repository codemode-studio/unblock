const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function clock(date) {
  return date.getHours() + ":" + String(date.getMinutes()).padStart(2, "0");
}

function dayAt(now, days, hour) {
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  date.setHours(hour, 0, 0, 0);
  return date;
}

function snoozeTimes(now) {
  const today = new Date(now).getDate();
  const time = (id, title, until) => ({
    id,
    title,
    until,
    when: until.getDate() === today ? clock(until) : weekdays[until.getDay()] + " " + clock(until),
  });
  const untilMonday = (8 - new Date(now).getDay()) % 7 || 7;
  return [
    time("1h", "In 1 hour", new Date(now + 3600000)),
    time("3h", "In 3 hours", new Date(now + 3 * 3600000)),
    time("evening", "This evening", dayAt(now, 0, 18)),
    time("tomorrow", "Tomorrow", dayAt(now, 1, 9)),
    time("next-week", "Next week", dayAt(now, untilMonday, 9)),
  ].filter((entry) => entry.until.getTime() > now);
}

function ago(time) {
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}

function seconds(from, to) {
  return Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
}

function duration(total) {
  if (total < 60) return total + "s";
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return minutes + "m " + (total % 60) + "s";
  return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
}

module.exports = { ago, clock, duration, seconds, snoozeTimes };
