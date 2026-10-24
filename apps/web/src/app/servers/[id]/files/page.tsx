import { FilesTab } from "@/components/panel/files/files-tab";
import { PermissionGate } from "@/components/panel/state-screens";

export default function ServerFilesPage() {
	return (
		<PermissionGate permission="files.read">
			<FilesTab />
		</PermissionGate>
	);
}
