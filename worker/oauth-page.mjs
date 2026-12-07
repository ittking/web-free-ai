import { base64url } from "./http.mjs";
import { iconUrl } from "./icon.mjs";

const styles = `
  :root {
    color-scheme: light;
    --background: #f7f7f8;
    --surface: #fff;
    --foreground: #18181b;
    --muted: #52525b;
    --input: #d4d4d8;
    --ring: #71717a;
    --primary: #18181b;
    --danger: #b42318;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    color: var(--foreground);
    background: var(--background);
    -webkit-font-smoothing: antialiased;
  }
  *, *::before, *::after { box-sizing: border-box; }
  body {
    display: grid;
    min-height: 100vh;
    min-height: 100svh;
    margin: 0;
    padding: 24px;
    place-items: center;
  }
  .auth-content { width: min(100%, 350px); }
  .auth-header { text-align: center; }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 20px;
    font-size: 17px;
    font-weight: 650;
    letter-spacing: -.025em;
  }
  .brand img { display: block; }
  h1 {
    margin: 0;
    font-size: 26px;
    line-height: 1.25;
    font-weight: 650;
    letter-spacing: -.035em;
  }
  .description {
    margin: 10px 0 0;
    color: var(--muted);
    font-size: 14px;
    line-height: 1.7;
  }
  form { margin-top: 28px; }
  label { display: block; margin-bottom: 8px; font-size: 14px; font-weight: 600; }
  .field {
    display: block;
    width: 100%;
    min-height: 32px;
    padding: 0 10px;
    color: inherit;
    background: var(--surface);
    border: 1px solid var(--input);
    border-radius: 6px;
    font: inherit;
    font-size: 14px;
    box-shadow: 0 1px 2px rgb(24 24 27 / 5%);
  }
  .field::placeholder { color: var(--muted); }
  .field:focus-visible { border-color: var(--ring); outline: 3px solid rgb(113 113 122 / 26%); }
  .field[aria-invalid="true"] { border-color: var(--danger); }
  .field-error { margin: 8px 0 0; color: var(--danger); font-size: 13px; line-height: 1.45; }
  .actions { display: flex; justify-content: center; margin-top: 24px; }
  .button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 32px;
    padding: 0 12px;
    color: #fff;
    background: var(--primary);
    border: 1px solid transparent;
    border-radius: 6px;
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    text-align: center;
    text-decoration: none;
    cursor: pointer;
  }
  .button:hover { background: #3f3f46; }
  .button:focus-visible { outline: 2px solid var(--ring); outline-offset: 3px; }
`;

const escape = (value) => value.replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);

function page(title, description, content, { status = 200, returnToGemini = false } = {}) {
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const script = returnToGemini
    ? `<script nonce="${nonce}">location.replace(document.getElementById("continue").href);</script>`
    : "";
  const scriptPolicy = returnToGemini ? ` script-src 'nonce-${nonce}';` : "";
  return new Response(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · web-free-ai</title>
  <link rel="icon" type="image/png" href="${iconUrl}">
  <style nonce="${nonce}">${styles}</style>
</head>
<body>
  <main class="auth-content" aria-labelledby="page-title">
    <header class="auth-header">
      <p class="brand"><img src="${iconUrl}" width="40" height="40" alt="">web-free-ai</p>
      <h1 id="page-title">${title}</h1>
      <p class="description">${description}</p>
    </header>
    ${content}
  </main>
  ${script}
</body>
</html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}';${scriptPolicy} frame-ancestors 'none'; base-uri 'none'; form-action ${returnToGemini ? "'none'" : "'self'"}`,
      // The consent form needs its same-origin Origin header. The callback gets no referrer.
      "Referrer-Policy": returnToGemini ? "no-referrer" : "same-origin",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function consentPage(params, action, badSecret = false) {
  const fields = [...params].filter(([name]) => name !== "password")
    .map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`).join("\n    ");
  const invalid = badSecret ? ' aria-invalid="true" aria-describedby="secret-error" autofocus' : "";
  const error = badSecret ? '<p class="field-error" id="secret-error" role="alert">部署密钥不正确，请重新输入。</p>' : "";
  return page("授权连接 Gemini", "Gemini 可以查看已连接的 VS Code 项目并读取文件。写入文件和执行 Shell 取决于目标窗口的权限设置。", `
    <form method="post" action="${action}">
      ${fields}
      <label for="deployment-secret">部署密钥</label>
      <input class="field" id="deployment-secret" name="password" type="password" placeholder="输入 web-free-ai 部署密钥" required maxlength="1024" autocomplete="current-password"${invalid}>
      ${error}
      <div class="actions"><button class="button" type="submit">授权 Gemini</button></div>
    </form>`, { status: badSecret ? 403 : 200 });
}

export function geminiReturnPage(callback) {
  // Starting a new navigation keeps the form-action policy from blocking Google's onward redirects.
  return page("授权成功", "正在返回 Gemini。", `
    <div class="actions"><a id="continue" href="${escape(callback.href)}" class="button" rel="noreferrer">返回 Gemini</a></div>`,
    { returnToGemini: true });
}
