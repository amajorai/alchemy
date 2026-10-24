import type { Metadata } from "next";

import { SftpView } from "@/components/account/sftp-view";

export const metadata: Metadata = { title: "SFTP" };

export default function SftpPage() {
	return <SftpView />;
}
