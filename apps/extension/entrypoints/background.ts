import { browser } from "wxt/browser";
import { defineBackground } from "wxt/utils/define-background";

import { ApiRequestError, isRunning, listServers } from "@/lib/api";
import { isRefreshBadgeMessage } from "@/lib/messages";
import { onSettingsChanged } from "@/lib/settings";

const ALARM_NAME = "alchemy:poll-servers";
const POLL_MINUTES = 1;
const BADGE_COLOR = "#16a34a";
const ERROR_COLOR = "#71717a";

/** `action` in MV3, `browserAction` in MV2 (Firefox). */
function toolbarAction() {
	return browser.action ?? browser.browserAction;
}

async function setBadge(text: string, color: string, title: string) {
	const action = toolbarAction();
	await action.setBadgeText({ text });
	await action.setBadgeBackgroundColor({ color });
	await action.setTitle({ title });
}

/** Fetch the user's servers and show the number of running ones on the icon. */
async function refreshBadge(): Promise<void> {
	try {
		const servers = await listServers();
		const running = servers.filter(isRunning).length;
		await setBadge(
			running > 0 ? String(running) : "",
			BADGE_COLOR,
			`Alchemy Game Cloud — ${running} of ${servers.length} servers running`
		);
	} catch (error) {
		if (error instanceof ApiRequestError && error.status === 401) {
			await setBadge("", ERROR_COLOR, "Alchemy Game Cloud — signed out");
			return;
		}
		await setBadge(
			"!",
			ERROR_COLOR,
			`Alchemy Game Cloud — ${error instanceof Error ? error.message : "unavailable"}`
		);
	}
}

async function ensureAlarm(): Promise<void> {
	const existing = await browser.alarms.get(ALARM_NAME);
	if (!existing) {
		await browser.alarms.create(ALARM_NAME, {
			delayInMinutes: POLL_MINUTES,
			periodInMinutes: POLL_MINUTES,
		});
	}
}

export default defineBackground(() => {
	browser.runtime.onInstalled.addListener(() => {
		ensureAlarm();
		refreshBadge();
	});
	browser.runtime.onStartup.addListener(() => {
		ensureAlarm();
		refreshBadge();
	});
	browser.alarms.onAlarm.addListener((alarm) => {
		if (alarm.name === ALARM_NAME) {
			refreshBadge();
		}
	});
	browser.runtime.onMessage.addListener((message: unknown) => {
		if (isRefreshBadgeMessage(message)) {
			refreshBadge();
		}
	});
	onSettingsChanged(() => {
		refreshBadge();
	});
	// Service workers can be restarted at any time; make sure polling survives.
	ensureAlarm();
});
