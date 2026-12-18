import { validateClientIdUrl } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * Workers-safe transport for Better Auth's CIMD plugin.
 *
 * Uses `redirect: "manual"` and explicitly rejects HTTP redirects (301, 302,
 * 303, 307, 308) to prevent open-redirect / SSRF bypasses, while passing
 * 304 Not Modified responses through so conditional If-None-Match
 * revalidation works.
 */
export function createCimdFetch(fetchImpl: FetchLike = fetch): ClientMetadataResourceFetch {
	return async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);

		if (url.protocol !== "https:") {
			throw new TypeError("CIMD transport requires an HTTPS URL");
		}
		if (request.method !== "GET" && request.method !== "HEAD") {
			throw new TypeError("CIMD transport supports only GET and HEAD");
		}
		const urlError = validateClientIdUrl(url.toString());
		if (urlError) {
			throw new TypeError(urlError);
		}

		const signal = init?.signal ?? (input instanceof Request ? input.signal : request.signal);
		const response = await fetchImpl(url.toString(), {
			method: request.method,
			headers: request.headers,
			signal,
			redirect: "manual",
		});

		if (response.redirected || REDIRECT_STATUSES.has(response.status)) {
			await response.body?.cancel();
			throw new Error(`CIMD transport refused redirect status ${response.status}`);
		}

		return response;
	};
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch = createCimdFetch();
