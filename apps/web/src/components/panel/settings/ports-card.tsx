"use client";

import { serverLimits } from "@alchemy/shared/plans";
import {
	EXTRA_PORT_MAX,
	EXTRA_PORT_MIN,
	EXTRA_PORT_PRESETS,
	type ExtraPortInput,
	type ExtraPortPreset,
	type ExtraPortProtocol,
	MAX_EXTRA_PORTS,
} from "@alchemy/shared/ports";
import { Button } from "@alchemy/ui/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@alchemy/ui/components/card";
import { Input } from "@alchemy/ui/components/input";
import { Label } from "@alchemy/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@alchemy/ui/components/select";
import { Switch } from "@alchemy/ui/components/switch";
import { Loader2, Network, Plus, X } from "lucide-react";
import { useCallback, useId, useState } from "react";

import {
	addCustomPort,
	hasPreset,
	inputKey,
	portInputs,
	portLabel,
	portsChanged,
	presetsFor,
	togglePreset,
} from "@/lib/panel/network";

import { usePanel } from "../panel-context";
import { useServerUpdate } from "./use-server-update";

const PROTOCOLS: ExtraPortProtocol[] = ["tcp", "udp"];

function protocolLabel(value: ExtraPortProtocol): string {
	return value.toUpperCase();
}

function PresetToggle({
	preset,
	checked,
	disabled,
	onToggle,
}: {
	preset: ExtraPortPreset;
	checked: boolean;
	disabled: boolean;
	onToggle: (preset: ExtraPortPreset, enabled: boolean) => void;
}) {
	const id = useId();
	const info = EXTRA_PORT_PRESETS[preset];
	const onChange = useCallback(
		(value: boolean) => onToggle(preset, value),
		[onToggle, preset]
	);
	return (
		<div className="flex items-start gap-3">
			<Switch
				checked={checked}
				disabled={disabled && !checked}
				id={id}
				onCheckedChange={onChange}
			/>
			<Label className="grid gap-0.5" htmlFor={id}>
				<span>
					{info.label}{" "}
					<code className="font-mono font-normal text-muted-foreground text-xs">
						{portLabel(info)}
					</code>
				</span>
				<span className="font-normal text-muted-foreground text-xs">
					{info.description}
				</span>
			</Label>
		</div>
	);
}

function CustomPortRow({
	input,
	onRemove,
}: {
	input: Extract<ExtraPortInput, { port: number }>;
	onRemove: (key: string) => void;
}) {
	const key = inputKey(input);
	const remove = useCallback(() => onRemove(key), [key, onRemove]);
	return (
		<li className="flex items-center justify-between gap-2 rounded-md border px-3 py-1.5">
			<span className="min-w-0 truncate text-sm">
				{input.label}{" "}
				<code className="font-mono text-muted-foreground text-xs">
					{portLabel(input)}
				</code>
			</span>
			<Button
				aria-label={`Remove ${input.label}`}
				onClick={remove}
				size="icon-xs"
				variant="ghost"
			>
				<X />
			</Button>
		</li>
	);
}

/** Extra port allocations (F13): presets plus custom ports, max 5. */
export function PortsCard() {
	const { server, game, plan } = usePanel();
	const saved = server.extraPorts ?? [];
	const [inputs, setInputs] = useState<ExtraPortInput[]>(() =>
		portInputs(saved)
	);
	const [label, setLabel] = useState("");
	const [port, setPort] = useState("");
	const [protocol, setProtocol] = useState<ExtraPortProtocol>("tcp");
	const [error, setError] = useState<string | null>(null);
	const labelId = useId();
	const portId = useId();
	const protocolId = useId();
	const update = useServerUpdate(
		"Ports saved. The firewall updates now; the game picks them up on its next restart."
	);
	const limit = Math.min(
		MAX_EXTRA_PORTS,
		serverLimits(plan, Boolean(server.trial)).maxExtraPorts
	);
	const presets = presetsFor(game.id);
	const full = inputs.length >= limit;
	const custom = inputs.filter(
		(input): input is Extract<ExtraPortInput, { port: number }> =>
			!("preset" in input)
	);
	const dirty = portsChanged(saved, inputs);

	const onToggle = useCallback((preset: ExtraPortPreset, enabled: boolean) => {
		setError(null);
		setInputs((prev) => togglePreset(prev, preset, enabled));
	}, []);
	const onRemove = useCallback((key: string) => {
		setError(null);
		setInputs((prev) => prev.filter((input) => inputKey(input) !== key));
	}, []);
	const onLabel = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) =>
			setLabel(event.target.value),
		[]
	);
	const onPort = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => setPort(event.target.value),
		[]
	);
	const onProtocol = useCallback((value: ExtraPortProtocol | null) => {
		if (value) {
			setProtocol(value);
		}
	}, []);
	const onAdd = useCallback(() => {
		const result = addCustomPort(game, inputs, { label, port, protocol });
		if (!result.ok) {
			setError(result.message);
			return;
		}
		setInputs(result.inputs);
		setLabel("");
		setPort("");
		setError(null);
	}, [game, inputs, label, port, protocol]);
	const onSave = useCallback(
		() => update.mutate({ extraPorts: inputs }),
		[inputs, update]
	);

	if (limit === 0) {
		return (
			<Card className="scroll-mt-32" id="ports">
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<Network className="size-4 text-muted-foreground" /> Extra ports
					</CardTitle>
					<CardDescription>
						Extra ports for plugins like Geyser or voice chat are available on
						paid plans.
					</CardDescription>
				</CardHeader>
			</Card>
		);
	}

	return (
		<Card className="scroll-mt-32" id="ports">
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<Network className="size-4 text-muted-foreground" /> Extra ports
				</CardTitle>
				<CardDescription>
					Open up to {limit} more ports for plugins and mods that listen on
					their own port. {inputs.length} of {limit} used.
				</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-4 py-4">
				{presets.length > 0 ? (
					<div className="grid gap-3">
						{presets.map((preset) => (
							<PresetToggle
								checked={hasPreset(inputs, preset)}
								disabled={full}
								key={preset}
								onToggle={onToggle}
								preset={preset}
							/>
						))}
					</div>
				) : null}
				{custom.length > 0 ? (
					<ul className="grid gap-1.5">
						{custom.map((input) => (
							<CustomPortRow
								input={input}
								key={inputKey(input)}
								onRemove={onRemove}
							/>
						))}
					</ul>
				) : null}
				<div className="grid gap-2 border-t pt-4">
					<p className="font-medium text-sm">Custom port</p>
					<div className="grid gap-2 sm:grid-cols-[1fr_8rem_6rem_auto] sm:items-end">
						<div className="grid gap-1.5">
							<Label htmlFor={labelId}>Name</Label>
							<Input
								disabled={full}
								id={labelId}
								maxLength={32}
								onChange={onLabel}
								placeholder="Dynmap"
								value={label}
							/>
						</div>
						<div className="grid gap-1.5">
							<Label htmlFor={portId}>Port</Label>
							<Input
								disabled={full}
								id={portId}
								inputMode="numeric"
								max={EXTRA_PORT_MAX}
								min={EXTRA_PORT_MIN}
								onChange={onPort}
								placeholder="8123"
								type="number"
								value={port}
							/>
						</div>
						<div className="grid gap-1.5">
							<Label htmlFor={protocolId}>Protocol</Label>
							<Select
								disabled={full}
								onValueChange={onProtocol}
								value={protocol}
							>
								<SelectTrigger id={protocolId}>
									<SelectValue>{protocolLabel}</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{PROTOCOLS.map((item) => (
										<SelectItem key={item} value={item}>
											{protocolLabel(item)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<Button
							disabled={full || !port}
							onClick={onAdd}
							type="button"
							variant="outline"
						>
							<Plus /> Add
						</Button>
					</div>
					<p
						className={
							error
								? "text-destructive text-xs"
								: "text-muted-foreground text-xs"
						}
						role={error ? "alert" : undefined}
					>
						{error ??
							`Between ${EXTRA_PORT_MIN} and ${EXTRA_PORT_MAX}; some ports are reserved.`}
					</p>
				</div>
				{saved.length > 0 ? (
					<p className="text-muted-foreground text-xs">
						Open now:{" "}
						{saved.map((item) => `${item.label} ${portLabel(item)}`).join(", ")}
					</p>
				) : null}
			</CardContent>
			<CardFooter className="justify-end">
				<Button disabled={!dirty || update.isPending} onClick={onSave}>
					{update.isPending ? <Loader2 className="animate-spin" /> : null}
					Save ports
				</Button>
			</CardFooter>
		</Card>
	);
}
