const { cleanName, hit } = require("./controls/map");

// Match one literal label. Longer instructions still need the planner.
function buttonLabel(text) {
  const label = /^click (?:the )?([\p{L}][\p{L}\p{N} ’'_-]{0,62}?)\.?$/iu.exec(
    text.trim(),
  )?.[1];
  if (
    !label ||
    /\b(and|then|or|before|after|twice|once|if|when|unless|until|here|there|that|this|it|number)\b/i.test(
      label,
    )
  )
    return;
  if (cleanName(label) === label) return label;
}

function exactButton(items, label) {
  const matching = items.filter(
    (item) => item.name.toLowerCase() === label.toLowerCase(),
  );
  if (matching.length !== 1) return null;
  const item = matching[0];
  return item.role === "button" &&
    !item.target.at &&
    hit(items, item.x, item.y) === item
    ? item
    : null;
}

// Allow one missed AX response while the command bar gives the keyboard
// back. A known different screen is never treated as a timing problem.
async function initialFocus(read, signal, stillSettling) {
  const result = await read();
  signal.throwIfAborted();
  if (result !== null || !(await stillSettling())) return result;
  signal.throwIfAborted();
  return read();
}

// An outgoing Mac panel can still be key when the request arrives. Wait
// for that single blur before monitoring the desktop. Input counts cover
// even a short tap between polls. A new focus event always cancels.
async function settlePanel({ signal, before, read, focused, park, wait }) {
  let parked = false;
  for (let i = 0; i < 10; i++) {
    signal.throwIfAborted();
    const now = read();
    if (
      now.version !== before.version ||
      now.clicks !== before.clicks ||
      now.strokes !== before.strokes
    )
      return false;
    if (parked) return !focused();
    if (!focused()) {
      park();
      parked = true;
    }
    await wait(parked ? 75 : 20);
  }
  signal.throwIfAborted();
  return false;
}

module.exports = { buttonLabel, exactButton, initialFocus, settlePanel };
