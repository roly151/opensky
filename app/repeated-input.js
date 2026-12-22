// Check the whole batch before sending any input. Ignore labels, waits and
// pointer previews. Never use the model's effect or key ordering as identity.
function repeatedInput(history, steps) {
  const pending = [];
  for (const next of steps) {
    if (["wait", "label", "box", "line", "move"].includes(next.action))
      continue;
    const same = (prev) => {
      if (prev.action !== next.action) return false;
      if (next.ref || prev.ref) return prev.ref === next.ref;
      if (next.action === "scroll")
        return Math.sign(prev.dy) === Math.sign(next.dy);
      if (["type", "press", "open"].includes(next.action))
        return prev.text === next.text;
      return (
        Math.abs((prev.x ?? 0) - (next.x ?? 0)) <= 15 &&
        Math.abs((prev.y ?? 0) - (next.y ?? 0)) <= 15
      );
    };
    if (history.some(same) || pending.some(same)) return true;
    pending.push(next);
  }
  history.push(...pending);
  return false;
}
module.exports = { repeatedInput };
