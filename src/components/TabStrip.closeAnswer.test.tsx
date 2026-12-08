import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";

import type { PaneInfo, SessionSnapshot, WorkspaceInfo } from "../../shared/protocol.ts";
import { AppLayoutContext, appLayoutOf } from "../lib/machineContext.tsx";
import { SettingsProvider } from "../lib/settings.ts";
import { TabStrip } from "./TabStrip.tsx";

const TUI = appLayoutOf({ version: "0.9.5", protocol: 22 });
const workspace: WorkspaceInfo = { workspace_id: "w1", label: "w1", active_tab_id: "t1", number: 1, tab_count: 1, pane_count: 1, focused: true, agent_status: "idle", worktree: null };
const pane = (tabId: string): PaneInfo => ({ pane_id: `${tabId}:p`, workspace_id: "w1", tab_id: tabId, terminal_id: `${tabId}:term`, revision: 1, focused: false, agent_status: "idle" });
const roster = (tabs: string[]): SessionSnapshot => ({
  protocol: 22, version: "test", workspaces: [{ ...workspace, tab_count: tabs.length, pane_count: tabs.length }], layouts: [], agents: [],
  tabs: tabs.map((tabId, index) => ({ tab_id: tabId, workspace_id: "w1", label: "", number: index + 1, pane_count: 1, focused: false, agent_status: "idle" })),
  panes: tabs.map(pane),
});

describe("a tab closed while it is open, answered after the strip moved on", () => {
  let page: Page;
  const browserGlobals = ["HTMLElement", "Element", "Node", "Event", "CustomEvent", "CSS", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"] as const;
  const saved = new Map(browserGlobals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let fetch: Mock<typeof globalThis.fetch>;
  // herdr's answers to the close requests, held until the test gives them
  let answers: Array<() => void>;
  let picked: string[];
  let onPick: (paneId: string) => void;

  beforeEach(() => {
    page = openPage();
    answers = [];
    picked = [];
    onPick = () => {};
    Object.defineProperties(page.window, {
      matchMedia: { configurable: true, writable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
      innerWidth: { configurable: true, value: 1280 },
      innerHeight: { configurable: true, value: 800 },
      requestAnimationFrame: { configurable: true, value: () => 1 },
      cancelAnimationFrame: { configurable: true, value: () => {} },
    });
    Object.defineProperty(page.window.document, "visibilityState", { configurable: true, value: "visible" });
    for (const key of browserGlobals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: page.window[key] });
    fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => {
      await new Promise<void>((answer) => answers.push(answer));
      return Response.json({});
    }, { preconnect: globalThis.fetch.preconnect }));
  });

  afterEach(async () => {
    fetch.mockRestore();
    await page.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const draw = (shown: SessionSnapshot | null, open: string) => page.render(shown && createElement(SettingsProvider, null, createElement(AppLayoutContext.Provider, { value: TUI },
    createElement(TabStrip, { snapshot: shown, workspace: shown.workspaces[0]!, selectedPane: pane(open), onSelectPane: (paneId: string) => { picked.push(paneId); onPick(paneId); }, onNewTab: () => {}, onNewTerminal: async () => {} }))));
  const pressDelete = (tabId: string) => act(async () => {
    const tab = page.one<HTMLButtonElement>(`[data-tab-id="${tabId}"]`);
    tab.focus();
    tab.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
  });
  const nextPick = () => new Promise<string>((resolve) => { onPick = resolve; });

  it("opens the tab beside the closed one once herdr answers", async () => {
    await draw(roster(["t1", "t2", "t3", "t4"]), "t3");
    await pressDelete("t3");
    expect(answers).toHaveLength(1);
    const pick = nextPick();
    await act(async () => { answers[0]!(); await pick; });
    expect(picked).toEqual(["t4:p"]);
  });

  it("leaves a newer pick alone when the closed tab's pane left the page before herdr answered", async () => {
    await draw(roster(["t1", "t2", "t3", "t4"]), "t3");
    await pressDelete("t3");
    // herdr publishes the removal before its answer: the open pane is gone, and the page takes this strip off
    await draw(null, "t3");
    // the page opens a tab again and the user picks the first one; then closes that too
    await draw(roster(["t1", "t2", "t4"]), "t1");
    await pressDelete("t1");
    expect(answers).toHaveLength(2);
    // the two answers come in order, and each close goes on through the same steps: the first is done before the second picks
    const pick = nextPick();
    await act(async () => { answers[0]!(); answers[1]!(); await pick; });
    expect(picked).toEqual(["t2:p"]);
  });
});
