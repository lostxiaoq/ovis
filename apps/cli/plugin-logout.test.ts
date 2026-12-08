import { describe, expect, test } from "bun:test";
import { bytesToHex } from "@noble/hashes/utils.js";
import { importPublicKey } from "../../packages/mux/relay-e2ee.ts";
import { memberRow, pairingPc } from "../host/account/pairing.test-helpers.ts";
import { askRecovery } from "../host/account/recovery.ts";
import { leaveAccountListing, parseAccountStatusReply, runLogout, type LogoutIo } from "./plugin-logout.ts";

function io(options: { terminal?: boolean; answers?: string[]; platform?: NodeJS.Platform; unreachable?: boolean; writeError?: string } = {}) {
  const sent: { act: string }[] = [];
  const prompts: string[] = [];
  const out: string[] = [];
  const answers = [...(options.answers ?? [])];
  const value: Pick<LogoutIo, "out" | "terminal" | "platform" | "ask" | "send"> = {
    out: (text) => { out.push(text); },
    terminal: options.terminal ?? true,
    platform: options.platform ?? "linux",
    ask: async (question) => { prompts.push(question); out.push(question); return answers.shift() ?? ""; },
    send: async (request) => {
      if (options.unreachable) throw new Error("ENOENT");
      sent.push(request);
      return options.writeError ? { error: options.writeError } : { revoked: 2 };
    },
  };
  return { value, sent, prompts, text: () => out.join("") };
}

describe("ovis logout", () => {
  const inAccount = async () => ({ account: "acct_1", members: 2 });

  test("Revoke all, after a typed yes at a terminal, said as leaving the account", async () => {
    const at = io({ answers: ["yes"] });
    expect(await runLogout({ ...at.value, label: "desk", account: inAccount, leave: async () => false })).toBe(0);
    expect(at.sent).toEqual([{ act: "revoke_all" }]);
    expect(at.prompts).toEqual(["Leave the account? Type yes: "]);
    expect(at.text()).toContain("This PC (desk) is in Ovis account acct_1, with 2 devices of it.");
    expect(at.text()).toContain("Left. This PC is in no account; 2 devices were revoked.");
  });

  test("names the account in the short form ovis login uses, never its whole id", async () => {
    const at = io({ answers: ["no"] });
    await runLogout({ ...at.value, label: "desk", account: async () => ({ account: "acct_0123456789abcdef", members: 1 }), leave: async () => false });
    expect(at.text()).toContain("This PC (desk) is in Ovis account acct_0123456, with 1 device of it.");
    expect(at.text()).not.toContain("789abcdef");
  });

  test.each(["y", "", "YES please"])("%j is not yes: nothing is sent", async (answer) => {
    const at = io({ answers: [answer] });
    expect(await runLogout({ ...at.value, label: "desk", account: inAccount, leave: async () => false })).toBe(1);
    expect(at.sent).toEqual([]);
    expect(at.text()).toContain("Nothing was changed.");
  });

  test("without a terminal nothing is asked or sent", async () => {
    const at = io({ terminal: false });
    expect(await runLogout({ ...at.value, label: "desk", account: inAccount, leave: async () => false })).toBe(1);
    expect([at.sent, at.prompts]).toEqual([[], []]);
  });

  test("takes the PC off the account's list after the local leave, and says when that did not happen", async () => {
    const left: string[] = [];
    const at = io({ answers: ["yes"] });
    expect(await runLogout({ ...at.value, label: "desk", account: inAccount, leave: async (account) => { left.push(account); return at.sent.length === 1; } })).toBe(0);
    expect(left).toEqual(["acct_1"]);
    expect(at.text()).toContain("Taken off your account's list of PCs.");
    const kept = io({ answers: ["yes"] });
    expect(await runLogout({ ...kept.value, label: "desk", account: inAccount, leave: async () => false })).toBe(0);
    expect(kept.text()).toContain("Your account may still list this PC");
  });

  test("leaves the list only once the local leave went through", async () => {
    const left: string[] = [];
    for (const at of [io({ answers: ["no"] }), io({ answers: ["yes"], writeError: "log_unreadable" })]) {
      await runLogout({ ...at.value, label: "desk", account: inAccount, leave: async (account) => { left.push(account); return true; } });
    }
    expect(left).toEqual([]);
  });

  test("a PC in no account has nothing to leave", async () => {
    const at = io();
    expect(await runLogout({ ...at.value, label: "desk", account: async () => ({ account: null, members: 0 }), leave: async () => false })).toBe(0);
    expect(at.text()).toBe("This PC is in no Ovis account.\n");
    expect(at.sent).toEqual([]);
  });

  test("a refusal and an unanswered socket are failures", async () => {
    const refused = io({ answers: ["yes"], writeError: "log_unreadable" });
    expect(await runLogout({ ...refused.value, label: "desk", account: inAccount, leave: async () => false })).toBe(1);
    expect(refused.text()).toContain("Could not leave the account: log_unreadable");
    const away = io({ answers: ["yes"], unreachable: true });
    expect(await runLogout({ ...away.value, label: "desk", account: inAccount, leave: async () => false })).toBe(1);
    expect(away.text()).toContain("recovery socket");
  });

  test("Windows is sent to the app's Revoke all", async () => {
    const at = io({ platform: "win32" });
    expect(await runLogout({ ...at.value, label: "desk", account: inAccount, leave: async () => false })).toBe(1);
    expect(at.sent).toEqual([]);
  });

  test("passes the recovery socket's server id to leave", async () => {
    const seen: [string, string | null | undefined][] = [];
    const serverId = "a".repeat(32);
    const at = io({ answers: ["yes"] });
    expect(await runLogout({
      ...at.value, label: "desk",
      account: async () => ({ account: "acct_1", members: 1, serverId }),
      leave: async (account, id) => { seen.push([account, id]); return true; },
    })).toBe(0);
    expect(seen).toEqual([["acct_1", serverId]]);
  });
});

describe("leaveAccountListing", () => {
  const TARGET_ID = "a".repeat(32);
  const OTHER_ID = "b".repeat(32);

  test("uses pc_proof from the recovery socket without touching HTTP", async () => {
    let httpCalls = 0;
    const posted: { url: string; body: Record<string, unknown> }[] = [];
    const ok = await leaveAccountListing({
      account: "acct_1",
      service: "https://account.test",
      expectedServerId: TARGET_ID,
      proofFromSocket: async () => ({ server_id: TARGET_ID, challenge_id: "ch_1", proof: "sig_1" }),
      proofFromHttp: async () => { httpCalls++; return { server_id: OTHER_ID, challenge_id: "ch_2", proof: "sig_2" }; },
      postLeave: async (url, body) => { posted.push({ url, body: JSON.parse(body) }); return new Response(null, { status: 204 }); },
    });
    expect(ok).toBe(true);
    expect(httpCalls).toBe(0);
    expect(posted).toEqual([{
      url: `https://account.test/v1/pcs/${TARGET_ID}/leave`,
      body: { server_id: TARGET_ID, account: "acct_1", challenge_id: "ch_1", proof: "sig_1" },
    }]);
  });

  test("refuses to leave when HTTP fallback answers for a different server_id (#5608)", async () => {
    let posted = 0;
    const ok = await leaveAccountListing({
      account: "acct_1",
      service: "https://account.test",
      expectedServerId: TARGET_ID,
      proofFromSocket: async () => ({ error: "Invalid recovery action" }),
      proofFromHttp: async () => ({ server_id: OTHER_ID, challenge_id: "ch_other", proof: "sig_other" }),
      postLeave: async () => { posted++; return new Response(null, { status: 204 }); },
    });
    expect(ok).toBe(false);
    expect(posted).toBe(0);
  });

  test("refuses HTTP fallback when expectedServerId is unknown", async () => {
    let httpCalls = 0;
    let posted = 0;
    const ok = await leaveAccountListing({
      account: "acct_1",
      service: "https://account.test",
      expectedServerId: null,
      proofFromSocket: async () => ({ error: "Invalid recovery action" }),
      proofFromHttp: async () => { httpCalls++; return { server_id: OTHER_ID, challenge_id: "ch_other", proof: "sig_other" }; },
      postLeave: async () => { posted++; return new Response(null, { status: 204 }); },
    });
    expect(ok).toBe(false);
    expect(httpCalls).toBe(0);
    expect(posted).toBe(0);
  });

  test("allows HTTP fallback for an older server only when proof.server_id matches expectedServerId", async () => {
    const urls: string[] = [];
    const ok = await leaveAccountListing({
      account: "acct_1",
      service: "https://account.test",
      expectedServerId: TARGET_ID,
      proofFromSocket: async () => ({ error: "Invalid recovery action" }),
      proofFromHttp: async () => ({ server_id: TARGET_ID, challenge_id: "ch_1", proof: "sig_1" }),
      postLeave: async (url) => { urls.push(url); return new Response(null, { status: 204 }); },
    });
    expect(ok).toBe(true);
    expect(urls).toEqual([`https://account.test/v1/pcs/${TARGET_ID}/leave`]);
  });

  test.skipIf(process.platform === "win32")("acts on one server end-to-end even when HTTP points at a second Ovis server (#5608)", async () => {
    const account = "acct_split";
    const targetMember = await memberRow(account);
    const otherMember = await memberRow(account);
    const target = await pairingPc({ rows: [targetMember.row], server: { accountOpensAll: true } });
    const other = await pairingPc({ rows: [otherMember.row], server: { accountOpensAll: true } });
    try {
      const targetId = target.app.context.services.relay.currentIdentity()!.server_id;
      const otherId = other.app.context.services.relay.currentIdentity()!.server_id;
      expect(targetId).not.toBe(otherId);
      for (const pc of [target, other]) {
        const identity = pc.app.context.services.relay.currentIdentity()!;
        const listed = await pc.account.fetch(new Request(`https://account.test/v1/pcs/${identity.server_id}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${pc.account.issueToken(account)}`, "content-type": "application/json" },
          body: JSON.stringify({ label: "PC", public_key: bytesToHex(importPublicKey(identity.public_key)), relay: "wss://relay.test" }),
        }));
        expect(listed.ok).toBe(true);
      }

      let otherHttpHits = 0;
      const out: string[] = [];
      const send: LogoutIo["send"] = (request, timeoutSeconds) => askRecovery(target.stateDir, request, timeoutSeconds);
      const exitCode = await runLogout({
        platform: "linux",
        label: "preview",
        terminal: true,
        out: (text) => { out.push(text); },
        ask: async () => "yes",
        send,
        account: async () => parseAccountStatusReply(await send({ act: "account_status" }, 2)),
        leave: (acct, expectedServerId = null) => leaveAccountListing({
          account: acct,
          service: "https://account.test",
          expectedServerId,
          proofFromSocket: () => send({ act: "pc_proof" }, 15),
          // Simulates plugin settings PORT pointing at the other running Ovis server.
          proofFromHttp: async () => {
            otherHttpHits++;
            return await other.app.context.services.accountMailbox.listingProof();
          },
          postLeave: (url, body) => target.account.fetch(new Request(url, {
            method: "POST", headers: { "content-type": "application/json" }, body,
          })),
        }),
      });

      expect(exitCode).toBe(0);
      expect(out.join("")).toContain("Taken off your account's list of PCs.");
      expect(otherHttpHits).toBe(0);
      // Target server was both revoked and unlisted.
      expect(target.stored()).toHaveLength(0);
      expect(target.account.requests).toContain(`POST /v1/pcs/${targetId}/leave`);
      // The other server on the conflicting HTTP port was completely untouched.
      expect(other.devices.account()).toBe(account);
      expect(other.stored()).toHaveLength(1);
      expect(other.account.requests.filter((req) => req.includes("/leave"))).toEqual([]);
    } finally {
      await target.close();
      await other.close();
    }
  });
});
