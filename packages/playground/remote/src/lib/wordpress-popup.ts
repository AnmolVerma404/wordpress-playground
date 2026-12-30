import { getURLScope } from '@php-wasm/scopes';
import { portToStream, streamToPort } from '@php-wasm/universal';
import { responseTo } from '@php-wasm/web-service-worker';
import { playgroundOrigin, wordPressSiteUrl } from './config';
import {
	mountWordPressBridge,
	RUNTIME_PARTITION_LOCK_PREFIX,
} from './mount-wordpress-bridge';
import type { WordPressBridgeResponse } from './mount-wordpress-bridge';

const OPENER_CONNECT_TIMEOUT_MS = 150;
const BRIDGE_READY_TIMEOUT_MS = 15000;
const REQUEST_TIMEOUT_MS = 30000;

type OpenerRuntime = {
	opener: Window;
	bridgeUrl: string | null;
	serviceWorkerUrl: string | null;
};

/**
 * Opens a WordPress tool in a popup with the same frame layout as the main app:
 * an app-origin top-level page containing a WordPress-origin iframe.
 *
 * Browsers can select service-worker registrations using both the WordPress
 * origin and the top-level site. Opening WordPress directly can then miss the
 * worker serving it inside the main app. This app-origin wrapper preserves
 * that top-level site, so #wp can use the existing worker and PHP instance.
 *
 * When Playground runs inside a cross-site iframe, Chrome partitions its
 * service worker separately from top-level tabs. If window.opener points back
 * to that partitioned runtime, this popup attaches a local bridge that relays
 * HTTP requests to the opener's remote.html over transferred MessagePorts.
 *
 * Scoped app routes preserve the path, query, and fragment on the WordPress origin.
 * The explicit popup route supplies its destination in the hash. Accept only scoped URLs so this
 * wrapper cannot be used to load trusted app documents into the iframe.
 * Loopback delegation is off by default. Personal WP's own entry document opts in;
 * neither the hosting domain nor URL parameters enable it.
 */
export function bootWordPressPopup({ allowLoopbackNetwork = false } = {}) {
	const isHashPopupRoute = !getURLScope(new URL(location.href));
	let latestTarget = resolvePopupTarget();
	const scope = getURLScope(latestTarget)!;
	let startupComplete = false;

	const frame = document.querySelector('#wp') as HTMLIFrameElement;
	// Only a trusted application entry point opts in; URL parameters cannot enable it.
	if (allowLoopbackNetwork) {
		frame.allow = `loopback-network ${wordPressSiteUrl}`;
	}
	if (isHashPopupRoute && typeof window !== 'undefined') {
		window.addEventListener('hashchange', () => {
			try {
				const next = resolvePopupTarget();
				if (getURLScope(next) !== scope) return;
				latestTarget = next;
				if (startupComplete) frame.src = latestTarget.href;
			} catch {
				// Ignore invalid hash updates.
			}
		});
	}
	const openerCandidates = getOpenerCandidates();
	if (openerCandidates.length === 0) {
		startupComplete = true;
		frame.src = latestTarget.href;
		return;
	}
	void connectCrossPartitionBridge(scope, openerCandidates).finally(() => {
		startupComplete = true;
		frame.src = latestTarget.href;
	});
}

function resolvePopupTarget(): URL {
	const target = getURLScope(new URL(location.href))
		? new URL(
				location.pathname + location.search + location.hash,
				wordPressSiteUrl
			)
		: new URL(location.hash.substring(1), wordPressSiteUrl);
	if (target.origin !== wordPressSiteUrl || !getURLScope(target)) {
		throw new Error('The popup URL must name a scoped WordPress page.');
	}
	return target;
}

function getOpenerCandidates(): Window[] {
	if (typeof window === 'undefined') return [];
	let opener: Window | null;
	try {
		opener = window.opener;
		if (!opener || opener.closed) return [];
	} catch {
		return [];
	}
	const candidates: Window[] = [];
	try {
		if (opener.parent && opener.parent !== opener) {
			candidates.push(opener.parent);
		}
	} catch {
		// Ignore cross-origin access errors if the browser restricts parent.
	}
	candidates.push(opener);
	return candidates;
}

async function connectCrossPartitionBridge(
	scope: string,
	openerCandidates: Window[]
) {
	try {
		if (await isRuntimeInSamePartition(scope)) return;
		const runtime = await connectToOpenerRuntime(scope, openerCandidates);
		if (!runtime) return;
		await ensurePopupBridge(runtime.opener, scope, () =>
			attachCrossPartitionBridge(runtime, scope)
		);
	} catch {
		// Fall through to loading the frame so normal error handling applies.
	}
}

async function isRuntimeInSamePartition(scope: string): Promise<boolean> {
	const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
	if (!locks?.request) return false;
	try {
		return await locks.request(
			`${RUNTIME_PARTITION_LOCK_PREFIX}${scope}`,
			{ mode: 'shared', ifAvailable: true },
			(lock) => lock === null
		);
	} catch {
		return false;
	}
}

async function connectToOpenerRuntime(
	scope: string,
	candidates: Window[]
): Promise<OpenerRuntime | null> {
	return Promise.any(
		candidates.map(async (opener) => {
			const ack = await postPortRequest<any>(
				opener,
				{ type: 'wordpress-popup-connect', scope },
				OPENER_CONNECT_TIMEOUT_MS,
				null
			);
			if (!ack) throw new Error();
			return {
				opener,
				bridgeUrl:
					typeof ack.bridgeUrl === 'string' ? ack.bridgeUrl : null,
				serviceWorkerUrl:
					typeof ack.serviceWorkerUrl === 'string'
						? ack.serviceWorkerUrl
						: null,
			};
		})
	).catch(() => null);
}

/**
 * Keep at most one active bridge per (partition, scope). Web Locks share the
 * same partition boundary as Service Workers and release automatically when
 * the holding tab closes, letting another popup take over seamlessly.
 */
async function ensurePopupBridge(
	opener: Window,
	scope: string,
	attachBridge: () => Promise<void>
) {
	const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
	if (!locks?.request) {
		await attachBridge();
		return;
	}
	const lockName = `playground-popup-bridge:${scope}`;
	const runAsOwner = async () => {
		await attachBridge();
		opener.postMessage(
			{ type: 'wordpress-popup-bridge-ready', scope },
			playgroundOrigin
		);
	};

	let isOwner = false;
	await new Promise<void>((resolve, reject) => {
		void locks
			.request(lockName, { ifAvailable: true }, async (lock) => {
				if (!lock) return resolve();
				isOwner = true;
				try {
					await runAsOwner();
					resolve();
				} catch (error) {
					return reject(error);
				}
				await new Promise<void>(() => {});
			})
			.catch(reject);
	});
	if (isOwner) return;

	let stopWaiting!: () => void;
	const waitStopped = new Promise<void>((r) => {
		stopWaiting = r;
	});
	void locks
		.request(lockName, async () => {
			if (opener.closed) return stopWaiting();
			try {
				await runAsOwner();
				await new Promise<void>(() => {});
			} catch {
				// Release lock and stop waiting so the frame still loads.
				stopWaiting();
			}
		})
		.catch(() => stopWaiting());

	await Promise.race([
		postPortRequest(
			opener,
			{ type: 'wordpress-popup-wait-ready', scope },
			BRIDGE_READY_TIMEOUT_MS,
			true
		),
		waitStopped,
	]);
}

async function attachCrossPartitionBridge(
	runtime: OpenerRuntime,
	scope: string
) {
	if (wordPressSiteUrl !== playgroundOrigin) {
		if (!isValidBridgeUrl(runtime.bridgeUrl, scope)) {
			throw new Error('Invalid WordPress bridge URL.');
		}
		await mountWordPressBridge(
			scope,
			runtime.bridgeUrl!,
			(data) => requestFromOpener(runtime.opener, scope, data),
			BRIDGE_READY_TIMEOUT_MS
		);
		return;
	}
	if (!navigator.serviceWorker) {
		throw new Error('Service workers are unavailable.');
	}
	try {
		await navigator.serviceWorker.register(
			resolveSingleOriginServiceWorkerUrl(runtime.serviceWorkerUrl),
			{ type: 'module', updateViaCache: 'none' }
		);
	} catch {
		// Fall through to waiting for an already-installed worker.
	}
	await Promise.race([
		navigator.serviceWorker.ready,
		new Promise<never>((_, reject) =>
			setTimeout(
				() => reject(new Error('Popup service worker did not start.')),
				BRIDGE_READY_TIMEOUT_MS
			)
		),
	]);
	navigator.serviceWorker.addEventListener('message', async (event) => {
		if (event.data?.scope !== scope || !event.source) return;
		const result = await requestFromOpener(
			runtime.opener,
			scope,
			event.data
		);
		if (!result) return;
		(event.source as ServiceWorker).postMessage(
			responseTo(event.data.requestId, result.response),
			result.transfer
		);
	});
}

async function requestFromOpener(
	opener: Window,
	scope: string,
	data: { method?: string; args?: any[] }
): Promise<WordPressBridgeResponse | null> {
	const fallback = closedOpenerResponse();
	const response = opener.closed
		? fallback
		: await postPortRequest<any>(
				opener,
				{
					type: 'wordpress-popup-bridge-request',
					scope,
					method: data.method,
					args: data.args,
				},
				REQUEST_TIMEOUT_MS,
				fallback
			);
	if (!response) return null;
	if (response.bodyPort) {
		response.bodyPort = streamToPort(portToStream(response.bodyPort));
	}
	return { response, transfer: response.bodyPort ? [response.bodyPort] : [] };
}

function postPortRequest<T>(
	target: Window,
	message: Record<string, unknown>,
	timeoutMs: number,
	fallback: T
): Promise<T> {
	return new Promise((resolve) => {
		const { port1, port2 } = new MessageChannel();
		let settled = false;
		const finish = (value: T) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			port1.close();
			resolve(value);
		};
		const timer = setTimeout(() => finish(fallback), timeoutMs);
		port1.onmessage = (event) => finish(event.data as T);
		try {
			target.postMessage(message, playgroundOrigin, [port2]);
		} catch {
			port2.close();
			finish(fallback);
		}
	});
}

function isValidBridgeUrl(bridgeUrl: string | null, scope: string): boolean {
	if (!bridgeUrl) return false;
	try {
		const parsed = new URL(bridgeUrl);
		return (
			parsed.origin === wordPressSiteUrl &&
			parsed.searchParams.get('scope') === scope
		);
	} catch {
		return false;
	}
}

function resolveSingleOriginServiceWorkerUrl(
	serviceWorkerUrl: string | null
): URL {
	if (serviceWorkerUrl) {
		try {
			const parsed = new URL(serviceWorkerUrl, playgroundOrigin);
			if (parsed.origin === playgroundOrigin) return parsed;
		} catch {
			// Fall back to default root worker path.
		}
	}
	return new URL('/sw.js', location.origin);
}

function closedOpenerResponse() {
	return {
		httpStatusCode: 503,
		headers: { 'content-type': ['text/plain; charset=utf-8'] },
		bytes: new TextEncoder().encode(
			'This Playground session has been closed.'
		),
	};
}
