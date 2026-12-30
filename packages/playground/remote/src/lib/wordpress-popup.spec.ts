import { vi } from 'vitest';

const config = vi.hoisted(() => ({
	playgroundOrigin: 'https://my.wordpress.net',
	wordPressSiteUrl: 'https://wpsandbox.wordpress.net',
}));

vi.mock('./config', () => config);

describe('WordPress popup loopback permission', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.resetModules();
	});

	it.each([
		'https://my.wordpress.net',
		'https://playground.wordpress.net',
		'https://example.com',
	])(
		'does not implicitly delegate based on the hosting domain %s',
		async (origin) => {
			config.playgroundOrigin = origin;
			const frame = { allow: '', src: '' };
			vi.stubGlobal('location', {
				href: origin + '/wordpress-popup.html',
				hash: '#https://wpsandbox.wordpress.net/scope:popup/wp-admin/',
			});
			vi.stubGlobal('document', { querySelector: () => frame });

			const { bootWordPressPopup } = await import('./wordpress-popup');
			bootWordPressPopup();

			expect(frame.allow).toBe('');
			expect(frame.src).toBe(
				'https://wpsandbox.wordpress.net/scope:popup/wp-admin/'
			);
		}
	);
	it('lets a Personal WP entry point opt in on a custom host', async () => {
		config.playgroundOrigin = 'https://personal.example';
		const frame = { allow: '', src: '' };
		vi.stubGlobal('location', {
			origin: config.playgroundOrigin,
			href: config.playgroundOrigin + '/wordpress-popup.html',
			hash: '#https://wpsandbox.wordpress.net/scope:popup/wp-admin/',
		});
		vi.stubGlobal('document', { querySelector: () => frame });
		const { bootWordPressPopup } = await import('./wordpress-popup');
		bootWordPressPopup({ allowLoopbackNetwork: true });
		expect(frame.allow).toBe(
			'loopback-network https://wpsandbox.wordpress.net'
		);
		expect(frame.src).toBe(
			'https://wpsandbox.wordpress.net/scope:popup/wp-admin/'
		);
	});

	it.each(['#https://unrelated.example/scope:popup/', '#/api.html'])(
		'rejects an invalid destination %s before delegating',
		async (hash) => {
			const frame = { allow: '', src: '' };
			vi.stubGlobal('location', {
				href: 'https://personal.example/wordpress-popup.html',
				hash,
			});
			vi.stubGlobal('document', { querySelector: () => frame });
			const { bootWordPressPopup } = await import('./wordpress-popup');
			expect(() =>
				bootWordPressPopup({ allowLoopbackNetwork: true })
			).toThrow();
			expect(frame.allow).toBe('');
			expect(frame.src).toBe('');
		}
	);
	it.each([false, true])(
		'preserves scoped-route destinations with delegation %s',
		async (allowed) => {
			const frame = { allow: '', src: '' };
			const location = new URL(
				'https://personal.example/scope:popup/wp-admin/?preview_nonce=a%2Bb#preview'
			);
			vi.stubGlobal('location', location);
			vi.stubGlobal('document', { querySelector: () => frame });
			const { bootWordPressPopup } = await import('./wordpress-popup');
			bootWordPressPopup({ allowLoopbackNetwork: allowed });
			expect(frame.src).toBe(
				'https://wpsandbox.wordpress.net/scope:popup/wp-admin/?preview_nonce=a%2Bb#preview'
			);
			expect(frame.allow).toBe(
				allowed
					? 'loopback-network https://wpsandbox.wordpress.net'
					: ''
			);
		}
	);
});

describe('WordPress popup cross-partition opener bridge', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.resetModules();
	});

	function createPopupEnv(
		url: string,
		openerPostMessage: ReturnType<typeof vi.fn>,
		locks?: { request: ReturnType<typeof vi.fn> }
	) {
		const listeners = new Map<string, Set<(event: any) => void>>();
		const openerRemote = { closed: false, postMessage: openerPostMessage };
		const bridgePostMessage = vi.fn();
		const bridgeIframe = {
			hidden: false,
			title: '',
			src: '',
			contentWindow: { postMessage: bridgePostMessage },
			remove: vi.fn(),
		};
		const appended: unknown[] = [];
		const frame = { allow: '', src: '' };
		const createElement = vi.fn(() => bridgeIframe);
		const loc = new URL(url);

		vi.stubGlobal('location', loc);
		vi.stubGlobal('document', {
			querySelector: () => frame,
			createElement,
			body: { append: (el: unknown) => appended.push(el) },
		});
		vi.stubGlobal('window', {
			opener: { closed: false, parent: openerRemote },
			addEventListener: (type: string, cb: (e: any) => void) => {
				(
					listeners.get(type) ??
					listeners.set(type, new Set()).get(type)!
				).add(cb);
			},
			removeEventListener: (type: string, cb: (e: any) => void) => {
				listeners.get(type)?.delete(cb);
			},
		});
		if (locks) vi.stubGlobal('navigator', { locks });

		const dispatch = (type: string, event: Record<string, unknown>) => {
			for (const cb of [...(listeners.get(type) ?? [])]) cb(event);
		};
		return {
			loc,
			frame,
			openerRemote,
			bridgeIframe,
			bridgePostMessage,
			appended,
			createElement,
			dispatch,
			sendBridge: (data: Record<string, unknown>) =>
				dispatch('message', {
					origin: config.wordPressSiteUrl,
					source: bridgeIframe.contentWindow,
					data,
				}),
		};
	}

	it('attaches a hidden bridge and relays requests when opener is in another partition', async () => {
		config.playgroundOrigin = 'https://playground.wordpress.net';
		config.wordPressSiteUrl = 'https://wpsandbox.wordpress.net';
		const bridgeUrl =
			'https://wpsandbox.wordpress.net/wordpress-bridge-v1.html?scope=embedded';
		const pageUrl =
			'https://wpsandbox.wordpress.net/scope:embedded/sample-page/';

		const env = createPopupEnv(
			'https://playground.wordpress.net/scope:embedded/sample-page/',
			vi.fn((data: any, _origin: string, transfer?: MessagePort[]) => {
				if (data.type === 'wordpress-popup-connect') {
					transfer?.[0]?.postMessage({ bridgeUrl });
				} else if (data.type === 'wordpress-popup-bridge-request') {
					transfer?.[0]?.postMessage({
						httpStatusCode: 200,
						headers: {},
					});
				}
			})
		);

		const { bootWordPressPopup } = await import('./wordpress-popup');
		bootWordPressPopup();

		await vi.waitFor(() => expect(env.appended).toHaveLength(1));
		expect(env.bridgeIframe.src).toBe(bridgeUrl);
		expect(env.frame.src).toBe('');

		env.sendBridge({ type: 'wordpress-bridge-ready', scope: 'embedded' });
		await vi.waitFor(() => expect(env.frame.src).toBe(pageUrl));

		env.sendBridge({
			type: 'wordpress-bridge-request',
			scope: 'embedded',
			requestId: 42,
			method: 'request',
			args: [{ url: pageUrl }],
		});
		await vi.waitFor(() =>
			expect(env.bridgePostMessage).toHaveBeenCalledWith(
				{
					type: 'wordpress-bridge-response',
					scope: 'embedded',
					requestId: 42,
					response: { httpStatusCode: 200, headers: {} },
				},
				config.wordPressSiteUrl,
				[]
			)
		);

		env.openerRemote.closed = true;
		env.sendBridge({
			type: 'wordpress-bridge-request',
			scope: 'embedded',
			requestId: 43,
			method: 'request',
			args: [{ url: pageUrl }],
		});
		await vi.waitFor(() =>
			expect(env.bridgePostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'wordpress-bridge-response',
					scope: 'embedded',
					requestId: 43,
					response: expect.objectContaining({ httpStatusCode: 503 }),
				}),
				config.wordPressSiteUrl,
				[]
			)
		);
	});

	it('skips creating a duplicate bridge when the runtime lock is in the same partition', async () => {
		config.playgroundOrigin = 'https://playground.wordpress.net';
		config.wordPressSiteUrl = 'https://wpsandbox.wordpress.net';

		const openerPostMessage = vi.fn();
		const env = createPopupEnv(
			'https://playground.wordpress.net/scope:same/sample-page/',
			openerPostMessage,
			{
				request: vi.fn((_name, _opts, cb) => Promise.resolve(cb(null))),
			}
		);

		const { bootWordPressPopup } = await import('./wordpress-popup');
		bootWordPressPopup();

		await vi.waitFor(() =>
			expect(env.frame.src).toBe(
				'https://wpsandbox.wordpress.net/scope:same/sample-page/'
			)
		);
		expect(openerPostMessage).not.toHaveBeenCalled();
		expect(env.createElement).not.toHaveBeenCalled();
	});

	it('waits for opener readiness instead of mounting a second bridge when another popup holds the lock', async () => {
		config.playgroundOrigin = 'https://playground.wordpress.net';
		config.wordPressSiteUrl = 'https://wpsandbox.wordpress.net';

		let releaseWaiter: (() => void) | undefined;
		const env = createPopupEnv(
			'https://playground.wordpress.net/scope:shared/sample-page/',
			vi.fn((data: any, _origin: string, transfer?: MessagePort[]) => {
				if (data.type === 'wordpress-popup-connect') {
					transfer?.[0]?.postMessage({
						bridgeUrl:
							'https://wpsandbox.wordpress.net/wordpress-bridge-v1.html?scope=shared',
					});
				} else if (data.type === 'wordpress-popup-wait-ready') {
					releaseWaiter = () => transfer?.[0]?.postMessage(true);
				}
			}),
			{
				request: vi.fn((name: string, optsOrCb: any, maybeCb?: any) => {
					const cb =
						typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
					if (name === 'playground-runtime-partition:shared') {
						return Promise.resolve(cb({ name }));
					}
					return optsOrCb?.ifAvailable
						? Promise.resolve(cb(null))
						: new Promise<void>(() => {});
				}),
			}
		);

		const { bootWordPressPopup } = await import('./wordpress-popup');
		bootWordPressPopup();

		await vi.waitFor(() => expect(releaseWaiter).toBeDefined());
		expect(env.frame.src).toBe('');
		expect(env.createElement).not.toHaveBeenCalled();

		releaseWaiter!();
		await vi.waitFor(() =>
			expect(env.frame.src).toBe(
				'https://wpsandbox.wordpress.net/scope:shared/sample-page/'
			)
		);
	});

	it('relays single-origin service worker requests and retains hashchange updates during startup', async () => {
		config.playgroundOrigin = 'https://playground.test';
		config.wordPressSiteUrl = 'https://playground.test';

		const swListeners = new Set<(event: any) => void>();
		const register = vi.fn(async () => {});
		let finishSwReady!: () => void;
		const ready = new Promise<void>((r) => {
			finishSwReady = r;
		});
		const env = createPopupEnv(
			'https://playground.test/wordpress-popup.html#https://playground.test/scope:single/first/',
			vi.fn((data: any, _origin: string, transfer?: MessagePort[]) => {
				if (data.type === 'wordpress-popup-connect') {
					transfer?.[0]?.postMessage({
						serviceWorkerUrl:
							'https://playground.test/custom-sw.js',
					});
				} else if (data.type === 'wordpress-popup-bridge-request') {
					transfer?.[0]?.postMessage({
						httpStatusCode: 200,
						headers: {},
					});
				}
			})
		);
		vi.stubGlobal('navigator', {
			serviceWorker: {
				register,
				ready,
				addEventListener: (type: string, cb: (e: any) => void) => {
					if (type === 'message') swListeners.add(cb);
				},
			},
		});

		const { bootWordPressPopup } = await import('./wordpress-popup');
		bootWordPressPopup();

		await vi.waitFor(() => expect(register).toHaveBeenCalled());
		expect(register).toHaveBeenCalledWith(
			new URL('https://playground.test/custom-sw.js'),
			{ type: 'module', updateViaCache: 'none' }
		);
		env.loc.hash = '#https://playground.test/scope:single/second/';
		env.dispatch('hashchange', {});
		expect(env.frame.src).toBe('');

		finishSwReady();
		await vi.waitFor(() =>
			expect(env.frame.src).toBe(
				'https://playground.test/scope:single/second/'
			)
		);

		const swPostMessage = vi.fn();
		for (const cb of swListeners) {
			cb({
				source: { postMessage: swPostMessage },
				data: {
					scope: 'single',
					requestId: 9,
					method: 'request',
					args: [
						{ url: 'https://playground.test/scope:single/second/' },
					],
				},
			});
		}
		await vi.waitFor(() =>
			expect(swPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'response',
					requestId: 9,
					response: { httpStatusCode: 200, headers: {} },
				}),
				[]
			)
		);
	});
});
