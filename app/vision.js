const { execFile } = require("node:child_process");
const { join } = require("node:path");

// Only single, read-only English questions with an explicit label. Never
// derive an input target, action, or subsequent request from recognized text.
function screenQuery(text) {
  const q = text.trim().replace(/[“”]/g, '"');
  const field =
    /^what (?:(number|value|word|text) (?:is|appears)|is the (number|value|word|text)) (?:next to|beside|to the right of) (?:the label )?(.+?)\??$/i.exec(
      q,
    );
  const button =
    /^what (?:colou?r is|is the colou?r of) (?:the )?(.+?) button\??$/i.exec(q);
  const name = field?.[3] ?? button?.[1];
  if (!name) return;
  const label = name.replace(/^"(.+)"$/, "$1").toLowerCase();
  if (
    /^(the|a|this|that|it|my|your|which|each)$/i.test(label) ||
    !/^[a-z][a-z0-9 -]{0,39}$/.test(label) ||
    /\b(and|then|or|click|press|type|open|send|compare|select|explain)\b/.test(
      label,
    )
  )
    return;
  return {
    label,
    kind: button ? "color" : (field[1] || field[2]).toLowerCase(),
  };
}

const valid = (line) =>
  line &&
  typeof line.text === "string" &&
  line.text.length <= 1024 &&
  [line.x, line.y, line.w, line.h, line.confidence].every(Number.isFinite) &&
  line.x >= 0 &&
  line.y >= 0 &&
  line.w > 0 &&
  line.h > 0 &&
  line.x + line.w <= 1.001 &&
  line.y + line.h <= 1.001 &&
  line.confidence >= 0 &&
  line.confidence <= 1;
const center = (r) => r.y + r.h / 2;
function overlaps(a, b) {
  return (
    Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x) &&
    Math.abs(center(a) - center(b)) < Math.min(a.h, b.h) * 0.6
  );
}

const named = (line, label) =>
  line.text.trim().toLowerCase().replace(/:$/, "") === label;
function locate(lines, { label, kind }, threshold) {
  // Count even uncertain duplicates. A label embedded in a sentence is
  // not evidence of a second separate field value.
  const matches = lines.filter((r) => named(r, label));
  if (matches.length !== 1 || matches[0].confidence < threshold) return;
  const anchor = matches[0];
  if (kind === "color") return { anchor };
  const row = lines
    .filter(
      (r) =>
        r !== anchor &&
        r.x >= anchor.x + anchor.w - 0.002 &&
        Math.abs(center(r) - center(anchor)) <= Math.min(r.h, anchor.h) * 0.45,
    )
    .sort((a, b) => a.x - b.x);
  const [value, next] = row;
  if (!value || value.x - anchor.x - anchor.w > 0.14) return;
  // Avoid truncated decimals, grouped digits and overlapping columns.
  if (next && next.x - value.x - value.w < 0.018) return;
  const number =
    value.confidence >= threshold && /^[0-9]{1,12}$/.test(value.text)
      ? value.text
      : undefined;
  return { anchor, value, number };
}

function detail(query, passes) {
  if (
    !Array.isArray(passes) ||
    passes.length !== 2 ||
    !passes.every(
      (rows) => Array.isArray(rows) && rows.length <= 400 && rows.every(valid),
    )
  )
    return;
  const a = locate(passes[0], query, 0.9);
  if (!a) return;
  const b = locate(passes[1], query, 0.5);
  if (b && !overlaps(a.anchor, b.anchor)) return;
  if (
    b &&
    a.number &&
    a.number === b.number &&
    overlaps(a.value, b.value) &&
    ["number", "value"].includes(query.kind)
  )
    return { answer: a.number };
  // A close-up is only a hint for local Qwen, never a frame for acting.
  if (passes[1].filter((r) => named(r, query.label)).length > 1) return;
  if (b?.value && !overlaps(a.value, b.value)) return;
  if (
    ["number", "value"].includes(query.kind) &&
    !/^[0-9]{1,12}$/.test(a.value.text)
  )
    return;
  return { anchor: a.anchor, value: a.value };
}

function region({ anchor: a, value: v }, { width, height }) {
  const pad = Math.max(42, Math.ceil(a.h * height * 2));
  const x = Math.max(0, Math.floor(a.x * width) - (v ? pad : 2 * pad));
  const y = Math.max(0, Math.floor(Math.min(a.y, v?.y ?? 1) * height) - pad);
  const right = Math.min(
    width,
    Math.ceil((v ? v.x + v.w : a.x + a.w) * width) + (v ? pad : 2 * pad),
  );
  const bottom = Math.min(
    height,
    Math.ceil(Math.max(a.y + a.h, v ? v.y + v.h : 0) * height) + pad,
  );
  if (
    right <= x ||
    bottom <= y ||
    (right - x) * (bottom - y) > width * height * 0.5
  )
    return;
  return { x, y, width: right - x, height: bottom - y };
}

function recognize(program, frame, signal) {
  if (
    frame.length > 8000030 ||
    !/^data:image\/(?:jpeg|png);base64,/.test(frame)
  )
    return;
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const child = execFile(
      program,
      [],
      {
        signal,
        timeout: 1350,
        killSignal: "SIGKILL",
        maxBuffer: 512 * 1024,
        env: {},
      },
      (error, stdout) => {
        if (error) return resolve();
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve();
        }
      },
    );
    // A missing binary, cancellation or early decoder exit can close stdin.
    child.stdin?.on("error", () => resolve());
    child.stdin?.end(
      Buffer.from(frame.slice(frame.indexOf(",") + 1), "base64"),
    );
  });
}

function createVision(folder, nativeImage) {
  const program = join(folder, "opensky-vision");
  return async (query, frame, signal) => {
    const found = detail(query, await recognize(program, frame, signal));
    signal.throwIfAborted();
    if (!found || found.answer) return found;
    const image = nativeImage.createFromDataURL(frame);
    if (image.isEmpty()) return;
    const box = region(found, image.getSize());
    if (!box) return;
    const bytes = image.crop(box).toJPEG(90);
    if (bytes.length)
      return {
        crop: "data:image/jpeg;base64," + bytes.toString("base64"),
        candidate: found.value?.text,
      };
  };
}
function cropAnswer(query, answer, candidate) {
  const value = answer.trim();
  if (candidate && candidate.toLowerCase() !== value.toLowerCase()) return;
  if (
    query.kind === "color" &&
    /^(black|white|gr[ae]y|blue|purple|pink|red|green|orange|yellow|brown|teal)$/i.test(
      value,
    )
  )
    return value;
  if (["number", "value"].includes(query.kind) && /^[0-9]{1,12}$/.test(value))
    return value;
  if (
    ["word", "text"].includes(query.kind) &&
    /^[a-z]{1,32}$/i.test(value) &&
    !/^(unsure|unknown|none)$/i.test(value)
  )
    return value;
}
module.exports = { screenQuery, detail, region, createVision, cropAnswer };
