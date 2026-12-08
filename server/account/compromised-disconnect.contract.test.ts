import { afterEach, expect, spyOn, test } from "bun:test";
import { accountDeviceId, newRecordId, signAccountRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { ACCOUNT_OPENS_ALL_FEATURE } from "../../shared/relay-mux.ts";
import { bounded, relayAccountFixture, relayConnection, relayDevice, relayFixture } from "../relay/test-helpers.ts";
import { handleDeviceRequest } from "../devices.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

test.each([false, true])("one snapshot disconnects the phone on both PCs; cascade requested: %p", async compromised => {
  const service = new FakeAccountService();
  service.opensAll = true;
  const parent = await phone(), browser = await phone(), tablet = await phone();
  const signed = await phone(), sibling = await phone(), byCode = await phone();
  const no = service.registerDevice(ACCOUNT, parent.spki, "Parent");
  service.registerDevice(ACCOUNT, browser.spki, "Browser");
  service.registerDevice(ACCOUNT, tablet.spki, "Tablet");
  for (const device of [signed, sibling, byCode]) service.registerDevice(ACCOUNT, device.spki, "Device");
  let removed = false;
  const fetch = async (request: Request) => {
    const response = await service.fetch(request);
    if (!removed || !response.ok || !request.url.endsWith("/v1/pc/snapshot")) return response;
    const page = await response.json();
    return Response.json({ ...page, devices: page.devices.filter((d: { no: number }) => d.no !== no),
      removed: [{ key: parent.spki, no }], ...(compromised ? { compromised: [no] } : {}) });
  };
  const pcs = [];
  for (let i = 0; i < 2; i++) {
    const { fixture, member } = await relayAccountFixture("drive", ACCOUNT, { accountOpensAll: true, accountService: { url: "https://account.test", fetch } });
    closes.push(() => fixture.close());
    const serverId = await registerSnapshotPc(service, fixture);
    const { devices, accountMailbox } = fixture.app.context.services;
    service.registerDevice(ACCOUNT, member.publicKey, "Owner");
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    const root = devices.addAccountDevice({ id: accountDeviceId(serverId, parent.spki), label: "Parent", key: parent.spki, role: "drive", account: ACCOUNT, addedBy: member.id });
    const child = devices.pairRelayApproved("Browser", browser.spki, { path: "account", addedBy: root.id });
    expect(child).not.toBeNull();
    expect(devices.linkAccountKey(child!.device.id, browser.spki, browser.spki, ACCOUNT)).not.toBeNull();
    const grandchild = devices.pairRelayApproved("Tablet", tablet.spki, { path: "account", addedBy: child!.device.id });
    expect(grandchild).not.toBeNull();
    const signedId = accountDeviceId(serverId, signed.spki);
    const record = await signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key: signed.spki, signer: parent.spki,
      role: "drive", label: "Signed add", issued_at: new Date().toISOString(), id: newRecordId() }, parent.keys.privateKey);
    devices.addAccountDevice({ id: signedId, key: signed.spki, label: record.label, role: record.role, account: ACCOUNT, addedBy: root.id, record });
    const screen = devices.pairRelayApproved("Screen", (await phone()).spki, { path: "code" });
    const unrelated = devices.pairRelayApproved("Sibling", sibling.spki, { path: "account", addedBy: member.id });
    const peer = devices.pairRelayApproved("Peer PC", (await phone()).spki, { path: "vouched", addedBy: root.id });
    const code = devices.startPairing(Date.now(), { remote: true, startedBy: root.id, memberRequired: true });
    const redeemed = devices.pairRelay(code.code, "Code only", byCode.spki);
    const localKey = (await phone()).spki;
    const localCode = devices.startPairing(Date.now(), { remote: true, startedBy: root.id, memberRequired: true });
    const localPair = devices.pairRelay(localCode.code, "Local code redemption", localKey);
    expect(localPair).not.toBeNull();
    if (!screen || !unrelated || !peer || !redeemed) throw new Error("Independent pairing missing");
    const link = await relayConnection(fixture, { serverId });
    const credentials = { id: child!.device.id, publicKey: browser.spki, keys: browser.keys };
    expect(await bounded(Promise.race([link.auth(credentials, [ACCOUNT_OPENS_ALL_FEATURE]), link.serverError]))).toMatchObject({ device_id: credentials.id });
    pcs.push({ devices, accountMailbox, root, link, credentials, localKey, kept: [signedId, member.id, screen.device.id, unrelated.device.id, peer.device.id, redeemed.device.id] });
  }
  const second = pcs[1]!;
  expect(second.devices.removeAccountKey(parent.spki, ACCOUNT, { id: newRecordId(), issuedAt: new Date().toISOString() })).toBe(true);
  expect(second.devices.has(second.root.id)).toBe(false);
  removed = true;
  for (const { devices, accountMailbox, root, link, credentials, localKey, kept } of pcs) {
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(devices.has(root.id)).toBe(false);
    expect(devices.has(credentials.id)).toBe(true);
    for (const key of [browser.spki, tablet.spki, signed.spki, byCode.spki]) expect(devices.isTombstoned(key)).toBe(false);
    expect(devices.isTombstoned(localKey)).toBe(compromised);
    for (const id of kept) expect(devices.has(id)).toBe(true);
    expect((await link.open("/api/devices").response).status).toBe(200);
  }
});

test("a descendant revoke failure does not keep the compromised root's session open", async () => {
  const service = new FakeAccountService();
  service.opensAll = true;
  const { fixture, member } = await relayAccountFixture("drive", ACCOUNT, { accountOpensAll: true,
    accountService: { url: "https://account.test", fetch: service.fetch } });
  closes.push(() => fixture.close());
  const serverId = await registerSnapshotPc(service, fixture);
  const no = service.registerDevice(ACCOUNT, member.publicKey, "Root");
  const child = await phone();
  const { devices, accountMailbox } = fixture.app.context.services;
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const code = devices.startPairing(Date.now(), { remote: true, startedBy: member.id, memberRequired: true });
  const paired = devices.pairRelay(code.code, "Child", child.spki);
  expect(paired).not.toBeNull();
  const link = await relayConnection(fixture, { serverId });
  expect(await bounded(link.auth(member))).toMatchObject({ device_id: member.id });
  const list = { account: ACCOUNT, version: 3, snapshot: "f".repeat(32), devices: [],
    removed: [{ key: member.publicKey, no }], compromised: [no] };
  const revoke = spyOn(devices, "revoke").mockImplementationOnce(() => { throw new Error("Child revoke unavailable"); });
  try {
    expect(() => devices.dropListedRemoved(list)).toThrow("Child revoke unavailable");
    expect(revoke).toHaveBeenCalledWith(paired!.device.id);
    expect(devices.has(member.id)).toBe(false);
    expect(await bounded(link.serverError)).toBe("auth_revoked");
  } finally { revoke.mockRestore(); }
  devices.dropListedRemoved(list);
  expect(devices.isTombstoned(child.spki)).toBe(true);
});

test.each([false, true])("an accountless PC revokes a device locally; include its code pairings: %p", async compromised => {
  const pc = relayFixture(false, { accountService: { url: "off" } });
  closes.push(() => pc.close());
  const root = await relayDevice(pc), other = await relayDevice(pc);
  const { devices } = pc.app.context.services;
  const invite = (by: string) => devices.startPairing(Date.now(), { remote: true, startedBy: by, memberRequired: false }).code;
  const browser = await phone();
  const child = devices.pairRelay(invite(root.id), "Browser", browser.spki)!.device;
  const grandchild = devices.pair(invite(child.id), "Cookie browser", "drive")!;
  const link = await relayConnection(pc);
  expect(await bounded(link.auth({ id: child.id, publicKey: browser.spki, keys: browser.keys }))).toMatchObject({ device_id: child.id });
  const path = `/api/devices/${root.id}${compromised ? "/revoke-compromised" : ""}`;
  const request = () => new Request(`http://localhost${path}`, { method: compromised ? "POST" : "DELETE",
    headers: { origin: "http://localhost", "x-herdr-machine": "1" } });
  if (compromised) {
    expect((await handleDeviceRequest(request(), path, devices, { level: "full", role: "drive", via: "relay", device: { id: other.id, label: "Other", role: "drive" } }, other.publicKey)).status).toBe(403);
    expect(devices.has(root.id)).toBe(true);
  }
  const response = await handleDeviceRequest(request(), path, devices, { level: "full", role: "drive", via: "local" }, null, undefined, false, undefined, true);
  expect(response.status).toBe(204);
  expect(devices.has(root.id)).toBe(false);
  expect(devices.has(other.id)).toBe(true);
  expect(devices.isTombstoned(browser.spki)).toBe(compromised);
  expect(devices.match(grandchild.token) === null).toBe(compromised);
  if (compromised) expect(await bounded(link.serverError)).toBe("auth_revoked");
  else expect((await link.open("/api/devices").response).status).toBe(200);
});

test.each(["here", "snapshot", "ordinary snapshot"])("a PC that later joins the account protects registered keys also paired locally: %s", async mode => {
  const service = new FakeAccountService();
  service.opensAll = true;
  let offline = false, offlineReads = 0;
  const pc = relayFixture(false, { token: "fixture", accountOpensAll: true, accountService: { url: "https://account.test", fetch: req => {
    if (offline) { offlineReads++; throw new Error("No account service"); }
    return service.fetch(req);
  } } });
  closes.push(() => pc.close());
  const { devices, accountMailbox, accountRows } = pc.app.context.services;
  const root = await relayDevice(pc), registered = await phone(), local = await phone();
  const pair = (key: string) => devices.pairRelay(devices.startPairing(Date.now(), { remote: true, startedBy: root.id, memberRequired: false }).code, "Browser", key)!.device;
  const independent = pair(registered.spki), dependent = pair(local.spki);
  expect(devices.linkAccountKey(root.id, root.publicKey, root.publicKey, ACCOUNT)).not.toBeNull();
  await registerSnapshotPc(service, pc);
  const rootNo = service.registerDevice(ACCOUNT, root.publicKey, "Root");
  const no = service.registerDevice(ACCOUNT, registered.spki, "Registered");
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  // A local credential shadows the account's copy. The registration is still on the whole list.
  expect(accountRows?.rowsByKey(registered.spki)).toHaveLength(0);
  if (mode === "here") {
    offline = true;
    const base = `http://127.0.0.1:${pc.app.port}`;
    const headers = { authorization: "Bearer fixture", origin: base, "x-herdr-machine": "1" };
    const list = await (await fetch(`${base}/api/devices`, { headers })).json();
    expect(list.devices.find((d: { id: string }) => d.id === root.id)).toMatchObject({ revoke_compromised: true });
    expect((await fetch(`${base}/api/devices/${root.id}/revoke-compromised`, { method: "POST", headers })).status).toBe(204);
    expect(offlineReads).toBe(0);
  } else {
    devices.dropListedRemoved({ account: ACCOUNT, version: 3, snapshot: "e".repeat(32), devices: [
      { key: registered.spki, label: "Registered", no, eligible: true }], removed: [{ key: root.publicKey, no: rootNo }],
      ...(mode === "snapshot" ? { compromised: [rootNo] } : {}) });
  }
  expect(devices.has(root.id)).toBe(false);
  expect(devices.has(independent.id)).toBe(true);
  expect(devices.isTombstoned(registered.spki)).toBe(false);
  expect(devices.has(dependent.id)).toBe(mode === "ordinary snapshot");
  expect(devices.isTombstoned(local.spki)).toBe(mode !== "ordinary snapshot");
});
