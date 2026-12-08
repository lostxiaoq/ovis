import { afterEach, expect, test } from "bun:test";
import { accountDeviceId } from "../../shared/account-records.ts";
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
  const no = service.registerDevice(ACCOUNT, parent.spki, "Parent");
  service.registerDevice(ACCOUNT, browser.spki, "Browser");
  service.registerDevice(ACCOUNT, tablet.spki, "Tablet");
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
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    const root = devices.addAccountDevice({ id: accountDeviceId(serverId, parent.spki), label: "Parent", key: parent.spki, role: "drive", account: ACCOUNT, addedBy: member.id });
    const child = devices.pairRelayApproved("Browser", browser.spki, { path: "account", addedBy: root.id });
    expect(child).not.toBeNull();
    expect(devices.linkAccountKey(child!.device.id, browser.spki, browser.spki, ACCOUNT)).not.toBeNull();
    const grandchild = devices.pairRelayApproved("Tablet", tablet.spki, { path: "account", addedBy: child!.device.id });
    expect(grandchild).not.toBeNull();
    const link = await relayConnection(fixture, { serverId });
    const credentials = { id: child!.device.id, publicKey: browser.spki, keys: browser.keys };
    expect(await bounded(Promise.race([link.auth(credentials, [ACCOUNT_OPENS_ALL_FEATURE]), link.serverError]))).toMatchObject({ device_id: credentials.id });
    pcs.push({ devices, accountMailbox, root, link, credentials });
  }
  removed = true;
  for (const { devices, accountMailbox, root, link, credentials } of pcs) {
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(devices.has(root.id)).toBe(false);
    expect(devices.has(credentials.id)).toBe(!compromised);
    expect(devices.isTombstoned(browser.spki)).toBe(compromised);
    expect(devices.isTombstoned(tablet.spki)).toBe(compromised);
    if (compromised) expect(await bounded(link.serverError)).toBe("auth_revoked");
    else expect((await link.open("/api/devices").response).status).toBe(200);
  }
});
