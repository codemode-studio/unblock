use super::linked::linked_with_bots;
use super::*;

const DAY: &str = "2026-12-30";
const NEXT_DAY: &str = "2026-12-31";

fn agents() -> Value {
    json!([
        {"id":"claudeAgent","name":"Claude","driver":"claudeAgent","available":true,
         "models":[{"slug":"claude-opus-5-6","name":"Opus 5.6"}],
         "usageLimits":{"checkedAt":"2026-12-31T10:00:00.000Z","windows":[
            {"id":"weekly","kind":"weekly","label":"Weekly","usedPercent":59,
             "resetsAt":"2099-12-18T01:00:00.000Z"},
            {"id":"session","kind":"session","label":"Session","usedPercent":10},
            {"id":"old","kind":"weekly","label":"Old","usedPercent":99,
             "resetsAt":"2020-12-18T01:00:00.000Z"}
         ]}},
        {"id":"codex","name":"Codex","driver":"codex","available":true,
         "usageLimits":{"checkedAt":"2026-12-31T10:00:00.000Z","windows":[],"needsUsageAccess":true}},
        {"id":"work","name":"Work","driver":"codex","available":true,
         "auth":{"status":"unauthenticated"},
         "usageLimits":{"windows":[{"id":"session","label":"Session","usedPercent":94}]}}
    ])
}

fn saved(claude: Value, codex: Value) -> Value {
    json!({"timeZone":"Europe/Lisbon","agents":[
        {"agent":"claudeAgent","folders":["~/.claude/projects"],"allowed":claude},
        {"agent":"codex","folders":["~/.codex/sessions"],"allowed":codex}
    ]})
}

fn unanswered() -> Value {
    json!({"timeZone":"Europe/Lisbon","agents":[
        {"agent":"claudeAgent","folders":["~/.claude/projects"]},
        {"agent":"codex","folders":["~/.codex/sessions"]}
    ]})
}

fn used(at: &str, agent: &str, model: &str, cost: f64) -> Value {
    json!({"at":at,"agent":agent,"model":model,
        "tokens":{"input":100,"cacheRead":800,"cacheWrite":100,"output":500},
        "costUsd":cost,"costByType":{"input":cost,"cacheRead":0,"cacheWrite":0,"output":0},
        "savedUsd":7,"unpricedTokens":0})
}

fn history(rows: Value) -> Value {
    json!({"readAt":1_798_700_000_000_u64,"starts":[DAY,NEXT_DAY],"rows":rows,"pricesAt":1,
        "agents":[{"agent":"claudeAgent","unreadFiles":0},{"agent":"codex","unreadFiles":0}]})
}

/// What the window asked of this machine or of `studio`, whichever way it went there.
fn asked<'a>(calls: &'a [Value], id: &str, far: bool) -> &'a Value {
    let named = |call: &Value| {
        let input = &call["params"]["input"];
        if far {
            input["command"] == id || input["stream"] == id
        } else {
            call["params"]["id"] == id
        }
    };
    calls
        .iter()
        .find(|call| named(call))
        .unwrap_or_else(|| panic!("no {id}: {calls:?}"))
}

fn key(call: &Value) -> &str {
    call["id"].as_str().unwrap()
}

/// Usage open beside the linked machine `studio`, with every agent known on both. Returns the
/// stream of the agents that saved sessions here, and the one there.
fn open_usage() -> (Runtime<Window>, Receiver<Value>, String, String) {
    let (mut rt, rx, ..) =
        linked_with_bots(json!({"id":"p","title":"Project","workspaceRoot":"/repo"}));
    rx.try_iter().count();
    rt.click("usage");
    rt.frame(0.5);
    let calls: Vec<Value> = rx.try_iter().collect();
    let here = key(asked(&calls, "threads.providerChanges", false)).to_owned();
    let there = key(asked(&calls, "threads.providerChanges", true)).to_owned();
    deliver(&mut rt, &here, agents());
    let mut far = agents();
    far[0]["usageLimits"]["windows"][0]["usedPercent"] = json!(88);
    deliver(&mut rt, &there, json!({"item":far}));
    let here = key(asked(&calls, "usage.agents", false)).to_owned();
    let there = key(asked(&calls, "usage.agents", true)).to_owned();
    (rt, rx, here, there)
}

fn choose(rt: &mut Runtime<Window>, machine: &str) {
    rt.click("usage-machine");
    rt.frame(0.3);
    rt.click(&format!("usage-machine-{machine}"));
    rt.frame(0.3);
}

#[test]
fn usage_shows_limits_at_once_and_asks_before_it_counts_any_history() {
    let (mut rt, rx, here, there) = open_usage();
    assert!(shows(&rt, "12% left"), "the lowest reading of both machines");
    assert!(shows(&rt, "Usage access required"));
    assert!(!shows(&rt, "1% left"), "that limit has already reset");
    assert!(!shows(&rt, "Work"), "a signed-out account has no usage");
    choose(&mut rt, "here");
    assert!(shows(&rt, "41% left"));

    deliver(&mut rt, &here, unanswered());
    deliver(&mut rt, &there, json!({"item":unanswered()}));
    choose(&mut rt, "all");
    assert!(shows(&rt, "Count your agents’ history?") && shows(&rt, "~/.claude/projects"));
    assert_eq!(rx.try_iter().count(), 0, "nothing is read before an answer");

    rt.click("usage-ask-switch-codex");
    rt.frame(0.3);
    rt.click("usage-ask-yes");
    rt.frame(0.3);
    let answers: Vec<Value> = rx.try_iter().collect();
    let inputs: Vec<&Value> = answers
        .iter()
        .map(|call| match call["params"]["id"].as_str() {
            Some("machines.call") => &call["params"]["input"]["input"],
            _ => &call["params"]["input"],
        })
        .collect();
    let yes = json!({"agents":["claudeAgent"],"allowed":true});
    let no = json!({"agents":["codex"],"allowed":false});
    assert_eq!(inputs, [&yes, &yes, &no, &no]);
}

#[test]
fn usage_adds_up_the_machines_and_agents_a_person_allowed() {
    let (mut rt, rx, here, there) = open_usage();
    deliver(&mut rt, &here, saved(json!(true), json!(true)));
    deliver(&mut rt, &there, json!({"item":saved(json!(true), json!(false))}));
    let calls: Vec<Value> = rx.try_iter().collect();
    let read = asked(&calls, "usage.read", false);
    assert_eq!(
        read["params"]["input"],
        json!({"period":"30d","timeZone":"Europe/Lisbon"})
    );
    reply(
        &mut rt,
        read,
        history(json!([
            used(DAY, "claudeAgent", "claude-opus-5-6", 1000.),
            used(NEXT_DAY, "codex", "gpt-test", 20.)
        ])),
    );
    assert!(shows(&rt, "$1,020.00"), "this machine doesn't wait for the other");
    let far = asked(&calls, "usage.read", true);
    reply(
        &mut rt,
        far,
        json!({"output":history(json!([
            used(NEXT_DAY, "claudeAgent", "claude-opus-5-6", 300.),
            used(NEXT_DAY, "codex", "gpt-test", 5000.)
        ]))}),
    );
    rt.frame(0.3);
    assert!(shows(&rt, "$1,320.00"), "codex isn't allowed on studio");
    assert!(shows(&rt, "Opus 5.6") && shows(&rt, "gpt-test") && shows(&rt, "80%"));

    rt.click("usage-agent-codex");
    rt.frame(0.3);
    assert!(shows(&rt, "$20.00") && !shows(&rt, "$1,320.00"));
    assert!(shows(&rt, "Count its history on Studio"));
    rt.click("usage-allow-codex-yes");
    let allow = rx.try_recv().unwrap();
    assert_eq!(allow["params"]["input"]["machine"], "studio");
    assert_eq!(
        allow["params"]["input"]["input"],
        json!({"agents":["codex"],"allowed":true})
    );
    reply(&mut rt, &allow, json!({"output":{}}));

    rt.click("usage-agent-all");
    choose(&mut rt, "studio");
    assert!(shows(&rt, "$300.00") && shows(&rt, "Not counted"));

    rx.try_iter().count();
    rt.click("usage-period-7d");
    rt.frame(0.3);
    assert!(shows(&rt, "$300.00"), "what was read stays until the next answer");
    rt.click("usage-metric-tokens");
    rt.frame(0.3);
    assert!(shows(&rt, "1.5K"));

    deliver(&mut rt, &there, json!({"item":saved(json!(false), json!(false))}));
    rt.frame(0.3);
    assert!(!shows(&rt, "1.5K") && rt.find("usage-allow-claudeAgent-yes").is_some());
}

#[test]
fn usage_says_which_machine_it_could_not_count_and_reads_again_on_refresh() {
    let (mut rt, rx, here, there) = open_usage();
    deliver(&mut rt, &here, saved(json!(true), json!(true)));
    let read = next_read(&rx);
    fail(&mut rt, &read, "The agents' history could not be read: denied");
    assert!(shows(&rt, "Desk: The agents' history could not be read: denied"));
    receive(
        &mut rt,
        Data::from_json(&json!({"id":there,"error":{"data":[{"_tag":"Die"}]}})),
    );
    assert!(shows(&rt, "Update Unblock on Studio to count its agents."));

    rt.click("usage-refresh");
    rt.frame(0.2);
    let calls: Vec<Value> = rx.try_iter().collect();
    for check in ["agent-claude.refresh", "agent-codex.refresh"] {
        asked(&calls, check, false);
        asked(&calls, check, true);
    }
    let read = asked(&calls, "usage.read", false);
    assert_eq!(read["params"]["input"]["fresh"], true);
    let mut partial = history(json!([]));
    partial["agents"][0]["unreadFiles"] = json!(1);
    reply(&mut rt, read, partial);
    assert!(shows(&rt, "Nothing in this period") && shows(&rt, "1 session couldn’t be read."));
    assert!(!shows(&rt, "Desk: The agents' history could not be read: denied"));

    offline(&mut rt);
    assert!(shows(&rt, "Connection lost"));
    rt.click("usage-close");
    rt.frame(0.5);
    assert!(rt.find("page-usage").is_none());
}

fn next_read(rx: &Receiver<Value>) -> Value {
    let calls: Vec<Value> = rx.try_iter().collect();
    asked(&calls, "usage.read", false).clone()
}

fn fail(rt: &mut Runtime<Window>, call: &Value, reason: &str) {
    receive(
        rt,
        Data::from_json(&json!({"id":call["id"],"error":{"data":[{"_tag":"Fail","error":{
            "_tag":"CommandFailed","reason":reason
        }}]}})),
    );
}
