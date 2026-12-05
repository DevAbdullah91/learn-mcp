const SHARED_STYLES = `
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; display: grid; place-items: center; min-height: 100vh; padding: 16px; }
  .card { width: 100%; max-width: 420px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-shadow: 0 20px 40px rgba(0,0,0,0.35); }
  h1 { font-size: 1.25rem; margin: 0 0 8px; color: #f8fafc; }
  p { font-size: 0.9rem; color: #94a3b8; margin: 0 0 18px; line-height: 1.45; }
  label { display: block; font-size: 0.85rem; margin-bottom: 6px; color: #cbd5e1; }
  input, select { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-bottom: 14px; font-size: 0.95rem; }
  button { width: 100%; padding: 11px 14px; border: 0; border-radius: 8px; font-weight: 600; font-size: 0.95rem; cursor: pointer; background: #3b82f6; color: white; }
  button.secondary { background: #334155; color: #e2e8f0; margin-top: 8px; }
  button:disabled { opacity: 0.6; cursor: not-allowed; }
  .tabs { display: flex; gap: 8px; margin-bottom: 16px; }
  .tabs button { flex: 1; background: #0f172a; color: #94a3b8; border: 1px solid #334155; }
  .tabs button.active { background: #3b82f6; color: white; border-color: #3b82f6; }
  .error { background: #450a0a; border: 1px solid #b91c1c; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 0.85rem; margin-bottom: 14px; display: none; }
  .scope-list { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 10px 14px; margin-bottom: 16px; font-size: 0.85rem; color: #cbd5e1; }
`;

const OAUTH_QUERY_HELPER = `
  function buildSignedOAuthQuery(search) {
    const params = new URLSearchParams(search);
    if (!params.has("sig")) return undefined;
    const names = params.getAll("ba_param");
    if (!names.length) return undefined;
    const allowed = new Set(names);
    const signed = new URLSearchParams();
    for (const [k, v] of params.entries()) {
      if (k === "sig" || k === "ba_param" || allowed.has(k)) {
        signed.append(k, v);
      }
    }
    return signed.toString();
  }
`;

export function renderSignInPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Stockroom MCP</h1>
    <p>Sign in or create an account to connect your Stockroom company workspace.</p>
    <div class="tabs">
      <button id="tab-signin" type="button" class="active">Sign in</button>
      <button id="tab-signup" type="button">Create account</button>
    </div>
    <div id="error" class="error"></div>
    <form id="auth-form">
      <div id="name-wrap" style="display:none;">
        <label for="name">Full name</label>
        <input id="name" type="text" autocomplete="name" placeholder="Abdullah" />
      </div>
      <label for="email">Work email</label>
      <input id="email" type="email" required autocomplete="email" placeholder="you@company.com" />
      <label for="password">Password (min 8 chars)</label>
      <input id="password" type="password" required minlength="8" autocomplete="current-password" />
      <button id="submit-btn" type="submit">Sign in & Continue</button>
    </form>
  </div>
  <script>
    ${OAUTH_QUERY_HELPER}
    let mode = "signin";
    const tabSignin = document.getElementById("tab-signin");
    const tabSignup = document.getElementById("tab-signup");
    const nameWrap = document.getElementById("name-wrap");
    const submitBtn = document.getElementById("submit-btn");
    const errBox = document.getElementById("error");

    function setMode(next) {
      mode = next;
      tabSignin.classList.toggle("active", mode === "signin");
      tabSignup.classList.toggle("active", mode === "signup");
      nameWrap.style.display = mode === "signup" ? "block" : "none";
      submitBtn.textContent = mode === "signup" ? "Create Account & Continue" : "Sign in & Continue";
      errBox.style.display = "none";
    }
    tabSignin.onclick = () => setMode("signin");
    tabSignup.onclick = () => setMode("signup");

    document.getElementById("auth-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      errBox.style.display = "none";
      submitBtn.disabled = true;
      try {
        const oauthQuery = buildSignedOAuthQuery(window.location.search);
        const email = document.getElementById("email").value.trim();
        const password = document.getElementById("password").value;
        const name = document.getElementById("name").value.trim() || email.split("@")[0];

        const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
        const payload = mode === "signup"
          ? { name, email, password, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) }
          : { email, password, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) };

        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.message || data.error_description || "Authentication failed");
        }
        if (data.url) {
          window.location.assign(data.url);
          return;
        }
        if (oauthQuery) {
          const contRes = await fetch("/api/auth/oauth2/continue", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({ created: mode === "signup", selected: mode === "signin", oauth_query: oauthQuery }),
          });
          const contData = await contRes.json().catch(() => ({}));
          if (!contRes.ok || !contData.url) {
            throw new Error(contData.error_description || contData.message || "Could not resume OAuth flow");
          }
          window.location.assign(contData.url);
          return;
        }
        document.body.innerHTML = "<div class='card'><h1>Signed in</h1><p>You are signed in. You may close this tab or connect via Claude/ChatGPT.</p></div>";
      } catch (err) {
        errBox.textContent = err instanceof Error ? err.message : String(err);
        errBox.style.display = "block";
      } finally {
        submitBtn.disabled = false;
      }
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderSelectOrganizationPage(
  orgs: Array<{ organizationId: string; name: string; role: string }>,
): Response {
  const optionsHtml = orgs
    .map(
      (org) =>
        `<option value="${escapeHtml(org.organizationId)}">${escapeHtml(org.name)} (${escapeHtml(org.role)})</option>`,
    )
    .join("");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Choose Company — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Choose your company</h1>
    <p>Select which company workspace this MCP connection can access.</p>
    <div id="error" class="error"></div>
    <form id="org-form">
      <label for="org">Company</label>
      <select id="org">${optionsHtml}</select>
      <button id="continue-btn" type="submit">Continue</button>
    </form>
  </div>
  <script>
    ${OAUTH_QUERY_HELPER}
    const errBox = document.getElementById("error");
    const btn = document.getElementById("continue-btn");
    document.getElementById("org-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      errBox.style.display = "none";
      btn.disabled = true;
      try {
        const organizationId = document.getElementById("org").value;
        const activeRes = await fetch("/api/auth/organization/set-active", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ organizationId }),
        });
        if (!activeRes.ok) {
          const data = await activeRes.json().catch(() => ({}));
          throw new Error(data.message || "Could not set active company");
        }
        const oauthQuery = buildSignedOAuthQuery(window.location.search);
        const contRes = await fetch("/api/auth/oauth2/continue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ postLogin: true, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) }),
        });
        const contData = await contRes.json().catch(() => ({}));
        if (!contRes.ok || !contData.url) {
          throw new Error(contData.error_description || contData.message || "Could not continue OAuth flow");
        }
        window.location.assign(contData.url);
      } catch (err) {
        errBox.textContent = err instanceof Error ? err.message : String(err);
        errBox.style.display = "block";
      } finally {
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderConsentPage(requestUrl: URL, companyName?: string): Response {
  const clientId = requestUrl.searchParams.get("client_id") ?? "MCP Client";
  const scopeRaw = requestUrl.searchParams.get("scope") ?? "openid profile email mcp:tools";
  const scopes = scopeRaw
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => `<li><code>${escapeHtml(s)}</code></li>`)
    .join("");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Access — Stockroom MCP</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Authorize MCP connection</h1>
    <p>Client <strong>${escapeHtml(clientId)}</strong> requests access${companyName ? ` to <strong>${escapeHtml(companyName)}</strong>` : ""}.</p>
    <div class="scope-list">
      <strong>Requested scopes:</strong>
      <ul>${scopes}</ul>
    </div>
    <div id="error" class="error"></div>
    <button id="allow-btn" type="button">Approve & Connect</button>
    <button id="deny-btn" type="button" class="secondary">Deny</button>
  </div>
  <script>
    ${OAUTH_QUERY_HELPER}
    const errBox = document.getElementById("error");
    const allowBtn = document.getElementById("allow-btn");
    const denyBtn = document.getElementById("deny-btn");

    async function submitConsent(accept) {
      errBox.style.display = "none";
      allowBtn.disabled = true;
      denyBtn.disabled = true;
      try {
        const oauthQuery = buildSignedOAuthQuery(window.location.search);
        const res = await fetch("/api/auth/oauth2/consent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ accept, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.url) {
          throw new Error(data.error_description || data.message || "Consent request failed");
        }
        window.location.assign(data.url);
      } catch (err) {
        errBox.textContent = err instanceof Error ? err.message : String(err);
        errBox.style.display = "block";
        allowBtn.disabled = false;
        denyBtn.disabled = false;
      }
    }

    allowBtn.onclick = () => submitConsent(true);
    denyBtn.onclick = () => submitConsent(false);
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderInvitePage(
  invitations: Array<{ id: string; companyName: string; role: string }>,
  emailVerified: boolean,
  accepted: boolean,
  error: string | null,
): Response {
  const notice = accepted ? "Invitation accepted. Reconnect to choose the new company." : error ?? "";
  const items = invitations.map((invitation) => `<div class="scope-list"><strong>${escapeHtml(invitation.companyName)}</strong> (${escapeHtml(invitation.role)})<form method="post" action="/invite/accept"><input type="hidden" name="invitationId" value="${escapeHtml(invitation.id)}"/><button type="submit" ${emailVerified ? "" : "disabled"}>Accept invitation</button></form></div>`).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>Invitations — Stockroom MCP</title><style>${SHARED_STYLES}</style></head><body><div class="card"><h1>Company invitations</h1>${notice ? `<p>${escapeHtml(notice)}</p>` : ""}${emailVerified ? "" : "<p>Verify your email before accepting an invitation.</p>"}${items || "<p>No pending invitations for your email.</p>"}</div></body></html>`;
  return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
