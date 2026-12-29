var e=Object.defineProperty,t=/* @__PURE__ */ ((t,n)=>{let r={};for(var i in t)e(r,i,{get:t[i],enumerable:!0});return n||e(r,Symbol.toStringTag,{value:`Module`}),r})({escapeHtml:()=>s,htmlResponse:()=>o,renderCancelledPage:()=>a,renderEmailConfirmation:()=>c,renderErrorPage:()=>r,renderSuccessPage:()=>i});const n=`
  body {
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji";
    background-color: #09090b;
    color: #fafafa;
    display: flex;
    justify-content: center;
    align-items: center;
    height: 100vh;
    margin: 0;
    text-align: center;
  }
  .card {
    background-color: #18181b;
    border: 1px solid #27272a;
    border-radius: 0.75rem;
    padding: 2rem;
    max-width: 320px;
  }
  h1 {
    font-size: 1.25rem;
    font-weight: 600;
    margin: 0 0 0.5rem;
  }
  p {
    margin: 0;
    color: #a1a1aa;
  }
  .error-code {
    font-family: ui-monospace, monospace;
    font-size: 0.75rem;
    color: #71717a;
    margin-top: 0.5rem;
  }
  a {
    display: inline-block;
    margin-top: 1rem;
    color: #3b82f6;
    text-decoration: none;
  }
  a:hover {
    text-decoration: underline;
  }
`;function r(e){let{title:t=`Authentication Error`,message:r,code:i,redirectUrl:a,autoRedirect:o=!!a,redirectDelay:c=3e3,autoClose:u=!0}=e,d=a?l(u):``,f=a&&o?`
    window.onload = function() {
      setTimeout(function() {
        const url = ${scriptValue(a)};
        ${d}
        window.location.href = url;
      }, ${scriptValue(c)});
    };
    `:``;return`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${s(t)}</title>
  <style>${n}</style>
  ${f?`<script>${f}<\/script>`:``}
</head>
<body>
  <div class="card">
    <h1>${s(t)}</h1>
    <p>${s(r)}</p>
    ${i?`<p class="error-code">${s(i)}</p>`:``}
    ${a?`<a href="${s(a)}">Go back</a>`:``}
  </div>
</body>
</html>`}function i(e){let{title:t=`Authentication Successful`,message:r=`You can now close this window.`,redirectUrl:i,autoClose:a=!0}=e,o=l(a);return`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${s(t)}</title>
  <style>${n}</style>
  <script>
    window.onload = function() {
      const url = ${scriptValue(i)};
      ${o}
      window.location.href = url;
    };
  <\/script>
</head>
<body>
  <div class="card">
    <h1>${s(t)}</h1>
    <p>${s(r)}</p>
  </div>
</body>
</html>`}function a(e={}){let{title:t=`Authentication Cancelled`,message:r=`Redirecting you back to the app...`,redirectUrl:i=`/`,autoClose:a=!0}=e,o=l(a);return`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${s(t)}</title>
  <style>${n}</style>
  <script>
    window.onload = function() {
      const url = ${scriptValue(i)};
      ${o}
      window.location.href = url;
    };
  <\/script>
</head>
<body>
  <div class="card">
    <h1>${s(t)}</h1>
    <p>${s(r)}</p>
  </div>
</body>
</html>`}function o(e,t=200){return new Response(e,{status:t,headers:{"Content-Type":`text/html; charset=utf-8`}})}function s(e){return e.replace(/&/g,`&amp;`).replace(/</g,`&lt;`).replace(/>/g,`&gt;`).replace(/"/g,`&quot;`).replace(/'/g,`&#039;`)}function c(e){return`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Confirm ${e.linking?`email`:`sign-in`}</title>
<style>${n} button { margin-top: 1.5rem; padding: .75rem 1.5rem; border: 0; border-radius: .5rem; background: #fafafa; color: #09090b; font: inherit; cursor: pointer; }</style></head>
<body><main class="card"><h1>${e.linking?`Link your email`:`Continue signing in`}</h1><p>${s(e.email)}</p>
<form method="post" action="${s(e.action)}">
<input type="hidden" name="challengeId" value="${s(e.challengeId)}">
<input type="hidden" name="token" value="${s(e.token)}">
<button type="submit">Continue</button></form></main></body></html>`}function l(t){return t?`
      (function() {
        let closeScheduled = false;
        const closeWindow = function() {
          window.close();
        };
        const scheduleClose = function(delay) {
          if (closeScheduled)
            return;
          closeScheduled = true;
          setTimeout(closeWindow, delay);
        };

        let protocol = '';
        try {
          protocol = new URL(url, window.location.href).protocol;
        }
        catch {}

        const isWebProtocol = protocol === 'http:' || protocol === 'https:';
        if (isWebProtocol) {
          scheduleClose(500);
          return;
        }

        const closeAfterHandoff = function() {
          if (document.visibilityState === 'hidden')
            scheduleClose(200);
        };
        const closeAfterBlurFallback = function() {
          setTimeout(function() {
            if (closeScheduled)
              return;
            if (typeof document.hasFocus === 'function' && !document.hasFocus())
              scheduleClose(200);
          }, 700);
        };
        const closeAfterInitialDelay = function() {
          setTimeout(function() {
            if (closeScheduled)
              return;
            if (typeof document.hasFocus === 'function' && !document.hasFocus())
              scheduleClose(0);
          }, 500);
        };

        document.addEventListener('visibilitychange', closeAfterHandoff);
        window.addEventListener('pagehide', function() {
          scheduleClose(0);
        }, { once: true });
        window.addEventListener('blur', closeAfterBlurFallback, { once: true });
        closeAfterInitialDelay();
      })();
    `:``}export{r as a,c as i,o as n,i as o,a as r,t as s,s as t};
function scriptValue(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}
//# sourceMappingURL=templates-CLbJMV03.js.map