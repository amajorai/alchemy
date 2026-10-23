import type { ProvisionJobStatus } from "@alchemy/shared/api";
import { Chip, Surface } from "heroui-native";
import { Text, View } from "react-native";

import { formatRelative, type Tone } from "@/lib/format";
import {
	JOB_ACTION_LABELS,
	JOB_STATUS_LABELS,
	type JobRow,
	jobDetail,
	jobTimestamp,
} from "@/lib/jobs";

const STATUS_TONES: Record<ProvisionJobStatus, Tone> = {
	canceled: "default",
	failed: "danger",
	queued: "accent",
	running: "warning",
	succeeded: "success",
};

function JobItem({ job }: { job: JobRow }) {
	const detail = jobDetail(job);
	const action = JOB_ACTION_LABELS[job.action];
	const status = JOB_STATUS_LABELS[job.status];
	return (
		<View
			accessibilityLabel={`${action}, ${status}${detail ? `. ${detail}` : ""}`}
			className="gap-1 py-2"
		>
			<View className="flex-row items-center justify-between gap-3">
				<Text className="font-medium text-foreground text-sm">{action}</Text>
				<View className="flex-row items-center gap-2">
					<Text className="text-muted text-xs">
						{formatRelative(jobTimestamp(job))}
					</Text>
					<Chip color={STATUS_TONES[job.status]} size="sm" variant="soft">
						<Chip.Label>{status}</Chip.Label>
					</Chip>
				</View>
			</View>
			{detail ? (
				<Text
					className={
						job.status === "failed"
							? "text-danger text-xs"
							: "text-muted text-xs"
					}
				>
					{detail}
				</Text>
			) : null}
		</View>
	);
}

/**
 * Recent provisioning jobs (v3 H7/H8): action, status, time and a
 * member-safe failure reason. Logs stay in the web panel.
 */
export function JobsList({ jobs }: { jobs: JobRow[] }) {
	if (jobs.length === 0) {
		return null;
	}
	return (
		<View className="gap-2">
			<Text className="font-semibold text-foreground">Provisioning</Text>
			<Surface className="rounded-lg px-4 py-2" variant="secondary">
				{jobs.map((job) => (
					<JobItem job={job} key={job.id} />
				))}
			</Surface>
		</View>
	);
}
