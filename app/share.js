// A screen choice lasts until quit. Keep it separate from saved preferences:
// the same display ID on another day can mean a different screen.
const missing = "Choose a screen in Settings → More.";
class WorkScreen {
  constructor(screen) {
    this.screen = screen;
  }
  all() {
    return this.screen.getAllDisplays?.() ?? [];
  }
  options() {
    const displays = this.all();
    if (displays.length < 2 && this.id == null) return [];
    const main = this.screen.getPrimaryDisplay().id;
    return displays
      .filter((d) => this.unique(d.id, displays))
      .map(({ id, label, bounds }) => ({
        id,
        main: id === main,
        label,
        width: bounds.width,
        height: bounds.height,
        selected: !this.disconnected && id === (this.id ?? main),
      }))
      .sort((a, b) => Number(b.main) - Number(a.main));
  }
  unique(id, displays = this.all()) {
    if (!Number.isSafeInteger(id) || id === -1 || id === -10) return;
    const matches = displays.filter((d) => d.id === id);
    if (matches.length === 1) return matches[0];
  }
  choose(id) {
    if (!this.options().some((d) => d.id === id)) throw Error(missing);
    this.id = this.all().length > 1 ? id : undefined;
    this.disconnected = false;
  }
  // Sample exactly once per new request. Both the cursor and the display
  // bounds are logical coordinates, including on mixed Retina/1x setups.
  underPointer() {
    const { x, y } = this.screen.getCursorScreenPoint();
    const displays = this.all();
    const matches = displays.filter(
      ({ bounds: b }) =>
        x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height,
    );
    if (matches.length !== 1 || !this.unique(matches[0].id, displays))
      throw Error(missing);
    return matches[0];
  }
  follow() {
    const { id } = this.underPointer();
    const changed =
      this.disconnected ||
      id !== (this.id ?? this.screen.getPrimaryDisplay().id);
    this.id = id;
    this.disconnected = false;
    return !!changed;
  }
  removed(id) {
    // Even if the OS reuses the ID, don't share a replacement unasked.
    if (this.id != null && this.id === id) this.disconnected = true;
  }
  display() {
    if (this.id == null) return this.screen.getPrimaryDisplay();
    const found = this.unique(this.id);
    if (!found || this.disconnected) throw Error(missing);
    return found;
  }
  source(sources, number) {
    const { id } = this.display();
    if (id !== this.screen.getPrimaryDisplay().id) {
      const matches = sources.filter((s) => s.display_id === String(id));
      return matches.length === 1 ? matches[0] : null;
    }
    if (sources.length === 1 && !sources[0].display_id && this.all().length > 1)
      return null;
    return primarySource(sources, id, number);
  }
}

// The idle pill previews a screen, but never changes the capture target.
// Require two consecutive samples on the same display to avoid edge jitter.
class PillFollower {
  sample(allowed, target) {
    if (!allowed) {
      this.pending = undefined;
      return false;
    }
    const stable = this.pending === target;
    this.pending = target;
    return stable;
  }
}

// Electron names the display of each screen, except on Windows when it
// captures without DirectX. There `screen:<number>:0` carries the number
// Windows gives the display, and `number()` asks Windows for the main one's.
function primarySource(sources, id, number) {
  const only = (list) => (list.length === 1 ? list[0] : null);
  const named = sources.filter((s) => s.display_id === String(id));
  if (named.length) return only(named);
  if (sources.length <= 1) return sources[0]?.display_id ? null : only(sources);
  if (!number || sources.some((s) => s.display_id)) return null;
  const main = number();
  if (!Number.isSafeInteger(main)) return null;
  return only(sources.filter((s) => s.id.startsWith(`screen:${main}:`)));
}

// Finding the screens can take a second. Speaking or asking for something else
// in that time must not withdraw the share. Only Stop does.
function createShare(find) {
  let session = 0;
  return {
    end: () => session++,
    async answer(callback) {
      const mine = session;
      let video = null;
      try {
        const found = await find();
        if (mine === session) video = found;
      } catch {}
      // Electron accepts one answer and throws if the window is gone.
      try {
        callback(video ? { video } : null);
      } catch {}
    },
  };
}

module.exports = { createShare, primarySource, WorkScreen, PillFollower };
