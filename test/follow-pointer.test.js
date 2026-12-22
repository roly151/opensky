const test = require("node:test");
const assert = require("node:assert/strict");
const { WorkScreen, PillFollower } = require("../app/share");
const { setOption } = require("../app/options");
const {
  buttonLabel,
  exactButton,
  initialFocus,
  settlePanel,
} = require("../app/local-target");

test("Mac submission waits through an outgoing panel blur, never through new input or a new focus", async () => {
  for (const change of [
    "none",
    "clicks",
    "strokes",
    "version",
    "stuck",
    "abort",
  ]) {
    const controller = new AbortController();
    const state = { clicks: 1, strokes: 2, version: 3 };
    let waits = 0;
    let parked = false;
    const result = settlePanel({
      signal: controller.signal,
      before: { ...state },
      read: () => state,
      focused: () => waits < 2 || change === "stuck",
      park: () => {
        parked = true;
      },
      wait: async () => {
        waits++;
        if (waits === 3 && change in state) state[change]++;
        if (change === "abort") controller.abort();
      },
    });
    if (change === "abort") await assert.rejects(result, /abort/i);
    else assert.equal(await result, change === "none");
    if (change === "none") assert(parked && waits >= 3);
    if (change === "stuck") assert(!parked && waits < 12);
  }
});

function setup() {
  const main = { id: 3, bounds: { x: 0, y: 0, width: 1512, height: 982 } };
  const other = { id: 4, bounds: { x: 1512, y: 0, width: 1920, height: 1080 } };
  const displays = [main, other];
  const point = { x: 700, y: 50 };
  const screen = {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => main,
    getCursorScreenPoint: () => point,
  };
  return { work: new WorkScreen(screen), main, other, point, displays };
}

test("the pill waits for a stable screen, and work and approvals reset its preview", () => {
  const pill = new PillFollower();
  assert.equal(pill.sample(true, 4), false);
  assert.equal(pill.sample(true, 3), false);
  assert.equal(pill.sample(true, 3), true);
  assert.equal(pill.sample(false), false);
  assert.equal(pill.sample(true, 3), false);
  assert.equal(pill.sample(true, 3), true);
});

test("a pointer snapshot locks the display and capture source until the next request", () => {
  const { work, main, other, point } = setup();
  point.x = 1512;
  assert.equal(work.follow(), true);
  point.x = 20;
  assert.equal(work.display(), other);
  assert.equal(
    work.source([{ display_id: "3" }, { display_id: "4" }]).display_id,
    "4",
  );
  assert.equal(work.follow(), true);
  assert.equal(work.display(), main);
  assert.equal(work.follow(), false);
  assert.equal(setOption({}, "followPointer", true).followPointer, true);
  assert.throws(() => setOption({}, "followPointer", "true"));
});

test("negative coordinates, monitor loss, gaps and mirrored displays fail safely", () => {
  const { work, point, other, displays } = setup();
  other.bounds.x = -1920;
  point.x = -1;
  work.follow();
  assert.equal(work.display(), other);
  work.removed(other.id);
  assert.throws(() => work.display());
  point.x = -1921;
  assert.throws(() => work.follow());
  assert.throws(() => work.display());
  point.x = 100;
  displays.push({ ...displays[0], id: 10 });
  assert.throws(() => work.follow());
  displays.pop();
  displays.push({ ...other, id: 3 });
  assert.throws(() => work.follow());
});

test("only a single unambiguous button qualifies for local input", () => {
  const item = {
    role: "button",
    name: "Add one",
    left: 50,
    top: 60,
    w: 40,
    h: 30,
    x: 70,
    y: 75,
    target: {},
  };
  assert.equal(buttonLabel("Click Add one"), "Add one");
  assert.equal(buttonLabel("Click Add one and then submit"), undefined);
  assert.equal(buttonLabel("Double click Add one"), undefined);
  assert.equal(buttonLabel("Click the button and type abc"), undefined);
  assert.equal(buttonLabel("Click 123"), undefined);
  assert.equal(exactButton([item], "add one"), item);
  assert.equal(exactButton([item, item], "Add one"), null);
  assert.equal(exactButton([item, { ...item, name: "Help" }], "Add one"), null);
  assert.equal(exactButton([{ ...item, role: "link" }], "Add one"), null);
  assert.equal(exactButton([{ ...item, target: { at: {} } }], "Add one"), null);
});

test("retry only an unknown initial focus once and never after a takeover", async () => {
  const ctrl = new AbortController();
  let calls = 0;
  const lookup = async () => (++calls === 1 ? null : false);
  assert.equal(
    await initialFocus(lookup, ctrl.signal, async () => true),
    false,
  );
  assert.equal(calls, 2);
  calls = 0;
  assert.equal(
    await initialFocus(lookup, ctrl.signal, async () => false),
    null,
  );
  assert.equal(calls, 1);
  assert.equal(
    await initialFocus(async () => true, ctrl.signal, assert.fail),
    true,
  );
  await assert.rejects(
    initialFocus(
      async () => null,
      ctrl.signal,
      async () => {
        ctrl.abort();
        return true;
      },
    ),
  );
});
