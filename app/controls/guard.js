const { setTimeout: wait } = require("node:timers/promises");
const {
  controlMap,
  hints,
  hit,
  center,
  pointTarget,
  findLabel,
} = require("./map");
const { referenceStep, usesReference } = require("../commands");
const { unsupported } = require("../window-only");
const { cost, needsHand } = require("./cost");

const uncertain =
  "No visible change. Inspect the next image. Do not repeat this input or assume it worked.";
const uncertainClick =
  "No visible change near the click. Inspect the new image for effects elsewhere. Do not repeat the click or assume it worked.";
const elsewhere =
  "Something else may have the keyboard now. Inspect the new image before continuing.";
const changed =
  "The screen changed. Check the result in the new image before continuing.";
const safeKey =
  /^(?:tab|shift\+tab|escape|left|right|up|down|home|end|pageup|pagedown|primary\+[lfta=\-1-9]|ctrl\+(?:shift\+)?tab)$/i;

// A model cannot grant itself permission with a "confirmed" flag or a reply.
// Unknown targets get the same review as explicitly sensitive ones.
function centerButton(step, item) {
  return (
    step.action === "click" &&
    item?.role === "button" &&
    Math.abs(step.x - item.x) <= 1 &&
    Math.abs(step.y - item.y) <= 1
  );
}
// Only a plain click has a predictable effect on these controls. A selected
// radio button or tab stays selected. A toggle or submenu changes direction.
function expectedState(step, control) {
  if (step.action !== "click" || typeof control?.state !== "boolean")
    return null;
  if (["radio", "tab"].includes(control.role)) return true;
  if (["checkbox", "switch", "menuitem"].includes(control.role))
    return !control.state;
  return null;
}
function needsReview(step) {
  // A control's name comes from the active app and cannot establish intent.
  if (step.action.includes("click")) return true;
  if (step.action === "press") return !safeKey.test(step.text);
  return ["record", "copy_region", "type"].includes(step.action);
}
const mutates = (s) =>
  s.action.includes("click") ||
  ["type", "press", "scroll", "open"].includes(s.action);
function signature({ action, x, y, dy, text }, item) {
  if (action.includes("click")) {
    if (!item) {
      return Number.isFinite(x) && Number.isFinite(y)
        ? { action, x, y }
        : JSON.stringify([action]);
    }
    return JSON.stringify([action, item.target.window, item.target.control.id]);
  }
  if (action === "scroll") return JSON.stringify([action, dy]);
  return JSON.stringify([action, text]);
}
function repeats(attempt, retry) {
  if (!retry || typeof retry !== "object" || typeof attempt !== "object")
    return attempt === retry;
  return (
    attempt.action === retry.action &&
    Math.abs(attempt.x - retry.x) < 5 &&
    Math.abs(attempt.y - retry.y) < 5
  );
}
const asClick = ({ x, y }) => ({ action: "click", x, y });
const stale = () => {
  throw Error("Paused · The target changed. Ask again.");
};
const needsFocus =
  "Paused · Click the window on the shared screen, then carry on.";

// An answer this late may be about a control that wasn't chosen yet when the
// picture was taken.
const late = 400;
const everything = { x: 0, y: 0, w: 1000, h: 1000 };
// Where a control or window is, in thousandths of the screen like a step.
const place = (box, bounds) =>
  box && {
    x: ((box.x - bounds.x) * 1000) / bounds.width,
    y: ((box.y - bounds.y) * 1000) / bounds.height,
    w: (box.width * 1000) / bounds.width,
    h: (box.height * 1000) / bounds.height,
  };
// Less than a thousandth is rounding.
const still = (a, b) =>
  !!a && !!b && ["x", "y", "w", "h"].every((k) => Math.abs(a[k] - b[k]) < 1);
// The part of `a` that can be seen inside `b`.
function overlap(a, b) {
  if (!a || !b) return null;
  const x = Math.max(a.x, b.x, 0),
    y = Math.max(a.y, b.y, 0);
  const w = Math.min(a.x + a.w, b.x + b.w, 1000) - x,
    h = Math.min(a.y + a.h, b.y + b.h, 1000) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}
// What has to look the same before keys are sent: the control that gets them.
// Without one, its whole window. Null means the whole screen, which is also
// the answer when the system couldn't say. False means keys would now go
// somewhere else, so nothing may be sent.
function keyArea(seen, now, touched = false) {
  if (!seen || !now) return null;
  if (seen.window !== now.window) return false;
  if (seen.field && now.field) {
    if (seen.field.id !== now.field.id || !still(seen.field, now.field))
      return false;
    const frame = seen.frame ?? everything;
    const area = overlap(seen.field, frame);
    // A browser can name the whole page for a moment, whichever box has the
    // keys. That says too little, so its window counts. So it does after the
    // person did something: the same box can now belong to another chat.
    // An editor can name only the spot at its cursor, which says too little too.
    const tiny = !!area && (area.w < 10 || area.h < 6);
    if (
      !touched &&
      !tiny &&
      (!area || area.w * area.h <= (frame.w * frame.h) / 2)
    )
      return area;
  }
  if (!seen.frame || !now.frame) return null;
  return still(seen.frame, now.frame) && overlap(seen.frame, everything);
}
// Whether keys clearly go to another window or control than before.
const left = (from, to) =>
  !!from &&
  !!to &&
  (from.window !== to.window ||
    (!!from.field && !!to.field && from.field.id !== to.field.id));
// A spreadsheet edits a cell in a box of its own, right on top of the cell.
const elsewhereNow = (from, to) =>
  left(from, to) &&
  (from.window !== to.window || !overlap(from.field, to.field));
const keys = (step) => step.action === "type" || step.action === "press";

class Guard {
  constructor({
    access,
    scope,
    bounds,
    read,
    approve,
    patchMatches,
    scrollChanged,
    showLabel,
    delay = wait,
    reviewMode = () => "all",
    front = () => null,
    clicks = () => null,
    strokes = () => null,
    inFront = () => null,
    multiple = () => false,
  }) {
    Object.assign(this, {
      access,
      scope,
      bounds,
      read,
      approve,
      patchMatches,
      scrollChanged,
      showLabel,
      delay,
      reviewMode,
      front,
      clicks,
      strokes,
      inFront,
      multiple,
    });
    this.reset();
  }
  asks(step, item, kind) {
    // A numbered selection is chosen locally from a badge, so it always gets
    // the preview and one-time approval promised in SECURITY.md.
    if (item?.number != null) return true;
    const mode = this.reviewMode();
    if (mode === "never") return false;
    // Ask when a mistake would pay, send, delete, move or record something.
    if (mode === "matters") return !!kind;
    return true;
  }
  reset(keepAccess = false, options) {
    this.controller?.abort();
    this.controller = new AbortController();
    this.capture = null;
    // A numbered selection spans two commands and needs the original AX references.
    if (!keepAccess) this.access.close(options);
    this.observation = this.retry = this.cached = this.attempt = null;
    this.retryPoint = null;
    this.stalled = [];
    this.blocked = false;
    this.reason = null;
    this.hovered = this.aimed = this.newest = null;
    this.sights = new Map();
    this.unverified = false;
    this.unverifiedClick = false;
    this.unverifiedLaunch = false;
    this.lost = this.unseen = this.strayed = false;
    // Words typed for one request must never appear in a question about another.
    this.typed = null;
    this.typedBefore = false;
    this.backgroundWindow = this.backgroundAnchor = null;
    this.concurrent = false;
  }
  get signal() {
    return this.controller.signal;
  }
  // Remember what Opensky typed and in which window, so “Send” can show the
  // exact words. A window that can't be identified leaves them out. So does
  // typing twice, because the last words may be only part of the message.
  wrote(text) {
    const app = this.front();
    const again = this.typedBefore;
    this.typedBefore = true;
    this.typed = null;
    if (!app || again) return;
    if (!this.observation?.map) this.map().catch(() => {});
    this.typed = {
      app: app.id,
      window: this.looked,
      text,
      at: performance.now(),
    };
  }
  // Look again right before the question. The person may have moved to another
  // window of the same app since the last screen was read.
  async written(app, item) {
    const last = this.typed;
    if (!last || !app || last.app !== app.id) return "";
    if (performance.now() - last.at >= 3e5) return "";
    return (await this.inWindow(await last.window, item)) ? last.text : "";
  }
  async inWindow(window, item) {
    if (!window) return false;
    if (item) {
      if (item.target.window !== window) return false;
      const same = await this.access.run("matches", item.target);
      // The helper on Windows was too slow to say. It names windows the same
      // way when it tells where the keys go.
      if (same === "late") return (await this.focused())?.window === window;
      return same === true;
    }
    await this.map();
    return (await this.looked) === window;
  }
  // How often the person has clicked and pressed a key. Null if nobody counts.
  hands() {
    return { clicks: this.clicks() ?? null, strokes: this.strokes() ?? null };
  }
  // A local name search must be able to rule out a second match. Only the
  // kind of search, never the requested words, goes to the desktop helper.
  map({ at = this.backgroundAnchor, named = false } = {}) {
    const bounds = this.bounds();
    const { signal } = this;
    const snapshot = (async () => {
      if (!bounds) return null;
      if (!at && this.multiple()) {
        const away = await this.otherScreen();
        if (signal.aborted || away == null) return null;
        if (away)
          at = {
            x: Math.floor(bounds.x + bounds.width / 2),
            y: Math.floor(bounds.y + bounds.height / 2),
          };
      }
      if (this.scope?.active) {
        if (at) return null;
        await this.scope.verify();
        signal.throwIfAborted();
      }
      const found = await this.access.run("snapshot", { at, named });
      if (
        signal.aborted ||
        (this.scope?.active && !(await this.scope.snapshot(found)))
      )
        return null;
      if (signal.aborted) return null;
      if (at && found?.window) {
        this.backgroundWindow ??= found.window;
        if (this.backgroundWindow !== found.window) return null;
        this.backgroundAnchor = at;
      }
      return found;
    })();
    this.looked = snapshot.then(
      (s) => s?.window || "",
      () => "",
    );
    return snapshot.then((s) => {
      const items = bounds ? controlMap(s, bounds, named) : [];
      if (at) for (const item of items) item.target.at = at;
      return items;
    });
  }
  // Only a window entirely outside the shared display counts as separate.
  // A window straddling displays, or an unknown keyboard target, is ambiguous.
  async otherScreen() {
    const { frame, field } = (await this.focused()) ?? {};
    if (!frame) return null;
    const inside = (box) =>
      box.x >= 0 &&
      box.y >= 0 &&
      box.x + box.w <= 1000 &&
      box.y + box.h <= 1000;
    if (!overlap(frame, everything) && !overlap(field, everything)) return true;
    if (inside(frame) && (!field || inside(field))) return false;
    return null;
  }
  // When the person types in another window, the only safe click is a native
  // press on a visible button outside that window. Never retarget a known
  // control. A second window can be visible beside the one with the keyboard.
  async backgroundButton(step, item, observation) {
    const { signal } = this;
    if (!observation || step.action !== "click" || step.x == null) stale();
    const { frame } = (await this.focused()) ?? {};
    signal.throwIfAborted();
    if (
      !frame ||
      (step.x >= frame.x &&
        step.x < frame.x + frame.w &&
        step.y >= frame.y &&
        step.y < frame.y + frame.h)
    )
      stale();
    if (!item && !this.backgroundWindow) {
      const bounds = this.bounds();
      if (!bounds) stale();
      const at = {
        x: Math.floor(bounds.x + (step.x * bounds.width) / 1000),
        y: Math.floor(bounds.y + (step.y * bounds.height) / 1000),
      };
      const controls = await this.map({ at });
      signal.throwIfAborted();
      item = hit(controls, step.x, step.y);
    }
    if (!centerButton(step, item)) throw Error(needsFocus);
    const { control, window } = item.target;
    this.backgroundWindow ??= window;
    if (this.backgroundWindow !== window) stale();
    item.target.at ??= {
      x: Math.floor(control.x + control.width / 2),
      y: Math.floor(control.y + control.height / 2),
    };
    this.backgroundAnchor = item.target.at;
    return item;
  }
  // Who would get a key now. Only an opaque ID and a place, never a name or text.
  async focused() {
    const bounds = this.access.focus && this.bounds();
    const hands = this.hands();
    const at = bounds && (await this.access.focus());
    if (!at) return null;
    const { window, field } = at;
    return {
      window,
      ...hands,
      frame: place(at.frame, bounds),
      field: field && { id: field.id, ...place(field, bounds) },
    };
  }
  // The same, for a picture that was just taken.
  async focusedIn(hands = this.hands()) {
    const { signal } = this;
    const asked = performance.now();
    const ask = () => this.focused().catch(() => null);
    let at = await ask();
    // A browser can name only its window the first time somebody asks. Another
    // window by then says nothing about this picture.
    for (let i = 0; i < 2 && at && !at.field; i++) {
      await this.delay(80);
      if (signal.aborted) return null;
      const again = await ask();
      // What the person did since the first answer still counts.
      if (again?.window === at.window)
        at = { ...again, clicks: at.clicks, strokes: at.strokes };
    }
    if (signal.aborted) return null;
    if (!at || performance.now() - asked <= late) return at;
    // It still counts if the person did nothing meanwhile.
    const now = this.hands();
    if (
      ["clicks", "strokes"].some((k) => now[k] == null || now[k] !== hands[k])
    )
      at.field = null;
    return at;
  }
  // Call this with each picture as soon as it's taken for a request. A model can
  // act on it seconds later, and by then somebody may have chosen another box.
  // Without an answer from that moment, the whole screen has to look the same.
  // `hands` is how often the person had clicked and pressed a key just before.
  saw(frame, hands) {
    const { sights } = this;
    if (frame) this.newest = frame;
    if (!frame || !this.access.focus || sights.has(frame)) return;
    const focus = this.focusedIn(hands).then((at) => {
      if (!at && sights.get(frame) === focus) sights.delete(frame);
      if (at) Object.assign(at, hands);
      return at;
    });
    sights.set(frame, focus);
    if (sights.size > 3) sights.delete(sights.keys().next().value);
  }
  // Bind the review to the exact control shown, even when several have
  // the same name. Never replace it with a new snapshot at this position.
  async select(item) {
    this.capture = null;
    const { signal } = this;
    if ((await this.access.run("matches", item.target)) !== true) stale();
    signal.throwIfAborted();
    const frame = await this.read();
    signal.throwIfAborted();
    if (!frame || hit([item], item.x, item.y) !== item) stale();
    this.observation = { frame, map: [item], selected: item };
  }
  async point(text, language) {
    const target = pointTarget(text, language);
    if (!target) return false;
    const { signal } = this;
    const item = findLabel(await this.map({ named: true }), target);
    if (
      !item ||
      signal.aborted ||
      (await this.access.run("matches", item.target)) !== true ||
      signal.aborted
    )
      return false;
    // The Windows hit test uses the center pixel, before rounding to the
    // public grid. A label needs only this location, never the control.
    const { x, y, width, height } = item.target.control;
    this.showLabel(
      {
        action: "label",
        text: target.label,
        x: item.x,
        y: item.y,
      },
      { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) },
    );
    return true;
  }
  // Start a read only for a command, never for idle live video. Without
  // permission to share labels, model inference starts without waiting for it.
  async observe(frame, share = false, { named = false } = {}) {
    this.capture = null;
    if (!frame) {
      this.observation = null;
      this.access.close();
      return "";
    }
    this.hovered = null;
    // The AI sees what became of its last steps, so it can tell how it went.
    if (frame === this.newest) {
      this.strayed = false;
      // It still has to hear about a step that changed nothing.
      if (this.lost) {
        this.lost = false;
        this.unverified = this.unseen;
        this.unverifiedClick &&= this.unseen;
      } else if (
        this.unverifiedClick &&
        !this.unverified &&
        this.observation &&
        frame !== this.observation.frame &&
        !this.patchMatches(this.observation.frame, frame, { action: "wait" })
      ) {
        // A result can appear after the click settled, on the next look.
        this.unverifiedClick = false;
      }
    }
    const current = (this.observation = {
      frame,
      map: this.map({ named }),
      focus: this.sights.get(frame) ?? null,
    });
    const capture = (this.capture = { observation: current, used: false });
    if (share !== true) {
      // An unshared map is speculative. Keep a rejection for its consumer
      // without letting a cancelled, unused lookup escape the session.
      current.map.catch(() => {});
      return "";
    }
    const controls = await current.map;
    if (
      this.observation !== current ||
      capture !== this.capture ||
      capture.used
    )
      return "";
    capture.refs = new Map();
    return hints(controls, capture.refs, { buttonsOnly: this.scope?.active });
  }
  // The connector keeps this closure locally alongside the pending model
  // response. Two identical images are still two separate observations.
  bind(frame, dispatch) {
    const { capture, signal } = this;
    if (!frame || capture?.observation.frame !== frame) stale();
    const check = () => {
      signal.throwIfAborted();
      if (this.capture !== capture) stale();
    };
    const target = (request, refs) => {
      const item = refs?.get(request.ref);
      if (!item) stale();
      const step = { action: "click", effect: request.effect, ...center(item) };
      return { item, step };
    };
    const run = async (steps, region) => {
      check();
      if (capture.used || capture.observation !== this.observation) stale();
      capture.used = true;
      const { refs } = capture;
      capture.refs = null;
      const request = referenceStep(steps);
      if (request) {
        if (region) stale();
        const { item, step } = target(request, refs);
        if ((await this.access.run("matches", item.target)) !== true) stale();
        check();
        if (capture.observation !== this.observation) stale();
        // Use the regular click path for review, takeover and postconditions.
        // Carry the exact chosen control privately, outside the action data.
        capture.goal = { step, item };
        try {
          return await dispatch([step], check);
        } finally {
          capture.goal = null;
        }
      }
      // The result of a click, scroll or app change cannot be the picture
      // used to choose a subsequent point. Reject the entire plan up front.
      let changed = false;
      for (const step of steps) {
        if (changed && step.action.includes("click"))
          throw Error("Paused · Waiting for a new screen.");
        changed ||= mutates(step);
      }
      return dispatch(steps, check, region);
    };
    // The same click has a different ref on every image. Compare its point
    // locally for providers that suppress repeats, but dispatch the ref.
    run.forComparison = (steps) => {
      const request = referenceStep(steps);
      if (!request) return steps;
      check();
      if (capture.used || capture.observation !== this.observation) stale();
      return [target(request, capture.refs).step];
    };
    return run;
  }
  takeFrame() {
    const cached = this.cached;
    this.cached = null;
    if (!cached || performance.now() - cached.at >= 180) return null;
    return cached;
  }
  async before(
    step,
    check,
    { requireReview = false, reviewKeys = false, background = false } = {},
  ) {
    const { signal, observation, capture } = this;
    this.cached = null;
    // What an earlier step knew about the person's clicks is out of date.
    this.aimed = null;
    signal.throwIfAborted();
    if (usesReference(step)) stale();
    if (this.unverified && !observation?.map && mutates(step))
      throw Error("Paused · Waiting for a new screen.");
    // The person clicked after Opensky's last input, and nobody has looked at
    // where the keys would go now.
    if (this.strayed && keys(step))
      throw Error("Paused · Waiting for a new screen.");
    const click = step.action.includes("click");
    let item =
      click && step.x != null && observation
        ? hit(await (observation.map ??= this.map()), step.x, step.y)
        : null;
    signal.throwIfAborted();
    const goal = capture?.goal;
    if (
      goal &&
      (capture !== this.capture || goal.step !== step || goal.item !== item)
    )
      stale();
    if (
      click &&
      this.scope?.active &&
      (!centerButton(step, item) || background)
    )
      throw Error(unsupported);
    if (background) {
      // No global pointer fallback, even if the helper times out. A person
      // may have switched apps since the picture, so bind that same button
      // to its original window and hit-test it again without raising it.
      item = await this.backgroundButton(step, item, observation);
      signal.throwIfAborted();
    } else if (item?.target.at) stale();
    if (mutates(step)) {
      this.attempt = signature(step, item);
      // A redraw can also replace the control at the same point.
      if (
        this.retryPoint &&
        (repeats(this.attempt, this.retry) ||
          repeats(signature(step), this.retryPoint))
      )
        stale();
      // Changing a scroll amount, alternating two buttons or asking for
      // a different reference must not replay an unconfirmed input.
      const stalled = this.stalled.some(
        ({ attempt, point, action, direction }) =>
          (action === "type" && step.action === "type") ||
          (action === "scroll" &&
            step.action === "scroll" &&
            direction === Math.sign(step.dy)) ||
          repeats(this.attempt, attempt) ||
          (point && repeats(signature(step), point)),
      );
      if (
        repeats(this.attempt, this.retry) ||
        stalled ||
        this.stalled.length >= 3
      ) {
        this.blocked = true;
        throw Error("Paused · That action had no visible effect.");
      }
    }
    const review =
      needsReview(step, item) || (reviewKeys && step.action === "press");
    if (step.action === "move" && step.x != null && observation) {
      const now = await this.read();
      signal.throwIfAborted();
      return {
        hover: this.patchMatches(observation.frame, now, asClick(step)),
      };
    }
    const recheck = requireReview && observation?.recheckConditions;
    if (!click && !review) {
      // Even a scroll can follow a condition that changed during resolution.
      if (recheck) await recheck();
      signal.throwIfAborted();
      return {};
    }
    await check();
    const frame =
      (click && this.hoverFrame(step)) ||
      (observation?.frame ?? (await this.read()));
    signal.throwIfAborted();
    if (!frame) stale();
    this.aimed = null;
    const seen = keys(step)
      ? await (observation ? observation.focus : this.focusedIn())
      : null;
    signal.throwIfAborted();
    if (!observation && !this.observation)
      this.observation = { frame, map: null, focus: seen };
    // A saved sequence can outlive the connection for which someone
    // reduced model prompts. Always review its sensitive steps.
    const app = review && !background ? this.front() : null;
    const kind = review ? cost(step, { item, app }) : null;
    // Clicking Allow, or pressing its shortcut, is the person's doing too, but
    // it changes nothing else.
    let allowed;
    if (review && (requireReview || this.asks(step, item, kind))) {
      const typed = this.typed;
      const words = await this.written(app, item);
      signal.throwIfAborted();
      const proposal = {
        step,
        item,
        frame,
        signal,
        kind,
        app,
        words,
        hand: needsHand(step, kind, item),
      };
      const answer = await this.approve(proposal);
      if (!answer) throw Error("Action cancelled");
      allowed = answer;
      signal.throwIfAborted();
      await this.delay(85);
      signal.throwIfAborted();
      await check(true);
      // The question was about this app. Never answer it in another one.
      if (app && this.front()?.id !== app.id) stale();
      // It also quoted words from one window, so the key must go to that one.
      if (words && !(await this.inWindow(await typed.window, item))) stale();
      signal.throwIfAborted();
    }
    const before = { frame, target: item?.target };
    if (!allowed && !background && item && step.action === "click")
      before.watch = this.watchClick(check);
    // A target must still look as it did in the proposal after confirmation.
    // This also protects unlabelled controls and apps with no accessibility API.
    // The bar and the question can still be in the first picture after it closed,
    // so look again for a moment. A change that stays still stops the step.
    for (let looks = allowed ? 4 : 1; ;) {
      const now = await this.read();
      signal.throwIfAborted();
      let area = null;
      if (seen) {
        let at = await this.focused();
        // An app that is busy can fail to answer for a moment. Only reading.
        for (let i = 0; i < 2 && !at; i++) {
          await this.delay(50);
          signal.throwIfAborted();
          at = await this.focused();
        }
        signal.throwIfAborted();
        // Where nobody counts, such as on Linux, it may have happened.
        const did = (what, own) =>
          at?.[what] == null ||
          seen[what] == null ||
          at[what] - seen[what] > +(allowed === own);
        const touched = did("clicks", "click") || did("strokes", "keys");
        area = keyArea(seen, at, touched);
        if (area === false) stale();
        this.aimed = at;
      }
      if (this.patchMatches(frame, now, step, area)) break;
      if (!--looks) {
        await this.waitForPaint(before, step);
        break;
      }
      await this.delay(100);
      signal.throwIfAborted();
      await check();
    }
    if (recheck) {
      await recheck();
      signal.throwIfAborted();
    }
    // An activation can itself change focus. Watch the original window up to
    // the helper's last check before sending, not while waiting for the reply.
    const verify = () => (before.verify ?? check)();
    await verify();
    // A referenced control must still answer after review. Only controls
    // without a native press use a pointer, with one last identity check
    // after any cursor movement. Pixels alone are never enough here.
    if (goal) {
      const confirm = async () => {
        if ((await this.access.run("matches", item.target)) !== true) stale();
        await verify();
        signal.throwIfAborted();
      };
      if (centerButton(step, item)) await confirm();
      else
        before.confirm = async (place) => {
          const { x, y, width, height } = item.target.control;
          if (!(
            place?.x >= x &&
            place.x < x + width &&
            place.y >= y &&
            place.y < y + height
          ))
            stale();
          await verify();
          await confirm();
        };
    }
    if (!item) {
      // A matching patch is insufficient when a different window has
      // identical pixels. Keep the original window for the final hit check.
      const focus = click && (await observation?.focus);
      signal.throwIfAborted();
      return focus ? { frame, focus } : { frame };
    }
    if (centerButton(step, item)) {
      // Native activation can await a slow app. Preserve takeover while it runs.
      let paused,
        polling = false,
        finished = false;
      const poll = setInterval(async () => {
        if (polling || finished) return;
        polling = true;
        try {
          await check();
        } catch (error) {
          if (!finished && !signal.aborted && !paused) {
            paused = error;
            this.access.close();
          }
        } finally {
          polling = false;
        }
      }, 35);
      let ok;
      const hands = this.hands();
      try {
        ok = await this.access.run("press", { ...item.target, check: verify });
      } finally {
        finished = true;
        clearInterval(poll);
      }
      if (paused) throw paused;
      signal.throwIfAborted();
      // Only a foreground button can fall back to the real pointer, and
      // only if the helper confirms it didn't send anything.
      if (goal && (ok === "unsent" || ok === "pointer")) stale();
      if (background && (ok === "unsent" || ok === "pointer"))
        throw Error(needsFocus);
      // A Windows button without InvokePattern was positively identified.
      // Require the same control again at the final pointer check. A slow
      // helper and a matching picture alone cannot substitute for that answer.
      if (ok === "pointer") {
        const watch = before.watch ?? this.watchClick(check);
        if (!watch) stale();
        return { ...before, verify: watch };
      }
      if (ok === "unsent" && before.verify) stale();
      if (ok === "unsent")
        return { frame, target: item.target, unanswered: true };
      // A timed-out activation may have succeeded. Never send a second click.
      if (ok !== true) {
        this.blocked = true;
        this.reason = "click";
        throw Error(
          "Paused · Couldn’t confirm this button. No second click was sent.",
        );
      }
      const feedback =
        observation?.selected === item &&
        !item.number &&
        !background &&
        this.access.adapter?.feedback
          ? item.target
          : undefined;
      return { pressed: true, hands, ...(feedback && { feedback }) };
    }
    return before;
  }
  // Only Windows can identify the foreground window synchronously and count
  // both kinds of input. Movement of the person's own pointer is harmless.
  watchClick(check) {
    const window = this.inFront();
    if (!window) return;
    const { signal, observation } = this;
    const { clicks, strokes } = this.hands();
    if (clicks == null || strokes == null) return;
    return async () => {
      signal.throwIfAborted();
      await check();
      signal.throwIfAborted();
      if (
        this.observation !== observation ||
        this.inFront() !== window ||
        this.clicks() !== clicks ||
        this.strokes() !== strokes
      )
        stale();
    };
  }
  // An icon can briefly redraw while a typed or spoken request is pending.
  // Take at most one extra look across both pre-click checks. Never change the
  // reference picture or accept a late answer about the original control.
  async waitForPaint(before, step) {
    const { watch, target, frame } = before;
    if (!watch || before.verify) stale();
    before.verify = watch;
    await watch();
    await this.delay(100);
    await watch();
    if ((await this.access.run("matches", target)) !== true) stale();
    await watch();
    const now = await this.read();
    await watch();
    if (!this.patchMatches(frame, now, step)) stale();
  }
  // Typing takes a while, and by clicking the person can choose another box, or
  // another chat in the same one. Call this before each part of the text. A page
  // that moves on by itself, such as to the next box of a code, is fine.
  stays() {
    const seen = this.aimed?.clicks ?? this.clicks();
    return () => {
      if (seen != null && this.clicks() !== seen)
        throw Error("Paused · You took control");
    };
  }
  async recheck(before, step) {
    const { target, frame, unanswered } = before;
    const { signal } = this;
    if (before.verify) await before.verify();
    const same =
      target &&
      (unanswered ? "late" : await this.access.run("matches", target));
    signal.throwIfAborted();
    if (same === "late") {
      // Pixels alone can't confirm a control after a redraw or tell whether
      // a toggle changed while the person was considering the click.
      if (
        before.confirm ||
        before.verify ||
        typeof target.control.state === "boolean"
      )
        stale();
      // The helper on Windows was too slow to say, which happens on a slow
      // computer. Then the picture decides, as it does for a control without a
      // name, and the button's window must still be the one with the keyboard.
      const at = await this.focused();
      signal.throwIfAborted();
      if (at?.window !== target.window) stale();
    } else if (target && same !== true) stale();
    const now = await this.read();
    signal.throwIfAborted();
    if (!this.patchMatches(frame, now, step)) {
      if (same !== true) stale();
      await this.waitForPaint(before, step);
    }
    if (before.focus) {
      const current = await this.focused();
      signal.throwIfAborted();
      if (
        !current?.window ||
        current.window !== before.focus.window ||
        ((current.frame || before.focus.frame) &&
          !still(current.frame, before.focus.frame))
      )
        stale();
    }
    if (before.verify) await before.verify();
  }
  // A button can light up under the pointer that Opensky itself put there. The
  // spot looked the same right before, so its new look is what a click there
  // compares with. Everywhere else the earlier picture still counts.
  async hover(step, { hover } = {}) {
    if (!hover) return;
    const { signal } = this;
    let frame;
    for (let i = 0; i < 4; i++) {
      const last = frame;
      frame = await this.read();
      signal.throwIfAborted();
      if (last && this.patchMatches(last, frame, asClick(step))) break;
      await this.delay(100);
      signal.throwIfAborted();
    }
    this.hovered = { x: step.x, y: step.y, frame };
  }
  hoverFrame({ x, y }) {
    const at = this.hovered;
    return at && Math.abs(at.x - x) < 5 && Math.abs(at.y - y) < 5
      ? at.frame
      : null;
  }
  // `arrived` means the pointer was on the target when the click went out. Then
  // an unchanged picture doesn't stop what follows, such as typing into the box
  // that was clicked. The same click still can't be sent again.
  // `more` is the step that comes next, if there is one.
  // `hand` tells how often the person had clicked and pressed a key when Opensky
  // sent its input, how many of each that input added, whether keys follow,
  // which window was in front, if the system says so right away, and whether the
  // app was there.
  async after(
    step,
    more,
    {
      arrived = false,
      settle = false,
      hand,
      target,
      feedback,
      checkTakeover,
    } = {},
  ) {
    if (!mutates(step)) return "";
    this.newest = null;
    // Any other input can send the words or open another conversation.
    if (!["type", "scroll"].includes(step.action)) this.typed = null;
    const { signal, observation } = this;
    const earlier = this.hoverFrame(step) || observation?.frame;
    this.hovered = null;
    if (!observation) return "";
    let hands;
    const next = async () => {
      if (checkTakeover) await checkTakeover();
      signal.throwIfAborted();
      hands = this.hands();
      const frame = await this.read();
      signal.throwIfAborted();
      if (checkTakeover) {
        await checkTakeover();
        signal.throwIfAborted();
      }
      if (!frame) throw Error("No current screen. Paused.");
      return frame;
    };
    const local =
      step.action.includes("click") &&
      Number.isFinite(step.x) &&
      Number.isFinite(step.y);
    const scrolling =
      step.action === "scroll" && this.scrollChanged && hand?.scroll;
    const field =
      step.action === "type" &&
      this.aimed?.field &&
      overlap(this.aimed.field, this.aimed.frame || everything);
    const unchanged = (frame) =>
      frame === earlier ||
      (local && this.patchMatches(earlier, frame, step)) ||
      (scrolling &&
        !this.scrollChanged(earlier, frame, { ...scrolling, dy: step.dy })) ||
      (field && this.patchMatches(earlier, frame, step, field));
    let frame = await next();
    let same = unchanged(frame);
    if (same) {
      await this.delay(120);
      frame = await next();
      same = unchanged(frame);
    }
    // A click can fade something in, such as the ring around a text box. An app
    // that opens draws itself bit by bit, and a text box completes a word. Let it
    // finish, or the next step takes it for a change made by someone else. The
    // wait is bounded, because a video never stops.
    const opening = step.action === "open";
    const following = more?.action ? more : null;
    // Only the control that gets the next keys matters to them.
    const narrow = following ? keys(following) : step.action === "type";
    // When an edit or scroll is still moving, let it settle before
    // deciding whether the content actually stayed changed.
    const compared = following
      ? needsReview(following)
      : step.action !== "scroll";
    // With nothing left to do, the AI looks next.
    const looking =
      !more && (step.action === "press" || step.action.includes("click"));
    // A selected tab can sit still above the previous document for several
    // frames. Use the full bounded wait before sharing the new document.
    const switchingTab =
      looking &&
      step.action === "click" &&
      target?.control?.role === "tab" &&
      target.control.state === false;
    const turned = () => !this.patchMatches(earlier, frame, { action: "wait" });
    let at = null,
      waiting = false,
      penultimate;
    if (
      settle &&
      (looking ||
        scrolling ||
        field ||
        (local ? arrived || !same : opening || (!same && compared)))
    ) {
      const before = opening ? await observation.focus : null;
      // An app can take seconds to open the first time. What follows is for it,
      // so wait for the requested app even if an unrelated window appears first.
      const behind = () =>
        hand?.window
          ? [null, hand.window].includes(this.inFront() ?? null)
          : !!before && before.window === at?.window;
      const patience = following && !hand?.there ? 3000 : 0;
      // Its window can be in front before anything is drawn in it. Only that
      // part of the screen tells. A clock elsewhere can change any time.
      const blank = () => {
        const area = overlap(at?.frame, everything);
        if (at?.frame && !area) return same;
        return this.patchMatches(earlier, frame, { action: "wait" }, area);
      };
      const [rounds, limit] = opening
        ? [patience ? 45 : 10, 2000]
        : local
          ? [6, 1200]
          : looking
            ? [5, 1000]
            : [4, 800];
      const until = performance.now() + limit;
      signal.throwIfAborted();
      at = await this.focused();
      let quiet = 0,
        moved = looking && turned();
      for (let i = 0; i < rounds; i++) {
        await this.delay(100);
        signal.throwIfAborted();
        const last = frame,
          from = at;
        penultimate = last;
        [frame, at] = await Promise.all([next(), this.focused()]);
        signal.throwIfAborted();
        // A pane can bounce back at the end of a document. A field can
        // reject a value after briefly displaying it. Check the final view.
        if (scrolling || field) {
          if (frame !== last) same = unchanged(frame);
        } else same &&= unchanged(frame);
        moved ||= looking && turned();
        waiting =
          opening && ((!hand?.there && behind()) || hand?.atApp?.() === false);
        const early = opening && patience > 0 && (waiting || blank());
        const area = keyArea(from, at);
        const calm =
          area !== false &&
          !from === !at &&
          (frame === last ||
            (this.patchMatches(
              last,
              frame,
              { action: "wait" },
              narrow ? area : null,
            ) &&
              (!local || this.patchMatches(last, frame, step))));
        quiet = calm ? quiet + 1 : 0;
        const done = looking
          ? moved || i > 2
          : !early && ((!same && !waiting) || i > (opening ? 4 : 1));
        if (!switchingTab && done && quiet >= (opening || looking ? 2 : 1))
          break;
        if (performance.now() >= until + (early ? patience : 0)) break;
      }
    }
    signal.throwIfAborted();
    // A single acknowledged native press may change a neighboring status
    // label instead of the button. Require two stable views and the original
    // visible label in the same window. Never authorize a dependent step.
    if (
      same &&
      local &&
      !more &&
      feedback &&
      penultimate &&
      hand &&
      earlier !== frame &&
      earlier !== penultimate
    ) {
      const box = await this.access.run("feedback", feedback);
      signal.throwIfAborted();
      const bounds = this.bounds();
      const area = box && bounds && place(box, bounds);
      if (
        area &&
        area.x >= 0 &&
        area.y >= 0 &&
        area.x + area.w <= 1000 &&
        area.y + area.h <= 1000 &&
        hand.clicks != null &&
        hand.strokes != null &&
        hand.clicks === this.clicks() &&
        hand.strokes === this.strokes() &&
        this.patchMatches(penultimate, frame, step, area) &&
        !this.patchMatches(earlier, penultimate, step, area) &&
        !this.patchMatches(earlier, frame, step, area)
      )
        same = false;
    }
    if (opening && hand?.atApp?.() === false) same = true;
    const captured = performance.now();
    const expected = expectedState(step, target?.control);
    let unconfirmed = false;
    if (expected != null) {
      // Reuse the original window, control identity and hit test. Ask once,
      // after settling, without sending input or sharing the result.
      signal.throwIfAborted();
      const matches = await this.access.run("matches", {
        ...target,
        control: { ...target.control, state: expected },
      });
      signal.throwIfAborted();
      unconfirmed = matches !== true;
    }
    const sent = same && local && arrived && expected == null;
    // What follows would go to the wrong place if the old window still has the
    // keys after opening an app, or another box after typing. Look again first.
    // So would they after the person clicked something meanwhile.
    // Keys can also come in another call that the AI made without looking. Only
    // a click says again where they go.
    const again = this.strayed && !step.action.includes("click");
    const did = (what) =>
      hand?.[what] != null && this[what]() - hand[what] > (hand.own[what] ?? 0);
    this.strayed = again || did("clicks") || did("strokes");
    const clicked = this.strayed && !!hand?.keys;
    const lost =
      !!more &&
      (clicked ||
        waiting ||
        (step.action === "type" && elsewhereNow(this.aimed, at)));
    this.lost = lost;
    this.unseen = (same && !sent) || unconfirmed;
    this.unverified = this.unseen || lost;
    // Reaching a point lets typing follow. By itself it doesn't confirm
    // a final click when even the rest of the screen stayed the same.
    this.unverifiedClick =
      (this.unverified && local) ||
      (sent && !more && (frame === earlier || !turned()));
    this.retry = same || unconfirmed ? this.attempt : null;
    this.retryPoint = unconfirmed ? signature(step) : null;
    if (this.unverified || this.unverifiedClick) {
      this.reason = unconfirmed ? "state" : local ? "click" : step.action;
      if (this.attempt && this.stalled.length < 3) {
        // Store no extra typed text. A failed typing action is enough to
        // require the person to check the field before any more typing.
        this.stalled.push({
          attempt: step.action === "type" ? null : this.attempt,
          point: local ? signature(step) : null,
          action: step.action,
          direction: Math.sign(step.dy || 0),
        });
      }
    } else {
      this.reason = null;
      this.stalled = [];
    }
    this.cached = { frame, hands, at: captured };
    // Another complete call can arrive in this same model response.
    // Keep its baseline, but never reuse the previous control identities.
    this.observation = { frame, map: null, focus: at };
    // What was seen before this input no longer counts.
    this.sights.clear();
    if (at) this.sights.set(frame, Promise.resolve(at));
    if (lost && (clicked || !same))
      return elsewhere + " Remaining actions were skipped.";
    if (unconfirmed)
      return (
        "The app did not confirm the expected change. Do not repeat the click or assume it worked." +
        (more ? " Remaining actions were skipped." : "")
      );
    if (this.unverified && scrolling)
      return (
        "Could not verify scrolling in the requested direction. Check the pane or its boundary. Do not repeat this input." +
        (more ? " Remaining actions were skipped." : "")
      );
    if (sent) return uncertainClick;
    return this.unverified
      ? (local ? uncertainClick : uncertain) +
          (more ? " Remaining actions were skipped." : "")
      : changed;
  }
}
module.exports = { Guard, needsReview, mutates, needsFocus };
