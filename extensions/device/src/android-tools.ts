import * as NodeReadline from "node:readline";

import type { Rect } from "./agent-tool.ts";
import type { Program } from "./program.ts";
import type { Change, Permission, Settings, TextSize, Tools } from "./tools.ts";

const LOCATE_EVERY = 1_000;
const LOCATE_MOST = 15_000;
const END_MOST = 5_000;

const TALKBACK_APP = "com.google.android.marvin.talkback";
const TALKBACK = `${TALKBACK_APP}/${TALKBACK_APP}.TalkBackService`;
/** The same app has other services, such as Select to Speak. */
const isTalkBack = (service: string) =>
  service.startsWith(`${TALKBACK_APP}/`) && service.endsWith(".TalkBackService");

/** Each of Android's own font sizes under the iOS text size that grows text about as much. */
const FONT_SCALES: Partial<Record<TextSize, number>> = {
  small: 0.85,
  large: 1,
  "extra-large": 1.15,
  "extra-extra-large": 1.3,
  "extra-extra-extra-large": 1.5,
  "accessibility-medium": 1.8,
  "accessibility-large": 2,
};
const ANIMATIONS = [
  "window_animation_scale",
  "transition_animation_scale",
  "animator_duration_scale",
];
/** What Android calls each. It corrects `green-red` until someone chooses another. */
const FILTERS = [
  ["grayscale", "0"],
  ["green-red", "12"],
  ["red-green", "11"],
  ["blue-yellow", "13"],
] as const;
const TITLES: Partial<Record<keyof Settings, string>> = {
  appearance: "Appearance",
  textSize: "Font size",
  colorFilter: "Color correction",
  reduceMotion: "Remove animations",
  increaseContrast: "High contrast text",
  voiceOver: "TalkBack",
};
const PERMISSIONS: Partial<Record<Permission, ReadonlyArray<string>>> = {
  camera: ["CAMERA"],
  microphone: ["RECORD_AUDIO"],
  notifications: ["POST_NOTIFICATIONS"],
  photos: [
    "READ_MEDIA_IMAGES",
    "READ_MEDIA_VIDEO",
    "READ_MEDIA_VISUAL_USER_SELECTED",
    "READ_EXTERNAL_STORAGE",
  ],
  contacts: ["READ_CONTACTS", "WRITE_CONTACTS"],
  calendar: ["READ_CALENDAR", "WRITE_CALENDAR"],
  location: ["ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION"],
  motion: ["ACTIVITY_RECOGNITION"],
  "media-library": ["READ_MEDIA_AUDIO"],
};

const LOOK = [
  "dumpsys activity activities | grep ResumedActivity",
  "dumpsys window displays | grep -oE 'mDisplayId=[0-9]+|cur=[0-9]+x[0-9]+'",
  "true",
].join("; ");

/** The size of the device's own display. Showing its screen here gives it another. */
const SCREEN = /mDisplayId=0\s+cur=(\d+)x(\d+)/;

const READS = {
  night: "dumpsys uimode | grep -o 'mComputedNightMode=[a-z]*'",
  scale: "settings get system font_scale",
  filter: "settings get secure accessibility_display_daltonizer_enabled",
  filterKind: "settings get secure accessibility_display_daltonizer",
  contrast: "settings get secure high_text_contrast_enabled",
  services: "settings get secure enabled_accessibility_services",
  talkback: `pm path ${TALKBACK_APP}`,
  animations: ANIMATIONS.map((name) => `settings get global ${name}`).join("; "),
};
const READ = Object.entries(READS)
  .map(([name, command]) => `echo ${name} $(${command})`)
  .join("; ");

/**
 * Holds the device at each place it reads, and gives its real location back once it is told no more,
 * which the system would end with a hangup before that.
 */
const LOCATE = `trap '' HUP PIPE
every() { for provider in gps network fused; do cmd location providers $1 $provider $2; done; }
if [ "$(getprop ro.build.version.sdk)" -lt 31 ]; then
  echo "Setting a location needs Android 12 or newer." >&2
  exit 1
fi
appops set com.android.shell android:mock_location allow
every add-test-provider && every set-test-provider-enabled true &&
while read -t 10 -r at; do
  every set-test-provider-location "--location $at --accuracy 5" || break
  echo "$at"
done
every remove-test-provider
appops set com.android.shell android:mock_location default`;

/** The app in front, and the profile it runs in. */
const FRONT = /ResumedActivity[:=] ?ActivityRecord\{\S+ u(\d+) ([\w.]+)\//;

/** Runs `pm`, and fails unless it only doesn't know the command or permission on this Android. */
const ATTEMPT = `attempt() {
  said=$(pm "$@" 2>&1) && return
  case $said in *"Unknown permission"*|*"nknown command"*) return 1 ;; esac
  echo "$said" >&2
  exit 1
}`;

const closest = (scale: number) =>
  (Object.entries(FONT_SCALES) as Array<[TextSize, number]>).reduce((best, next) =>
    Math.abs(next[1] - scale) < Math.abs(best[1] - scale) ? next : best,
  )[0];

const spoken = (name: string) =>
  name.replaceAll("-", " ").replaceAll(/[A-Z]/g, (at) => ` ${at.toLowerCase()}`);

/** Keeps one device somewhere else, until it is ended or the device goes. */
const pretend = (adb: Program, serial: string, over: () => void) => {
  const child = adb.talk(["-s", serial, "shell", LOCATE]);
  let place = "";
  let problem = "";
  let heard: ((line: string) => void) | undefined;
  const say = () => child.stdin.write(`${place}\n`);
  const timer = setInterval(say, LOCATE_EVERY);
  const ended = new Promise<void>((resolve) => {
    child.once("error", (error) => {
      problem = error.message;
      resolve();
    });
    child.once("close", () => resolve());
  }).then(() => {
    clearInterval(timer);
    over();
  });
  child.stdin.on("error", () => {});
  child.stderr.on("data", (said: Buffer) => (problem += said.toString()));
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => heard?.(line));
  return {
    move: async (to: string) => {
      place = to;
      const arrived = new Promise<void>((resolve) => {
        heard = (line) => line === to && resolve();
      });
      say();
      const late = setTimeout(() => child.kill(), LOCATE_MOST);
      const isThere = await Promise.race([arrived.then(() => true), ended.then(() => false)]);
      clearTimeout(late);
      if (!isThere) throw new Error(problem.trim() || "The device didn't take the location.");
    },
    end: async () => {
      clearInterval(timer);
      child.stdin.end();
      const late = setTimeout(() => child.kill(), END_MOST);
      await ended;
      clearTimeout(late);
    },
  };
};

/** What a device's own shell can change. `observe` says where its elements are, in its pixels. */
export const make = (
  adb: Program,
  observe: (serial: string) => Promise<ReadonlyArray<Rect>>,
): { readonly tools: Tools; readonly close: () => Promise<void> } => {
  const shell = (serial: string, script: string) => adb.run(["-s", serial, "shell", script]);

  const settings = async (serial: string): Promise<Settings> => {
    const said = new Map(
      (await shell(serial, READ)).split("\n").map((line) => {
        const [name = "", ...words] = line.trim().split(" ");
        return [name, words.join(" ")];
      }),
    );
    const scale = Number(said.get("scale"));
    return {
      appearance: said.get("night") === "mComputedNightMode=true" ? "dark" : "light",
      textSize: closest(scale > 0 ? scale : 1),
      colorFilter:
        said.get("filter") === "1"
          ? (FILTERS.find(([, kind]) => kind === said.get("filterKind"))?.[0] ?? "green-red")
          : "none",
      reduceMotion:
        said
          .get("animations")
          ?.split(" ")
          .every((each) => Number(each) === 0) ?? false,
      increaseContrast: said.get("contrast") === "1",
      ...(said.get("talkback")
        ? { voiceOver: said.get("services")?.split(":").some(isTalkBack) ?? false }
        : {}),
    };
  };

  const talkBack = async (serial: string, isOn: boolean) => {
    const services = (await shell(serial, READS.services))
      .trim()
      .split(":")
      .filter((name) => name.includes("/") && !isTalkBack(name));
    const wanted = isOn ? [...services, TALKBACK] : services;
    return wanted.length === 0
      ? "settings delete secure enabled_accessibility_services"
      : `settings put secure enabled_accessibility_services '${wanted.join(":")}' && settings put secure accessibility_enabled 1`;
  };

  const set = async (serial: string, wanted: Settings) => {
    const {
      appearance,
      textSize,
      colorFilter,
      reduceMotion,
      increaseContrast,
      voiceOver,
      ...rest
    } = wanted;
    const [other] = Object.keys(rest);
    if (other !== undefined)
      throw new Error(`There is no changing ${spoken(other)} on Android from here.`);
    const scale = textSize && FONT_SCALES[textSize];
    if (textSize !== undefined && scale === undefined) {
      throw new Error(`Android's text sizes are ${Object.keys(FONT_SCALES).join(", ")}.`);
    }
    const [, kind] = FILTERS.find(([name]) => name === colorFilter) ?? [];
    const scripts = [
      ...(appearance === undefined
        ? []
        : [`cmd uimode night ${appearance === "dark" ? "yes" : "no"}`]),
      ...(scale === undefined ? [] : [`settings put system font_scale ${scale}`]),
      ...(kind === undefined
        ? []
        : [`settings put secure accessibility_display_daltonizer ${kind}`]),
      ...(colorFilter === undefined
        ? []
        : [`settings put secure accessibility_display_daltonizer_enabled ${kind ? 1 : 0}`]),
      ...(reduceMotion === undefined
        ? []
        : ANIMATIONS.map((name) => `settings put global ${name} ${reduceMotion ? 0 : 1}`)),
      ...(increaseContrast === undefined
        ? []
        : [`settings put secure high_text_contrast_enabled ${Number(increaseContrast)}`]),
      ...(voiceOver === undefined ? [] : [await talkBack(serial, voiceOver)]),
    ];
    if (scripts.length > 0) await shell(serial, scripts.join(" && "));
  };

  const pretending = new Map<string, ReturnType<typeof pretend>>();
  const turns = new Map<string, Promise<void>>();
  const locate = (serial: string, at: Extract<Change, { do: "locate" }>["at"]) => {
    const turn = (turns.get(serial) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const known = pretending.get(serial);
        if (at === null) return known?.end();
        const one = known ?? pretend(adb, serial, () => pretending.delete(serial));
        pretending.set(serial, one);
        await one.move(`${at.latitude},${at.longitude}`);
      });
    turns.set(serial, turn);
    return turn;
  };

  const permit = async (
    serial: string,
    { app, permission, access }: Extract<Change, { do: "permit" }>,
  ) => {
    const names = PERMISSIONS[permission];
    if (names === undefined) throw new Error(`Android has no ${spoken(permission)} permission.`);
    const [said, where] = await Promise.all([
      shell(serial, `dumpsys package ${app}`),
      shell(
        serial,
        "am get-current-user; dumpsys activity activities | grep ResumedActivity; true",
      ),
    ]);
    if (said.includes("Unable to find package")) throw new Error(`${app} isn't installed there.`);
    // `pm` takes a permission the app never asks for and says nothing.
    const [, asked = ""] = /requested permissions:\r?\n((?: {6}\S.*\n)+)/.exec(said) ?? [];
    const own = names
      .map((name) => `android.permission.${name}`)
      .filter((name) => new RegExp(`^ +${name}\\b`, "m").test(asked));
    if (own.length === 0) {
      throw new Error(`${app} never asks for the ${spoken(permission)} permission.`);
    }
    const [, profile, front] = FRONT.exec(where) ?? [];
    const user = front === app ? profile : Number.parseInt(where, 10);
    const verb = access === "grant" ? "grant" : "revoke";
    const flags = access === "revoke" ? "set-permission-flags" : "clear-permission-flags";
    const each = own.map((name) => {
      const which = `--user ${user} ${app} ${name}`;
      return `attempt ${verb} ${which} && known=1 && attempt ${flags} ${which} user-set user-fixed`;
    });
    const unknown = `echo "This Android has no ${spoken(permission)} permission." >&2; exit 1`;
    await shell(serial, [ATTEMPT, ...each, `[ "$known" ] || { ${unknown}; }`].join("\n"));
  };

  return {
    tools: {
      look: async (serial, elements) => {
        const [said, rects] = await Promise.all([
          shell(serial, LOOK),
          elements ? observe(serial).catch(() => []) : undefined,
        ]);
        const [, , app] = FRONT.exec(said) ?? [];
        const [, width, height] = (SCREEN.exec(said) ?? []).map(Number);
        return {
          ...(app === undefined ? {} : { app }),
          ...(rects === undefined || !width || !height
            ? {}
            : {
                elements: rects.map((rect) => ({
                  x: rect.x / width,
                  y: rect.y / height,
                  width: rect.width / width,
                  height: rect.height / height,
                })),
              }),
        };
      },
      settings,
      change: async (serial, change) => {
        switch (change.do) {
          case "set":
            return set(serial, change.settings);
          case "locate":
            return locate(serial, change.at);
          case "permit":
            return permit(serial, change);
          case "notify":
            throw new Error("On Android only the app itself can send its notifications.");
        }
      },
      note: (wanted) =>
        Object.entries(wanted)
          .map(([name, value]) => {
            const title = TITLES[name as keyof Settings] ?? name;
            if (typeof value === "boolean") return `${title}: ${value ? "on" : "off"}`;
            const scale = FONT_SCALES[value as TextSize];
            return `${title}: ${scale === undefined ? spoken(value) : `${Math.round(scale * 100)}%`}`;
          })
          .join(", "),
    },
    close: async () => {
      await Promise.all([...pretending.values()].map(({ end }) => end()));
    },
  };
};
