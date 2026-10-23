import type { Stats } from "@alchemy/shared/protocol";
import { Surface } from "heroui-native";
import { Text, View } from "react-native";

import { formatBytes, formatUptime } from "@/lib/format";

function Meter({ value }: { value: number }) {
	const pct = Math.max(0, Math.min(100, value));
	let tone = "bg-success";
	if (pct >= 90) {
		tone = "bg-danger";
	} else if (pct >= 70) {
		tone = "bg-warning";
	}
	return (
		<View className="mt-2 h-1.5 overflow-hidden rounded-full bg-border">
			<View className={`h-full ${tone}`} style={{ width: `${pct}%` }} />
		</View>
	);
}

function Tile({
	label,
	meter,
	sub,
	value,
}: {
	label: string;
	meter?: number;
	sub?: string;
	value: string;
}) {
	return (
		<Surface className="min-w-[46%] flex-1 rounded-lg p-3" variant="secondary">
			<Text className="text-muted text-xs uppercase">{label}</Text>
			<Text className="mt-1 font-semibold text-foreground text-lg">
				{value}
			</Text>
			{sub ? <Text className="text-muted text-xs">{sub}</Text> : null}
			{meter === undefined ? null : <Meter value={meter} />}
		</Surface>
	);
}

export function StatsGrid({
	stats,
	vcpu,
}: {
	stats: Stats | null;
	vcpu: number | null;
}) {
	if (!stats) {
		return (
			<Surface className="rounded-lg p-4" variant="secondary">
				<Text className="text-muted text-sm">
					Live stats appear while the server is online.
				</Text>
			</Surface>
		);
	}
	const cores = vcpu ?? 1;
	const cpuOfTotal = stats.cpuPercent / cores;
	const memPct =
		stats.memoryLimitBytes > 0
			? (stats.memoryBytes / stats.memoryLimitBytes) * 100
			: 0;
	const diskPct =
		stats.diskTotalBytes > 0
			? (stats.diskUsedBytes / stats.diskTotalBytes) * 100
			: 0;

	return (
		<View className="flex-row flex-wrap gap-3">
			<Tile
				label="CPU"
				meter={cpuOfTotal}
				sub={`of ${cores} vCPU`}
				value={`${stats.cpuPercent.toFixed(0)}%`}
			/>
			<Tile
				label="Memory"
				meter={memPct}
				sub={`of ${formatBytes(stats.memoryLimitBytes)}`}
				value={formatBytes(stats.memoryBytes)}
			/>
			<Tile
				label="Disk"
				meter={diskPct}
				sub={`of ${formatBytes(stats.diskTotalBytes)}`}
				value={formatBytes(stats.diskUsedBytes)}
			/>
			<Tile
				label="Players"
				sub={stats.players ? `max ${stats.players.max}` : "not reported"}
				value={stats.players ? String(stats.players.online) : "—"}
			/>
			<Tile label="Uptime" value={formatUptime(stats.uptimeSeconds)} />
			<Tile
				label="Network"
				sub={`↑ ${formatBytes(stats.netTxBytes)}`}
				value={`↓ ${formatBytes(stats.netRxBytes)}`}
			/>
		</View>
	);
}
