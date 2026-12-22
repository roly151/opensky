const test = require("node:test");
const assert = require("node:assert/strict");
const {
  LocalFirst,
  meter,
  reserve,
  terra,
  sendEmail,
  stoppedNotice,
} = require("../app/local-first");
const { setOption } = require("../app/options");
const { repeatedInput } = require("../app/repeated-input");
const config = {
  provider: "chatgpt",
  models: { chatgpt: terra },
  localFirst: true,
  terraLimit: 5,
};
const click = { action: "click", x: 250, y: 320, effect: "none" };
const task = '{"kind":"task"}',
  question = '{"kind":"question"}',
  complex = '{"kind":"complex"}';
const steps = (...steps) => JSON.stringify({ steps });
function fixture(replies, overrides = {}) {
  const events = [],
    turns = [],
    actions = [],
    errors = [],
    done = [];
  let prefs = { ...config, ...overrides.config };
  class Mock {
    constructor() {
      events.push("codex");
    }
    account() {
      return true;
    }
    async request(method, p) {
      if (method === "model/list")
        return { data: [{ model: terra, inputModalities: ["image"] }] };
      if (method === "thread/start") {
        assert.equal(p.model, terra);
        assert.equal(p.ephemeral, true);
        return { thread: { id: "t" } };
      }
      if (method === "turn/start") {
        events.push("turn");
        turns.push(p);
        return { turn: { id: "one" } };
      }
      throw Error(method);
    }
    send() {}
    close() {
      events.push("closed");
    }
  }
  const client = new LocalFirst(
    null,
    {
      language: "en",
      preferences: "",
      arm() {},
      status() {},
      cancel() {},
      server: async () => "http://127.0.0.1:1234",
      frame: async () => {
        events.push("frame");
        return "data:image/png;base64,AA==";
      },
      act: async (list) => {
        actions.push(list);
      },
      error: (e) => errors.push(e),
      done: (s) => done.push(s),
      budget: {
        read: () => meter(prefs),
        reserve: () =>
          reserve(prefs, (value) => {
            events.push("saved");
            prefs = value;
          }),
      },
      request: async (url, options) => {
        assert.equal(url, "http://127.0.0.1:1234/v1/chat/completions");
        assert.equal(JSON.parse(options.body).model, "qwen3-vl-2b");
        events.push("qwen");
        const reply = replies.shift();
        if (typeof reply === "function") return reply(options.signal);
        if (!reply) throw Error("no reply");
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: reply } }],
        });
      },
      ...overrides.callbacks,
    },
    Mock,
  );
  const tool = (id, list) =>
    client.remote.receive({
      id,
      method: "item/tool/call",
      params: {
        tool: "desktop",
        threadId: "t",
        turnId: "one",
        arguments: { steps: list },
      },
    });
  return { client, events, turns, actions, errors, done, tool };
}
test("direct email commands go to one metered Terra turn with review armed before capture", async () => {
  const text = "Please send an email to myself with the text Sample";
  const x = fixture([], {
    callbacks: {
      beginEmail: (v) => {
        assert.equal(v, text);
        x.events.push("review");
        return true;
      },
    },
  });
  await x.client.ask(text);
  assert.deepEqual(x.events, ["review", "codex", "frame", "saved", "turn"]);
  assert.deepEqual(x.actions, []);
  assert.match(x.client.remote.preferences, /Never guess/);
  assert.equal(x.turns[0].input.at(-1).text, text);
  x.client.close();
  for (const input of [
    "Email me the result",
    "Could you please send myself an e-mail?",
    "Send an email to the team",
  ])
    assert.ok(sendEmail(input));
  for (const input of [
    "How do I send an email?",
    "Read email",
    "Draft an email",
    "Don't send an email",
    "What is the email address?",
    "Click the send email button",
    "Email settings",
    "Send me an email address",
  ])
    assert.ok(!sendEmail(input));
});
test("email cannot start without available budget and an active review scope", async () => {
  for (const o of [
    {},
    { config: { terraLimit: 0 } },
    { config: { terraToday: { ...meter(config), used: 5 } } },
    { callbacks: { beginEmail: () => false } },
  ]) {
    const x = fixture([], o);
    await x.client.ask("Send an email to myself");
    assert.match(x.done[0], /No email action/);
    assert.deepEqual(x.events, []);
    assert.deepEqual(x.actions, []);
  }
  assert.match(
    stoppedNotice("Paused · You took control", true),
    /Sent and Drafts/,
  );
  for (const name of ["Terra", "Qwen"])
    assert.match(
      stoppedNotice(
        "Paused · " + name + " repeated an action. Check the screen.",
        false,
      ),
      /next step/,
    );
  assert.equal(stoppedNotice("Paused · You took control", false), undefined);
});
test("a local OCR answer skips both models and input", async () => {
  const x = fixture([], {
    callbacks: { readScreen: async () => ({ answer: "008" }) },
  });
  await x.client.ask("What is the number next to North?");
  assert.deepEqual(x.events, ["frame"]);
  assert.deepEqual(x.done, ["008"]);
  assert.deepEqual(x.actions, []);
});
test("a bad crop gets the original frame before any read-only handoff", async () => {
  const images = [];
  const x = fixture([], {
    callbacks: {
      readScreen: async () => ({ crop: "data:image/jpeg;base64,AQ==" }),
      request: async (url, options) => {
        images.push(
          JSON.parse(options.body).messages.at(-1).content[0].image_url.url,
        );
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: "UNSURE" } }],
        });
      },
    },
  });
  await x.client.ask("What color is the Save button?");
  assert.deepEqual(images, [
    "data:image/jpeg;base64,AQ==",
    "data:image/png;base64,AA==",
  ]);
  assert.deepEqual(x.events, ["frame", "codex", "frame", "saved", "turn"]);
  assert.equal(x.turns[0].input[0].url, images[1]);
  await assert.rejects(x.tool(1, [click]), /question/);
  assert.deepEqual(x.actions, []);
});
test("a helper error falls back locally, while Stop cancels the complete read", async () => {
  const x = fixture(["blue"], {
    callbacks: {
      readScreen: async () => {
        throw Error("timeout");
      },
    },
  });
  await x.client.ask("What color is the Save button?");
  assert.deepEqual(x.events, ["frame", "qwen"]);
  assert.deepEqual(x.done, ["blue"]);
  const y = fixture([], {
    callbacks: {
      readScreen: async () => {
        y.client.interrupt();
        return { answer: "999" };
      },
    },
  });
  await y.client.ask("What number is next to Code?");
  assert.deepEqual(y.events, ["frame"]);
  assert.deepEqual(y.done, []);
});
test("a simple visible fact goes directly to Qwen vision without classification or Codex", async () => {
  const x = fixture(["Blue"]);
  await x.client.ask("What colour is the icon?");
  assert.deepEqual(x.events, ["frame", "qwen"]);
  assert.deepEqual(x.done, ["Blue"]);
});
test("a local button consumes the request, and a failed action never reaches Terra", async () => {
  const x = fixture([], { callbacks: { localButton: async () => true } });
  await x.client.ask("Click Add one");
  assert.deepEqual(x.events, []);
  assert.deepEqual(x.done, ["Done"]);
  const y = fixture([], {
    callbacks: {
      localButton: async () => {
        throw Error("Changed");
      },
    },
  });
  await y.client.ask("Click Add one");
  assert.deepEqual(y.events, []);
  assert.deepEqual(y.errors, ["Changed"]);
});
test("an uncertain quick read can only ask Terra for an answer", async () => {
  const x = fixture(["UNSURE"]);
  await x.client.ask("What number is next to North?");
  assert.equal(x.turns.length, 1);
  await assert.rejects(x.tool(1, [click]), /question/);
  assert.equal(x.actions.length, 0);
});
test("Qwen can finish a checked desktop action without a handoff", async () => {
  const x = fixture([task, steps(click), '{"answer":"Done"}']);
  await x.client.ask("Click the star");
  assert.equal(x.actions.length, 1);
  assert.equal(x.turns.length, 0);
  assert.deepEqual(x.done, ["Done"]);
});
test("Qwen sorts first, then reserves one normal low effort Terra turn before sending", async () => {
  const x = fixture([complex]);
  await x.client.ask("Compare the charts");
  assert.deepEqual(x.events, ["qwen", "codex", "frame", "saved", "turn"]);
  const [turn] = x.turns;
  assert.equal(turn.effort, "low");
  assert.equal(turn.serviceTierForTurn, undefined);
  assert.deepEqual(
    turn.input.map((i) => i.type),
    ["image", "text"],
  );
  assert.equal(turn.input[1].text, "Compare the charts");
  const remote = x.client.remote;
  await remote.receive({
    method: "turn/completed",
    params: { threadId: "t", turn: { id: "one", status: "completed" } },
  });
  assert.equal(x.client.remote, null);
  assert.equal(x.events.at(-1), "closed");
});
test("questions which Qwen cannot answer may escalate but cannot send input", async () => {
  const x = fixture([question, "UNSURE"]);
  await x.client.ask("What version is shown?");
  assert.equal(x.turns.length, 1);
  await assert.rejects(x.tool(1, [click]), /question/);
  assert.equal(x.actions.length, 0);
});
test("three tool rounds maximum and no repeated input", async () => {
  const x = fixture([complex]);
  await x.client.ask("Compare charts");
  for (let n = 1; n <= 3; n++) await x.tool(n, [{ ...click, x: n * 100 }]);
  await assert.rejects(x.tool(4, [click]), /Paused/);
  assert.equal(x.actions.length, 3);
  const y = fixture([complex]);
  await y.client.ask("compare");
  await y.tool(1, [click]);
  await assert.rejects(y.tool(2, [{ ...click, x: 252 }]), /repeated/);
  assert.equal(y.actions.length, 1);
});
test("a duplicate within a batch runs nothing", async () => {
  const x = fixture([task, steps(click, click)]);
  await x.client.ask("Click the star");
  assert.deepEqual(x.actions, []);
  assert.match(x.done[0], /repeated/);
  assert.equal(x.turns.length, 0);
  const history = [];
  assert.equal(
    repeatedInput(history, [
      click,
      { effect: "none", y: 321, x: 250, action: "click" },
    ]),
    true,
  );
  assert.deepEqual(history, []);
});
test("never retry after a partial action, a failed capture or a cancelled user review", async () => {
  for (const callbacks of [
    {},
    {
      frame: async () => {
        throw Error("capture denied");
      },
    },
    {
      act: async () => {
        throw Error("review declined");
      },
    },
  ]) {
    const x = fixture([task, steps(click)], { callbacks });
    await x.client.ask("click star");
    assert.equal(x.turns.length, 0);
    assert.equal(x.errors.length, 1);
  }
});
test("local model failure can escalate once before any action", async () => {
  const x = fixture([]);
  await x.client.ask("what is this?");
  assert.equal(x.turns.length, 1);
});
test("Stop blocks both local inference and pending remote screenshots", async () => {
  const gate = Promise.withResolvers();
  const inference = Promise.withResolvers();
  const x = fixture([
    async () => {
      inference.resolve();
      return gate.promise;
    },
  ]);
  const work = x.client.ask("compare");
  await inference.promise;
  x.client.interrupt();
  gate.reject(Error("cancelled"));
  await work;
  assert.deepEqual(x.events, ["qwen"]);
  const frame = Promise.withResolvers(),
    started = Promise.withResolvers();
  const y = fixture([complex], {
    callbacks: {
      frame: () => {
        started.resolve();
        return frame.promise;
      },
    },
  });
  const pending = y.client.ask("compare");
  await started.promise;
  y.client.close();
  frame.resolve("no");
  await pending;
  assert.equal(y.turns.length, 0);
  assert.ok(!y.events.includes("saved"));
});
test("unlimited still tries Qwen and counts Terra handoffs past ten", async () => {
  const status = [];
  const prefs = setOption(config, "terraLimit", "unlimited");
  prefs.terraToday = { day: meter(prefs).day, used: 10 };
  const x = fixture([complex], {
    config: prefs,
    callbacks: { status: (s) => status.push(s) },
  });
  await x.client.ask("Compare the charts");
  assert.deepEqual(x.events, ["qwen", "codex", "frame", "saved", "turn"]);
  assert.ok(status.includes("ChatGPT Terra · 11 today"));
  const y = fixture(["Blue"], { config: prefs });
  await y.client.ask("What colour is the icon?");
  assert.deepEqual(y.events, ["frame", "qwen"]);
  assert.deepEqual(y.done, ["Blue"]);
});
test("unlimited usage survives a change to a finite limit and resets at midnight", () => {
  let prefs = setOption(config, "terraLimit", "unlimited");
  const save = (v) => (prefs = JSON.parse(JSON.stringify(v)));
  const before = new Date(2026, 1, 28, 23, 59);
  const after = new Date(2026, 2, 1, 0, 1);
  for (let i = 0; i < 12; i++) reserve(prefs, save, before);
  assert.equal(meter(prefs, before).used, 12);
  assert.throws(() =>
    reserve({ ...prefs, terraToday: { used: -1 } }, save, before),
  );
  prefs = setOption(prefs, "terraLimit", 5);
  assert.throws(() => reserve(prefs, save, before));
  assert.equal(reserve(prefs, save, after).used, 1);
});
test("zero, spent or invalid limits stay local, even on failures", async () => {
  for (const terraLimit of [
    0,
    1,
    undefined,
    -1,
    3,
    500,
    Infinity,
    "Unlimited",
    "5",
  ]) {
    const x = fixture([complex], {
      config: { terraLimit, terraToday: { day: meter(config).day, used: 1 } },
    });
    await x.client.ask("compare charts");
    assert.deepEqual(x.events, ["qwen"]);
    assert.match(x.done[0], /Terra/);
  }
  assert.throws(() => setOption(config, "terraLimit", "5"));
  assert.equal(setOption(config, "terraLimit", 0).terraLimit, 0);
});
test("ledger persists, resets at local midnight, fails closed and preserves other settings", () => {
  let prefs = { ...config, terraLimit: 1 };
  const save = (v) => (prefs = JSON.parse(JSON.stringify(v)));
  const before = new Date(2026, 1, 28, 23, 59),
    after = new Date(2026, 2, 1, 0, 1);
  reserve(prefs, save, before);
  assert.equal(meter(prefs, before).used, 1);
  assert.throws(() => reserve(prefs, save, before));
  assert.equal(meter(prefs, after).used, 0);
  assert.throws(
    () =>
      reserve(
        prefs,
        () => {
          throw Error("disk full");
        },
        after,
      ),
    /disk full/,
  );
  reserve(prefs, save, after);
  assert.equal(prefs.models.chatgpt, terra);
  assert.throws(() =>
    reserve({ ...prefs, terraToday: { used: -1 } }, save, after),
  );
});
