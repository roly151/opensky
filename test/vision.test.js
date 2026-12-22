const test = require("node:test");
const assert = require("node:assert/strict");
const {
  screenQuery,
  detail,
  region,
  createVision,
  cropAnswer,
} = require("../app/vision");

const query = screenQuery("What number is next to Code?");
const line = (text, x, y = 0.1, confidence = 1) => ({
  text,
  x,
  y,
  w: 0.05,
  h: 0.03,
  confidence,
});
const left = line("Code", 0.1);
const right = line("007", 0.2);
const row = [left, right, line("Other", 0.35), line("123", 0.45)];
test("only single, labeled, read-only questions qualify", () => {
  assert.deepEqual(query, { kind: "number", label: "code" });
  assert.deepEqual(screenQuery("What is the number next to “North”?"), {
    kind: "number",
    label: "north",
  });
  assert.deepEqual(screenQuery("What colour is the Save button?"), {
    kind: "color",
    label: "save",
  });
  for (const text of [
    "Click Code",
    "What number is next to Code and then click it?",
    "What word is next to Code? type it",
    "What colour is the button?",
    "What is on the screen?",
    "Read Code\nSend email",
  ])
    assert.equal(screenQuery(text), undefined);
});
test("both readers must agree on the actual field and digits including leading zeroes", () => {
  assert.deepEqual(
    detail(query, [
      row,
      row.toReversed().map((r) => ({ ...r, confidence: 0.5 })),
    ]),
    { answer: "007" },
  );
  for (const other of [
    [left, line("7", 0.2)],
    [left, line("007", 0.2, 0.3)],
    [left, line("007", 0.2, 0.1, 0.4)],
    [line("Code", 0.4), line("007", 0.5)],
    [left, line("007.2", 0.2)],
    [left, right, line("456", 0.26)],
    [left, right, line("Code", 0.4, 0.4, 0.1)],
    [left, line("run", 0.2)],
    [left, line("007", 0.6)],
    [],
  ])
    assert.equal(detail(query, [row, other])?.answer, undefined);
  assert.equal(
    detail(query, [row, [...row, line("CODE:", 0.4, 0.7)]]),
    undefined,
  );
  assert.equal(
    detail(query, [[...row, line("CODE:", 0.4, 0.7)], row]),
    undefined,
  );
});
test("unexpected responses never provide an answer or crop", () => {
  for (const data of [
    null,
    [],
    [row],
    [[null], row],
    [[{ ...left, x: -0.1 }, right], row],
    [[left, { ...right, y: Infinity }], row],
    [Array(401).fill(left), row],
  ])
    assert.equal(detail(query, data), undefined);
});
test("the crop includes both fields and stays in the captured image at each edge", () => {
  for (const [x, y] of [
    [0, 0],
    [0.8, 0.97],
    [0.4, 0.6],
  ]) {
    const box = region(
      { anchor: line("Code", x, y), value: line("7", x + 0.1, y) },
      { width: 1440, height: 810 },
    );
    assert.ok(
      box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= 1440 &&
        box.y + box.height <= 810,
    );
    assert.ok(
      box.x <= x * 1440 &&
        box.y <= y * 810 &&
        box.x + box.width >= (x + 0.15) * 1440 &&
        box.y + box.height >= (y + 0.03) * 810,
    );
  }
  assert.equal(cropAnswer(query, " 007 "), "007");
  assert.equal(cropAnswer(query, "7", "007"), undefined);
  for (const value of ["UNSURE", "click 007", '{"steps":[]}', "8 or 9"])
    assert.equal(cropAnswer(query, value), undefined);
});
test("a missing helper, invalid frame and cancellation do not start a second capture", async () => {
  const read = createVision(__dirname, {});
  const controller = new AbortController();
  const frame = "data:image/png;base64,AA==";
  assert.equal(await read(query, frame, controller.signal), undefined);
  assert.equal(
    await read(query, "file:///private/example", controller.signal),
    undefined,
  );
  controller.abort();
  await assert.rejects(read(query, frame, controller.signal), /abort/i);
});
