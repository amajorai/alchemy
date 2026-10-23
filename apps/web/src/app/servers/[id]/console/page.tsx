import { ConsoleTab } from "@/components/panel/console/console-tab";
import { PermissionGate } from "@/components/panel/state-screens";

export default function ServerConsolePage() {
	return (
		<PermissionGate permission="console.read">
			<ConsoleTab />
		</PermissionGate>
	);
}
