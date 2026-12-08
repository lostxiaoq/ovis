/**
 * The connection map of Settings → PCs & devices is always there (owner, 2026-12-08): with nothing around this PC it
 * draws this PC alone and says, in the words the list says of no devices, that nothing is, and it keeps its place while
 * the PCs the list will draw are still being read. The page as Settings wires it, over the page's own PC facts (PagePcs).
 */
import { afterEach, beforeAll, beforeEach, expect, it, spyOn } from "bun:test";
import { act } from "react";

import type { PairedDevice } from "../../shared/access.ts";
import type { Machine } from "../../shared/machines.ts";
import { exportPublicKey, generateKeyPair } from "../../shared/relay-e2ee.ts";
import { deriveServerId } from "../../shared/relay-server-proof.ts";
import type { DesktopKeyPcs } from "../lib/account/desktopPcs.ts";
import type { MyPc } from "../lib/account/myPcs.ts";
import { translate } from "../lib/i18n.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { indexedDeviceStore, type SavedDevice } from "../lib/relay/device.ts";
import { installOtherPcs, OtherPcs } from "../lib/relay/otherPcs.ts";
import * as probes from "../lib/relay/pcStatus.ts";
import { sweepLocks } from "../lib/relay/pcSweepLocks.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import type { SecurityFacts } from "../lib/useAccess.ts";
import { PagePcs } from "./PagePcs.tsx";
import { createDeviceListStore, RelayOrbitMap, RelayOrbitStage } from "./RelayOrbitMap.tsx";
import { DevicesPage, MyPcRows } from "./SettingsDevicesPage.tsx";

const noop = () => {};
const host: Machine = { id: "local", server_id: "a".repeat(32), name: "Host", kind: "local", enabled: true, state: "connected", error: null, snapshot: null };
/** a check that reached the relay and found no PC: the row reads Off */
const off = { kind: "offline", reason: "pc", at: 1 } as const;
const gate = (pairing_gate: "open" | "closed") => ({ state: "known", summary: { pairing_gate, token_configured: false } }) as unknown as SecurityFacts;

const GLOBALS = ["ResizeObserver", "MutationObserver", "CSS", "Element", "HTMLElement", "SVGElement", "requestAnimationFrame", "__HERDR_TEST_HOOKS__", "__APP_VERSION__"] as const;
let page: Page;
let saved: Map<string, PropertyDescriptor | undefined>;
let fetch: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
/** GET /api/devices, answered by the test; any other request gets the 404 of a PC with no relay and no account */
let deviceReads: ((devices: PairedDevice[]) => void)[];

// the drawing's chunk is in before any test draws the map, as on a page drawn a second time
beforeAll(async () => { await RelayOrbitStage.preload(); });

beforeEach(() => {
  page = openPage();
  Object.defineProperty(page.window.navigator, "locks", { configurable: true, value: sweepLocks() });
  saved = new Map(GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "__HERDR_TEST_HOOKS__" ? false : name === "__APP_VERSION__" ? "0.5.15" : name === "requestAnimationFrame" ? page.window.requestAnimationFrame.bind(page.window) : page.window[name],
    });
  }
  deviceReads = [];
  fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (!url.pathname.endsWith("/api/devices")) return new Response(null, { status: 404 });
    return new Promise<Response>((resolve) => { deviceReads.push((devices) => resolve(Response.json({ devices }))); });
  }, { preconnect: globalThis.fetch.preconnect }));
});

afterEach(async () => {
  try {
    await page.close();
  } finally {
    fetch.mockRestore();
    for (const [name, was] of saved) {
      if (was) Object.defineProperty(globalThis, name, was);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

/** Waits for the page to reach a state, one turn of the promise queue at a time; gives up after a bounded number of turns. */
async function until(holds: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 5_000; turn++) {
    if (holds()) return;
    await act(async () => { await Promise.resolve(); });
  }
  throw new Error(`gave up waiting for ${what}`);
}

const card = () => page.container.querySelector<HTMLElement>('[data-testid="relay-orbit-map"]');
const summary = () => card()?.querySelector(".relay-orbit-summary")?.textContent ?? null;
/** What the drawing says at its foot while nothing is around this PC. */
const nothing = () => card()?.querySelector(".relay-orbit-empty")?.textContent ?? null;
const nodes = () => [...(card()?.querySelectorAll<SVGGElement>("[data-orbit-node]") ?? [])];
/** This PC in the middle of the drawing, by the name drawn under it. */
const centre = () => card()?.querySelector(".relay-orbit-center-core")?.parentElement?.querySelector(".relay-orbit-label")?.textContent ?? null;
/** What the list says of its devices while it has none to draw. */
const noDevices = () => page.container.querySelector(".devices-panel > .settings-hint:not([role])")?.textContent ?? null;
const listedPcs = () => Object.fromEntries([...page.container.querySelectorAll(".my-pcs li.devices-row")]
  .map((row) => [row.querySelector(".settings-label")?.firstChild?.textContent, row.querySelector(".settings-description")?.textContent]));
const drawnPcs = () => Object.fromEntries(nodes().map((node) => node.getAttribute("aria-label")!.split(", ", 2)));
const counted = (connected: number, total: number) => translate("en", "{connected} of {total} connected", { connected, total });

/** Settings → PCs & devices as the dialog draws it, on the page of the PC `machines` lists first. */
const settingsPage = (machines: readonly Machine[], security: SecurityFacts, desktop?: DesktopKeyPcs) => (
  <SettingsProvider><PagePcs machines={machines} desktop={desktop} shown>
    <div className="settings-dialog">
      <DevicesPage auth={null} security={security} onSignOut={null} onRevokedAll={noop} machines={machines} pcSettings={null} pcSettingsError={null}
        onPcSettings={noop} openAddPc={noop} connectPc={noop} onHome={noop} onShowDevicesFromSearch={noop} />
    </div>
  </PagePcs></SettingsProvider>
);
async function noDevicesRead(): Promise<void> {
  await until(() => deviceReads.length > 0, "the list to read its devices");
  await act(async () => { for (const answer of deviceReads.splice(0)) answer([]); });
  await until(() => noDevices() !== null, "the list to say it has no devices");
}

it.each([
  ["whose gate is closed", "closed"],
  ["that says nothing was ever paired with it", "open"],
] as const)("draws this PC alone on the page of a PC %s, and says what the list says of no devices", async (_name, pairingGate) => {
  await page.render(settingsPage([host], gate(pairingGate)));
  // before the devices are read the place is taken, with this PC in it
  expect([card() !== null, nodes().length, centre()]).toEqual([true, 0, host.name]);

  await noDevicesRead();
  expect({ says: nothing(), counts: summary(), nodes: nodes().length, centre: centre() }).toEqual({ says: noDevices(), counts: "", nodes: 0, centre: host.name });
});

it("keeps the map while the account's PCs are still being read, then draws them all Off as their rows in the list say", async () => {
  const pcs = ["Lab", "Den"].map((name, index): MyPc => ({ server_id: (index === 0 ? "b" : "c").repeat(32), name, listed: true, joined: true, paired: false, linked: false, offline: true, outdated: false, added_at: null, last_seen_at: null }));
  // the desktop window's own PCs, as it checked them: every one off, so none is a tree of the roster
  const ownWindow = (listed: readonly MyPc[]): DesktopKeyPcs => ({
    account: "acct", pcs: listed, signInAgain: null, accountOff: new Set(listed.map((pc) => pc.server_id)),
    status: new Map(listed.map((pc) => [pc.server_id, off])), failures: new Map(), remove: noop, restore: noop, recheck: noop,
  });
  // this PC answers for its devices at once; the account's PCs come over the network after them
  await page.render(settingsPage([host], gate("closed"), ownWindow([])));
  await noDevicesRead();
  expect({ says: nothing(), nodes: nodes().length, centre: centre() }).toEqual({ says: noDevices(), nodes: 0, centre: host.name });

  await page.render(settingsPage([host], gate("closed"), ownWindow(pcs)));
  expect(Object.keys(listedPcs()).sort()).toEqual(["Den", "Lab"]);
  expect(drawnPcs()).toEqual(listedPcs());
  expect(nodes().map((node) => node.querySelector(".relay-orbit-status")?.getAttribute("data-state"))).toEqual(["offline", "offline"]);
  expect([summary(), nothing()]).toEqual([counted(0, 2), null]);
});

it("keeps the map on the hosted page of a signed-out browser while its saved pairings are read, then draws the saved PC that is off as its row says", async () => {
  const here = "d".repeat(32);
  page.window.history.replaceState({}, "", `/s/${here}/`);
  document.head.insertAdjacentHTML("beforeend", '<meta name="ovis-shell" content="relay">');
  const pair = generateKeyPair();
  const den = { server_id: deriveServerId(pair.publicKey), server_public_key: exportPublicKey(pair.publicKey), device_id: "device-1", name: "Den", relay: "wss://relay.example" } as SavedDevice;
  const pairings = Promise.withResolvers<SavedDevice[]>();
  const savedPairings = spyOn(indexedDeviceStore, "list").mockReturnValue(pairings.promise);
  const probe = spyOn(probes, "checkPc").mockResolvedValue(off);
  // signed out: the hosted page has no account to read, only this browser's own pairings
  const others = new OtherPcs({ hidden: () => false, onVisibility: () => noop, setTimeout: () => noop, storage: null, foldKey: (key) => key,
    open: async () => { throw Error("a PC that is off is not opened"); }, events: () => noop });
  installOtherPcs(others);
  const roster: Machine[] = [{ ...host, server_id: here }];
  const devices = createDeviceListStore();
  try {
    await page.render(<SettingsProvider><PagePcs machines={roster} shown>
      <RelayOrbitMap machines={roster} devices={devices} relayStatus={null} watching={false} guest={false} selectedTarget={null} onSelectTarget={noop} />
      <MyPcRows machines={roster} accountPcs={null} accountReachable onAccountChanged={noop} relayKey="" watching={false} onSetup={noop} />
    </PagePcs></SettingsProvider>);
    // the PC's devices are read as none before this browser has read its own pairings
    await act(async () => { devices.set([]); });
    expect([card() !== null, nothing() !== null, nodes().length, centre()]).toEqual([true, true, 0, host.name]);

    await act(async () => { pairings.resolve([den]); });
    await until(() => page.container.querySelector('.my-pcs li.devices-row[data-pc-state="off"]') !== null, "the saved PC's row to read Off");
    expect(Object.keys(listedPcs())).toEqual(["Den"]);
    expect(drawnPcs()).toEqual(listedPcs());
    expect([summary(), nothing()]).toEqual([counted(0, 1), null]);
  } finally {
    await page.render(null);
    installOtherPcs(null);
    others.dispose();
    probe.mockRestore();
    savedPairings.mockRestore();
  }
});
