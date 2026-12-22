const LocalVision = require("./local-vision");
const { screenQuery } = require("./vision");
const { Subscription } = require("./codex");
const { defaults } = require("./providers");
const { validTerraLimit } = require("./options");

const terra = "gpt-6.1-terra";
const active = (config) =>
  config.provider === "chatgpt" &&
  config.models?.chatgpt === terra &&
  config.localFirst === true;

// Store only a local calendar day and a count in the existing atomic settings file.
function meter(config, now = new Date()) {
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].join("-");
  const { terraToday, terraLimit } = config;
  const limit = validTerraLimit(terraLimit) ? terraLimit : 0;
  const valid =
    terraToday == null ||
    (typeof terraToday.day === "string" &&
      Number.isSafeInteger(terraToday.used) &&
      terraToday.used >= 0);
  if (!valid) return { day, used: 0, limit: 0 };
  const used = terraToday?.day === day ? terraToday.used : 0;
  return { day, used, limit };
}
function available({ used, limit }) {
  return limit === "unlimited" ? used < Number.MAX_SAFE_INTEGER : used < limit;
}
function reserve(config, save, now) {
  const { day, used, limit } = meter(config, now);
  if (!active(config) || !available({ used, limit }))
    throw Error("No Terra requests left today.");
  save({ ...config, terraToday: { day, used: used + 1 } });
  return { used: used + 1, limit };
}

function directQuestion(text) {
  return (
    !!screenQuery(text) ||
    (/^what (?:number|word|text|label|colou?r|value|title|time|date) (?:is|appears|does) [^?!.\n]{1,100}\??$/i.test(
      text.trim(),
    ) &&
      !/\b(?:then|and|compare|explain|click|type|open|select|press)\b/i.test(
        text,
      ))
  );
}

// Only direct English imperatives, never a model decision or screen text.
// In particular, reading mail, drafting, and "how do I send" don't qualify.
function sendEmail(text) {
  const command = text
    .trim()
    .replace(/^(?:(?:can|could|will|would) you )?(?:please[ ,]+)?/i, "");
  return /^(?:send (?:me |myself |us )?(?:(?:an?|the|this|that|my) )?e-?mail\b(?! (?:address|settings|password|account)\b)|e-?mail (?:me|myself|us|this to|that to)\b|e-?mail [^\s@]+@[^\s@]+\.[^\s@]+|send [^\s@]+@[^\s@]+\.[^\s@]+ an e-?mail\b)/i.test(
    command,
  );
}

function stoppedNotice(message, email) {
  if (email) return "Email stopped. Check Sent and Drafts before trying again.";
  if (/^Paused · (Qwen|Terra) repeated an action\./.test(message))
    return "Blocked a repeat. Check the result, then ask for just the next step.";
}

class LocalFirst extends LocalVision {
  constructor(key, options, Transport) {
    super(
      key,
      { ...options, provider: "here", model: defaults.here, localVoice: true },
      options.request,
    );
    this.options = options;
    this.Transport = Transport;
  }
  // The initial complexity check receives only the user’s words.
  async classify(text, signal) {
    if (sendEmail(text)) return "complex";
    // An explicit request to read one visible fact cannot send input. Let
    // Qwen see the image directly instead of first evicting its image cache
    // with a separate text-only classification.
    if (directQuestion(text)) return "question";
    const value = await this.complete(
      [
        {
          role: "system",
          content:
            'Classify the user request. "question" means a simple question about a visible fact, label or location. "task" means one simple desktop operation. "complex" means a task with multiple dependent actions, comparison, detailed analysis or planning.',
        },
        { role: "user", content: text },
      ],
      false,
      signal,
      {
        schema: {
          type: "object",
          properties: { kind: { enum: ["question", "task", "complex"] } },
          required: ["kind"],
          additionalProperties: false,
        },
      },
    );
    const kind = JSON.parse(value).kind;
    if (!["question", "task", "complex"].includes(kind))
      throw Error("Unknown request type.");
    // A small model sometimes calls a whole sequence a single operation.
    if (
      kind === "task" &&
      /\b(?:and then|after that|followed by)\b/i.test(text)
    )
      return "complex";
    return kind;
  }
  async complete(messages, point, signal, options) {
    const timeout = AbortSignal.timeout(this.options.localTimeout ?? 12000);
    return super.complete(
      messages,
      point,
      AbortSignal.any([signal, timeout]),
      options,
    );
  }
  async escalate(text, signal, onlyAnswer = false) {
    signal.throwIfAborted();
    const { budget, beginEmail, ...callbacks } = this.options;
    const email = !onlyAnswer && sendEmail(text);
    const { limit, used } = budget.read();
    if (!available({ used, limit })) {
      if (email)
        return this.done(
          limit
            ? "Email needs Terra. Today’s requests are used up. No email action taken."
            : "Email needs Terra. It’s off in Your AI. No email action taken.",
        );
      this.done(
        limit
          ? "Qwen needs help. Today’s Terra requests are used up."
          : "Qwen needs help. Terra is off in Your AI.",
      );
      return;
    }
    if (email && !beginEmail?.(text))
      return this.done("Can't start email review. No email action taken.");
    this.status(email ? "Email · Terra with review…" : "Asking ChatGPT Terra…");
    // Open Codex only after the local routing decision. Use a new ephemeral thread
    // for each handoff. Never forward audio, local history or model output.
    const current = () =>
      !signal.aborted && !this.closed && this.remote === remote;
    const remote = new Subscription(
      null,
      {
        ...callbacks,
        ...(email && {
          preferences: [
            callbacks.preferences,
            "Email request. Never guess an address or account, including for 'myself'. If the exact recipient is unclear, ask for the address and stop. Keep the requested message literal. Check recipient and body before sending. Use a separate final click on the visible Send button. Never resend or claim delivery without evidence.",
          ]
            .filter(Boolean)
            .join("\n"),
        }),
        provider: "chatgpt",
        model: terra,
        speed: "",
        localVoice: true,
        selected: undefined,
        server: undefined,
        beforeTurn: () => {
          if (!current()) throw Error("Cancelled");
          const next = budget.reserve();
          this.status(
            "ChatGPT Terra · " +
              next.used +
              (next.limit === "unlimited" ? "" : " of " + next.limit) +
              " today",
          );
        },
        maxRounds: 3,
        onlyAnswer,
        status: (s) => {
          if (current()) this.status(s);
        },
        done: (s) => {
          if (current()) {
            this.release();
            this.done(s.startsWith("Paused · ") ? s : "Terra · " + s);
          }
        },
        error: (e) => {
          if (current()) this.fail(e);
        },
      },
      this.Transport,
    );
    this.remote = remote;
    await remote.ask(text);
  }
  release() {
    this.remote?.close();
    this.remote = null;
  }
  interrupt() {
    this.release();
    super.interrupt();
  }
  close() {
    this.release();
    super.close();
  }
}
module.exports = {
  LocalFirst,
  active,
  meter,
  reserve,
  terra,
  directQuestion,
  sendEmail,
  stoppedNotice,
};
