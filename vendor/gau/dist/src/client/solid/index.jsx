import { Show, createContext, createEffect, createMemo, createSignal, onCleanup, onMount, untrack, useContext } from "solid-js";
import { isServer } from "solid-js/web";
import { BROWSER } from "esm-env";
import { useNavigate } from "@solidjs/router";

//#region \0rolldown/runtime.js
var __defProp = Object.defineProperty;
var __exportAll = (all, no_symbols) => {
	let target = {};
	for (var name in all) {
		__defProp(target, name, {
			get: all[name],
			enumerable: true
		});
	}
	if (!no_symbols) {
		__defProp(target, Symbol.toStringTag, { value: "Module" });
	}
	return target;
};

//#endregion
//#region src/client/token.ts
const SESSION_TOKEN_KEY = "__gau-session-token";
const REFRESHED_TOKEN_HEADER = "X-Refreshed-Token";
function storeSessionToken(token) {
	if (!BROWSER) return;
	try {
		localStorage.setItem(SESSION_TOKEN_KEY, token);
	} catch {}
}
function getSessionToken() {
	if (!BROWSER) return null;
	try {
		return localStorage.getItem(SESSION_TOKEN_KEY);
	} catch {
		return null;
	}
}
function clearSessionToken() {
	if (!BROWSER) return;
	try {
		localStorage.removeItem(SESSION_TOKEN_KEY);
	} catch {}
}
function handleRefreshedToken(response) {
	if (!BROWSER) return;
	const refreshed = response.headers.get(REFRESHED_TOKEN_HEADER);
	if (refreshed) storeSessionToken(refreshed);
}
async function generatePKCE() {
	if (!BROWSER || !window.crypto || !window.crypto.subtle) throw new Error("PKCE relies on window.crypto, which is not available in this environment.");
	function base64UrlEncode(array) {
		return btoa(String.fromCharCode(...array)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	}
	const randomValues = /* @__PURE__ */ new Uint8Array(43);
	window.crypto.getRandomValues(randomValues);
	const codeVerifier = base64UrlEncode(randomValues);
	const data = new TextEncoder().encode(codeVerifier);
	const hash = await window.crypto.subtle.digest("SHA-256", data);
	return {
		codeVerifier,
		codeChallenge: base64UrlEncode(new Uint8Array(hash))
	};
}

//#endregion
//#region src/runtimes/tauri/index.ts
var tauri_exports = /* @__PURE__ */ __exportAll({
	handleTauriDeepLink: () => handleTauriDeepLink,
	isTauri: () => isTauri,
	linkAccountWithTauri: () => linkAccountWithTauri,
	setupTauriListener: () => setupTauriListener,
	signInWithTauri: () => signInWithTauri
});
function isTauri() {
	return BROWSER && "__TAURI_INTERNALS__" in globalThis;
}
function resolveOrigin(baseUrl) {
	try {
		return new URL(baseUrl).origin;
	} catch {
		if (BROWSER && typeof window !== "undefined") try {
			return new URL(baseUrl, window.location.origin).origin;
		} catch {
			return null;
		}
		return null;
	}
}
function resolveAbsoluteBase(baseUrl) {
	try {
		return new URL(baseUrl).toString().replace(/\/$/, "");
	} catch {
		if (BROWSER && typeof window !== "undefined") try {
			return new URL(baseUrl, window.location.origin).toString().replace(/\/$/, "");
		} catch {
			return baseUrl;
		}
		return baseUrl;
	}
}
function resolveTauriRedirect(redirectOverride, scheme) {
	return redirectOverride ?? `${scheme}://oauth/callback`;
}
async function signInWithTauri(provider, baseUrl, scheme = "gau", redirectOverride, profile) {
	if (!isTauri()) return;
	const { openUrl } = await import("@tauri-apps/plugin-opener");
	const redirectTo = resolveTauriRedirect(redirectOverride, scheme);
	const { codeVerifier, codeChallenge } = await generatePKCE();
	localStorage.setItem("gau-pkce-verifier", codeVerifier);
	const params = new URLSearchParams();
	params.set("redirectTo", redirectTo);
	if (profile) params.set("profile", String(profile));
	params.set("code_challenge", codeChallenge);
	await openUrl(`${resolveAbsoluteBase(baseUrl)}/${provider}?${params.toString()}`);
}
async function setupTauriListener(handler) {
	if (!isTauri()) return;
	const { listen } = await import("@tauri-apps/api/event");
	try {
		return await listen("deep-link", async (event) => {
			await handler(event.payload);
		});
	} catch (err) {
		console.error(err);
	}
}
async function handleTauriDeepLink(url, baseUrl, scheme, onToken) {
	const parsed = new URL(url);
	const baseOrigin = resolveOrigin(baseUrl);
	if (parsed.protocol !== `${scheme}:` && (!baseOrigin || parsed.origin !== baseOrigin)) return;
	const code = new URLSearchParams(parsed.search).get("code");
	if (code) {
		const verifier = localStorage.getItem("gau-pkce-verifier");
		if (!verifier) {
			console.error("No PKCE verifier found");
			return;
		}
		localStorage.removeItem("gau-pkce-verifier");
		try {
			const res = await fetch(`${baseUrl}/token`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					code,
					codeVerifier: verifier
				})
			});
			if (res.ok) {
				const data = await res.json();
				if (data.token) await onToken(data.token);
			} else console.error("Failed to exchange code for token");
		} catch (e) {
			console.error("Error exchanging code for token:", e);
		}
	}
}
async function linkAccountWithTauri(provider, baseUrl, scheme = "gau", redirectOverride, profile) {
	if (!isTauri()) return;
	const { openUrl } = await import("@tauri-apps/plugin-opener");
	const redirectTo = resolveTauriRedirect(redirectOverride, scheme);
	const token = getSessionToken();
	if (!token) {
		console.error("No session token found, cannot link account.");
		return;
	}
	const params = new URLSearchParams();
	params.set("redirectTo", redirectTo);
	const { codeVerifier, codeChallenge } = await generatePKCE();
	params.set("code_challenge", codeChallenge);
	params.set("redirect", "false");
	if (profile) params.set("profile", String(profile));
	const linkUrl = `${resolveAbsoluteBase(baseUrl)}/link/${provider}?${params.toString()}`;
	const response = await fetch(linkUrl, { headers: { Authorization: `Bearer ${token}` } });
	if (!response.ok) throw new Error("Could not start account linking.");
	const data = await response.json();
	if (typeof data.url !== "string") throw new Error("Invalid account linking response.");
	const handoff = new URL(data.url);
	const expected = new URL(linkUrl);
	if (handoff.origin !== expected.origin || handoff.pathname !== expected.pathname || !handoff.searchParams.has("link_code")) throw new Error("Invalid account linking response.");
	localStorage.setItem("gau-pkce-verifier", codeVerifier);
	try {
		await openUrl(handoff.href);
	} catch (error) {
		if (localStorage.getItem("gau-pkce-verifier") === codeVerifier) localStorage.removeItem("gau-pkce-verifier");
		throw error;
	}
}

//#endregion
//#region src/client/shared/clientAuth.ts
const EMPTY_CLIENT_SESSION = {
	user: null,
	session: null,
	accounts: null
};
function createEmptyClientSession() {
	return {
		...EMPTY_CLIENT_SESSION,
		providers: []
	};
}
function isBrowser() {
	return typeof window !== "undefined";
}
function createBrowserEnvironment(env = {}) {
	return {
		isBrowser,
		isTauri: () => isBrowser() && isTauri(),
		origin: () => window.location.origin,
		href: () => window.location.href,
		navigate: (url) => {
			window.location.href = url;
		},
		...env
	};
}
function createClientAuth({ client, redirectTo: defaultRedirectTo, refreshOnMount = true, setSession, onReady, onRefreshing, onSessionError, replaceUrl, logger = console, env }) {
	const browser = createBrowserEnvironment(env);
	function resolveRedirectTo(type, redirectTo) {
		let next = redirectTo ?? defaultRedirectTo;
		if (!next && browser.isBrowser() && !browser.isTauri()) next = type === "signIn" ? browser.origin() : browser.href();
		return next;
	}
	function navigateTo(url) {
		if (browser.isBrowser() && !browser.isTauri()) browser.navigate(url);
	}
	async function refresh() {
		onRefreshing?.(true);
		try {
			setSession(browser.isBrowser() ? await client.refreshSession() : createEmptyClientSession());
		} finally {
			onRefreshing?.(false);
		}
	}
	async function refreshWhileMounted(isMounted) {
		if (isMounted()) onRefreshing?.(true);
		try {
			const session = browser.isBrowser() ? await client.refreshSession() : createEmptyClientSession();
			if (isMounted()) setSession(session);
		} finally {
			if (isMounted()) onRefreshing?.(false);
		}
	}
	async function signIn(provider, options = {}) {
		if (provider === "email") return client.signIn(provider, options);
		return oauthSignIn(provider, options);
	}
	async function oauthSignIn(provider, options = {}) {
		const profile = options.profile;
		navigateTo(await client.signIn(provider, {
			redirectTo: resolveRedirectTo("signIn", options.redirectTo),
			profile
		}));
	}
	async function linkAccount(provider, options = {}) {
		if (provider === "email") return client.linkAccount(provider, options);
		return oauthLinkAccount(provider, options);
	}
	async function oauthLinkAccount(provider, options = {}) {
		const profile = options.profile;
		navigateTo(await client.linkAccount(provider, {
			redirectTo: resolveRedirectTo("linkAccount", options.redirectTo),
			profile
		}));
	}
	async function unlinkAccount(provider) {
		if (!await client.unlinkAccount(provider)) logger.error("Failed to unlink account");
	}
	function mount() {
		if (!browser.isBrowser()) return () => {};
		let disposed = false;
		let cleanup;
		const isMounted = () => !disposed;
		const unsubscribe = client.onSessionChange((session) => {
			if (isMounted()) setSession(session);
		});
		onSessionError?.(client.sessionError ?? null);
		const unsubscribeError = client.onSessionError?.((error) => {
			if (isMounted()) onSessionError?.(error);
		});
		const reportError = (message, error) => {
			try {
				logger.error(message, error);
			} catch {}
		};
		const initialize = async () => {
			try {
				if (!await client.handleRedirectCallback(replaceUrl && (async (url) => {
					if (isMounted()) await replaceUrl(url);
				})) && (refreshOnMount || browser.isTauri())) await refreshWhileMounted(isMounted);
			} finally {
				if (isMounted()) onReady?.();
			}
		};
		initialize().catch((error) => reportError("Failed to initialize auth client", error));
		if (browser.isTauri()) {
			const initializeTauri = async () => {
				const unlisten = await client.startTauriBridge();
				if (!isMounted()) unlisten?.();
				else cleanup = unlisten ?? void 0;
			};
			initializeTauri().catch((error) => reportError("Failed to start Tauri auth bridge", error));
		}
		return () => {
			disposed = true;
			cleanup?.();
			cleanup = void 0;
			unsubscribe();
			unsubscribeError?.();
		};
	}
	return {
		mount,
		controls: {
			signIn,
			linkAccount,
			unlinkAccount,
			signOut: client.signOut,
			refresh,
			fetch: client.fetch
		}
	};
}

//#endregion
//#region src/client/shared/solidStartFetchBridge.ts
/**
* Adds Tauri bearer authentication to Solid 1 server functions.
*/
function installSolidStartFetchBridge(options = {}) {
	if (!BROWSER || typeof window === "undefined") return;
	const applicationBaseUrl = options.applicationBaseUrl ?? import.meta.env.BASE_URL ?? "/";
	const serverBaseUrl = options.serverBaseUrl ?? import.meta.env.SERVER_BASE_URL ?? "";
	const source = resolveServerFunctionEndpoint(applicationBaseUrl, window.location.href);
	const destination = resolveDestination(serverBaseUrl);
	const installed = window.__GAU_SOLIDSTART_FETCH_BRIDGE__;
	if (installed) {
		if (!isSameEndpoint(installed.source, source)) throw new Error("SolidStart fetch bridge is already installed for a different application base URL.");
		if (installed.destination && destination && !isSameEndpoint(installed.destination, destination)) throw new Error("SolidStart fetch bridge is already installed with a different server base URL.");
		if (!installed.destination && destination) installed.destination = destination;
		return;
	}
	const previousFetch = globalThis.fetch;
	const state = {
		source,
		destination,
		originalFetch: previousFetch.bind(globalThis),
		wrappedFetch: void 0
	};
	const wrappedFetch = async (input, init) => {
		const requestUrl = resolveRequestUrl(input);
		if (!requestUrl) return state.originalFetch(input, init);
		const matchesSource = isServerFunctionRequest(requestUrl, state.source);
		const matchesDestination = state.destination ? isServerFunctionRequest(requestUrl, state.destination) : false;
		if (!matchesSource && !matchesDestination) return state.originalFetch(input, init);
		const request = createRequest(input, init, matchesSource && state.destination ? rewriteRequestUrl(requestUrl, state.destination) : requestUrl);
		const headers = new Headers(request.headers);
		if (!headers.has("Authorization")) {
			const token = getSessionToken();
			if (token) headers.set("Authorization", `Bearer ${token}`);
		}
		const response = await state.originalFetch(new Request(request, { headers }));
		handleRefreshedToken(response);
		return response;
	};
	const wrappedFetchWithBunCompat = wrappedFetch;
	wrappedFetchWithBunCompat.preconnect = previousFetch.preconnect?.bind(previousFetch);
	state.wrappedFetch = wrappedFetchWithBunCompat;
	window.__GAU_SOLIDSTART_FETCH_BRIDGE__ = state;
	globalThis.fetch = wrappedFetchWithBunCompat;
	window.fetch = wrappedFetchWithBunCompat;
}
function resolveDestination(serverBaseUrl) {
	const trimmed = serverBaseUrl.trim();
	if (!trimmed) return null;
	try {
		const url = new URL(trimmed, window.location.origin);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		return resolveServerFunctionEndpoint(url.href, window.location.href);
	} catch {
		return null;
	}
}
function resolveServerFunctionEndpoint(baseUrl, fallbackUrl) {
	let url;
	try {
		url = new URL(baseUrl, fallbackUrl);
	} catch {
		throw new Error(`Invalid SolidStart server functions base URL: ${baseUrl}`);
	}
	const basePath = normalizePath(url.pathname);
	url.pathname = basePath === "/" ? "/_server" : `${basePath}/_server`;
	url.search = "";
	url.hash = "";
	return {
		protocol: url.protocol,
		host: url.host,
		path: normalizePath(url.pathname),
		url
	};
}
function resolveRequestUrl(input) {
	try {
		if (input instanceof URL) return input;
		if (typeof input === "string") return new URL(input, window.location.href);
		return new URL(input.url, window.location.href);
	} catch {
		return null;
	}
}
function createRequest(input, init, targetUrl) {
	const request = input instanceof Request ? new Request(input, init) : new Request(resolveRequestUrl(input), init);
	if (request.url === targetUrl.href) return request;
	return new Request(targetUrl, request);
}
function rewriteRequestUrl(requestUrl, destination) {
	const rewritten = new URL(destination.url);
	rewritten.search = requestUrl.search;
	rewritten.hash = requestUrl.hash;
	return rewritten;
}
function isServerFunctionRequest(requestUrl, endpoint) {
	return requestUrl.protocol === endpoint.protocol && requestUrl.host === endpoint.host && normalizePath(requestUrl.pathname) === endpoint.path;
}
function isSameEndpoint(left, right) {
	return left.protocol === right.protocol && left.host === right.host && left.path === right.path;
}
function normalizePath(pathname) {
	if (!pathname) return "/";
	return pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
}

//#endregion
//#region src/email/crypto.ts
function randomSecret() {
	return Array.from(crypto.getRandomValues(/* @__PURE__ */ new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function sha256(value) {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

//#endregion
//#region src/client/shared/email.ts
/** Proof stays in the initiating client, including across page reloads. */
function createEmailFlow(baseUrl) {
	const proofs = /* @__PURE__ */ new Map();
	const storageKey = (id) => `gau:email:${baseUrl}:${id}`;
	return {
		async start() {
			const verifier = randomSecret();
			return {
				verifier,
				clientChallenge: await sha256(verifier)
			};
		},
		save(id, verifier) {
			proofs.set(id, verifier);
			try {
				sessionStorage.setItem(storageKey(id), verifier);
			} catch {}
		},
		get(id) {
			let verifier = proofs.get(id);
			try {
				verifier ??= sessionStorage.getItem(storageKey(id)) ?? void 0;
			} catch {}
			if (!verifier) throw new Error("Request a new email in this browser before entering a code.");
			return verifier;
		},
		clear(id) {
			proofs.delete(id);
			try {
				sessionStorage.removeItem(storageKey(id));
			} catch {}
		}
	};
}

//#endregion
//#region src/client/shared/session.ts
var AuthClientError = class extends Error {
	code;
	status;
	endpoint;
	constructor(code, url, status) {
		const address = new URL(url, typeof window === "undefined" ? "http://localhost" : window.location.href);
		const endpoint = `${address.origin}${address.pathname}`;
		super(code === "NETWORK_ERROR" ? `Cannot reach the auth backend at ${endpoint}.` : code === "HTTP_ERROR" ? `The auth backend at ${endpoint} returned HTTP ${status}.` : code === "INVALID_SESSION" ? `The auth backend at ${endpoint} did not return a valid session.` : code === "INVALID_PROOF" ? "The sign-in request expired. Start sign-in again." : `The auth backend at ${endpoint} did not return a valid JSON response.`);
		this.code = code;
		this.status = status;
		this.name = "AuthClientError";
		this.endpoint = endpoint;
	}
};
function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isSession(value) {
	return isRecord(value) && (value.user === null || isRecord(value.user) && typeof value.user.id === "string") && (value.session === null || isRecord(value.session) && typeof value.session.sub === "string") && (value.accounts == null || Array.isArray(value.accounts) && value.accounts.every((account) => isRecord(account) && typeof account.provider === "string" && typeof account.providerAccountId === "string")) && (value.providers === void 0 || Array.isArray(value.providers) && value.providers.every((provider) => typeof provider === "string"));
}
async function requestAuthResponse(url, init) {
	try {
		return await fetch(url, init);
	} catch {
		throw new AuthClientError("NETWORK_ERROR", url);
	}
}
async function readAuthJson(url, response) {
	if (!response.headers.get("content-type")?.toLowerCase().includes("application/json")) throw new AuthClientError("INVALID_RESPONSE", url, response.status);
	try {
		return await response.json();
	} catch {
		throw new AuthClientError("INVALID_RESPONSE", url, response.status);
	}
}
async function requestAuthJson(url, init) {
	const response = await requestAuthResponse(url, init);
	if (!response.ok) throw new AuthClientError("HTTP_ERROR", url, response.status);
	return readAuthJson(url, response);
}
async function requestSession(url, init) {
	const response = await requestAuthResponse(url, init);
	const rejected = response.status === 401;
	if (!response.ok && !rejected) throw new AuthClientError("HTTP_ERROR", url, response.status);
	const session = await readAuthJson(url, response);
	if (rejected && !(isSession(session) && session.user === null && session.session === null && (session.accounts == null || session.accounts.length === 0) && Array.isArray(session.providers))) throw new AuthClientError("HTTP_ERROR", url, response.status);
	if (!isSession(session)) throw new AuthClientError("INVALID_SESSION", url);
	return {
		session,
		rejected
	};
}

//#endregion
//#region src/client/shared/oauth.ts
function createBrowserOAuthFlow(baseUrl) {
	const storageKey = `gau:oauth:${baseUrl}`;
	return {
		async authorize(provider, options) {
			const { codeVerifier: verifier, codeChallenge: challenge } = await generatePKCE();
			window.sessionStorage.setItem(storageKey, JSON.stringify({
				verifier,
				createdAt: Date.now()
			}));
			const url = new URL(`${baseUrl}/${provider}`, window.location.href);
			url.searchParams.set("code_challenge", challenge);
			url.searchParams.set("redirectTo", options?.redirectTo ?? window.location.origin);
			if (options?.profile) url.searchParams.set("profile", options.profile);
			return url.href;
		},
		async complete(code) {
			const stored = window.sessionStorage.getItem(storageKey);
			window.sessionStorage.removeItem(storageKey);
			let proof;
			try {
				proof = stored && JSON.parse(stored);
			} catch {
				throw new AuthClientError("INVALID_PROOF", baseUrl);
			}
			if (!proof || typeof proof !== "object" || !("verifier" in proof) || typeof proof.verifier !== "string" || !/^[A-Za-z0-9_-]{43,128}$/.test(proof.verifier) || !("createdAt" in proof) || typeof proof.createdAt !== "number" || !Number.isFinite(proof.createdAt) || Date.now() - proof.createdAt > 6e5 || proof.createdAt > Date.now()) throw new AuthClientError("INVALID_PROOF", baseUrl);
			const result = await requestAuthJson(`${baseUrl}/token`, {
				method: "POST",
				credentials: "omit",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					code,
					codeVerifier: proof.verifier
				})
			});
			if (!result || typeof result !== "object" || !("token" in result) || typeof result.token !== "string" || !result.token) throw new AuthClientError("INVALID_RESPONSE", `${baseUrl}/token`);
			return result.token;
		}
	};
}

//#endregion
//#region src/client/vanilla/index.ts
function buildQuery(params) {
	const q = new URLSearchParams();
	for (const [k, v] of Object.entries(params)) if (v != null && v !== "") q.set(k, String(v));
	const s = q.toString();
	return s ? `?${s}` : "";
}
function createAuthClient({ baseUrl, scheme = "gau", session, credentials = isTauri() ? "omit" : "include" }) {
	const emailFlow = createEmailFlow(baseUrl);
	const oauthFlow = createBrowserOAuthFlow(baseUrl);
	let sessionLoaded = session !== void 0;
	let currentSession = session ?? {
		user: null,
		session: null,
		accounts: null,
		providers: []
	};
	let revision = 0;
	let authRevision = 0;
	let currentSessionError = null;
	const listeners = /* @__PURE__ */ new Set();
	const errorListeners = /* @__PURE__ */ new Set();
	function reportSessionError(error) {
		currentSessionError = error;
		for (const listener of errorListeners) listener(error);
	}
	function requestCredentials(token) {
		return {
			credentials: token ? "omit" : credentials,
			...token ? { headers: { Authorization: `Bearer ${token}` } } : {}
		};
	}
	const notify = () => {
		for (const l of listeners) l(currentSession);
	};
	async function fetchSession() {
		const token = getSessionToken();
		const { session } = await requestSession(`${baseUrl}/session`, requestCredentials(token));
		return session;
	}
	async function refreshSession() {
		const started = ++revision;
		const token = getSessionToken();
		try {
			const { session: next, rejected } = await requestSession(`${baseUrl}/session`, requestCredentials(token));
			if (started !== revision || getSessionToken() !== token) return currentSession;
			if (rejected && token) clearSessionToken();
			currentSession = next;
			sessionLoaded = true;
			reportSessionError(null);
			notify();
			return next;
		} catch (error) {
			if (started === revision && getSessionToken() === token) reportSessionError(error);
			throw error;
		}
	}
	async function applySessionToken(token) {
		authRevision++;
		try {
			storeSessionToken(token);
		} finally {
			await refreshSession();
		}
	}
	function onSessionChange(listener) {
		listeners.add(listener);
		return () => listeners.delete(listener);
	}
	async function handleRedirectCallback(replaceUrl) {
		if (typeof window === "undefined") return false;
		const search = new URLSearchParams(window.location.search);
		const code = (credentials === "omit" || getSessionToken()) && !isTauri() ? search.get("code") : null;
		const token = new URLSearchParams(window.location.hash?.substring(1)).get("token");
		if (!code && !token && window.location.hash !== "#_=_") return false;
		if (code) search.delete("code");
		const cleanUrl = window.location.pathname + (code ? search.size ? `?${search}` : "" : window.location.search) + (code ? window.location.hash : "");
		if (replaceUrl) replaceUrl(cleanUrl);
		else window.history.replaceState(null, "", cleanUrl);
		if (!code && !token) return false;
		revision++;
		const started = ++authRevision;
		try {
			const sessionToken = code ? await oauthFlow.complete(code) : token;
			if (started !== authRevision) return false;
			await applySessionToken(sessionToken);
		} catch (error) {
			if (started === authRevision) reportSessionError(error);
			throw error;
		}
		return true;
	}
	function makeProviderUrl(provider, params) {
		return `${baseUrl}/${provider}${buildQuery({
			redirectTo: params?.redirectTo,
			profile: params?.profile != null ? String(params.profile) : void 0
		})}`;
	}
	function makeLinkUrl(provider, params) {
		return `${baseUrl}/link/${provider}${buildQuery({
			redirectTo: params.redirectTo,
			profile: params.profile != null ? String(params.profile) : void 0,
			redirect: params.redirect
		})}`;
	}
	async function emailAction(options, linking) {
		const starting = typeof options.email === "string";
		const proof = starting ? await emailFlow.start() : void 0;
		const token = linking ? getSessionToken() : null;
		const response = await fetch(`${baseUrl}/${linking ? "link/" : ""}email`, {
			method: "POST",
			credentials: token ? "omit" : credentials,
			headers: {
				"Content-Type": "application/json",
				...token ? { Authorization: `Bearer ${token}` } : {}
			},
			body: JSON.stringify(starting ? {
				...options,
				clientChallenge: proof.clientChallenge,
				session: credentials === "omit" ? "token" : "cookie"
			} : {
				...options,
				verifier: emailFlow.get(options.challengeId)
			})
		});
		const result = await response.json();
		if (!response.ok) throw Object.assign(new Error(result.error ?? "Email sign-in failed."), {
			code: result.code,
			status: response.status
		});
		if (starting) emailFlow.save(result.challengeId, proof.verifier);
		else {
			emailFlow.clear(options.challengeId);
			if (result.token) await applySessionToken(result.token);
			else await refreshSession();
		}
		const { token: _token, ...safeResult } = result;
		return safeResult;
	}
	async function signIn(provider, options) {
		if (provider === "email") {
			if (!options || !("email" in options || "challengeId" in options)) throw new Error("Email sign-in requires an email address or a verification code.");
			return emailAction(options, false);
		}
		return oauthSignIn(provider, options);
	}
	async function oauthSignIn(provider, options) {
		const url = makeProviderUrl(provider, options);
		if (isTauri()) {
			const { signInWithTauri } = await Promise.resolve().then(() => tauri_exports);
			await signInWithTauri(provider, baseUrl, scheme, options?.redirectTo, options?.profile);
		} else if (credentials === "omit" && typeof window !== "undefined") return oauthFlow.authorize(provider, {
			...options,
			profile: options?.profile == null ? void 0 : String(options.profile)
		});
		return url;
	}
	async function linkAccount(provider, options) {
		if (provider === "email") {
			if (!options || !("email" in options || "challengeId" in options)) throw new Error("Linking email requires an email address or a verification code.");
			return emailAction(options, true);
		}
		return oauthLinkAccount(provider, options);
	}
	async function oauthLinkAccount(provider, options) {
		if (isTauri()) {
			const { linkAccountWithTauri } = await Promise.resolve().then(() => tauri_exports);
			await linkAccountWithTauri(provider, baseUrl, scheme, options?.redirectTo, options?.profile);
			return makeLinkUrl(provider, {
				redirectTo: options?.redirectTo,
				profile: options?.profile,
				redirect: "false"
			});
		}
		let linkUrl = makeLinkUrl(provider, {
			redirectTo: options?.redirectTo,
			profile: options?.profile,
			redirect: "false"
		});
		const token = getSessionToken();
		if (token && typeof window !== "undefined") {
			const url = new URL(await oauthFlow.authorize(`link/${provider}`, {
				...options,
				redirectTo: options?.redirectTo ?? window.location.href,
				profile: options?.profile == null ? void 0 : String(options.profile)
			}));
			url.searchParams.set("redirect", "false");
			linkUrl = url.href;
		}
		const fetchOptions = requestCredentials(token);
		const res = await fetch(linkUrl, fetchOptions);
		if (res.redirected) return res.url;
		try {
			const data = await res.json();
			if (data?.url) return data.url;
		} catch {}
		return linkUrl;
	}
	async function unlinkAccount(provider) {
		const fetchOptions = requestCredentials(getSessionToken());
		if ((await fetch(`${baseUrl}/unlink/${provider}`, {
			method: "POST",
			...fetchOptions
		})).ok) {
			await refreshSession();
			return true;
		}
		return false;
	}
	async function signOut() {
		const token = getSessionToken();
		clearSessionToken();
		revision++;
		const started = ++authRevision;
		currentSession = {
			user: null,
			session: null,
			accounts: null,
			providers: currentSession.providers
		};
		reportSessionError(null);
		notify();
		const headers = token ? { Authorization: `Bearer ${token}` } : void 0;
		try {
			const response = await fetch(`${baseUrl}/signout`, {
				method: "POST",
				credentials,
				...headers ? { headers } : {}
			});
			if (!response.ok) throw new AuthClientError("HTTP_ERROR", `${baseUrl}/signout`, response.status);
		} finally {
			if (started === authRevision) await refreshSession();
		}
	}
	async function startTauriBridge() {
		if (!isTauri()) return;
		const { setupTauriListener, handleTauriDeepLink } = await Promise.resolve().then(() => tauri_exports);
		return await setupTauriListener(async (url) => {
			const started = authRevision;
			await handleTauriDeepLink(url, baseUrl, scheme, (token) => {
				if (started === authRevision) return applySessionToken(token);
			});
		});
	}
	/**
	* Fetch wrapper that automatically handles authentication:
	* - Adds Authorization header if a token is stored (Tauri/mobile)
	* - Uses the configured credentials when no bearer token is stored
	* - Automatically stores refreshed tokens from X-Refreshed-Token header
	*/
	async function authFetch(input, init = {}) {
		const token = getSessionToken();
		const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : void 0));
		if (token) headers.set("Authorization", `Bearer ${token}`);
		const res = await globalThis.fetch(input, {
			...init,
			headers,
			credentials: token ? "omit" : init.credentials ?? credentials
		});
		if (token && getSessionToken() === token) handleRefreshedToken(res);
		return res;
	}
	return {
		/** Apply fresh server data after navigation. This does not authenticate a request. */
		setSession(session) {
			revision++;
			currentSession = session;
			sessionLoaded = true;
			reportSessionError(null);
			notify();
		},
		get session() {
			return currentSession;
		},
		get sessionError() {
			return currentSessionError;
		},
		get sessionLoaded() {
			return sessionLoaded;
		},
		onSessionError(listener) {
			errorListeners.add(listener);
			return () => errorListeners.delete(listener);
		},
		fetch: authFetch,
		fetchSession,
		refreshSession,
		applySessionToken,
		handleRedirectCallback,
		onSessionChange,
		signIn,
		linkAccount,
		unlinkAccount,
		signOut,
		startTauriBridge
	};
}

//#endregion
//#region src/client/solid/Protected.tsx
function Protected(page, fallbackOrRedirect) {
	return () => {
		const auth = useAuth();
		const navigate = useNavigate();
		const isRedirectMode = typeof fallbackOrRedirect === "string" || fallbackOrRedirect === void 0;
		const redirectTo = isRedirectMode ? fallbackOrRedirect ?? "/" : void 0;
		const Fallback = !isRedirectMode ? fallbackOrRedirect : void 0;
		const Redirect = () => {
			onMount(() => {
				if (!isServer && redirectTo) navigate(redirectTo, { replace: true });
			});
			return null;
		};
		return <Show when={!auth.isLoading()} fallback={null}>
        <Show when={auth.session().user} fallback={isRedirectMode ? <Redirect /> : Fallback ? <Fallback /> : null}>
          {page(auth.session)}
        </Show>
      </Show>;
	};
}

//#endregion
//#region src/client/solid/index.tsx
const AuthContext = createContext();
function AuthProvider(props) {
	const scheme = untrack(() => props.scheme ?? "gau");
	const baseUrl = untrack(() => props.baseUrl ?? "/api/auth");
	if (!isServer && isTauri()) installSolidStartFetchBridge();
	const client = untrack(() => props.client) ?? createAuthClient({
		baseUrl,
		scheme
	});
	const hasExternalSession = () => props.session !== void 0;
	const [mounted, setMounted] = createSignal(false);
	const [isRefreshing, setIsRefreshing] = createSignal(false);
	const [isReady, setIsReady] = createSignal(false);
	const [sessionError, setSessionError] = createSignal(client.sessionError);
	const [clientOverride, setClientOverride] = createSignal(null);
	const [clientSession, setClientSession] = createSignal(null);
	createEffect(() => {
		const next = props.session?.();
		if (next) {
			untrack(() => client.setSession(next));
			setClientOverride(null);
		}
	});
	const setResolvedSession = (next) => {
		if (hasExternalSession()) setClientOverride(next);
		else setClientSession(next);
	};
	const session = createMemo(() => {
		const override = clientOverride();
		if (override !== null) return override;
		if (hasExternalSession()) {
			const ext = props.session();
			return clientOverride() ?? ext ?? createEmptyClientSession();
		}
		return clientSession() ?? client.session ?? createEmptyClientSession();
	});
	const isLoading = createMemo(() => {
		if (hasExternalSession()) return props.session?.loading ?? false;
		return !mounted() || !isReady() || clientSession() === null && isRefreshing();
	});
	const auth = createClientAuth({
		client,
		refreshOnMount: !untrack(hasExternalSession) && !client.sessionLoaded,
		redirectTo: untrack(() => props.redirectTo),
		setSession: setResolvedSession,
		onReady: () => {
			setIsReady(true);
		},
		onRefreshing: (refreshing) => {
			setIsRefreshing(refreshing);
		},
		onSessionError: (error) => setSessionError(() => error)
	});
	onMount(() => {
		if (!untrack(hasExternalSession)) {
			setMounted(true);
			setClientSession(client.session);
		}
		onCleanup(auth.mount());
	});
	return <AuthContext.Provider value={{
		session,
		isLoading,
		sessionError,
		...auth.controls
	}}>
      {props.children}
    </AuthContext.Provider>;
}
function useAuth() {
	const context = useContext(AuthContext);
	if (!context) throw new Error("useAuth must be used within an AuthProvider");
	return context;
}

//#endregion
export { AuthProvider, Protected, useAuth };
//# sourceMappingURL=index.jsx.map