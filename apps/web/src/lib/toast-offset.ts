/**
 * Bottom offsets for the toaster. Pages with a fixed bottom bar (the deploy
 * wizard below lg, the upload queue below md) raise `--toast-offset-bottom`
 * in index.css so toasts sit above them at every width, not only below
 * sonner's 600px mobile breakpoint.
 */
export const TOAST_OFFSET_VAR = "--toast-offset-bottom";

export const TOAST_OFFSET = {
	bottom: `var(${TOAST_OFFSET_VAR}, 24px)`,
} as const;

export const TOAST_MOBILE_OFFSET = {
	bottom: `var(${TOAST_OFFSET_VAR}, 16px)`,
} as const;
