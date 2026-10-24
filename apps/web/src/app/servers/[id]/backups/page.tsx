import { BackupsTab } from "@/components/panel/backups/backups-tab";
import { PermissionGate } from "@/components/panel/state-screens";

export default function ServerBackupsPage() {
	return (
		<PermissionGate permission="backups">
			<BackupsTab />
		</PermissionGate>
	);
}
