"use client";

import { Button } from "@alchemy/ui/components/button";
import {
	Command,
	CommandEmpty,
	CommandInput,
	CommandItem,
	CommandList,
} from "@alchemy/ui/components/command";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@alchemy/ui/components/popover";
import { ChevronsUpDown, Globe } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { timeZoneOptions } from "@/lib/panel/cron";

function ZoneItem({
	zone,
	onPick,
}: {
	zone: string;
	onPick: (zone: string) => void;
}) {
	const onSelect = useCallback(() => onPick(zone), [onPick, zone]);
	return (
		<CommandItem onSelect={onSelect} value={zone}>
			{zone.replaceAll("_", " ")}
		</CommandItem>
	);
}

/** Searchable IANA time zone select (Intl.supportedValuesOf). */
export function TimeZonePicker({
	id,
	value,
	onChange,
	disabled,
}: {
	id?: string;
	value: string;
	onChange: (zone: string) => void;
	disabled?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const zones = useMemo(() => timeZoneOptions(value), [value]);
	const onPick = useCallback(
		(zone: string) => {
			onChange(zone);
			setOpen(false);
		},
		[onChange]
	);
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger
				disabled={disabled}
				id={id}
				render={
					<Button
						className="w-full justify-between font-normal"
						type="button"
						variant="outline"
					/>
				}
			>
				<span className="inline-flex min-w-0 items-center gap-1.5">
					<Globe className="size-3.5 opacity-60" />
					<span className="truncate">{value.replaceAll("_", " ")}</span>
				</span>
				<ChevronsUpDown className="opacity-50" />
			</PopoverTrigger>
			<PopoverContent align="start" className="w-72 p-0">
				<Command>
					<CommandInput placeholder="Search time zones…" />
					<CommandList>
						<CommandEmpty>No time zone found.</CommandEmpty>
						{zones.map((zone) => (
							<ZoneItem key={zone} onPick={onPick} zone={zone} />
						))}
					</CommandList>
				</Command>
			</PopoverContent>
		</Popover>
	);
}
