import { afterEach, expect, spyOn, test } from "bun:test";
import { accountDeviceId, newRecordId, signAccountRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { ACCOUNT_OPENS_ALL_FEATURE } from "../../shared/relay-mux.ts";
import { bounded, relayAccountFixture, relayConnection } from "../relay/test-helpers.ts";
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
    if (!screen || !unrelated || !peer || !redeemed) throw new Error("Independent pairing missing");
    const link = await relayConnection(fixture, { serverId });
    const credentials = { id: child!.device.id, publicKey: browser.spki, keys: browser.keys };
    expect(await bounded(Promise.race([link.auth(credentials, [ACCOUNT_OPENS_ALL_FEATURE]), link.serverError]))).toMatchObject({ device_id: credentials.id });
    pcs.push({ devices, accountMailbox, root, link, credentials, signedId, kept: [member.id, screen.device.id, unrelated.device.id, peer.device.id, redeemed.device.id] });
  }
  const second = pcs[1]!;
  expect(second.devices.removeAccountKey(parent.spki, ACCOUNT, { id: newRecordId(), issuedAt: new Date().toISOString() })).toBe(true);
  expect(second.devices.has(second.root.id)).toBe(false);
  removed = true;
  for (const { devices, accountMailbox, root, link, credentials, signedId, kept } of pcs) {
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(devices.has(root.id)).toBe(false);
    expect(devices.has(credentials.id)).toBe(!compromised);
    expect(devices.isTombstoned(browser.spki)).toBe(compromised);
    expect(devices.isTombstoned(tablet.spki)).toBe(compromised);
    expect(devices.has(signedId)).toBe(!compromised);
    for (const id of kept) expect(devices.has(id)).toBe(true);
    if (compromised) expect(await bounded(link.serverError)).toBe("auth_revoked");
    else expect((await link.open("/api/devices").response).status).toBe(200);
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
  service.registerDevice(ACCOUNT, child.spki, "Child");
  const { devices, accountMailbox } = fixture.app.context.services;
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const paired = devices.pairRelayApproved("Child", child.spki, { path: "account", addedBy: member.id });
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
