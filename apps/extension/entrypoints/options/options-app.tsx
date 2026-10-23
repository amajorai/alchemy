import {
	type ChangeEvent,
	type FormEvent,
	useCallback,
	useEffect,
	useState,
} from "react";
import { browser } from "wxt/browser";

import { requestBadgeRefresh } from "@/lib/messages";
import {
	DEFAULT_SETTINGS,
	getSettings,
	normalizeBaseUrl,
	originPattern,
	saveSettings,
} from "@/lib/settings";

type Status =
	| { kind: "idle" }
	| { kind: "saved" }
	| { kind: "error"; message: string };

/**
 * Ask for host access to the configured origins. `permissions.request` must be
 * the first await inside the click handler (user gesture); it resolves true
 * immediately for origins that are already granted.
 */
function requestHostPermissions(urls: string[]): Promise<boolean> {
	const origins = [...new Set(urls.map(originPattern))];
	return browser.permissions.request({ origins });
}

function OptionsApp() {
	const [apiUrl, setApiUrl] = useState("");
	const [webUrl, setWebUrl] = useState("");
	const [status, setStatus] = useState<Status>({ kind: "idle" });
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		getSettings().then((settings) => {
			setApiUrl(settings.apiUrl);
			setWebUrl(settings.webUrl);
		});
	}, []);

	const onApiChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
		setApiUrl(event.target.value);
		setStatus({ kind: "idle" });
	}, []);
	const onWebChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
		setWebUrl(event.target.value);
		setStatus({ kind: "idle" });
	}, []);

	const onReset = useCallback(() => {
		setApiUrl(DEFAULT_SETTINGS.apiUrl);
		setWebUrl(DEFAULT_SETTINGS.webUrl);
		setStatus({ kind: "idle" });
	}, []);

	const onSubmit = useCallback(
		async (event: FormEvent<HTMLFormElement>) => {
			event.preventDefault();
			const api = normalizeBaseUrl(apiUrl);
			const web = normalizeBaseUrl(webUrl);
			if (!(api && web)) {
				setStatus({
					kind: "error",
					message: "Both URLs must be valid http(s) URLs.",
				});
				return;
			}
			setSaving(true);
			try {
				// Must run inside the click handler's user gesture.
				const granted = await requestHostPermissions([api, web]);
				if (!granted) {
					setStatus({
						kind: "error",
						message:
							"Host permission was denied, so the extension cannot reach that server.",
					});
					return;
				}
				await saveSettings({ apiUrl: api, webUrl: web });
				setApiUrl(api);
				setWebUrl(web);
				setStatus({ kind: "saved" });
				await requestBadgeRefresh();
			} catch (error) {
				setStatus({
					kind: "error",
					message: error instanceof Error ? error.message : "Could not save",
				});
			} finally {
				setSaving(false);
			}
		},
		[apiUrl, webUrl]
	);

	return (
		<main className="options">
			<header className="brand">
				<span className="logo">⚗</span>
				<span>Alchemy Game Cloud — Settings</span>
			</header>
			<p className="muted">
				Point the extension at your Alchemy Game Cloud deployment. Sign in on
				the web app first; the extension reuses that session.
			</p>
			<form className="stack" onSubmit={onSubmit}>
				<div className="field" style={{ alignSelf: "stretch" }}>
					<label htmlFor="api-url">API URL</label>
					<input
						autoComplete="off"
						id="api-url"
						onChange={onApiChange}
						placeholder="https://api.example.com"
						type="url"
						value={apiUrl}
					/>
					<span className="muted small">
						The Hono API server (serves /api/servers and /api/auth).
					</span>
				</div>
				<div className="field" style={{ alignSelf: "stretch" }}>
					<label htmlFor="web-url">Web app URL</label>
					<input
						autoComplete="off"
						id="web-url"
						onChange={onWebChange}
						placeholder="https://app.example.com"
						type="url"
						value={webUrl}
					/>
					<span className="muted small">
						Used for the sign-in page and deep links into the panel.
					</span>
				</div>
				<div className="row" style={{ alignSelf: "stretch" }}>
					<button className="btn btn-primary" disabled={saving} type="submit">
						{saving ? "Saving…" : "Save"}
					</button>
					<button className="btn" onClick={onReset} type="button">
						Reset to defaults
					</button>
				</div>
				{status.kind === "saved" ? <p className="success">Saved.</p> : null}
				{status.kind === "error" ? (
					<p className="error">{status.message}</p>
				) : null}
			</form>
			<p className="muted small">
				For a self-hosted API, add this extension's origin (
				<span className="mono">{browser.runtime.getURL("/").slice(0, -1)}</span>
				) to the server's <span className="mono">CORS_EXTRA_ORIGINS</span> so
				authenticated requests are accepted.
			</p>
		</main>
	);
}

export default OptionsApp;
