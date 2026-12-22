// Worker only. AX identities are retained locally. No window titles, field
// contents, AXValue attributes or native pointers leave this adapter.
const { randomUUID } = require("node:crypto");
const { cleanName } = require("./map");

const roles = new Map([
  ["AXButton", "button"],
  ["AXLink", "link"],
  ["AXCheckBox", "checkbox"],
  ["AXTab", "tab"],
  ["AXTabButton", "tab"],
  ["AXRadioButton", "radio"],
  ["AXMenuItem", "menuitem"],
  ["AXSwitch", "switch"],
]);
const containers = new Set([
  "AXGroup",
  "AXToolbar",
  "AXWebArea",
  "AXScrollArea",
  "AXSplitGroup",
  "AXTabGroup",
  "AXRadioGroup",
  "AXSheet",
  "AXDrawer",
  "AXPopover",
  "AXList",
  "AXTable",
  "AXOutline",
  "AXRow",
  "AXCell",
  "AXGrid",
  "AXMenu",
]);
// macOS draws these without a title. A screen reader gets the name from the
// kind of button.
const windowButtons = new Map([
  ["AXCloseButton", "Close"],
  ["AXMinimizeButton", "Minimize"],
  ["AXZoomButton", "Zoom"],
  ["AXFullScreenButton", "Full screen"],
]);
const fields = ["id", "role", "name", "x", "y", "width", "height"];
const same = (a, b) => fields.every((key) => a[key] === b?.[key]);

function createAdapter(lib) {
  const bind = (prototype) => lib.func(prototype);
  const trusted = bind("bool AXIsProcessTrusted(void)");
  const system = bind("void *AXUIElementCreateSystemWide(void)");
  const application = bind("void *AXUIElementCreateApplication(int)");
  const getPid = bind("int AXUIElementGetPid(void *, _Out_ int *)");
  const timeout = bind("int AXUIElementSetMessagingTimeout(void *, float)");
  const attribute = bind(
    "int AXUIElementCopyAttributeValue(void *, void *, _Out_ void **)",
  );
  const multiple = bind(
    "int AXUIElementCopyMultipleAttributeValues(void *, void *, uint32_t, _Out_ void **)",
  );
  const children = bind(
    "int AXUIElementCopyAttributeValues(void *, void *, long, long, _Out_ void **)",
  );
  const hit = bind(
    "int AXUIElementCopyElementAtPosition(void *, float, float, _Out_ void **)",
  );
  const actions = bind("int AXUIElementCopyActionNames(void *, _Out_ void **)");
  const perform = bind("int AXUIElementPerformAction(void *, void *)");
  const unbox = bind("bool AXValueGetValue(void *, uint32_t, void *)");
  const retain = bind("void *CFRetain(void *)");
  const release = bind("void CFRelease(void *)");
  const equal = bind("bool CFEqual(void *, void *)");
  const type = bind("unsigned long CFGetTypeID(void *)");
  const bool = bind("bool CFBooleanGetValue(void *)");
  const length = bind("long CFStringGetLength(void *)");
  const makeString = bind(
    "void *CFStringCreateWithCString(void *, const char *, uint32_t)",
  );
  const getString = bind(
    "bool CFStringGetCString(void *, void *, long, uint32_t)",
  );
  const makeArray = bind("void *CFArrayCreate(void *, void **, long, void *)");
  const count = bind("long CFArrayGetCount(void *)");
  const at = bind("void *CFArrayGetValueAtIndex(void *, long)");
  const elementType = bind("unsigned long AXUIElementGetTypeID(void)")();
  const arrayType = bind("unsigned long CFArrayGetTypeID(void)")();
  const stringType = bind("unsigned long CFStringGetTypeID(void)")();
  const booleanType = bind("unsigned long CFBooleanGetTypeID(void)")();
  const valueType = bind("unsigned long AXValueGetTypeID(void)")();
  const utf8 = 0x08000100;

  function string(ref) {
    if (!ref || type(ref) !== stringType || length(ref) > 96) return "";
    const buf = Buffer.alloc(384);
    if (!getString(ref, buf, buf.length, utf8)) return "";
    const text = buf.toString("utf8", 0, buf.indexOf(0));
    return text.length === length(ref) ? text : "";
  }
  function flag(ref) {
    return ref != null && type(ref) === booleanType ? bool(ref) : null;
  }
  // Some apps use a number for AXValue. Ordinary buttons, boolean controls
  // and keyboard focus checks don't need the Core Foundation number API.
  let numeric;
  function choice(ref) {
    if (ref == null) return null;
    const kind = type(ref);
    if (kind === booleanType) return bool(ref);
    if (kind === stringType || kind === valueType) return null;
    numeric ??= {
      type: bind("unsigned long CFNumberGetTypeID(void)")(),
      get: bind("bool CFNumberGetValue(void *, long, void *)"),
    };
    if (kind !== numeric.type) return null;
    const out = new Float64Array(1);
    // kCFNumberDoubleType. A checkbox can also be mixed.
    if (!numeric.get(ref, 13, out) || (out[0] !== 0 && out[0] !== 1))
      return null;
    return out[0] === 1;
  }
  function pid(el) {
    const out = [0];
    return el && type(el) === elementType && !getPid(el, out) ? out[0] : 0;
  }
  function bounds(position, size) {
    // kAXValueTypeCGPoint and kAXValueTypeCGSize both store two CGFloats.
    const point = new Float64Array(2),
      extent = new Float64Array(2);
    if (
      !position ||
      !size ||
      type(position) !== valueType ||
      type(size) !== valueType ||
      !unbox(position, 1, point) ||
      !unbox(size, 2, extent)
    )
      return null;
    const [x, y] = point,
      [width, height] = extent;
    return [x, y, width, height].every(Number.isFinite) &&
      width > 0 &&
      height > 0
      ? { x, y, width, height }
      : null;
  }

  // The control that gets the keys, kept only to tell whether it's still the
  // same one. Its name and text are never read.
  // A few are kept, because a busy app can fail to answer once, and people go
  // back and forth.
  const kept = { win: [], el: [] };
  function forget() {
    for (const list of Object.values(kept))
      for (const { ref } of list.splice(0)) release(ref);
  }
  function remember(list, ref) {
    const i = list.findIndex((known) => equal(known.ref, ref));
    const [found] = i < 0 ? [] : list.splice(i, 1);
    if (!found) retain(ref);
    list.unshift(found ?? { ref, id: randomUUID() });
    if (list.length > 4) release(list.pop().ref);
    return list[0].id;
  }

  let saved;
  function dispose() {
    forget();
    drop();
  }
  function drop() {
    if (!saved) return;
    for (const { el, label } of saved.items) {
      release(el);
      if (label) release(label.el);
    }
    release(saved.win);
    saved = undefined;
  }

  function run(
    target,
    press,
    { signal, at: anchor, named = false, ownWindows = [] } = {},
    feedback = false,
  ) {
    const asking = target === "focus";
    const reading = target === null;
    const fail = reading || asking || feedback ? null : false;
    const previousSnapshot = saved;
    const deadline = performance.now() + (reading ? 160 : 240);
    const owned = [],
      keys = new Map();
    function check() {
      if (signal?.aborted || performance.now() >= deadline)
        throw Error("AX cancelled");
    }
    function own(ref) {
      if (!ref) throw Error("Missing AX result");
      owned.push(ref);
      return ref;
    }
    function key(name) {
      if (!keys.has(name)) keys.set(name, own(makeString(null, name, utf8)));
      return keys.get(name);
    }
    function copy(fn, el, ...args) {
      check();
      const out = [null];
      const code = fn(el, ...args, out);
      if (code) {
        // Unsupported attributes and absent values are normal. A stale
        // element or failed call could hide another match for the name.
        if (named && code !== -25205 && code !== -25212)
          throw Error("Incomplete AX search");
        return null;
      }
      return own(out[0]);
    }
    function read(el, ...names) {
      const id = names.join();
      if (!keys.has(id))
        keys.set(id, own(makeArray(null, names.map(key), names.length, null)));
      const values = copy(multiple, el, keys.get(id), 0);
      if (
        !values ||
        type(values) !== arrayType ||
        count(values) !== names.length
      )
        return [];
      return names.map((_, i) => at(values, i));
    }

    try {
      check();
      if (!trusted()) return fail;
      const desktop = own(system());
      // A system-wide AX hit on one of our own windows can call AppKit
      // synchronously on this worker. Checking the returned pid is too late.
      function hitAt(x, y) {
        for (const box of ownWindows)
          if (
            x >= box.x &&
            x < box.x + box.width &&
            y >= box.y &&
            y < box.y + box.height
          )
            return null;
        return copy(hit, desktop, x, y);
      }
      function focus() {
        // The user is in a different app. Resolve the visible window at the
        // chosen point without raising it or sending a mouse event.
        let app, background;
        if (anchor) {
          const point = hitAt(anchor.x, anchor.y);
          if (!point || timeout(point, 0.04)) return null;
          background = copy(attribute, point, key("AXWindow")) || point;
          const id = pid(background);
          if (id <= 0 || id === process.pid) return null;
          app = own(application(id));
        } else app = copy(attribute, desktop, key("AXFocusedApplication"));
        const owner = pid(app);
        // Setting a timeout on the system-wide object changes the entire
        // process. Limit individual application/element calls instead.
        if (owner <= 0 || owner === process.pid || timeout(app, 0.04))
          return null;
        const [front, hidden, focused] = read(
          app,
          "AXFrontmost",
          "AXHidden",
          "AXFocusedWindow",
        );
        const win = background || focused;
        if (
          flag(front) !== !anchor ||
          flag(hidden) !== false ||
          pid(win) !== owner ||
          timeout(win, 0.04)
        )
          return null;
        const [role, minimized, pos, size] = read(
          win,
          "AXRole",
          "AXMinimized",
          "AXPosition",
          "AXSize",
        );
        const rect = bounds(pos, size);
        if (!rect || string(role) !== "AXWindow" || flag(minimized))
          return null;
        return { app, win, owner, rect };
      }
      const active = focus();
      if (!active) return fail;
      const { app, win, owner, rect } = active;
      const current = saved && saved.owner === owner && equal(saved.win, win);
      function stillFocused() {
        const latest = focus();
        return (
          latest?.owner === owner &&
          equal(latest.win, win) &&
          Object.keys(rect).every((key) => rect[key] === latest.rect[key])
        );
      }
      if (asking) {
        let el = copy(attribute, app, key("AXFocusedUIElement")),
          box = null;
        // A window or an app that names itself says nothing about the control.
        // Web pages can live in another process of the same app.
        const from = pid(el);
        if (
          from > 0 &&
          from !== process.pid &&
          !equal(el, win) &&
          !equal(el, app)
        ) {
          timeout(el, 0.04);
          box = bounds(...read(el, "AXPosition", "AXSize"));
        }
        if (!box) el = null;
        if (!stillFocused()) return null;
        return {
          window: remember(kept.win, win),
          frame: { ...rect },
          field: box && { id: remember(kept.el, el), ...box },
        };
      }
      function hitControl(el, x, y) {
        // Some AX providers hit the caption/icon inside a control. Do not
        // follow an interactive child, a different process or an overlay.
        const top = hitAt(x, y);
        if (!top) return false;
        if (equal(el, top)) return true;
        if (pid(top) !== owner || timeout(top, 0.04)) return false;
        const [kind, parent] = read(top, "AXRole", "AXParent");
        return (
          ["AXStaticText", "AXImage"].includes(string(kind)) &&
          pid(parent) === owner &&
          equal(el, parent)
        );
      }

      // Keep only geometry and a local AX identity. Never request the
      // contents of a status label or follow an editable field's children.
      const labels = [];
      function labelBox(el) {
        const [parent, pos, size] = read(
          el,
          "AXWindow",
          "AXPosition",
          "AXSize",
        );
        return pid(parent) === owner && equal(win, parent) && bounds(pos, size);
      }
      function visibleLabel({ el, box }) {
        const top = hitAt(box.x + box.width / 2, box.y + box.height / 2);
        return top && equal(top, el);
      }
      if (feedback) {
        const item = saved?.pressed;
        if (
          !current ||
          !item?.label ||
          saved.id !== target.window ||
          !same(item.control, target.control)
        )
          return null;
        const { el, box } = item.label;
        const [kind, hidden] = read(el, "AXRole", "AXHidden");
        if (string(kind) !== "AXStaticText" || flag(hidden)) return null;
        const now = labelBox(el);
        if (
          !now ||
          !Object.keys(box).every((k) => now[k] === box[k]) ||
          !visibleLabel(item.label) ||
          !stillFocused()
        )
          return null;
        return box;
      }
      function inspect(el, enqueue) {
        const processId = pid(el);
        if (processId && processId !== owner) return null;
        if (!processId || timeout(el, 0.04)) {
          if (named) throw Error("Incomplete AX search");
          return null;
        }
        const [kind, sub, hidden, enabled] = read(
          el,
          "AXRole",
          "AXSubrole",
          "AXHidden",
          "AXEnabled",
        );
        const role = string(kind),
          subrole = string(sub);
        if (
          reading &&
          named &&
          !anchor &&
          role === "AXStaticText" &&
          !flag(hidden) &&
          subrole !== "AXSecureTextField"
        ) {
          const box = labelBox(el);
          if (
            box &&
            box.x >= rect.x &&
            box.y >= rect.y &&
            box.x + box.width <= rect.x + rect.width &&
            box.y + box.height <= rect.y + rect.height
          )
            labels.push({ el, box });
          return null;
        }
        if (
          flag(hidden) ||
          flag(enabled) === false ||
          subrole === "AXSecureTextField"
        )
          return null;
        if (containers.has(role)) {
          enqueue?.(el);
          return null;
        }
        if (!roles.has(role) || flag(enabled) !== true) return null;
        // Only request labels on known controls. Never visit a field's children.
        const [parent, pos, size, title, description] = read(
          el,
          "AXWindow",
          "AXPosition",
          "AXSize",
          "AXTitle",
          "AXDescription",
        );
        if (pid(parent) !== owner || !equal(win, parent)) return null;
        const box = bounds(pos, size);
        if (!box) return null;
        if (
          box.x < rect.x ||
          box.x + box.width > rect.x + rect.width ||
          box.y < rect.y ||
          box.y + box.height > rect.y + rect.height
        )
          return null;
        const name = cleanName(
          string(title) || string(description) || windowButtons.get(subrole),
        );
        if (!name) return null;
        // System-wide AX hit testing respects z order, including other apps.
        if (!hitControl(el, box.x + box.width / 2, box.y + box.height / 2))
          return null;
        const canonical =
          subrole === "AXSwitch"
            ? "switch"
            : subrole === "AXTabButton"
              ? "tab"
              : roles.get(role);
        // AXValue can contain private text. Only ask on these non-editable
        // roles and never copy a string or an indeterminate value.
        let state;
        if (canonical === "menuitem") state = flag(read(el, "AXExpanded")[0]);
        else if (canonical === "tab") {
          const [selected, value] = read(el, "AXSelected", "AXValue");
          state = flag(selected) ?? choice(value);
        } else if (["checkbox", "radio", "switch"].includes(canonical))
          state = choice(read(el, "AXValue")[0]);
        return {
          role: canonical,
          name,
          ...box,
          ...(state != null && { state }),
        };
      }

      if (!reading) {
        if (!current || saved.used || target?.window !== saved.id) return false;
        const item = saved.items.find(({ control }) =>
          same(control, target.control),
        );
        if (!item || (press && item.control.role !== "button")) return false;
        const { el, control } = item;
        const action = key("AXPress");
        if (control.role === "button") {
          const list = copy(actions, el);
          if (!list || type(list) !== arrayType || count(list) > 64)
            return false;
          let supported = false;
          for (let i = 0; i < count(list); i++)
            if (equal(at(list, i), action)) supported = true;
          if (!supported) return false;
        }
        const live = inspect(el);
        if (
          !live ||
          !same({ id: control.id, ...live }, control) ||
          live.state !== target.control.state ||
          !stillFocused()
        )
          return false;
        // Preserve identity across a fresh snapshot, but never replay an
        // activation, including when the application fails to acknowledge it.
        if (!press) return true;
        saved.used = true;
        // AppKit may animate the button before replying. Only the final
        // activation gets a longer timeout, within the worker's 520 ms cap.
        if (timeout(el, 0.25)) return false;
        check();
        if (perform(el, action) !== 0) return false;
        saved.pressed = item;
        return true;
      }

      let truncated = false;
      const queue = [],
        items = [];
      function enqueue(el) {
        const room = 256 - queue.length;
        if (!room && !named) return;
        // Ask for one extra reference to tell a full list from a cut one.
        // Only the first 256 nodes can ever be inspected.
        const list =
          copy(children, el, key("AXVisibleChildren"), 0, room + 1) ||
          copy(children, el, key("AXChildren"), 0, room + 1);
        if (!list || type(list) !== arrayType) return;
        if (count(list) > room) truncated = true;
        for (let i = 0; i < Math.min(room, count(list)); i++)
          queue.push(at(list, i));
      }
      enqueue(win);
      for (const el of queue) {
        if (named && truncated) break;
        if (
          (!named && items.length >= 64) ||
          performance.now() > deadline - 30
        ) {
          truncated = true;
          break;
        }
        const data = inspect(el, enqueue);
        if (!data || items.some((item) => equal(item.el, el))) continue;
        const previous =
          current && saved.items.find((item) => equal(item.el, el));
        items.push({
          el,
          control: { id: previous?.control.id ?? randomUUID(), ...data },
        });
      }
      // An unchanged button may update a label immediately alongside it.
      // Ignore ambiguous rows, overlays and labels outside this window.
      if (labels.length && !truncated)
        for (const item of items) {
          const b = item.control;
          if (b.role !== "button") continue;
          const adjacent = labels.filter(({ box: r }) => {
            const gap = Math.max(r.x - b.x - b.width, b.x - r.x - r.width);
            return (
              gap >= 0 &&
              gap <= Math.min(120, 2 * b.height) &&
              Math.abs(r.y + r.height / 2 - b.y - b.height / 2) <=
                b.height / 2 &&
              r.height <= 2 * b.height &&
              r.width <= 360
            );
          });
          if (adjacent.length === 1 && visibleLabel(adjacent[0]))
            item.label = adjacent[0];
        }
      if (!stillFocused()) return null;
      check();
      const id = current ? saved.id : randomUUID();
      drop();
      saved = { owner, id, win: retain(win), items };
      for (const item of items) {
        retain(item.el);
        if (item.label) retain(item.label.el);
      }
      return {
        window: id,
        owner,
        frame: { ...rect },
        truncated,
        controls: items.map(({ control }) => ({ ...control })),
      };
    } catch {
      return fail;
    } finally {
      if (reading && saved === previousSnapshot) drop();
      while (owned.length) release(owned.pop());
    }
  }
  return {
    snapshot: (options) => run(null, false, options),
    matches: (target) => run(target ?? {}, false, target ?? {}),
    press: (target) => run(target ?? {}, true, target ?? {}),
    feedback: (target) => run(target ?? {}, false, target ?? {}, true),
    focus: (options) => run("focus", false, options),
    dispose,
  };
}

module.exports = { createAdapter };
if (process.platform === "darwin") {
  const lib = require("koffi").load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const adapter = createAdapter(lib);
  process.once("exit", adapter.dispose);
  Object.assign(module.exports, adapter);
}
