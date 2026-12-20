// The admin panel: its sign-in client, its access to /admin/api, and the
// switch that sends /admin to it.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { ConfigError, loadConfig } from "../src/config.js";
import { User } from "../src/models/user.js";
import { CookieJar, createUser, follow, type Harness, request, startHarness, stopMongo, submitLogin } from "./helpers.js";

const SECRET = "panel-test-secret-0123456789abcdefghij";
const TOKEN = crypto.createHmac("sha256", SECRET).update("panel-api").digest("base64url");

describe("the admin panel", () => {
  let h: Harness;
  let dir: string;
  before(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "identity-panel-"));
    h = await startHarness({ env: { ADMIN_EMAILS: "owner@example.com", BACKUP_DIR: dir, PANEL_URL: "https://panel.example:50012", PANEL_CLIENT_SECRET: SECRET, PANEL_LIVE: "true" } });
    await createUser({ email: "owner@example.com", password: "owner-password-1", name: "Owner" });
    await createUser({ email: "member@example.com", password: "member-password-1", name: "Member" });
  });
  after(async () => {
    await h.close();
    await stopMongo();
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  const ask = (where: string, token: string | null, user?: string, init: { method?: string } = {}) =>
    request(null, `${h.issuer}${where}`, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(user ? { "x-panel-user": user } : {}) } });

  it("reads users and changes settings for somebody on the admin list, and nobody else", async () => {
    const users = await ask("/admin/api/users?q=member", TOKEN, "Owner@example.com");
    assert.equal(users.status, 200);
    assert.equal(((await users.json()) as { rows: { email: string }[] }).rows[0]!.email, "member@example.com");
    assert.equal((await ask("/admin/api/backups/drive/disconnect", TOKEN, "owner@example.com", { method: "POST" })).status, 200);

    for (const [token, user] of [[TOKEN, "member@example.com"], [TOKEN, "nobody@example.com"], [TOKEN, undefined], ["wrong", "owner@example.com"], [SECRET, "owner@example.com"], [null, "owner@example.com"]] as const) {
      assert.equal((await ask("/admin/api/users", token, user)).status, 401, `${token === TOKEN} ${user}`);
    }
    await User.updateOne({ email: "owner@example.com" }, { $set: { emailVerified: false } });
    assert.equal((await ask("/admin/api/users", TOKEN, "owner@example.com")).status, 401);
    await User.updateOne({ email: "owner@example.com" }, { $set: { emailVerified: true } });
  });

  it("sends /admin to the panel, with what Google Drive said", async () => {
    for (const [from, to] of [["/admin", "/"], ["/admin/users", "/users"], ["/admin/backups?drive=connected", "/backups?drive=connected"], ["/admin/anything//evil.example", "/"]]) {
      const r = await request(null, `${h.issuer}${from}`);
      assert.deepEqual([r.status, r.headers.get("location")], [303, `https://panel.example:50012${to}`], from);
    }
  });

  it("signs somebody in to the panel and tells it who they are", async () => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const redirect = "https://panel.example:50012/auth/callback";
    const auth = new URL("/auth", h.issuer);
    auth.search = new URLSearchParams({
      client_id: "pass-port-admin", response_type: "code", scope: "openid email", redirect_uri: redirect, state: "s", nonce: "n",
      code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    }).toString();
    const jar = new CookieJar();
    const page = await follow(jar, h.issuer, auth.href);
    assert.equal(page.status, 200);
    const landed = await submitLogin(h, jar, page, "owner@example.com", "owner-password-1");
    const code = landed.redirect?.searchParams.get("code");
    assert.ok(code, "the panel gets a code");
    const tokens = await fetch(`${h.issuer}/token`, {
      method: "POST",
      headers: { authorization: `Basic ${Buffer.from(`pass-port-admin:${SECRET}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier }),
    });
    const body = (await tokens.json()) as { id_token: string; refresh_token?: string };
    assert.equal(tokens.status, 200);
    const claims = JSON.parse(Buffer.from(body.id_token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    assert.deepEqual([claims.aud, claims.nonce, claims.email, claims.email_verified], ["pass-port-admin", "n", "owner@example.com", true]);
    assert.equal(body.refresh_token, undefined);
  });

  it("refuses half a set-up", () => {
    const env = { OIDC_ISSUER: "http://localhost:1", MONGODB_URI: "x" };
    assert.throws(() => loadConfig({ ...env, PANEL_URL: "https://p.example" }), ConfigError);
    assert.throws(() => loadConfig({ ...env, PANEL_URL: "https://p.example", PANEL_CLIENT_SECRET: "short" }), ConfigError);
    assert.equal(loadConfig(env).panel, null);
  });
});
