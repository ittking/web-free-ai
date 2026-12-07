import { base64url, digest, json, matchesSecret, readBody } from "./http.mjs";
import { consentPage, geminiReturnPage } from "./oauth-page.mjs";

const scope = "mcp";
const prefix = "/gemini";
export const geminiMcpPath = prefix + "/mcp";
const authorizePath = prefix + "/oauth/authorize";
const registerPath = prefix + "/oauth/register";
const tokenPath = prefix + "/oauth/token";
const revokePath = prefix + "/oauth/revoke";
const resourceMetadata = "/.well-known/oauth-protected-resource" + geminiMcpPath;
const serverMetadata = new Set([
  "/.well-known/oauth-authorization-server" + prefix,
  prefix + "/.well-known/oauth-authorization-server",
]);
const oauthRoutes = new Set([resourceMetadata, ...serverMetadata, authorizePath, registerPath, tokenPath, revokePath]);
const authMethods = ["client_secret_post", "client_secret_basic", "none"];
const grants = ["authorization_code", "refresh_token"];
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const challengePattern = /^[A-Za-z0-9_-]{43}$/;
const accessTTL = 3600;
const refreshTTL = 30 * 86400;
const clientTTL = 365 * 86400;
const canonicalResource = (url) => new URL(geminiMcpPath, url).href;
const issuer = (url) => new URL(prefix, url).href;
const credential = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const hash = async (value) => base64url(await digest(value));
const clientKey = (id) => "client:" + id;
const fail = (error, error_description, status = 400) => json({ error, error_description }, status);

export const isOAuthRoute = (path) => oauthRoutes.has(path);
export function mcpChallenge(url, invalidToken) {
  return `Bearer resource_metadata="${new URL(resourceMetadata, url).href}", scope="${scope}"` +
    (invalidToken ? ', error="invalid_token"' : "");
}

function validRedirect(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.href === value && url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash &&
      /^oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com$/.test(url.hostname) &&
      /^\/[ar]\/[A-Za-z0-9._~-]+$/.test(url.pathname) && !url.search;
  } catch {
    return false;
  }
}

function validResource(params, url) {
  const resources = params.getAll("resource");
  return resources.length === 0 || (resources.length === 1 && resources[0] === canonicalResource(url));
}

async function register(request, state) {
  const data = JSON.parse(await readBody(request, 16_384));
  const method = data?.token_endpoint_auth_method ?? "client_secret_basic";
  const redirects = data?.redirect_uris;
  if (!Array.isArray(redirects) || redirects.length < 1 || redirects.length > 10 || !redirects.every(validRedirect)) {
    return fail("invalid_redirect_uri", "Use a registered Google OAuth callback.");
  }
  if (!authMethods.includes(method)) return fail("invalid_client_metadata", "Unsupported token authentication method.");
  const id = "fkclaude-" + credential();
  const secret = method === "none" ? null : credential();
  const value = { redirects, method, secretHash: secret && await hash(secret) };
  if (!await state.oauth("store", { key: clientKey(id), kind: "client_pending", value, ttl: 600 })) {
    return fail("temporarily_unavailable", "Client registration capacity reached.", 503);
  }
  return json({
    client_id: id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: Math.floor(Date.now() / 1000) + clientTTL } : {}),
    redirect_uris: redirects,
    token_endpoint_auth_method: method,
    grant_types: grants,
    response_types: ["code"],
  }, 201);
}

async function authorize(request, url, state, key) {
  const posted = request.method === "POST";
  if (posted && request.headers.get("Origin") !== url.origin) return fail("invalid_request", "Origin rejected.", 403);
  const params = posted ? await form(request) : url.searchParams;
  if (!params || url.search.length > 8192 || new Set(params.keys()).size !== params.size) return fail("invalid_request");
  const clientId = params.get("client_id");
  const redirect = params.get("redirect_uri");
  const challenge = params.get("code_challenge");
  const client = clientId && (await state.oauth("get", { key: clientKey(clientId), kind: "client_pending" }) ??
    await state.oauth("get", { key: clientKey(clientId), kind: "client" }));
  if (!client?.redirects.includes(redirect) || params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" || !challengePattern.test(challenge ?? "") ||
      (params.has("scope") && !["", scope].includes(params.get("scope"))) || !validResource(params, url)) {
    return fail("invalid_request", "Check the registered redirect, scope, resource and S256 PKCE parameters.");
  }
  if (!posted) return consentPage(params, authorizePath);
  const password = params.get("password");
  params.delete("password");
  if (!await matchesSecret(password, key)) return consentPage(params, authorizePath, true);
  const code = credential();
  const approved = await state.oauth("approve", {
    clientKey: clientKey(clientId), clientTTL,
    code: { key: await hash(code), kind: "code", value: { clientId, redirect, challenge }, ttl: 120 },
  });
  if (!approved) return fail("invalid_client", "Registration expired. Reconnect from Gemini.");

  const next = new URL(redirect);
  next.searchParams.set("code", code);
  if (params.has("state")) next.searchParams.set("state", params.get("state"));
  next.searchParams.set("iss", issuer(url));
  return geminiReturnPage(next);
}

async function form(request) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") return null;
  return new URLSearchParams(await readBody(request, 16_384));
}

async function authenticateClient(request, params, state) {
  const auth = request.headers.get("Authorization");
  let id = params.get("client_id");
  let secret = params.get("client_secret");
  let method = secret === null ? "none" : "client_secret_post";
  if (auth) {
    if (params.has("client_secret") || !auth.startsWith("Basic ") || auth.length > 1024) return null;
    try {
      const decoded = atob(auth.slice(6));
      const separator = decoded.indexOf(":");
      if (separator < 1) return null;
      const basicId = decodeURIComponent(decoded.slice(0, separator));
      if (id && id !== basicId) return null;
      id = basicId;
      secret = decodeURIComponent(decoded.slice(separator + 1));
      method = "client_secret_basic";
    } catch {
      return null;
    }
  }
  if (!id) return null;
  const client = await state.oauth("get", { key: clientKey(id), kind: "client" });
  if (!client || client.method !== method) return null;
  if (client.secretHash && (!secret || secret.length > 1024 ||
      !await matchesSecret(await hash(secret), client.secretHash))) return null;
  return id;
}

async function tokenRequest(request, url, state, revoke) {
  const params = await form(request);
  if (!params || new Set(params.keys()).size !== params.size || !validResource(params, url)) return fail("invalid_request");
  const clientId = await authenticateClient(request, params, state);
  if (!clientId) return fail("invalid_client", "Invalid OAuth client.", 401);
  if (revoke) {
    const value = params.get("token");
    if (!value) return fail("invalid_request");
    await state.oauth("revoke", { clientId, key: await hash(value) });
    return new Response(null, { headers: { "Cache-Control": "no-store" } });
  }
  const grant = params.get("grant_type");
  if (!grants.includes(grant)) return fail("unsupported_grant_type");
  if (params.has("scope") && params.get("scope") !== scope) return fail("invalid_scope");
  const isCode = grant === "authorization_code";
  const source = params.get(isCode ? "code" : "refresh_token");
  const verifier = params.get("code_verifier");
  if (!source || (isCode && !verifierPattern.test(verifier ?? ""))) return fail("invalid_grant");
  const access = credential();
  const refresh = isCode ? credential() : source;
  const exchanged = await state.oauth("exchange", {
    key: await hash(source), kind: isCode ? "code" : "refresh", clientId,
    redirect: params.get("redirect_uri"), challenge: isCode ? await hash(verifier) : null,
    access: { key: await hash(access), kind: "access", value: { clientId }, ttl: accessTTL },
    refresh: { key: await hash(refresh), kind: "refresh", value: { clientId }, ttl: refreshTTL, grantId: crypto.randomUUID() },
  });
  if (!exchanged) return fail("invalid_grant");
  return json({ access_token: access, token_type: "Bearer", expires_in: accessTTL, refresh_token: refresh, scope });
}

export async function oauthAccess(token, state) {
  return challengePattern.test(token ?? "") && !!await state.oauth("get", { key: await hash(token), kind: "access" });
}

export async function handleOAuth(request, url, state, secret) {
  const { pathname } = url;
  const discovery = pathname === resourceMetadata || serverMetadata.has(pathname);
  if (request.method === "GET" && discovery) {
    const endpoint = (path) => new URL(path, url).href;
    return json(serverMetadata.has(pathname) ? {
      issuer: issuer(url),
      authorization_endpoint: endpoint(authorizePath),
      token_endpoint: endpoint(tokenPath),
      revocation_endpoint: endpoint(revokePath),
      registration_endpoint: endpoint(registerPath),
      response_types_supported: ["code"],
      grant_types_supported: grants,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: authMethods,
      revocation_endpoint_auth_methods_supported: authMethods,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: [scope],
    } : {
      resource: canonicalResource(url),
      authorization_servers: [issuer(url)],
      bearer_methods_supported: ["header"],
      scopes_supported: [scope],
      resource_name: "web-free-ai",
    });
  }
  try {
    if (pathname === authorizePath && ["GET", "POST"].includes(request.method)) {
      return await authorize(request, url, state, secret);
    }
    if (request.method === "POST") {
      if (pathname === registerPath) return await register(request, state);
      if (pathname === tokenPath || pathname === revokePath) {
        return await tokenRequest(request, url, state, pathname === revokePath);
      }
    }
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return fail("invalid_request");
    if (error instanceof RangeError) return fail("invalid_request", "Request too large.", 413);
    throw error;
  }
  return new Response(null, { status: 405, headers: { Allow: discovery ? "GET" : pathname === authorizePath ? "GET, POST" : "POST" } });
}
