import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loginAnthropic, refreshAnthropicToken } from "../src/utils/oauth/anthropic.ts";
import type { OAuthCallbackPageOptions } from "../src/utils/oauth/types.ts";

function jsonResponse(body: unknown, status: number = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
		},
	});
}

function getUrl(input: unknown): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.toString();
	}
	if (input instanceof Request) {
		return input.url;
	}
	throw new Error(`Unsupported fetch input: ${String(input)}`);
}

function getJsonBody(init?: RequestInit): Record<string, string> {
	if (typeof init?.body !== "string") {
		throw new Error(`Expected string request body, got ${typeof init?.body}`);
	}
	return JSON.parse(init.body) as Record<string, string>;
}

type CallbackResponse = {
	statusCode: number | undefined;
	body: string;
};

function readCallbackPage(url: string): Promise<CallbackResponse> {
	return new Promise((resolve, reject) => {
		const req = request(url, (res) => {
			let body = "";
			res.on("data", (chunk: string | Buffer) => {
				body += chunk.toString();
			});
			res.on("end", () => {
				resolve({ statusCode: res.statusCode, body });
			});
		});
		req.on("error", reject);
		req.end();
	});
}

describe.sequential("Anthropic OAuth", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("keeps the localhost redirect_uri for manual callback login", async () => {
		let authUrl = "";
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			expect(getUrl(input)).toBe("https://platform.claude.com/v1/oauth/token");
			expect(init?.method).toBe("POST");
			const body = getJsonBody(init);
			expect(body.grant_type).toBe("authorization_code");
			expect(body.code).toBe("manual-code");
			expect(body.redirect_uri).toBe("http://localhost:53692/callback");
			return jsonResponse({
				access_token: "access-token",
				refresh_token: "refresh-token",
				expires_in: 3600,
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const credentials = await loginAnthropic({
			onAuth: (info) => {
				authUrl = info.url;
			},
			onPrompt: async () => "",
			onManualCodeInput: async () => {
				const url = new URL(authUrl);
				const state = url.searchParams.get("state");
				const redirectUri = url.searchParams.get("redirect_uri");
				if (!state || !redirectUri) {
					throw new Error("Missing OAuth state or redirect_uri in auth URL");
				}
				return `${redirectUri}?code=manual-code&state=${state}`;
			},
		});

		expect(credentials.access).toBe("access-token");
		expect(credentials.refresh).toBe("refresh-token");
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it("uses an opt-in custom browser callback page renderer", async () => {
		const renderedPages: OAuthCallbackPageOptions[] = [];
		let sendCallback: ((url: string) => void) | undefined;
		const callbackResponsePromise = new Promise<CallbackResponse>((resolve, reject) => {
			sendCallback = (url) => {
				readCallbackPage(url).then(resolve, reject);
			};
		});

		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			expect(getUrl(input)).toBe("https://platform.claude.com/v1/oauth/token");
			expect(init?.method).toBe("POST");
			const body = getJsonBody(init);
			expect(body.grant_type).toBe("authorization_code");
			expect(body.code).toBe("browser-code");
			return jsonResponse({
				access_token: "access-token",
				refresh_token: "refresh-token",
				expires_in: 3600,
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const credentialsPromise = loginAnthropic({
			onAuth: (info) => {
				const authUrl = new URL(info.url);
				const state = authUrl.searchParams.get("state");
				const redirectUri = authUrl.searchParams.get("redirect_uri");
				if (!state || !redirectUri) {
					throw new Error("Missing OAuth state or redirect_uri in auth URL");
				}
				const callbackUrl = new URL(redirectUri);
				callbackUrl.hostname = "127.0.0.1";
				callbackUrl.searchParams.set("code", "browser-code");
				callbackUrl.searchParams.set("state", state);
				sendCallback?.(callbackUrl.toString());
			},
			onPrompt: async () => {
				throw new Error("Prompt should not be used");
			},
			onManualCodeInput: async () => {
				const response = await callbackResponsePromise;
				if (response.statusCode !== 200) {
					throw new Error(`Unexpected callback response status: ${response.statusCode}`);
				}
				return "";
			},
			renderCallbackPage: (options) => {
				renderedPages.push(options);
				return `<html><body><h1>${options.heading}</h1><p>${options.message}</p></body></html>`;
			},
		});

		const [credentials, callbackResponse] = await Promise.all([credentialsPromise, callbackResponsePromise]);

		expect(credentials.access).toBe("access-token");
		expect(credentials.refresh).toBe("refresh-token");
		expect(callbackResponse.statusCode).toBe(200);
		expect(callbackResponse.body).toBe(
			"<html><body><h1>Authentication successful</h1><p>Anthropic authentication completed. You can close this window.</p></body></html>",
		);
		expect(renderedPages).toEqual([
			{
				title: "Authentication successful",
				heading: "Authentication successful",
				message: "Anthropic authentication completed. You can close this window.",
			},
		]);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it("omits scope from refresh token requests", async () => {
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			expect(getUrl(input)).toBe("https://platform.claude.com/v1/oauth/token");
			expect(init?.method).toBe("POST");
			const body = getJsonBody(init);
			expect(body.grant_type).toBe("refresh_token");
			expect(body.client_id).toBeTruthy();
			expect(body.refresh_token).toBe("refresh-token");
			expect(body).not.toHaveProperty("scope");
			return jsonResponse({
				access_token: "new-access-token",
				refresh_token: "new-refresh-token",
				expires_in: 3600,
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const credentials = await refreshAnthropicToken("refresh-token");

		expect(credentials.access).toBe("new-access-token");
		expect(credentials.refresh).toBe("new-refresh-token");
		expect(fetchMock).toHaveBeenCalledOnce();
	});
});
