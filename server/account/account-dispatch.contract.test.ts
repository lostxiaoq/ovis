import { afterEach, expect, test } from "bun:test";
import { handleRequest, type ServerContext } from "../dispatch.ts";
import { ACCOUNT, createListedPc } from "./listed-pc.test-helpers.ts";
import { RELAY_CONTROLS, TAILSCALE_CONTROLS } from "../dispatch-routes.ts";
import { relayConnection } from "../relay/test-helpers.ts";
import { ask, phone } from "./pairing.test-helpers.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

test("R1/T37: signed-in listed row can Revoke a newer listing but not its older member", async () => {
  const { fixture, device, member, serverId, service } = await createListedPc(close => closes.push(close));
  const { accountRows, accountMailbox } = fixture.app.context.services;
  const newer = await phone();
  service.registerDevice(ACCOUNT, newer.spki, "Newer");
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const [target] = accountRows?.rowsByKey(newer.spki) ?? [];
  if (!target) throw new Error("Missing newer listing");
  const link = await relayConnection(fixture, { serverId });
  await link.auth(device);
  const revoke = (id: string) => ask(link, `/api/devices/${id}`, { method: "DELETE", body: {} });
  expect((await revoke(target.id)).status).toBe(204);
  expect(accountRows?.row(target.id)).toBeNull();
  const older = await revoke(member.id);
  expect([older.status, older.body.error?.code]).toEqual([403, "older_device"]);
  // R1: the refusal says where the older device can be removed
  expect(older.body.error?.message).toBe("removing an older device is done from that PC or from an older device");
});

async function listedDispatcher() {
  const { fixture, device, serverId } = await createListedPc(close => closes.push(close));
  const ctx: ServerContext = {
    ...fixture.app.context,
    peer: { kind: "relay", device: { id: device.id, label: "Laptop", role: "drive" }, key: device.publicKey, sessionId: "test", serverId },
    timeout() {}, requestIP: () => null, upgrade: () => false,
  };
  const request = (method: string, path: string) => handleRequest(new Request(`https://relay.ovis.invalid${path}`, {
    method, headers: { "x-herdr-machine": "1", "x-herdr-update": "1" }, ...(method === "POST" ? { body: "{}" } : {}),
  }), ctx);
  const rows = ctx.services.accountRows?.store();
  if (!rows) throw new Error("Listed PC has no account store");
  return { rows, device, request, fixture, serverId, ctx };
}

test("R3: a signed-in account row renames devices on this PC as a paired device does", async () => {
  const { fixture, device, member, serverId } = await createListedPc(close => closes.push(close));
  const link = await relayConnection(fixture, { serverId });
  await link.auth(device);
  const rename = (id: string) => ask(link, `/api/devices/${id}`, { method: "PATCH", body: { label: "Work laptop" } });
  const other = await rename(member.id);
  expect(other.status).toBe(200);
  expect(other.body).toMatchObject({ id: member.id, label: "Work laptop" });
  const own = await rename(device.id);
  expect(own.status).toBe(200);
  expect(own.body).toMatchObject({ id: device.id, label: "Work laptop", role: "drive" });
  const { accountMailbox, accountRows } = fixture.app.context.services;
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  expect(accountRows?.row(device.id)?.label).toBe("Work laptop");
});

test("P5: an account device sees the browser this PC runs for its agents as it sees a pane, and gives files to a tab it holds", async () => {
  const { rows, device, request } = await listedDispatcher();
  expect(rows.access(device.id)).toEqual({ ok: true });
  for (const [method, path] of [
    ["GET", "/api/browser/tabs"], ["GET", "/api/machines/local/browser/tabs"], ["GET", "/api/browser/tabs/T1/picture"],
    ["GET", "/api/browser/results"], ["GET", "/api/browser/results/R1"], ["POST", "/api/browser/tabs/T1/files"], ["PUT", "/api/browser/tabs/T1/files/0"],
  ] as const) {
    // this PC answers it runs no browser of its own
    const response = await request(method, path);
    expect({ method, path, code: (await response?.json())?.error?.code }).toEqual({ method, path, code: "no_server_browser" });
  }
  expect((await request("GET", "/api/browser/live"))?.status).not.toBe(403);
  // what the agents did in a browser, told by a PC whatever browser it drives for them
  for (const path of ["/api/browser/steps", "/api/machines/local/browser/steps"]) expect(await (await request("GET", path))?.json()).toEqual({ panes: [] });
});

test("R5, R6, R8: registered relay controls, introductions, the confirm page and the Tailscale controls refuse relayed callers at their handler guards", async () => {
  const { rows, device, request, ctx } = await listedDispatcher();
  expect(rows.access(device.id)).toEqual({ ok: true });
  for (const path of [...Object.values(RELAY_CONTROLS), "/api/account/introduce", "/api/account/confirm-page", ...Object.values(TAILSCALE_CONTROLS)]) {
    const response = await request("POST", path);
    expect(response?.status, path).toBe(403);
    const code = path === RELAY_CONTROLS.pairing || path === "/api/account/introduce" ? "account_required" : "local_required";
    expect(await response?.json(), path).toMatchObject({ error: { code } });
  }
  const peerPush = await handleRequest(new Request("https://relay.ovis.invalid/api/usage/peer", {
    method: "POST",
    headers: { "content-type": "application/json", "x-herdr-machine": "1" },
    body: JSON.stringify({
      pc: "Phone",
      accounts: [{ id: "claude", key_hash: "a".repeat(64), reading: { obs_id: "obs-phone-push", origin_pc: "Phone", age_ms: 1000, plan: null, windows: [{ kind: "session", scope: null, used_percent: 99, resets_at: null, starts_at: null }] } }],
    }),
  }), ctx);
  expect(peerPush?.status).toBe(403);
  expect(await peerPush?.json()).toMatchObject({ error: { code: "forbidden" } });
});

