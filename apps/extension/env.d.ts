interface ImportMetaEnv {
	/** Build-time default for the API server base URL. */
	readonly WXT_API_URL?: string;
	/** Build-time default for the web dashboard base URL. */
	readonly WXT_WEB_URL?: string;
}

interface ImportMeta {
	readonly env: ImportMetaEnv;
}
