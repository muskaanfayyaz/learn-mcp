import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { env } from "cloudflare:workers";
import type { AppAuth } from "./auth.ts";

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function htmlPage(title: string, body: string): Response {
	return new Response(
		`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Stockroom Notes</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; padding: 2rem 1rem; display: grid; place-items: center; min-height: 100dvh; background: #0f172a0d; }
  main { width: 100%; max-width: 440px; padding: 1.75rem; border-radius: 12px; border: 1px solid #94a3b840; background: Canvas; box-shadow: 0 8px 30px #00000012; }
  h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
  p.muted { margin: 0 0 1.25rem; opacity: 0.78; font-size: 0.92rem; line-height: 1.45; }
  label { display: block; font-size: 0.88rem; font-weight: 600; margin-bottom: 0.35rem; }
  input, select { width: 100%; box-sizing: border-box; padding: 0.6rem 0.7rem; margin-bottom: 0.95rem; border-radius: 8px; border: 1px solid #94a3b866; font: inherit; }
  button { width: 100%; padding: 0.65rem 1rem; border-radius: 8px; border: 0; font: inherit; font-weight: 600; cursor: pointer; background: #2563eb; color: #fff; }
  button.secondary { background: transparent; color: inherit; border: 1px solid #94a3b866; margin-top: 0.6rem; }
  .tabs { display: flex; gap: 0.5rem; margin-bottom: 1.15rem; }
  .tabs button { flex: 1; background: transparent; color: inherit; border: 1px solid #94a3b855; }
  .tabs button.active { background: #2563eb; color: #fff; border-color: #2563eb; }
  .card { padding: 0.85rem 1rem; border-radius: 8px; background: #94a3b818; margin-bottom: 1rem; font-size: 0.9rem; }
  .card dt { font-weight: 600; font-size: 0.8rem; opacity: 0.75; margin-top: 0.5rem; }
  .card dt:first-child { margin-top: 0; }
  .card dd { margin: 0.15rem 0 0; word-break: break-all; }
  .error { color: #dc2626; font-size: 0.88rem; margin: 0.75rem 0 0; min-height: 1.2em; }
  .hidden { display: none; }
</style>
</head>
<body>
<main>${body}</main>
</body>
</html>`,
		{ headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
	);
}

export function renderSignInPage(): Response {
	return htmlPage(
		"Sign in",
		`<h1>Stockroom Notes</h1>
<p class="muted">Sign in or create an account to connect your workspace.</p>
<div class="tabs">
  <button type="button" id="tab-signin" class="active">Sign in</button>
  <button type="button" id="tab-signup">Create account</button>
</div>
<form id="auth-form">
  <div id="name-wrap" class="hidden">
    <label for="name">Full name</label>
    <input id="name" name="name" type="text" autocomplete="name" placeholder="Ada Lovelace">
  </div>
  <label for="email">Work email</label>
  <input id="email" name="email" type="email" required autocomplete="email" placeholder="you@company.com">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" required minlength="8" autocomplete="current-password">
  <button type="submit" id="submit-btn">Sign in</button>
  <p id="error" class="error" role="alert"></p>
</form>
<script>
const form = document.getElementById("auth-form");
const tabIn = document.getElementById("tab-signin");
const tabUp = document.getElementById("tab-signup");
const nameWrap = document.getElementById("name-wrap");
const submitBtn = document.getElementById("submit-btn");
const errorEl = document.getElementById("error");
let mode = "signin";

function setMode(next) {
  mode = next;
  const isUp = next === "signup";
  tabIn.classList.toggle("active", !isUp);
  tabUp.classList.toggle("active", isUp);
  nameWrap.classList.toggle("hidden", !isUp);
  document.getElementById("name").required = isUp;
  submitBtn.textContent = isUp ? "Create account" : "Sign in";
  errorEl.textContent = "";
}
tabIn.addEventListener("click", () => setMode("signin"));
tabUp.addEventListener("click", () => setMode("signup"));

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorEl.textContent = "";
  const oauthQuery = window.location.search.slice(1);
  const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
  const payload = {
    email: document.getElementById("email").value,
    password: document.getElementById("password").value,
  };
  if (mode === "signup") payload.name = document.getElementById("name").value;
  if (oauthQuery) payload.oauth_query = oauthQuery;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    errorEl.textContent = data.message || data.error_description || data.error || "Sign-in failed.";
    return;
  }
  if (data.url) {
    window.location.assign(data.url);
    return;
  }
  document.querySelector("main").innerHTML = "<h1>Signed in</h1><p class='muted'>You may close this window.</p>";
});
</script>`,
	);
}

async function getVerifiedOAuthQuery(
	request: Request,
	auth: AppAuth,
): Promise<URLSearchParams | null> {
	const params = new URL(request.url).searchParams;
	const signedKeys = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
	const signedQuery = new URLSearchParams(
		[...params].filter(([key]) => signedKeys.has(key)),
	).toString();
	if (!signedQuery) return null;
	const { secret } = await auth.$context;
	const valid = await verifyOAuthQueryParams(signedQuery, secret);
	return valid ? new URLSearchParams(signedQuery) : null;
}

function formatRedirectHost(uri: string): string {
	try {
		const parsed = new URL(uri);
		return parsed.host || uri;
	} catch {
		return uri;
	}
}

export async function renderConsentPage(request: Request, auth: AppAuth): Promise<Response> {
	const query = await getVerifiedOAuthQuery(request, auth);
	if (!query) {
		return htmlPage(
			"Invalid request",
			"<h1>Authorization expired</h1><p class='muted'>The OAuth request signature is missing, invalid, or expired. Close this tab and retry connecting from your AI client.</p>",
		);
	}

	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) {
		const target = new URL("/sign-in", request.url);
		target.search = new URL(request.url).search;
		return Response.redirect(target.toString(), 302);
	}

	const clientId = query.get("client_id") ?? "";
	const redirectUri = query.get("redirect_uri") ?? "";
	const scopes = (query.get("scope") ?? "").split(/\s+/).filter(Boolean);

	let clientName = clientId;
	try {
		const client = await auth.api.getOAuthClientPublic({
			query: { client_id: clientId },
			headers: request.headers,
		});
		if (client?.client_name) clientName = client.client_name;
	} catch {
		// Fall back to raw clientId if client lookup fails.
	}

	let clientOriginLabel = "Registered client";
	try {
		const parsedId = new URL(clientId);
		if (parsedId.protocol === "https:") {
			clientOriginLabel = `CIMD host: ${parsedId.host}`;
		}
	} catch {
		// Non-URL client ID (DCR / pre-registered)
	}

	return htmlPage(
		"Authorize access",
		`<h1>Authorize connection</h1>
<p class="muted"><strong>${escapeHtml(clientName)}</strong> requests access to your Stockroom Notes workspace.</p>
<dl class="card">
  <dt>Signed in as</dt>
  <dd>${escapeHtml(session.user.email)}</dd>
  <dt>Client identity</dt>
  <dd>${escapeHtml(clientOriginLabel)}</dd>
  <dt>Callback destination</dt>
  <dd>${escapeHtml(formatRedirectHost(redirectUri))}</dd>
  <dt>Requested scopes</dt>
  <dd>${escapeHtml(scopes.join(", ") || "default")}</dd>
</dl>
<button type="button" id="approve">Allow access</button>
<button type="button" id="deny" class="secondary">Deny</button>
<p id="error" class="error" role="alert"></p>
<script>
const errorEl = document.getElementById("error");
async function submitConsent(accept) {
  errorEl.textContent = "";
  const res = await fetch("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accept, oauth_query: window.location.search.slice(1) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.url) {
    errorEl.textContent = data.message || data.error_description || data.error || "Consent failed.";
    return;
  }
  window.location.assign(data.url);
}
document.getElementById("approve").addEventListener("click", () => submitConsent(true));
document.getElementById("deny").addEventListener("click", () => submitConsent(false));
</script>`,
	);
}

export async function renderAcceptInvitationPage(
	request: Request,
	auth: AppAuth,
): Promise<Response> {
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) {
		const target = new URL("/sign-in", request.url);
		target.search = new URL(request.url).search;
		return Response.redirect(target.toString(), 302);
	}

	const invitationId = new URL(request.url).searchParams.get("invitationId") ?? "";
	if (!invitationId) {
		return htmlPage("Invitation", "<h1>Invalid invitation</h1><p class='muted'>Missing invitation id.</p>");
	}

	// Look up the pending invitation in D1 (the same table Better Auth's
	// organization plugin writes). The server sends no email, so the invitation
	// id is the only thing the invitee has; acceptance is gated on the signed-in
	// user's verified email matching the invited email.
	const invitation = await env.AUTH_DB.prepare(
		'SELECT "id", "organizationId", "email", "role", "status", "expiresAt" FROM "invitation" WHERE "id" = ?',
	)
		.bind(invitationId)
		.first<{
			id: string;
			organizationId: string;
			email: string;
			role: string | null;
			status: string;
			expiresAt: string;
		}>();

	if (!invitation) {
		return htmlPage(
			"Invitation",
			"<h1>Invitation not found</h1><p class='muted'>This invitation does not exist. Ask an admin to invite you again.</p>",
		);
	}
	if (invitation.status !== "pending") {
		return htmlPage(
			"Invitation",
			"<h1>Invitation not pending</h1><p class='muted'>This invitation is no longer pending.</p>",
		);
	}
	if (new Date(invitation.expiresAt).getTime() < Date.now()) {
		return htmlPage(
			"Invitation",
			"<h1>Invitation expired</h1><p class='muted'>This invitation has expired. Ask an admin to invite you again.</p>",
		);
	}

	const user = session.user as { id: string; email?: string | null; emailVerified?: number | boolean | null };
	if (!user.email || Number(user.emailVerified ?? 0) === 0) {
		return htmlPage(
			"Invitation",
			"<h1>Verify your email first</h1><p class='muted'>Sign in with an account whose email is verified, then reopen this invitation.</p>",
		);
	}
	if (user.email.toLowerCase() !== invitation.email.toLowerCase()) {
		return htmlPage(
			"Invitation",
			"<h1>Email does not match</h1><p class='muted'>This invitation was sent to a different email address. Sign in with that address or ask an admin to invite you again.</p>",
		);
	}

	// Accept: add the signed-in user to the company as a member and mark the
	// invitation accepted. Already-a-member is idempotent.
	const existing = await env.AUTH_DB.prepare(
		'SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
	)
		.bind(invitation.organizationId, user.id)
		.first<{ id: string }>();
	if (!existing) {
		await env.AUTH_DB.prepare(
			'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
		)
			.bind(crypto.randomUUID(), invitation.organizationId, user.id, invitation.role ?? "member", new Date().toISOString())
			.run();
	}
	await env.AUTH_DB.prepare('UPDATE "invitation" SET "status" = ? WHERE "id" = ?')
		.bind("accepted", invitation.id)
		.run();

	return htmlPage(
		"Invitation accepted",
		`<h1>You're in</h1><p class="muted">You joined the workspace. You can close this tab and connect to your AI client.</p>`,
	);
}

export async function renderSelectOrganizationPage(
	request: Request,
	auth: AppAuth,
): Promise<Response> {
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) {
		const target = new URL("/sign-in", request.url);
		target.search = new URL(request.url).search;
		return Response.redirect(target.toString(), 302);
	}

	const orgs = await auth.api.listOrganizations({ headers: request.headers });
	const options = orgs
		.map((org) => `<option value="${escapeHtml(org.id)}">${escapeHtml(org.name)}</option>`)
		.join("");

	return htmlPage(
		"Select workspace",
		`<h1>Choose company workspace</h1>
<p class="muted">Select which company workspace this connection may access.</p>
<form id="org-form">
  <label for="org">Company</label>
  <select id="org" name="organizationId">${options}</select>
  <button type="submit">Continue</button>
  <p id="error" class="error" role="alert"></p>
</form>
<script>
document.getElementById("org-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errorEl = document.getElementById("error");
  errorEl.textContent = "";
  const organizationId = document.getElementById("org").value;
  const setRes = await fetch("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizationId }),
  });
  if (!setRes.ok) {
    errorEl.textContent = "Could not select company.";
    return;
  }
  const contRes = await fetch("/api/auth/oauth2/continue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ postLogin: true, oauth_query: window.location.search.slice(1) }),
  });
  const data = await contRes.json().catch(() => ({}));
  if (!contRes.ok || !data.url) {
    errorEl.textContent = data.message || "Could not continue authorization.";
    return;
  }
  window.location.assign(data.url);
});
</script>`,
	);
}
