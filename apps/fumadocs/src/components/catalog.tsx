import {
  backupRows,
  FACTS,
  type FactName,
  gameFactRows,
  isFactName,
  locationRows,
  type PlanSelection,
  planRow,
  requireGame,
  selectPlans,
  variableRows,
} from "@/lib/catalog";

/**
 * MDX components rendering tables straight from `@alchemy/shared` (v5 M13).
 * Server components: the catalog is read at build time.
 */

/** Plans with prices, cheapest first. `show="retired"` lists Inferno/Titan. */
export function PlanTable({ show = "sellable" }: { show?: PlanSelection }) {
  const rows = selectPlans(show).map(planRow);
  const showStatus = show !== "sellable";
  return (
    <table>
      <thead>
        <tr>
          <th>Plan</th>
          <th>Hetzner type</th>
          <th>vCPU</th>
          <th>RAM</th>
          <th>Volume</th>
          <th>Monthly</th>
          <th>Running / h</th>
          <th>Hibernated / h</th>
          <th>EU locations</th>
          {showStatus ? <th>Status</th> : null}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            <td>
              <strong>{row.name}</strong>
            </td>
            <td>
              <code>{row.serverType}</code>
            </td>
            <td>{row.cpu}</td>
            <td>{row.memory}</td>
            <td>{row.volume}</td>
            <td>{row.monthly}</td>
            <td>{row.running}</td>
            <td>{row.hibernated}</td>
            <td>{row.locations}</td>
            {showStatus ? <td>{row.status}</td> : null}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Every Hetzner location with its launch status and network zone. */
export function LocationList() {
  return (
    <table>
      <thead>
        <tr>
          <th>Code</th>
          <th>City</th>
          <th>Country</th>
          <th>Network zone</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {locationRows().map((row) => (
          <tr key={row.code}>
            <td>
              <code>{row.code}</code>
            </td>
            <td>{row.city}</td>
            <td>{row.country}</td>
            <td>
              <code>{row.zone}</code>
            </td>
            <td>{row.status}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Ports a game opens (the shared per-game Firewall uses the same list). */
export function GamePorts({ game }: { game: string }) {
  const definition = requireGame(game);
  return (
    <table>
      <thead>
        <tr>
          <th>Name</th>
          <th>Port</th>
          <th>Protocol</th>
          <th>Public</th>
        </tr>
      </thead>
      <tbody>
        {definition.ports.map((port) => (
          <tr key={`${port.name}-${port.port}-${port.protocol}`}>
            <td>{port.name}</td>
            <td>{port.port}</td>
            <td>{port.protocol.toUpperCase()}</td>
            <td>{port.public ? "yes" : "no (bound to 127.0.0.1 on the VM)"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Startup variables of a game, including modpack and workshop ones. */
export function GameVariables({ game }: { game: string }) {
  const rows = variableRows(requireGame(game));
  return (
    <table>
      <thead>
        <tr>
          <th>Variable</th>
          <th>Label</th>
          <th>Default</th>
          <th>Notes</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            <td>
              <code>{row.key}</code>
            </td>
            <td>{row.label}</td>
            <td>
              {row.defaultValue.startsWith("(") ? (
                <em>{row.defaultValue}</em>
              ) : (
                <code>{row.defaultValue}</code>
              )}
            </td>
            <td>{row.notes}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Key facts of a game: image, plans, memory, install size, first boot. */
export function GameFacts({ game }: { game: string }) {
  const rows = gameFactRows(requireGame(game));
  return (
    <table>
      <tbody>
        {rows.map((row) => (
          <tr key={row.label}>
            <th scope="row">{row.label}</th>
            <td>{row.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A single catalog value in prose, e.g. `<Fact name="trialFreeHours" />`. */
export function Fact({ name }: { name: FactName | string }) {
  if (!isFactName(name)) {
    throw new Error(`Unknown docs fact: ${name}`);
  }
  return <>{FACTS[name]}</>;
}

/** Offsite backup slots and retention per plan. */
export function BackupSlotsTable() {
  return (
    <table>
      <thead>
        <tr>
          <th>Plan</th>
          <th>Offsite slots</th>
          <th>Kept for</th>
        </tr>
      </thead>
      <tbody>
        {backupRows().map((row) => (
          <tr key={row.name}>
            <td>{row.name}</td>
            <td>{row.slots}</td>
            <td>{row.retention}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
