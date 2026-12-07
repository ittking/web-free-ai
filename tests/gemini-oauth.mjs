import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";

export async function connectGemini(url, deploymentSecret, submitConsent) {
  const resource = new URL("/gemini/mcp", url).href;
  const issuer = new URL("/gemini", url).href;
  const callback = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-fkclaude-test";
  const unauthorized = await fetch(resource, { method: "POST" });
  assert.equal(unauthorized.status, 401);
  const challenge = unauthorized.headers.get("WWW-Authenticate");
  const metadataURL = new URL("/.well-known/oauth-protected-resource/gemini/mcp", url).href;
  assert.ok(challenge.includes(`resource_metadata="${metadataURL}"`));
  const metadata = await (await fetch(metadataURL)).json();
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [issuer]);
  const config = await (await fetch(new URL("/.well-known/oauth-authorization-server/gemini", url))).json();
  assert.equal(config.issuer, issuer);
  assert.deepEqual(config, await (await fetch(issuer + "/.well-known/oauth-authorization-server")).json());

  const register = (redirect_uri) => fetch(config.registration_endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirect_uri], token_endpoint_auth_method: "client_secret_post" }),
  });
  assert.equal((await register("https://oauth-redirect.googleusercontent.com.invalid/r/test")).status, 400);
  const registration = await register(callback);
  assert.equal(registration.status, 201);
  const { client_id, client_secret } = await registration.json();
  const verifier = randomBytes(32).toString("base64url");
  const state = randomUUID();
  const params = {
    client_id, redirect_uri: callback, response_type: "code", state, resource,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  };
  const consent = new URL(config.authorization_endpoint);
  consent.search = new URLSearchParams(params);
  const page = await fetch(consent);
  assert.equal(page.headers.get("Referrer-Policy"), "same-origin");
  assert.match(page.headers.get("Content-Security-Policy"), /form-action 'self'$/);
  const consentHtml = await page.text();
  const styleNonce = consentHtml.match(/<style nonce="([A-Za-z0-9_-]+)">/)[1];
  assert.ok(page.headers.get("Content-Security-Policy").includes(`style-src 'nonce-${styleNonce}'`));
  assert.match(consentHtml, /<img src="\/web-free-ai-icon\.png\?v=1"/);
  assert.match(consentHtml, /<form method="post" action="\/gemini\/oauth\/authorize">/);

  const post = (endpoint, fields, origin) => fetch(endpoint, {
    method: "POST", redirect: "manual", body: new URLSearchParams(fields),
    headers: origin ? { Origin: origin } : {},
  });
  const fields = { ...params, password: deploymentSecret };
  assert.equal((await post(config.authorization_endpoint, fields, "null")).status, 403);
  const wrongSecret = await post(config.authorization_endpoint, { ...fields, password: randomUUID() }, new URL(url).origin);
  assert.equal(wrongSecret.status, 403);
  const error = await wrongSecret.text();
  assert.match(error, /aria-invalid="true"/);
  assert.match(error, /role="alert">部署密钥不正确/);
  let next;
  if (submitConsent) {
    next = await submitConsent(consent, deploymentSecret, callback);
  } else {
    const approved = await post(config.authorization_endpoint, fields, new URL(url).origin);
    assert.equal(approved.status, 200);
    assert.equal(approved.headers.get("location"), null);
    assert.equal(approved.headers.get("Referrer-Policy"), "no-referrer");
    const html = await approved.text();
    assert.ok(!html.includes(deploymentSecret));
    next = new URL(html.match(/<a id="continue" href="([^"]+)"/)[1].replaceAll("&amp;", "&"));
  }
  assert.equal(next.origin + next.pathname, callback);
  assert.ok(next.searchParams.get("state") === state, "State mismatch");
  assert.equal(next.searchParams.get("iss"), issuer);
  const client = { client_id, client_secret };
  const exchange = {
    ...client, grant_type: "authorization_code", code: next.searchParams.get("code"),
    code_verifier: verifier, redirect_uri: callback, resource,
  };
  assert.equal((await post(config.token_endpoint, { ...exchange, resource: new URL("/mcp", url).href })).status, 400);
  assert.equal((await post(config.token_endpoint, { ...exchange, code_verifier: randomBytes(32).toString("base64url") })).status, 400);
  const attempts = await Promise.all([post(config.token_endpoint, exchange), post(config.token_endpoint, exchange)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 400]);
  const { access_token, refresh_token } = await attempts.find(r => r.ok).json();
  return { access_token, revoke: () => post(config.revocation_endpoint, { ...client, token: refresh_token }) };
}
