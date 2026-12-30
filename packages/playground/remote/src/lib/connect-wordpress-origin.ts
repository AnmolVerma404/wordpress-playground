import { getURLScope } from '@php-wasm/scopes';
import { streamToPort } from '@php-wasm/universal';
import { responseTo } from '@php-wasm/web-service-worker';
import type { RemoteAPI } from '@php-wasm/universal';
import type { PlaygroundWorkerEndpoint } from './playground-worker-endpoint';
import {
	playgroundOrigin,
	wordPressSiteUrl,
	releaseBase,
	usesMultiReleaseDirectoryLayout,
} from './config';
import { joinPaths } from '@php-wasm/util';
import { runtimeStaticAssetsDirectory } from './wordpress-static-assets';
import { getWordPressBridgePath } from './wordpress-bridge-path';
import {
	mountWordPressBridge,
	RUNTIME_PARTITION_LOCK_PREFIX,
} from './mount-wordpress-bridge';
import type { WordPressBridgeResponse } from './mount-wordpress-bridge';
// @ts-ignore -- Provided by Vite.
import { buildVersion } from 'virtual:remote-config';

/**
 * Connect WordPress HTTP requests on a separate origin to this app-origin PHP worker.
 *
 * For example, remote.html on playground.wordpress.net runs PHP, but the visible
 * WordPress iframe loads wpsandbox.wordpress.net/scope:site-a/. The WordPress
 * service worker cannot message remote.html directly: it can only reach windows
 * on its own origin. This function creates a hidden WordPress-origin iframe as
 * a sibling of the visible WordPress iframe. Requests take this path:
 *
 * WordPress page -> WordPress service worker -> hidden iframe
 *   -> remote.html (this listener) -> the supplied PHP worker.
 *
 * Only messages from that exact hidden iframe, at the configured WordPress origin,
 * with the supplied scope reach PHP. The HTTP URL must also use that origin and
 * scope. The connection exposes two operations: HTTP requests and the directory
 * name for shared WordPress assets. It does not forward the full PHP API, file
 * handles, mount options, or requests for a different scope. Response status and
 * headers return as message data; body chunks travel through a MessagePort.
 *
 * Call after PHP has booted. Resolves when the bridge reports its service worker
 * is ready, not when a WordPress page has loaded. On success, the hidden iframe
 * and listener remain for the lifetime of remote.html. If no ready message arrives
 * within 30 seconds, both are removed and the promise rejects.
 *
 * Production URLs name this app's /releases/<id>/wordpress-bridge.html. Development
 * and portable builds use /wordpress-bridge-<buildVersion>.html instead. A worker
 * can generate its own release's bridge HTML and its matching build-version alias.
 * Requests naming another release or build reach HTTP, so an older worker cannot
 * substitute HTML that names its own script. The unversioned compatibility alias
 * also uses worker-generated HTML. The bridge registers the WordPress worker and
 * waits for activation before reporting ready.
 *
 * After connection, reject app-service-worker HTTP requests for this scope with
 * 404. Returning this site's HTML there would let its scripts run on the app
 * origin with app storage access, bypassing the sandbox origin entirely.
 * The rejection listener lasts with remote.html and survives worker restarts.
 *
 * The scope selects a PHP instance; it does not prove which WordPress page made
 * the HTTP request. Pages sharing the WordPress origin can still request another
 * running site's known scope. This connection also does not prevent WordPress
 * from embedding a fresh app/API document and connecting to that separate API.
 *
 * @param client The already-booted PHP worker that will serve this site's requests.
 * @param scope The site's URL routing scope, as supplied in its PHP boot options.
 */
export async function connectWordPressOrigin(
	client: RemoteAPI<PlaygroundWorkerEndpoint>,
	scope: string
) {
	await mountWordPressBridge(
		scope,
		getWordPressBridgeUrl(scope).href,
		(data) => handleWordPressBridgeRequest(client, scope, data)
	);
	// Explicitly reject this site's app-origin HTTP route so /scope:site-a/ cannot
	// render its WordPress HTML with app storage access. Only the sandbox bridge above
	// may send this site's HTTP requests to PHP. Keep this listener with the
	// connection for remote.html's lifetime; it must also work after a SW restart.
	navigator.serviceWorker.addEventListener('message', (event) => {
		if (event.data?.scope !== scope || event.data.method !== 'request')
			return;
		event.source!.postMessage(
			responseTo(event.data.requestId, {
				httpStatusCode: 404,
				headers: {},
				bytes: new Uint8Array(),
			})
		);
	});
}

/**
 * Hold a partition-scoped Web Lock so top-level popups can detect whether they
 * share this runtime's storage partition without messaging overhead.
 */
export function holdRuntimePartitionLock(scope: string) {
	if (typeof navigator === 'undefined' || !navigator.locks?.request) return;
	void navigator.locks
		.request(
			`${RUNTIME_PARTITION_LOCK_PREFIX}${scope}`,
			() => new Promise<void>(() => {})
		)
		.catch(() => {});
}

/**
 * Relay HTTP/metadata requests from top-level popup tabs on playgroundOrigin
 * when this runtime runs inside a cross-origin iframe's storage partition.
 */
export function listenForWordPressPopupRelay(
	client: RemoteAPI<PlaygroundWorkerEndpoint>,
	scope: string,
	singleOriginServiceWorkerUrl?: string
) {
	const isSplitOrigin = wordPressSiteUrl !== playgroundOrigin;
	const bridgeUrl = isSplitOrigin ? getWordPressBridgeUrl(scope).href : null;
	const serviceWorkerUrl = isSplitOrigin
		? null
		: (singleOriginServiceWorkerUrl ?? null);
	let bridgeOwner: Window | null = null;
	const readyWaiters: MessagePort[] = [];

	window.addEventListener('message', async (event) => {
		if (
			event.origin !== playgroundOrigin ||
			!event.source ||
			event.source === window ||
			event.data?.scope !== scope
		) {
			return;
		}
		const replyPort = event.ports[0];
		switch (event.data.type) {
			case 'wordpress-popup-connect':
				if (!replyPort) return;
				replyPort.postMessage({ bridgeUrl, serviceWorkerUrl });
				replyPort.close();
				return;
			case 'wordpress-popup-bridge-ready':
				bridgeOwner = event.source as Window;
				for (const port of readyWaiters.splice(0)) {
					port.postMessage(true);
					port.close();
				}
				return;
			case 'wordpress-popup-wait-ready':
				if (!replyPort) return;
				if (bridgeOwner && !bridgeOwner.closed) {
					replyPort.postMessage(true);
					replyPort.close();
				} else {
					readyWaiters.push(replyPort);
				}
				return;
			case 'wordpress-popup-bridge-request': {
				if (!replyPort) return;
				const result = await handleWordPressBridgeRequest(
					client,
					scope,
					event.data
				);
				replyPort.postMessage(
					result?.response ?? null,
					result?.transfer ?? []
				);
				replyPort.close();
			}
		}
	});
}

async function handleWordPressBridgeRequest(
	client: RemoteAPI<PlaygroundWorkerEndpoint>,
	scope: string,
	data: { method?: string; args?: any[] }
): Promise<WordPressBridgeResponse | null> {
	const { method } = data;
	let response;
	const transfer: Transferable[] = [];
	try {
		if (method === 'request') {
			const request = data.args?.[0];
			const target = new URL(request?.url);
			if (
				target.origin !== wordPressSiteUrl ||
				getURLScope(target) !== scope
			)
				return null;
			// Do not forward arbitrary PHP options, mount devices, or caller-selected scopes.
			const result = await client.requestStreamed({
				url: target.href,
				method: request.method,
				headers: request.headers,
				body: request.body,
			});
			// Resolve metadata first: a short body must not close its port before transfer.
			const httpStatusCode = await result.httpStatusCode;
			const headers = await result.headers;
			const bodyPort = streamToPort(result.stdout);
			transfer.push(bodyPort);
			response = { httpStatusCode, headers, bodyPort };
		} else if (method === 'getWordPressModuleDetails') {
			response = {
				staticAssetsDirectory: runtimeStaticAssetsDirectory(
					await client.getWordPressModuleDetails()
				),
			};
		} else {
			return null;
		}
	} catch (error) {
		response = {
			httpStatusCode: 500,
			headers: { 'content-type': ['text/plain'] },
			bytes: new TextEncoder().encode(String(error)),
		};
	}
	return { response, transfer };
}

function getWordPressBridgeUrl(scope: string): URL {
	// Name this app's release, or its buildVersion for development/portable builds.
	// An installed worker can answer the unversioned alias with its own script URL.
	// Qualified paths let it distinguish its bridge from another release or build.
	const url = new URL(
		usesMultiReleaseDirectoryLayout
			? joinPaths(releaseBase, 'wordpress-bridge.html')
			: getWordPressBridgePath(buildVersion),
		wordPressSiteUrl
	);
	url.searchParams.set('scope', scope);
	return url;
}
