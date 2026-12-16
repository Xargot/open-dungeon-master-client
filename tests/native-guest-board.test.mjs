import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { GuestNativeBoardAccess, readGuestRegistration } from "../dist/main/native-guest-board.js";
import { ServerStore } from "../dist/main/servers.js";

const nativeRequire = createRequire(import.meta.url);

const registration = {
  origin: "https://fixture.invalid",
  instanceId: "world-1",
  addonVersion: "1.2.3",
};
const signedIn = {
  hostId: "stored-world",
  origin: registration.origin,
  instanceId: registration.instanceId,
  username: "Player",
  token: "fixture-token",
};
const frame = "1:2:3";

function fixture(scope = registration) {
  let stored = signedIn;
  const access = new GuestNativeBoardAccess(scope, session => {
    const same = () => stored === session;
    return same() ? same : null;
  });
  return { access, change: (next) => { stored = next; } };
}

test("guest registration requires one exact HTTPS origin, world id and version", () => {
  assert.deepEqual(readGuestRegistration(registration), registration);
  assert.equal(readGuestRegistration(undefined), null);
  for (const origin of ["http://fixture.invalid", "https://fixture.invalid/", "https://fixture.invalid/path", "https://name@fixture.invalid"]) {
    assert.equal(readGuestRegistration({ ...registration, origin }), null);
  }
  for (const invalid of [{ instanceId: "" }, { addonVersion: "" }, { entry: "fixture.mjs" }]) {
    assert.equal(readGuestRegistration({ ...registration, ...invalid }), null);
  }
});

test("a joined native mount must consume a one-time grant for the same host and frame", () => {
  const { access } = fixture();
  assert.equal(access.mount(frame, signedIn.hostId, "made-up"), false);
  const grant = access.prepare(access.beginPreparation(), frame, signedIn);
  assert.ok(grant);
  assert.equal(access.mount(frame, signedIn.hostId, grant), true);
  assert.equal(access.current(frame)?.hostId, signedIn.hostId);
  assert.equal(access.current("1:2:4"), null);
  assert.equal(access.mount(frame, signedIn.hostId, grant), false);
  assert.equal(access.current(frame), null);
  assert.equal(access.mount("1:2:4", signedIn.hostId, access.prepare(access.beginPreparation(), frame, signedIn)), false);
  assert.equal(access.mount(frame, "other-world", access.prepare(access.beginPreparation(), frame, signedIn)), false);
});

test("guest native attachment defaults to denied and verifies persisted endpoint and account", () => {
  const disabled = fixture(null).access;
  assert.equal(disabled.prepare(disabled.beginPreparation(), frame, signedIn), undefined);
  const { access, change } = fixture();
  assert.equal(access.prepare(access.beginPreparation(), frame, { ...signedIn, instanceId: "other" }), undefined);
  assert.equal(access.prepare(access.beginPreparation(), frame, { ...signedIn, origin: "https://another.invalid" }), undefined);
  const grant = access.prepare(access.beginPreparation(), frame, signedIn);
  change({ ...signedIn, username: "Other player" });
  assert.equal(access.mount(frame, signedIn.hostId, grant), false);
  change(signedIn);
  assert.equal(access.mount(frame, signedIn.hostId, access.prepare(access.beginPreparation(), frame, signedIn)), true);
  change({ ...signedIn, token: "changed-token" });
  assert.equal(access.current(frame), null);
});

test("a mount change invalidates preparations that finish late", () => {
  const { access } = fixture();
  const pending = access.beginPreparation();
  access.clear();
  assert.equal(access.prepare(pending, frame, signedIn), undefined);
  const next = access.beginPreparation();
  assert.equal(access.prepare(pending, frame, signedIn), undefined);
  assert.ok(access.prepare(next, frame, signedIn));
});

test("re-entering the same account invalidates the previous mount identity", () => {
  const { access } = fixture();
  assert.equal(access.mount(frame, signedIn.hostId, access.prepare(access.beginPreparation(), frame, signedIn)), true);
  const original = access.current(frame);
  assert.equal(access.mount(frame, signedIn.hostId, access.prepare(access.beginPreparation(), frame, signedIn)), true);
  assert.notEqual(access.current(frame), original);
});

test("an attached guest frame can close its own native child after local session expiry", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odm-guest-ipc-close-"));
  const entry = path.join(dir, "view.mjs");
  const config = path.join(dir, "native.json");
  const closedMarker = path.join(dir, "closed");
  const serversFile = path.join(dir, "servers.json");
  fs.writeFileSync(entry, `import fs from "node:fs"; import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const p = JSON.parse(line);
      if (p.type === "init") console.log(JSON.stringify({ native: 1, type: "ready" }));
      if (p.type === "close") { fs.writeFileSync(${JSON.stringify(closedMarker)}, "closed"); process.exit(0); }
    }`);
  fs.writeFileSync(config, JSON.stringify({
    addonId: "sample",
    viewId: "map",
    root: dir,
    entry: "view.mjs",
    guest: registration,
  }));

  const handles = new Map();
  const listeners = new Map();
  const intervals = [];
  const redirects = [];
  const ipcFile = fileURLToPath(new URL("../dist/main/ipc.js", import.meta.url));
  const ipcDir = path.dirname(ipcFile);
  const odmApiStub = {
    ...nativeRequire("../dist/main/odm-api.js"),
    probeServer: async (origin, redirect) => {
      redirects.push({ fn: "probeServer", origin, redirect });
      return { ok: true, instanceId: registration.instanceId, version: "0.47.0", discord: false };
    },
    sessionState: async () => "valid",
    whoAmI: async (origin, _token, redirect) => {
      redirects.push({ fn: "whoAmI", origin, redirect });
      return { username: signedIn.username, isAdmin: false };
    },
  };
  const ipcExports = {};
  vm.runInNewContext(fs.readFileSync(ipcFile, "utf8"), {
    exports: ipcExports,
    module: { exports: ipcExports },
    require: (id) => {
      if (id === "electron") {
        return {
          app: { getPath: () => dir, getAppPath: () => dir, getVersion: () => "0.38.0", isPackaged: false },
          dialog: {},
          ipcMain: {
            handle: (channel, fn) => handles.set(channel, fn),
            on: (channel, fn) => listeners.set(channel, fn),
          },
          nativeTheme: { themeSource: "system" },
          Notification: { isSupported: () => false },
          shell: {},
        };
      }
      if (id === "./app-icon") return { appIconPath: () => "" };
      if (id === "./session-cookies") {
        return {
          applyPortalCookies: async () => {},
          applySessionCookie: async () => {},
          clearCaches: async () => {},
          clearPartition: async () => {},
          partitionFor: () => "persist:test",
        };
      }
      if (id === "./odm-api") return odmApiStub;
      return nativeRequire(id.startsWith(".") ? path.resolve(ipcDir, id) : id);
    },
    process: { ...process, platform: "win32", env: { ...process.env, ODM_NATIVE_BOARD_DEV_CONFIG: config } },
    __dirname: ipcDir,
    __filename: ipcFile,
    Buffer,
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval: (...args) => {
      const timer = setInterval(...args);
      timer.unref();
      intervals.push(timer);
      return timer;
    },
    clearInterval,
  });

  const secrets = new Map();
  const store = new ServerStore(serversFile, {
    encrypt: (value) => { const key = `k:${secrets.size + 1}`; secrets.set(key, value); return key; },
    decrypt: (key) => secrets.get(key) ?? null,
  });
  store.setDiscordPresence(false);
  const storedServer = {
    id: signedIn.hostId,
    origin: signedIn.origin,
    name: "Fixture World",
    instanceId: signedIn.instanceId,
    username: signedIn.username,
    token: signedIn.token,
    tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  store.upsert(storedServer);

  const parent = new EventEmitter();
  parent.webContents = Object.assign(new EventEmitter(), {
    id: 10,
    send: () => {},
    reload: () => {},
  });
  parent.isDestroyed = () => false;
  parent.getNativeWindowHandle = () => Buffer.alloc(8, 1);

  const win = {
    dialogParent: () => parent,
    isMainSender: (sender) => sender?.id === 10,
    viewOrigin: () => "",
    isShellPage: (event) => event?.senderFrame?.parent === null && String(event?.senderFrame?.url ?? "").startsWith("file:"),
    onWorldView: () => {},
    sendEvent: () => {},
    showManager: () => {},
  };
  const stub = { onStatus: () => {} };
  const ipc = ipcExports.registerIpc({
    store,
    window: win,
    local: { ...stub, status: () => ({ state: "unavailable", origin: "", hasAccount: false, serverVersion: "", firstRun: false }) },
    localAi: { ...stub, refresh: async () => null },
    tunnel: { ...stub, status: () => ({ state: "stopped", url: "", error: "" }) },
    updater: { ...stub, kind: "managed", lastFound: () => null },
  });

  t.after(async () => {
    for (const timer of intervals) clearInterval(timer);
    await ipc.shutdownNative();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const mainEvent = { sender: { id: 10 }, senderFrame: { processId: 1, routingId: 2, parent: null, url: "file:///app/index.html" } };
  const otherFrameEvent = { sender: { id: 10 }, senderFrame: { processId: 1, routingId: 9, parent: null, url: "file:///app/index.html" } };
  const iframeEvent = { sender: { id: 10 }, senderFrame: { processId: 1, routingId: 3, parent: {}, url: "https://fixture.invalid/addon" } };
  const secondWindowEvent = { sender: { id: 99 }, senderFrame: { processId: 1, routingId: 2, parent: null, url: "file:///app/index.html" } };

  const invoke = (channel, event, ...args) => Promise.resolve().then(() => handles.get(channel)(event, ...args));
  const emit = (channel, event, ...args) => listeners.get(channel)(event, ...args);

  const prepared = await invoke("servers:prepare-native", mainEvent, signedIn.hostId, "");
  assert.equal(prepared.ok, true);
  assert.ok(prepared.nativeBoardMount);

  emit("game:mounted", mainEvent, signedIn.hostId, prepared.nativeBoardMount);

  const key = { addonId: "sample", viewId: "map", addonVersion: registration.addonVersion };
  const opened = await invoke("native-board:open", mainEvent, key);
  assert.ok(opened?.id);
  assert.ok(redirects.some((entry) => entry.fn === "probeServer" && entry.redirect === "error"));
  assert.ok(redirects.some((entry) => entry.fn === "whoAmI" && entry.redirect === "error"));

  await invoke("native-board:send", mainEvent, opened.id, { odm: 1, type: "snapshot" });
  await invoke("native-board:layout", mainEvent, opened.id, { bounds: { x: 0, y: 0, width: 400, height: 300 }, occlusions: [], visible: true, scale: 1 });

  // Local session expires while the bundled game screen stays mounted.
  store.upsert({ ...storedServer, tokenExpiresAt: new Date(Date.now() - 1000).toISOString() });

  // Opening, sending, layout, wrong frame/window/iframe, and wrong child id remain refused.
  assert.equal(await invoke("native-board:open", mainEvent, key), null);
  await assert.rejects(() => invoke("native-board:send", mainEvent, opened.id, { odm: 1, type: "snapshot" }), /Refused/);
  await assert.rejects(() => invoke("native-board:layout", mainEvent, opened.id, { bounds: { x: 0, y: 0, width: 400, height: 300 }, occlusions: [], visible: true, scale: 1 }), /Refused/);
  await assert.rejects(() => invoke("native-board:close", otherFrameEvent, opened.id), /Refused/);
  await assert.rejects(() => invoke("native-board:close", iframeEvent, opened.id), /Refused/);
  await assert.rejects(() => invoke("native-board:close", secondWindowEvent, opened.id), /Refused/);
  await assert.rejects(() => invoke("native-board:close", mainEvent, "wrong-child-id"), /Refused/);

  // The still-attached owning frame must be allowed to close its own native child.
  await invoke("native-board:close", mainEvent, opened.id);
  assert.equal(fs.existsSync(closedMarker), true);

  // After unmounting, even close from that frame is refused.
  emit("game:mounted", mainEvent, "");
  await assert.rejects(() => invoke("native-board:close", mainEvent, opened.id), /Refused/);
});
