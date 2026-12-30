import { wordPressSiteUrl } from './config';

export const RUNTIME_PARTITION_LOCK_PREFIX = 'playground-runtime-partition:';

export type WordPressBridgeResponse = {
	response: unknown;
	transfer: Transferable[];
};

/**
 * Mount a hidden WordPress-origin bridge iframe and relay its HTTP/metadata
 * requests through `onRequest` until it reports `wordpress-bridge-ready`.
 */
export async function mountWordPressBridge(
	scope: string,
	bridgeUrl: string,
	onRequest: (data: {
		method?: string;
		args?: any[];
	}) => Promise<WordPressBridgeResponse | null>,
	timeoutMs = 30000
): Promise<void> {
	const bridge = document.createElement('iframe');
	bridge.hidden = true;
	bridge.title = 'WordPress bridge';
	bridge.src = bridgeUrl;
	await new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => {
			window.removeEventListener('message', onMessage);
			bridge.remove();
			reject(new Error('WordPress bridge did not start.'));
		}, timeoutMs);
		async function onMessage(event: MessageEvent) {
			if (
				event.source !== bridge.contentWindow ||
				event.origin !== wordPressSiteUrl ||
				event.data?.scope !== scope
			) {
				return;
			}
			if (event.data.type === 'wordpress-bridge-ready') {
				clearTimeout(timeout);
				resolve();
				return;
			}
			if (event.data.type !== 'wordpress-bridge-request') return;
			const result = await onRequest(event.data);
			if (!result || !bridge.contentWindow) return;
			bridge.contentWindow.postMessage(
				{
					type: 'wordpress-bridge-response',
					scope,
					requestId: event.data.requestId,
					response: result.response,
				},
				wordPressSiteUrl,
				result.transfer
			);
		}
		window.addEventListener('message', onMessage);
		document.body.append(bridge);
	});
}
