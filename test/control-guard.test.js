const test = require("node:test");
const assert = require("node:assert/strict");
const { validate } = require("../app/commands");
const { Guard, needsReview } = require("../app/controls/guard");
const { controlMap, hints, hit, cleanName } = require("../app/controls/map");
const { Access } = require("../app/controls/platform");
const {
  saveConfig,
  askLess,
  reviewLevel,
  reviewModes,
} = require("../app/providers");
const { setOption } = require("../app/options");
const bounds = { x: 0, y: 0, width: 1200, height: 800 };
const click = { action: "click", x: 500, y: 500 };
const button = {
  id: "local-only-id",
  role: "button",
  name: "Search",
  x: 550,
  y: 380,
  width: 100,
  height: 40,
};
const view = (...controls) => ({ window: "private-window", controls });
const noop = async () => {};

test("email review blocks input even when ordinary reviews are off", async () => {
  for (const step of [
    click,
    { action: "type", text: "sample" },
    { action: "press", text: "tab" },
    { action: "press", text: "primary+enter" },
  ]) {
    const { guard, events } = setup({
      reviewMode: () => "never",
      allow: false,
    });
    await guard.observe("before");
    await assert.rejects(
      guard.before(step, noop, { requireReview: true, reviewKeys: true }),
      /cancelled/,
    );
    assert.deepEqual(events, ["ask"]);
  }
});

test("only a settled change in the neighboring label can confirm a final native button", async () => {
  for (const mode of [
    "changed",
    "unrelated",
    "transient",
    "typing",
    "no label",
    "more",
  ]) {
    const { guard, events } = setup();
    const area = { x: 660, y: 380, width: 85, height: 40 };
    guard.access.adapter.feedback = () => (mode === "no label" ? null : area);
    const item = controlMap(view(button), bounds)[0];
    await guard.select(item);
    const before = await guard.before(click, noop);
    let n = 0;
    guard.read = async () =>
      mode === "transient" && ++n > 1 ? "before" : "after";
    guard.patchMatches = (a, b, s, box) =>
      a === b || !box || box.x !== 550 || mode === "unrelated";
    guard.clicks = () => 0;
    guard.strokes = () => +(mode === "typing");
    await guard.after(click, mode === "more", {
      settle: true,
      hand: { clicks: 0, strokes: 0, own: {} },
      feedback: before.feedback,
    });
    assert.equal(guard.unverified, mode !== "changed", mode);
    assert.equal(events.filter((e) => e === "press").length, 1);
  }
});
function setup({
  snapshot = () => view(button),
  screen = [],
  allow = true,
  press = () => true,
  matches = () => true,
  reviewMode,
} = {}) {
  const events = [];
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access(
      {
        snapshot,
        press: (arg) => {
          events.push("press");
          return press(arg);
        },
        matches: (arg) => {
          events.push("matches");
          return matches(arg);
        },
      },
      120,
    ),
    read: async () => screen.shift() ?? "before",
    patchMatches: (a, b) => a === b,
    approve: async (proposal) => {
      events.push("ask");
      return typeof allow === "function" ? allow(proposal) : allow;
    },
    showLabel: (s) => events.push(s),
    delay: noop,
    reviewMode,
  });
  return { guard, events };
}

test("only named, in-bounds controls are eligible and native identities stay private", () => {
  const list = controlMap(
    view(
      button,
      { ...button, role: "input" },
      { ...button, x: -2 },
      { ...button, height: Infinity },
      { ...button, name: "hello@example.net" },
    ),
    bounds,
  );
  assert.equal(list.length, 1);
  assert.equal(hit(list, 500, 500).target.control, button);
  assert.equal(hit([...list, ...list], 500, 500), null);
  assert.match(hints(list), /\["button","Search",500,500,"c[0-9a-f]{12}-1"\]/);
  assert.doesNotMatch(hints(list), /private-window|local-only-id|example/);
  for (const s of [
    "user@test.org",
    "secret",
    "sk-private",
    "Bearer abc",
    "otp code",
    "a\nDelete",
    "123 456 789",
    "https://example.org",
    "\u202Etxt",
    "x".repeat(97),
  ])
    assert.equal(cleanName(s), "");
  assert.equal(cleanName("  검색  "), "검색");
});
test("sharing is explicit, and changing a custom destination revokes it", () => {
  const prefs = {
    provider: "custom",
    model: "vision",
    baseUrl: "https://one.example/v1",
    key: "",
    preferences: "",
  };
  const initial = saveConfig({}, prefs, {}, {});
  assert.equal(initial.shareControls, false);
  const consent = saveConfig(
    initial,
    { ...prefs, shareControls: true },
    {},
    {},
  );
  assert.equal(consent.shareControls, true);
  assert.equal(
    saveConfig(
      consent,
      { ...prefs, baseUrl: "https://two.example/v1", shareControls: true },
      {},
      {},
    ).shareControls,
    false,
  );
  assert.equal(
    saveConfig(
      consent,
      { ...prefs, provider: "chatgpt", model: "vision" },
      {},
      {},
    ).shareControls,
    false,
  );
});
test("local detection starts with no wait for the helper, labels are optional", async () => {
  let release;
  const { guard } = setup({
    snapshot: () => new Promise((resolve) => (release = resolve)),
  });
  assert.equal(await guard.observe("before"), "");
  release(view(button));
  const hint = guard.observe("before", true);
  release(view(button));
  assert.match(await hint, /Search/);
  const stale = guard.observe("before", true);
  guard.reset();
  release(view(button));
  assert.equal(await stale, "");
});
test("exact local pointing rechecks identity and never presses a button", async () => {
  const { guard, events } = setup();
  assert.equal(await guard.point("Point to the search button."), true);
  assert.deepEqual(events, [
    "matches",
    { action: "label", x: 500, y: 500, text: "search button" },
  ]);
  for (const args of [
    { snapshot: () => view(button, button) },
    { matches: () => false },
    { snapshot: () => null },
  ]) {
    const { guard, events } = setup(args);
    assert.equal(await guard.point("Highlight search"), false);
    assert(!events.includes("press"));
  }
});
test("Chinese pointing marks a unique button locally and checks its identity", async () => {
  for (const [language, input, name, label] of [
    ["auto", "指出静音按钮", "静音", "静音按钮"],
    ["zh", "請指出靜音按鈕。", "靜音", "靜音按鈕"],
    ["zh-Hans", "指出搜尋按鈕", "搜尋", "搜尋按鈕"],
    ["zh-Hant", "请指出 Search 按钮！", "Search", "Search按钮"],
  ]) {
    const { guard, events } = setup({
      snapshot: () => view({ ...button, name }),
    });
    assert.equal(await guard.point(input, language), true);
    assert.deepEqual(events, [
      "matches",
      { action: "label", x: 500, y: 500, text: label },
    ]);
  }
});
test("Chinese pointing leaves ambiguous, stale and compound requests alone", async () => {
  const mute = { ...button, name: "静音" };
  for (const args of [
    { snapshot: () => view(mute, { ...mute, id: "other" }) },
    { snapshot: () => view(mute, { ...button, name: "静音按钮" }) },
    { snapshot: () => view({ ...mute, role: "link" }) },
    { snapshot: () => view({ ...mute, name: "取消静音" }) },
    { snapshot: () => view(mute), matches: () => false },
  ]) {
    const { guard, events } = setup(args);
    assert.equal(await guard.point("指出静音按钮"), false);
    assert(events.every((event) => event === "matches"));
  }
  let reads = 0;
  const { guard } = setup({
    snapshot: () => {
      reads++;
      return view(mute);
    },
  });
  for (const input of [
    "指出按钮",
    "指出静音按钮，然后点击",
    "指出静音按钮再指出取消按钮",
    "指出靜音然後點擊退出按鈕",
    "指出" + "名".repeat(95) + "按钮",
    "点击静音按钮",
  ])
    assert.equal(await guard.point(input), false);
  assert.equal(await guard.point("指出静音按钮", "fr"), false);
  assert.equal(reads, 0);
});
test("centered navigation buttons require approval before native activation", async () => {
  const { guard, events } = setup({ screen: ["before", "after"] });
  await guard.observe("before");
  // A slow app can take a while. Clicks from then on are the person's.
  let clicks = 4;
  guard.clicks = () => clicks++;
  const pressed = await guard.before(click, noop);
  assert.equal(pressed.pressed, true);
  assert(pressed.hands.clicks < clicks);
  assert.deepEqual(events, ["ask", "press"]);
  assert.match(await guard.after(click, false), /screen changed/);
  assert.equal(guard.takeFrame().frame, "after");
  assert.equal(guard.takeFrame(), null);
  for (const step of [
    click,
    { ...click, x: 509 },
    { ...click, action: "double_click" },
  ]) {
    const { guard, events } = setup({ allow: false });
    await guard.observe("before");
    await assert.rejects(guard.before(step, noop), /cancelled/);
    assert.deepEqual(events, ["ask"]);
  }
});
test("a different window during approval blocks native input even if the pointer stays still", async () => {
  for (const detected of [true, false]) {
    let window = "editor";
    let reads = 0;
    const { guard, events } = setup({
      snapshot: () => ({
        window,
        controls: window === "editor" ? [button] : [],
      }),
      allow() {
        window = "dialog";
        return true;
      },
    });
    guard.read = async () => {
      reads++;
      return window;
    };
    await guard.observe("editor");
    await assert.rejects(
      guard.before(click, async (reviewed) => {
        if (reviewed && detected && window !== "editor")
          throw Error("Paused · You took control");
      }),
      detected ? /You took control/ : /target changed/,
    );
    assert.deepEqual(events, ["ask"]);
    // A takeover stops immediately. Otherwise the four allowed reads give
    // a closing approval panel time to disappear, without retrying input.
    assert.equal(reads, detected ? 0 : 4);
  }
});

test("an approval applies once to the original target and cannot come from model text", async () => {
  const { guard, events } = setup({
    snapshot: () => view({ ...button, name: "Send" }),
    allow: false,
  });
  await guard.observe("before");
  await assert.rejects(
    guard.before({ ...click, confirmed: true, text: "approved" }, noop),
    /cancelled/,
  );
  assert.deepEqual(events, ["ask"]);
  for (const name of ["Send", "Buy now", "Delete", "Confirm", "Post", "전송"])
    assert(needsReview(click, { ...button, name, x: 500, y: 500 }));
  for (const step of [
    { action: "press", text: "enter" },
    { action: "press", text: "primary+shift+enter" },
    { action: "type", text: "text" },
    { action: "copy_region" },
    { action: "record" },
    click,
  ])
    assert(needsReview(step));
  assert(!needsReview({ action: "scroll", dy: 100 }));
});
test("action approval level is saved and never loosens by itself", () => {
  const prefs = { provider: "chatgpt", model: "vision", preferences: "" };
  assert.equal(saveConfig({}, prefs, {}, {}).reviewMode, "matters");
  // Earlier versions offered “clicks”, or saved nothing. Both now ask only
  // when it matters.
  assert.equal(reviewLevel({ onboarded: true }), "matters");
  assert.equal(reviewLevel({ reviewMode: "clicks" }), "matters");
  assert.equal(reviewLevel({ reviewMode: "all" }), "all");
  assert.equal(reviewLevel({ reviewMode: "never" }), "never");
  assert.equal(
    saveConfig({ onboarded: true }, prefs, {}, {}).reviewMode,
    "matters",
  );
  for (const mode of reviewModes)
    assert.equal(
      saveConfig({}, { ...prefs, reviewMode: mode }, {}, {}).reviewMode,
      mode,
    );
  const all = saveConfig({}, { ...prefs, reviewMode: "all" }, {}, {});
  for (const value of [undefined, "bogus", 1, null])
    assert.equal(
      saveConfig(all, { ...prefs, reviewMode: value }, {}, {}).reviewMode,
      "all",
    );
});
test("an update asks less only once, and never overrides a later choice", () => {
  // 0.8.0 saved “all” for everyone, so it isn't known to be a choice.
  const old = { reviewMode: "all", provider: "chatgpt" };
  const updated = askLess(old);
  assert.deepEqual(updated, { ...old, reviewMode: "matters", asksLess: false });
  assert.equal(askLess(updated), updated);
  // Choosing every click again stays, through restarts and a new AI.
  const chosen = setOption(updated, "reviewMode", "all");
  assert.equal(askLess(chosen).reviewMode, "all");
  const prefs = { provider: "chatgpt", model: "vision", preferences: "" };
  const saved = saveConfig(chosen, { ...prefs, reviewMode: "all" }, {}, {});
  assert.equal(askLess(saved).reviewMode, "all");
  // So does choosing it in a new setup.
  assert.equal(askLess(setOption({}, "reviewMode", "all")).reviewMode, "all");
  // “Never ask” and a level that already asks less are left alone.
  for (const reviewMode of ["matters", "never", "clicks", undefined]) {
    const config = { reviewMode };
    assert.equal(askLess(config), config);
  }
});
test("a new connection or custom API root resets action approval", () => {
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text),
    decryptString: (secret) => secret.toString(),
  };
  const chatgpt = {
    provider: "chatgpt",
    model: "mock",
    preferences: "",
    reviewMode: "never",
  };
  let saved = saveConfig({}, chatgpt, storage, {});
  assert.equal(saved.reviewMode, "never");
  assert.equal(
    saveConfig(saved, { ...chatgpt, slow: true }, storage, {}).reviewMode,
    "never",
  );
  const custom = {
    provider: "custom",
    baseUrl: "https://gateway.example.com/v1/",
    key: "key",
    model: "vision/model",
    preferences: "",
    reviewMode: "never",
  };
  saved = saveConfig(saved, custom, storage, {});
  assert.equal(saved.reviewMode, "matters");
  saved = saveConfig(saved, { ...custom, reviewMode: "never" }, storage, {});
  assert.equal(saved.reviewMode, "never");
  assert.equal(
    saveConfig(saved, { ...custom, slow: true }, storage, {}).reviewMode,
    "never",
  );
  saved = saveConfig(
    saved,
    { ...custom, baseUrl: "https://gateway.example.com/team/v1/" },
    storage,
    {},
  );
  assert.equal(saved.reviewMode, "matters");
  saved = saveConfig(saved, { ...chatgpt, reviewMode: "never" }, storage, {});
  assert.equal(saved.reviewMode, "matters");
  saved = saveConfig(saved, { ...chatgpt, reviewMode: "never" }, storage, {});
  assert.equal(saved.reviewMode, "never");
  saved = saveConfig(saved, custom, storage, {});
  assert.equal(saved.reviewMode, "matters");
  // Moving to another AI never turns off questions someone asked for.
  saved = saveConfig(saved, { ...chatgpt, reviewMode: "all" }, storage, {});
  assert.equal(saved.reviewMode, "all");
});
test("action approval levels ask for the selected subset of actions", async () => {
  const others = [
    { action: "press", text: "enter" },
    { action: "type", text: "text" },
    { action: "copy_region" },
    { action: "record" },
  ];
  for (const [mode, askClicks, askOthers] of [
    ["all", true, true],
    ["never", false, false],
  ]) {
    const first = setup({ reviewMode: () => mode });
    await first.guard.observe("before");
    await first.guard.before(click, noop);
    assert.equal(first.events.includes("ask"), askClicks, mode);
    for (const step of others) {
      const { guard, events } = setup({ reviewMode: () => mode });
      await guard.observe("before");
      await guard.before(step, noop);
      assert.equal(events.includes("ask"), askOthers, mode);
    }
  }
  for (const reviewMode of [undefined, () => "bogus"]) {
    const { guard, events } = setup({ reviewMode });
    await guard.observe("before");
    await guard.before(click, noop);
    assert(events.includes("ask"));
  }
});
test("reducing model prompts never waives sensitive workflow approvals", async () => {
  for (const step of [
    click,
    { action: "press", text: "enter" },
    { action: "type", text: "test" },
    { action: "record", seconds: 1 },
    { action: "copy_region" },
  ]) {
    const { guard, events } = setup({
      reviewMode: () => "never",
      allow: false,
    });
    await guard.observe("before");
    await assert.rejects(
      guard.before(step, noop, { requireReview: true }),
      /cancelled/,
    );
    assert(events.includes("ask"));
    assert(!events.includes("press"));
  }
});

test("if an approved target changes, or a native press fails, never retry with the pointer", async () => {
  for (const options of [
    // It stays changed, however often Opensky looks.
    { screen: Array(9).fill("changed") },
    { press: () => false },
    {
      press: () => {
        throw Error("unavailable");
      },
    },
  ]) {
    const { guard, events } = setup({
      ...options,
      snapshot: () => view({ ...button, name: "Delete" }),
    });
    await guard.observe("before");
    await assert.rejects(guard.before(click, noop), /Paused/);
    assert.deepEqual(events, options.screen ? ["ask"] : ["ask", "press"]);
  }
});
test("a pointer-only button requires a fresh foreground match and unchanged pixels", async () => {
  for (const [same, next, allowed] of [
    [true, "before", true],
    [true, "moved", false],
    [false, "before", false],
    ["late", "before", false],
    [null, "before", false],
  ]) {
    const { guard, events } = await painted({
      reviewMode: () => "all",
      screen: ["before", next],
      press: () => "pointer",
      matches: () => same,
    });
    guard.access.focus = () => ({ window: "private-window" });
    await guard.observe("before");
    const result = await guard.before(click, noop);
    assert.equal(result.pressed, undefined);
    if (allowed) await guard.recheck(result, click);
    else await assert.rejects(guard.recheck(result, click), /changed/);
    assert.deepEqual(events, ["ask", "press", "matches"]);
  }
});

test("a background button cannot borrow the pointer when it lacks InvokePattern", async () => {
  const { guard, events } = setup({ press: () => "pointer" });
  guard.access.focus = () => ({
    window: "another-window",
    frame: { ...bounds, x: bounds.width },
  });
  await guard.observe("before");
  await assert.rejects(
    guard.before(click, noop, { background: true }),
    /Paused/,
  );
  assert.deepEqual(events, ["ask", "press"]);
});

test("a reviewed pointer-only button stays bound to the foreground through dispatch", async () => {
  const { guard } = await painted({
    reviewMode: () => "all",
    screen: ["before"],
    press: () => "pointer",
  });
  const before = await guard.before(click, noop);
  await guard.recheck(before, click);
  guard.inFront = () => "another window";
  await assert.rejects(before.verify(), /target changed/);
  guard.inFront = () => null;
  await assert.rejects(guard.before(click, noop), /target changed/);
});

test("a button check that the helper was too slow for leaves it to the picture", async () => {
  // Nothing was pressed. The window must be the one the button was seen in.
  const focus = (window) => async () =>
    window && { window, frame: null, field: null };
  const start = async (options) => {
    const { guard, events } = setup({ press: () => "unsent", ...options });
    guard.access.focus = focus("private-window");
    await guard.observe("before");
    return { guard, events, result: await guard.before(click, noop) };
  };
  const { guard, events, result } = await start();
  assert.equal(result.pressed, undefined);
  await guard.recheck(result, click);
  // It isn't asked again, because that would take as long.
  assert.deepEqual(events, ["ask", "press"]);

  const moved = await start({ screen: ["before", "moved"] });
  await assert.rejects(moved.guard.recheck(moved.result, click), /changed/);
  for (const window of ["other", null]) {
    const elsewhere = await start();
    elsewhere.guard.access.focus = focus(window);
    await assert.rejects(
      elsewhere.guard.recheck(elsewhere.result, click),
      /changed/,
    );
  }

  // The same for a click next to the middle of a button. Only the helper's own
  // slow start counts. An app that doesn't answer, or no answer for any other
  // reason, still stops the click.
  const beside = { ...click, x: 515 };
  for (const [answer, window, goes] of [
    [true, null, true],
    ["late", "private-window", true],
    ["late", "other", false],
    ["late", null, false],
    [null, "private-window", false],
    [false, "private-window", false],
    [
      // An app that doesn't answer until Opensky gives up.
      ({ signal }) =>
        new Promise((done) => signal.addEventListener("abort", () => done())),
      "private-window",
      false,
    ],
  ]) {
    const { guard } = setup({
      matches: (arg) => (typeof answer === "function" ? answer(arg) : answer),
    });
    guard.access.focus = focus(window);
    await guard.observe("before");
    const result = await guard.before(beside, noop);
    const again = guard.recheck(result, beside);
    if (goes) await again;
    else await assert.rejects(again, /changed/, String(answer));
    // Words are only quoted for the window they were typed in.
    const [item] = await guard.map();
    guard.access.pending = null;
    assert.equal(await guard.inWindow("private-window", item), goes);
    assert.equal(await guard.inWindow("other", item), false);
  }
});
test("a fresh patch is checked at the raw click even if the app lacks controls", async () => {
  const { guard, events } = setup({
    snapshot: () => null,
    screen: ["before", "moved"],
  });
  await guard.observe("before");
  const result = await guard.before(click, noop);
  await assert.rejects(guard.recheck(result, click), /changed/);
  assert.deepEqual(events, ["ask"]);
});

test("control state stays local, even when sharing labels, and a late helper cannot waive it", async () => {
  const box = { ...button, role: "checkbox", state: false };
  const { guard } = setup({
    snapshot: () => view(box),
    matches: () => "late",
  });
  guard.access.focus = async () => ({ window: "private-window" });
  const shared = await guard.observe("before", true);
  assert.match(shared, /\["checkbox","Search",500,500,"c[0-9a-f]{12}-1"\]/);
  assert.doesNotMatch(shared, /state|true|false|local-only-id/);
  const before = await guard.before(click, noop);
  await assert.rejects(guard.recheck(before, click), /target changed/);
});
test("a state check needs both the expected result and a visible response", async () => {
  const box = { ...button, role: "checkbox", state: false };
  for (const answer of [true, "late", null]) {
    const { guard } = setup({
      snapshot: () => view(box),
      matches: ({ control }) => (control.state ? answer : true),
      screen: ["before", "before", answer === true ? "before" : "ring"],
    });
    await guard.observe("before");
    const before = await guard.before(click, noop);
    await guard.recheck(before, click);
    const said = await guard.after(click, true, {
      target: before.target,
      arrived: true,
    });
    assert.match(said, /skipped/);
    assert(guard.unverifiedClick);
    assert.equal(box.state, false);
  }
});

// Only the Windows desktop can give both input counters and the foreground
// window synchronously. Use the default review level, as for a typed request.
async function painted(options = {}) {
  const desk = setup({
    reviewMode: () => "matters",
    screen: ["drawing", "before"],
    ...options,
  });
  const { guard } = desk;
  desk.waits = [];
  guard.inFront = () => "editor";
  guard.clicks = () => 0;
  guard.strokes = () => 0;
  guard.delay = async (ms) => {
    desk.waits.push(ms);
    desk.duringWait?.();
  };
  await guard.observe("before");
  return desk;
}
test("a brief Windows repaint can settle before a single verified press", async () => {
  const desk = await painted();
  const result = await desk.guard.before(click, noop);
  assert.equal(result.pressed, true);
  assert.deepEqual(desk.waits, [100]);
  assert.deepEqual(desk.events, ["matches", "press"]);

  const stable = await painted({ screen: ["before"] });
  await stable.guard.before(click, noop);
  assert.deepEqual(stable.waits, []);
  assert.deepEqual(stable.events, ["press"]);
});
test("a Windows repaint checks the original checkbox before the click and its new state afterward", async () => {
  for (const outcome of ["toggled", "focus ring", "changed during wait"]) {
    let checked = false;
    const states = [];
    const desk = await painted({
      snapshot: () => view({ ...button, role: "checkbox", state: checked }),
      screen: ["drawing", "before", "before", "ring"],
      matches: ({ control }) => {
        states.push(control.state);
        return control.state === checked;
      },
    });
    const { guard } = desk;
    if (outcome === "changed during wait") {
      desk.duringWait = () => (checked = true);
      await assert.rejects(guard.before(click, noop), /target changed/);
      assert.deepEqual(states, [false]);
      continue;
    }
    const before = await guard.before(click, noop);
    await guard.recheck(before, click);
    await before.verify();
    checked = outcome === "toggled";
    await guard.after(
      click,
      { action: "press", text: "enter" },
      {
        target: before.target,
        arrived: true,
      },
    );
    assert.equal(guard.unverifiedClick, !checked);
    assert.deepEqual(states, [false, false, true]);
    assert.deepEqual(desk.waits, [100]);
  }
});
test("a redraw can settle at the last pointer check, only once per click", async () => {
  const link = () => view({ ...button, role: "link" });
  for (const earlier of [false, true]) {
    const desk = await painted({
      snapshot: link,
      screen: [...(earlier ? ["drawing"] : []), "before", "drawing", "before"],
    });
    const before = await desk.guard.before(click, noop);
    const checked = desk.guard.recheck(before, click);
    if (earlier) await assert.rejects(checked, /target changed/);
    else await checked;
    assert.deepEqual(desk.waits, [100]);
    assert.deepEqual(desk.events, ["matches", "matches"]);
  }
});
test("a repaint never allows a changed, ambiguous or interrupted click", async () => {
  for (const options of [
    { screen: ["drawing", "different", "before"] },
    { matches: () => false },
    { matches: () => "late" },
    { matches: () => null },
    { snapshot: () => null },
    { snapshot: () => view(button, { ...button, id: "other" }) },
  ]) {
    const desk = await painted(options);
    await assert.rejects(
      desk.guard.before({ ...click, effect: "none" }, noop),
      /target changed/,
    );
    assert(!desk.events.includes("press"));
    assert(desk.waits.length <= 1);
  }
  for (const key of ["clicks", "strokes", "inFront"]) {
    for (const when of ["missing", "wait", "matches"]) {
      const change = () => (guard[key] = () => (when === "missing" ? null : 1));
      const { guard, events } = await painted({
        matches() {
          if (when === "matches") change();
          return true;
        },
      });
      if (when === "missing") change();
      if (when === "wait") guard.delay = async () => change();
      await assert.rejects(guard.before(click, noop), /target changed/);
      assert(!events.includes("press"));
    }
  }
  const stop = await painted();
  stop.duringWait = () => stop.guard.reset();
  await assert.rejects(stop.guard.before(click, noop), /aborted/i);
  assert.deepEqual(stop.events, []);
});
test("a repaint does not retry an uncertain activation", async () => {
  const desk = await painted({ press: () => null });
  await assert.rejects(desk.guard.before(click, noop), /No second click/);
  assert.deepEqual(desk.events, ["matches", "press"]);
});
test("confirmation after a repaint still guards the last handoff to the desktop", async () => {
  let sent = 0;
  const native = await painted({
    async press({ check }) {
      native.guard.clicks = () => 1;
      await check();
      sent++;
      return true;
    },
  });
  await assert.rejects(native.guard.before(click, noop), /Paused/);
  assert.equal(sent, 0);

  const link = await painted({
    snapshot: () => view({ ...button, role: "link" }),
  });
  const before = await link.guard.before(click, noop);
  await link.guard.recheck(before, click);
  link.guard.inFront = () => "another window";
  await assert.rejects(before.verify(), /target changed/);
});

test("no progress stops a dependent batch and blocks even a slightly shifted repeat of a native press", async () => {
  const { guard, events } = setup();
  await guard.observe("before");
  await guard.before(click, noop);
  assert.match(
    await guard.after(click, true),
    /Remaining actions were skipped/,
  );
  assert(guard.unverified);
  await assert.rejects(
    guard.before({ action: "press", text: "enter" }, noop),
    /Waiting/,
  );
  await guard.observe("before");
  await assert.rejects(
    guard.before({ ...click, x: 501 }, noop),
    /no visible effect/,
  );
  assert.deepEqual(events, ["ask", "press"]);
  guard.reset();
  assert.equal(guard.unverified, false);
});
test("an unverified coordinate click cannot cross a rounding boundary to retry", async () => {
  const { guard, events } = setup({ snapshot: () => view() });
  const first = { ...click, x: 502, y: 502 };
  await guard.observe("before");
  await guard.before(first, noop);
  await guard.after(first, false);
  await guard.observe("before");
  for (const point of [
    { x: 503, y: 502 },
    { x: 502, y: 503 },
    { x: 498, y: 498 },
  ]) {
    await assert.rejects(
      guard.before({ ...click, ...point }, noop),
      /no visible effect/,
    );
  }
  assert.deepEqual(events, ["ask"]);
  await guard.before({ ...first, x: 507 }, noop);
  assert.deepEqual(events, ["ask", "ask"]);
});
test("coordinate retry protection respects the gesture and ends with the command", async () => {
  const { guard, events } = setup({ snapshot: () => view() });
  await guard.observe("before");
  await guard.before(click, noop);
  await guard.after(click, false);
  await guard.observe("before");
  await guard.before({ ...click, action: "right_click" }, noop);
  guard.reset();
  await guard.observe("before");
  await guard.before(click, noop);
  assert.deepEqual(events, ["ask", "ask", "ask"]);
});
test("an unverified positionless click cannot repeat while the screen is unchanged", async () => {
  const { guard, events } = setup({ snapshot: () => view() });
  const bare = { action: "click" };
  await guard.observe("before");
  await guard.before(bare, noop);
  await guard.after(bare, false);
  await guard.observe("before");
  await assert.rejects(guard.before(bare, noop), /no visible effect/);
  assert.deepEqual(events, ["ask"]);
  // A different gesture or a positioned click is still allowed.
  await guard.before({ action: "right_click" }, noop);
  assert.deepEqual(events, ["ask", "ask"]);
});
test("aborted or empty reads in before() never overwrite observation", async () => {
  const { guard } = setup();
  let release;
  guard.read = () => new Promise((resolve) => (release = resolve));
  const pending = guard.before({ action: "type", text: "hi" }, noop);
  guard.reset();
  await guard.observe("fresh-turn-2");
  const turn2 = guard.observation;
  release("stale-turn-1");
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(guard.observation, turn2);

  const empty = setup().guard;
  empty.read = async () => null;
  await assert.rejects(
    empty.before({ action: "type", text: "hi" }, noop),
    /target changed/,
  );
  assert.equal(empty.observation, null);
});
test("a late screen update is sampled once without sending more input", async () => {
  const { guard, events } = setup({
    screen: ["before", "before", "after", "after", "next"],
  });
  await guard.observe("before");
  await guard.before(click, noop);
  assert.match(await guard.after(click, false), /screen changed/);
  await guard.before(click, noop);
  assert.match(await guard.after(click, false), /screen changed/);
  assert.deepEqual(events, ["ask", "press", "ask", "press"]);
});
test("unrelated motion cannot confirm a click or unlock dependent input", async () => {
  const { guard } = setup({ screen: ["before", "clock1", "clock2"] });
  await guard.observe("before");
  await guard.before(click, noop);
  const samples = [];
  guard.patchMatches = (baseline, current, step) => {
    assert.equal(baseline, "before");
    assert.equal(step, click);
    samples.push(current);
    return true;
  };
  assert.match(
    await guard.after(click, true),
    /near the click.*Remaining actions were skipped/,
  );
  assert.deepEqual(samples, ["clock1", "clock2"]);
  assert.equal(guard.takeFrame().frame, "clock2");
  assert.equal(guard.unverifiedClick, true);
  await assert.rejects(
    guard.before({ action: "press", text: "enter" }, noop),
    /Waiting/,
  );
  guard.reset();
  assert.equal(guard.unverifiedClick, false);
});
test("a blinking caret cannot confirm a final click", async () => {
  const { guard } = setup({ screen: ["caret on", "caret on"] });
  guard.patchMatches = (a, b) => a.startsWith("caret") && b.startsWith("caret");
  await guard.observe("caret off");
  await guard.after(click, false, { arrived: true });
  assert.equal(guard.unverifiedClick, true);
  for (const frame of ["caret off", "new window"]) {
    guard.saw(frame);
    await guard.observe(frame);
    assert.equal(guard.unverifiedClick, frame === "caret off");
  }
});
test("a click that arrived lets typing follow, but is never sent twice", async () => {
  // Clicking into a text box often changes nothing that shows in a picture.
  const { guard, events } = setup({ snapshot: () => view() });
  await guard.observe("before");
  await guard.before(click, noop);
  const said = await guard.after(click, true, { arrived: true });
  assert.match(said, /No visible change near the click/);
  assert.doesNotMatch(said, /skipped/);
  assert.equal(guard.unverified, false);
  assert.equal(guard.unverifiedClick, false);
  await assert.rejects(guard.before(click, noop), /no visible effect/);
  assert.deepEqual(events, ["ask"]);
  await guard.before({ action: "type", text: "hi" }, noop);
  assert.deepEqual(events, ["ask", "ask"]);
});
test("typing waits until the effect of the click has finished drawing", async () => {
  // A slow computer is still fading in the ring around the box.
  for (const drawing of [
    ["before", "before", "before", "ring 1", "ring 2"],
    ["ring 1", "ring 2"],
  ]) {
    const screen = [...drawing];
    const { guard } = setup({ snapshot: () => view(), screen });
    const read = guard.read;
    guard.read = async () => (screen.length ? read() : "ring");
    await guard.observe("before");
    const said = await guard.after(click, true, {
      arrived: true,
      settle: true,
    });
    assert.match(said, /screen changed/);
    await guard.before({ action: "type", text: "hi" }, noop);
  }
});
test("waiting for a click to finish drawing ends on a screen that always moves", async () => {
  const { guard } = setup({ snapshot: () => view() });
  let reads = 0;
  guard.read = async () => "video " + ++reads;
  await guard.observe("before");
  await guard.after(click, true, {
    arrived: true,
    settle: true,
  });
  assert(reads <= 8, String(reads));
  // The next action still compares with the latest picture, and stops.
  await assert.rejects(
    guard.before({ action: "type", text: "hi" }, noop),
    /target changed/,
  );
});
test("the cached result of a tab click waits for its document to paint", async () => {
  const tab = { ...button, role: "tab", state: false };
  const { guard } = setup({ snapshot: () => view(tab) });
  await guard.observe("before");
  const before = await guard.before(click, noop);
  await guard.recheck(before, click);
  let elapsed = 0;
  guard.delay = async (ms) => {
    elapsed += ms;
  };
  guard.read = async () =>
    elapsed < 400 ? "second tab with first document" : "second document";
  await guard.after(click, false, {
    arrived: true,
    settle: true,
    target: before.target,
  });
  assert.equal(guard.takeFrame().frame, "second document");
  assert.equal(guard.unverified, false);
  assert.ok(elapsed <= 600);
});
test("an ordinary click or an already selected tab can still settle early", async () => {
  for (const control of [button, { ...button, role: "tab", state: true }]) {
    const { guard } = setup({ snapshot: () => view(control) });
    await guard.observe("before");
    let elapsed = 0;
    guard.delay = async (ms) => {
      elapsed += ms;
    };
    guard.read = async () => "changed";
    await guard.after(click, false, {
      arrived: true,
      settle: true,
      target: { control },
    });
    assert.equal(guard.takeFrame().frame, "changed");
    assert.equal(elapsed, 200);
  }
});

test("delayed local feedback counts and unrelated actions keep whole-frame checks", async () => {
  const { guard } = setup({ screen: ["clock", "local", "scrolled"] });
  guard.patchMatches = (baseline, current, step) => {
    assert.equal(step, click);
    return current === "clock";
  };
  await guard.observe("before");
  assert.match(await guard.after(click, false), /screen changed/);
  assert.equal(guard.takeFrame().frame, "local");
  assert.equal(guard.unverified, false);
  assert.match(
    await guard.after({ action: "scroll", dy: 3 }, false),
    /screen changed/,
  );
  assert.equal(guard.takeFrame().frame, "scrolled");
});
test("cancellation discards pending approval and verification", async () => {
  const { guard, events } = setup({
    snapshot: () => view({ ...button, name: "Pay" }),
    allow: () => {
      guard.reset();
      return true;
    },
  });
  await guard.observe("before");
  await assert.rejects(guard.before(click, noop), { name: "AbortError" });
  assert.deepEqual(events, ["ask"]);
  await guard.observe("before");
  guard.read = () => {
    guard.reset();
    return "after";
  };
  await assert.rejects(guard.after(click, false), { name: "AbortError" });
  assert.equal(guard.takeFrame(), null);
});

test("a focus request cannot outlive its turn or start after closing", async () => {
  let reads = 0;
  const keys = new Access(
    {
      focus({ signal }) {
        if (++reads > 1) return { window: "new" };
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve({ window: "old" })),
        );
      },
    },
    500,
  );
  const access = new Access(null, 500, keys);
  const first = access.focus();
  const queued = access.focus();
  await new Promise(setImmediate);
  assert.equal(reads, 1);
  access.close();
  assert.deepEqual(await Promise.all([first, queued]), [null, null]);
  assert.equal(reads, 1);
  const notStarted = access.focus();
  access.close();
  assert.equal(await notStarted, null);
  assert.equal(reads, 1);
  assert.deepEqual(await access.focus(), { window: "new" });
  assert.equal(reads, 2);
});

test("ending the session during a focus retry never starts another read", async () => {
  const { guard } = setup();
  let reads = 0;
  guard.access.focus = () => {
    reads++;
    return { window: "old" };
  };
  guard.delay = async () => guard.reset();
  const result = await guard.focusedIn();
  assert.equal(reads, 1);
  assert.equal(result, null);
});

test("Stop while waiting for a focused field cancels the next check", async () => {
  const { guard } = setup();
  guard.observation = { frame: "before", focus: { window: "old" } };
  let reads = 0;
  guard.access.focus = () => {
    reads++;
    return null;
  };
  guard.delay = async (ms) => {
    if (ms === 50) guard.reset();
  };
  await assert.rejects(guard.before({ action: "type", text: "sample" }, noop), {
    name: "AbortError",
  });
  assert.equal(reads, 1);
});

test("ending the session while a window settles stops keyboard checks", async () => {
  const { guard } = setup();
  guard.observation = { frame: "before" };
  let reads = 0;
  guard.access.focus = () => {
    reads++;
    return { window: "old" };
  };
  guard.read = async () => "after";
  guard.delay = async () => guard.reset();
  await assert.rejects(
    guard.after({ action: "press", text: "up" }, false, { settle: true }),
    { name: "AbortError" },
  );
  assert.equal(reads, 1);
});

test("Stop during an app launch discards its pending focus check", async () => {
  const { guard } = setup();
  const focus = Promise.withResolvers();
  guard.observation = { frame: "before", focus: focus.promise };
  let reads = 0;
  guard.access.focus = () => {
    reads++;
    return null;
  };
  guard.read = async () => "after";
  const pending = guard.after({ action: "open", text: "chrome" }, false, {
    settle: true,
  });
  await new Promise(setImmediate);
  guard.reset();
  focus.resolve({ window: "old" });
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(reads, 0);
});

test("timeouts cancel a slow native request and discard its late result", async () => {
  const access = new Access(
    {
      snapshot: ({ signal }) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve(view(button))),
        ),
    },
    10,
  );
  assert.equal(await access.run("snapshot"), null);
});

test("open aliases resolve to listed programs and still run without review", () => {
  for (const text of ["Safari", "Google Chrome", "Finder", "System Settings"]) {
    const [step] = validate([{ action: "open", text }]);
    assert.equal(needsReview(step), false, text);
  }
});
