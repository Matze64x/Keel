// (see no-pwa.ts: vite.config.ts points `virtual:pwa-register` there)
declare module 'virtual:pwa-register' {
	export function registerSW(options?: {
		immediate?: boolean;
		onRegisteredSW?: (url: string, registration: ServiceWorkerRegistration | undefined) => void;
		onRegisterError?: (error: unknown) => void;
		onNeedRefresh?: () => void;
		onOfflineReady?: () => void;
	}): (reload?: boolean) => Promise<void>;
}
