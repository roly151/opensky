const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  app,
  ipcMain,
  nativeImage,
  screen,
  systemPreferences,
} = require("electron");
const { Guard } = require("../app/controls/guard");

// A different frame ID alone cannot confirm a scroll. Shift a fixed pattern
// of non-repeating rows in the direction requested by the synthetic driver.
function page(offset) {
  const width = 240,
    height = 170;
  const stride = width * 4;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const tone =
      Math.abs(Math.round(Math.sin((y + offset) * 45) * 100000)) % 255;
    pixels.fill(
      Buffer.from([tone, tone, tone, 255]),
      y * stride,
      (y + 1) * stride,
    );
  }
  return nativeImage.createFromBitmap(pixels, { width, height }).toDataURL();
}

// Exercise the real command handler, including the post-action read. Supply
// synthetic frames and intercept input before submitting any scroll command.
module.exports = async function testReplay({ bar, driver, send, check }) {
  const original = {
    scroll: driver.scroll,
    move: driver.move,
    focus: driver.focus,
    isFocused: bar.isFocused,
    map: Guard.prototype.map,
    focused: Guard.prototype.focused,
    send: bar.webContents.send,
    cursor: screen.getCursorScreenPoint,
    cursorPixels: driver.cursorPixels,
    trusted: systemPreferences.isTrustedAccessibilityClient,
  };
  const scrolls = [];
  let frame = 0,
    offset = 0;
  try {
    driver.scroll = (dy) => {
      scrolls.push(dy);
      offset += Math.sign(dy) * 17;
    };
    driver.move = () => assert.fail("unexpected pointer movement");
    Guard.prototype.map = async () => [];
    // The page and pointer in this scenario are simulated. Give the page a
    // window on the main display too, independent of the runner's real focus.
    if (process.platform === "darwin" && screen.getAllDisplays().length > 1) {
      Guard.prototype.focused = async function () {
        return {
          ...this.hands(),
          window: "synthetic-page",
          frame: { x: 0, y: 0, w: 1000, h: 1000 },
          field: { id: "page", x: 10, y: 10, w: 970, h: 970 },
        };
      };
    }
    if (process.platform === "darwin")
      systemPreferences.isTrustedAccessibilityClient = () => true;
    // Move during the first scroll's result check. Starting a new action
    // batch for the next scroll would accept the new position as its origin.
    screen.getCursorScreenPoint = () => ({ x: frame >= 2 ? 180 : 100, y: 100 });
    if (process.platform === "win32")
      driver.cursorPixels = screen.getCursorScreenPoint;
    bar.webContents.send = function (channel, event, data) {
      if (channel !== "ui" || event !== "media")
        return original.send.apply(this, arguments);
      assert.equal(data.kind, "frame");
      frame++;
      // Neither a second window nor a nested frame can supply an image.
      ipcMain.emit(
        "result",
        { sender: bar.webContents, senderFrame: null },
        data.id,
        "untrusted",
      );
      ipcMain.emit(
        "result",
        { sender: bar.webContents, senderFrame: bar.webContents.mainFrame },
        data.id,
        page(offset),
      );
    };
    // With no other foreground window, Windows can leave the bar focused.
    // Labels still display, but a mixed workflow must stop before any input.
    driver.focus = () => {};
    bar.isFocused = () => true;
    await send('save workflow visual ["label Ready"]');
    await check('said==="Saved visual"');
    await send("run workflow visual");
    await check('said==="Workflow complete"');
    await send('save workflow mixed ["label Ready","scroll down"]');
    await check('said==="Saved mixed"');
    await send("run workflow mixed");
    await check('mode==="paused" && said==="Paused. You took over."');
    assert.equal(frame, 0);
    assert.deepEqual(scrolls, []);
    bar.isFocused = original.isFocused;
    console.log("Retained focus allows labels and blocks mixed workflows");
    await send('save workflow twice ["scroll down","scroll down"]');
    await check('said==="Saved twice"');
    await send("run workflow twice");
    if (process.platform === "linux") {
      await check('mode==="paused" && said==="Paused. You took over."');
      assert.deepEqual(scrolls, [600]);
      assert.equal(frame, 2);
    } else {
      await check('said==="Workflow complete"');
      assert.deepEqual(scrolls, [600, 600]);
    }
    console.log("A moving mouse pauses a workflow only on Linux");

    // Use the bar's actual editor, not a direct call to the save function.
    bar.isFocused = () => false;
    scrolls.length = 0;
    const file = path.join(app.getPath("userData"), "workflows.json");
    const before = fs.readFileSync(file, "utf8");
    await send("learn workflow demo");
    await check('input.placeholder === "Learning · 0/8" && !$("stop").hidden');
    await send("scroll up");
    await check('!busy && input.placeholder === "Learning · 1/8"');
    await send("review workflow");
    const draft = 'save workflow demo ["scroll up 600"]';
    await check("input.value === " + JSON.stringify(draft));
    assert.equal(fs.readFileSync(file, "utf8"), before);
    await send("delete workflow twice");
    await check(
      'input.value === "delete workflow twice" && $("sheet").innerText.includes("Check the name")',
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
    await send(draft.replace("demo", "edited"));
    await check('said === "Saved edited" && !input.value && $("stop").hidden');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).edited, [
      "scroll up 600",
    ]);
    await send("run workflow edited");
    await check('said === "Workflow complete"');
    assert.deepEqual(scrolls, [-600, -600]);
    console.log("Learning stops for review and only saves an explicit edit");
  } finally {
    driver.scroll = original.scroll;
    driver.move = original.move;
    driver.focus = original.focus;
    bar.isFocused = original.isFocused;
    Guard.prototype.map = original.map;
    Guard.prototype.focused = original.focused;
    screen.getCursorScreenPoint = original.cursor;
    if (process.platform === "win32")
      driver.cursorPixels = original.cursorPixels;
    bar.webContents.send = original.send;
    if (process.platform === "darwin")
      systemPreferences.isTrustedAccessibilityClient = original.trusted;
  }
};
