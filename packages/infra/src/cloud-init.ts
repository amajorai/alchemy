/**
 * Cloud-init user data for game VMs, the control-plane VM and the
 * per-location waker VMs.
 *
 * Alchemy composes `userData` with its own bootstrap (which installs Node 26
 * for `Hetzner.Service`) into a multipart document; the bootstrap runs first.
 * `Hetzner.Service` deploys wait for `cloud-init status --wait`, so anything
 * here finishes before the agent unit is first started — long, optional work
 * (image pre-pull) is detached with `systemd-run` so it does not block.
 *
 * Supply chain (v3 H5): nothing is piped from the network into a shell.
 * Docker and Caddy come from their apt repositories, whose signing keys are
 * checked against pinned fingerprints before apt trusts them; Bun comes from
 * a pinned release zip checked against a pinned SHA-256.
 *
 * NOTE: user data only runs on first boot and changing it REPLACES the
 * Server. For game VMs that is harmless (the VM is disposable, data lives on
 * the Volume), but keep the output deterministic for a given input.
 */

import {
	EGRESS_ENV_PATH,
	SNAT_CHAIN,
	SNAT_ENV_KEY,
} from "@alchemy/shared/fleet";
import {
	GAME_NETWORK_BRIDGE_INTERFACE,
	GAME_NETWORK_NAME,
	GAME_NETWORK_SUBNET,
} from "@alchemy/shared/protocol";

const DOCKER_IMAGE = /^[a-z0-9][a-z0-9._/:@-]{0,254}$/i;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
/** One OpenSSH public key line: `<type> <base64> [comment]`, printable ASCII only. */
const SSH_PUBLIC_KEY =
	/^(?:ssh-[a-z0-9-]+|ecdsa-sha2-[a-z0-9-]+|sk-[a-z0-9@.-]+) [A-Za-z0-9+/=]+(?: [\x20-\x7e]*)?$/;
const AUTHORIZED_KEYS_DELIMITER = "ALCHEMY_AUTHORIZED_KEYS";

/** Bun release installed on every VM (matches the repo's `packageManager`). */
export const BUN_VERSION = "1.4.2";
/** SHA-256 of the official `bun-linux-<arch>.zip` assets of {@link BUN_VERSION}. */
export const BUN_SHA256 = {
	aarch64: "54328bbc2d9c8e0c9f892c544d66c57a83b84139e34909e5ee81758f1ac8fda7",
	x64: "36368faef7527875d5ffa52e53cd48021741f2a83eb6208a8dd64068d422a913",
} as const;
/**
 * Installer written to every VM by cloud-init. The agent and waker
 * launchers run it when Bun is missing instead of `curl | bash`.
 */
export const BUN_INSTALLER_PATH = "/usr/local/sbin/alchemy-install-bun";

/** Primary key fingerprints of the apt repositories the VMs trust. */
export const APT_KEY_FINGERPRINTS = {
	caddy: "65760C51EDEA2017CEA2CA15155B6D79CA56EA34",
	docker: "9DC858229FC7DD38854AE2D88D81803C0EBFCD88",
} as const;

/**
 * User-defined Docker network for game containers (v3 H2/H4). Created by
 * `alchemy-egress` if missing (bridge `alchemy0`, inter-container traffic
 * off); the egress rules follow whatever bridge the network actually uses.
 */
export const GAME_DOCKER_NETWORK = GAME_NETWORK_NAME;
export const GAME_DOCKER_BRIDGE = GAME_NETWORK_BRIDGE_INTERFACE;
export const GAME_DOCKER_SUBNET = GAME_NETWORK_SUBNET;
/** Hetzner metadata service and other link-local addresses. */
const LINK_LOCAL_V4 = "169.254.0.0/16";
/** Outbound SMTP ports dropped unless `GS_ALLOW_SMTP=1`. */
export const SMTP_PORTS = [25, 465, 587] as const;
/** New outbound connections per container source address (rate/burst). */
export const EGRESS_NEW_CONNECTIONS_PER_SECOND = 200;
export const EGRESS_NEW_CONNECTIONS_BURST = 1000;
export const EGRESS_SCRIPT_PATH = "/usr/local/sbin/alchemy-egress";

const shellQuote = (value: string): string =>
	`'${value.replaceAll("'", `'"'"'`)}'`;

/**
 * Shell helpers shared by the first-boot scripts and the platform
 * supervisor's runtime installers: `log`, `retry`, `apt_install` and
 * `add_apt_key <url> <pinned fingerprint> <keyring>`.
 */
export const SHELL_HELPERS = `log() { echo "[alchemy-game-cloud] $*"; }

retry() {
  local n=0
  until "$@"; do
    n=$((n + 1))
    if [ "$n" -ge 5 ]; then
      log "command failed after $n attempts: $*"
      return 1
    fi
    sleep $((n * 5))
  done
}

apt_install() {
  retry apt-get -o DPkg::Lock::Timeout=600 install -y --no-install-recommends "$@"
}

# add_apt_key <url> <pinned primary key fingerprint> <keyring>
# Downloads an armored signing key and installs it as a dearmored keyring
# only when it holds exactly one primary key with the pinned fingerprint.
add_apt_key() {
  local url="$1" pinned="$2" keyring="$3" tmp fprs
  tmp="$(mktemp)"
  if ! retry curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp" "$url"; then
    rm -f "$tmp"
    return 1
  fi
  fprs="$(gpg --batch --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '$1 == "pub" { want = 1; next } $1 == "fpr" && want { print $10; want = 0 }')"
  if [ "$fprs" != "$pinned" ]; then
    log "refusing the signing key from $url: fingerprint(s) '$fprs' != pinned '$pinned'"
    rm -f "$tmp"
    return 1
  fi
  install -d -m 755 "$(dirname "$keyring")"
  gpg --batch --yes --dearmor -o "$keyring" "$tmp"
  chmod 644 "$keyring"
  rm -f "$tmp"
}
`;

const COMMON_HEADER = `#!/bin/bash
# alchemy-game-cloud first-boot setup
set -uo pipefail
export HOME=/root
export DEBIAN_FRONTEND=noninteractive
${SHELL_HELPERS}
# Key-only SSH (Hetzner already disables passwords when keys are injected;
# make it explicit).
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/60-alchemy.conf <<'SSHD'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
SSHD
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true

retry apt-get -o DPkg::Lock::Timeout=600 update
apt_install ca-certificates curl gnupg jq tar zip unzip xz-utils
`;

/** Netplan file that keeps the Floating IP on the interface across reboots. */
export const FLOATING_IP_NETPLAN_PATH =
	"/etc/netplan/60-alchemy-floating-ip.yaml";

/**
 * v6 M2: put the Floating IP on the primary interface without a network
 * blip. `ip addr replace` takes effect at once (and is idempotent); the
 * netplan file (networkd renderer) only persists it for the next boot, so
 * this runs `netplan generate` and never applies netplan to the live
 * system, which would restart systemd-networkd and drop every connection,
 * the agent tunnel included.
 */
const floatingIpSection = (ipv4: string): string => {
	if (!IPV4.test(ipv4)) {
		throw new Error(`Invalid floating IPv4 "${ipv4}"`);
	}
	return `
# Stable public address: configure the Hetzner Floating IP on the primary
# interface (Hetzner routes it to this VM once the assignment exists). It is
# added live first; the netplan file only makes it survive a reboot.
FLOATING_IPV4=${shellQuote(ipv4)}
IFACE="$(ip -o -4 route show to default | awk '{print $5; exit}')"
IFACE="\${IFACE:-eth0}"
if ip addr replace "\${FLOATING_IPV4}/32" dev "$IFACE"; then
  log "floating IP \${FLOATING_IPV4} configured on $IFACE"
else
  log "could not add the floating IP \${FLOATING_IPV4} to $IFACE"
fi
cat > ${FLOATING_IP_NETPLAN_PATH} <<NETPLAN
network:
  version: 2
  renderer: networkd
  ethernets:
    \${IFACE}:
      addresses:
        - \${FLOATING_IPV4}/32
NETPLAN
chmod 600 ${FLOATING_IP_NETPLAN_PATH}
# Only render the networkd config for the next boot: applying netplan live
# would restart networkd and briefly drop every connection.
if ! netplan generate; then
  log "netplan generate failed; the floating IP stays configured until the next reboot only"
fi
`;
};

/**
 * Operator break-glass keys (GS_SSH_KEYS) go straight into root's
 * authorized_keys instead of being Hetzner SSH keys: Hetzner keys are unique
 * per fingerprint per project, so one key cannot be owned by every
 * per-server stage.
 */
const authorizedKeysSection = (keys: readonly string[]): string => {
	if (keys.length === 0) {
		return "";
	}
	for (const key of keys) {
		if (!SSH_PUBLIC_KEY.test(key) || key.includes(AUTHORIZED_KEYS_DELIMITER)) {
			throw new Error(`Refusing to embed invalid SSH public key "${key}"`);
		}
	}
	return `
# Operator break-glass SSH keys.
install -d -m 700 /root/.ssh
cat >> /root/.ssh/authorized_keys <<'${AUTHORIZED_KEYS_DELIMITER}'
${keys.join("\n")}
${AUTHORIZED_KEYS_DELIMITER}
chmod 600 /root/.ssh/authorized_keys
`;
};

/**
 * `/usr/local/sbin/alchemy-install-bun`: installs Bun {@link BUN_VERSION}
 * from the pinned release zip, verified against {@link BUN_SHA256}. A no-op
 * when that version is already installed.
 */
export const bunInstallerScript = (): string => `#!/bin/sh
# Installs Bun ${BUN_VERSION} from its pinned release zip (SHA-256 checked).
set -eu
BUN_VERSION=${BUN_VERSION}
case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64; SHA256=${BUN_SHA256.x64} ;;
  aarch64 | arm64) ARCH=aarch64; SHA256=${BUN_SHA256.aarch64} ;;
  *) echo "alchemy-install-bun: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
if [ -x /usr/local/bin/bun ] && [ "$(/usr/local/bin/bun --version 2>/dev/null || true)" = "$BUN_VERSION" ]; then
  exit 0
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL --proto '=https' --tlsv1.2 --retry 5 --retry-delay 5 -o "$TMP/bun.zip" \\
  "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-$ARCH.zip"
echo "$SHA256  $TMP/bun.zip" | sha256sum -c - >/dev/null
unzip -q "$TMP/bun.zip" -d "$TMP"
install -m 755 "$TMP/bun-linux-$ARCH/bun" /usr/local/bin/bun.new
mv -f /usr/local/bin/bun.new /usr/local/bin/bun
ln -sf bun /usr/local/bin/bunx
echo "alchemy-install-bun: installed bun $BUN_VERSION ($ARCH)"
`;

const BUN_SECTION = `
# Bun (pinned release zip, SHA-256 checked; nothing is piped into a shell).
cat > ${BUN_INSTALLER_PATH} <<'BUNINSTALLER'
${bunInstallerScript()}BUNINSTALLER
chmod 755 ${BUN_INSTALLER_PATH}
retry ${BUN_INSTALLER_PATH}
`;

export interface DockerDaemonOptions {
	/** v3 H2 phase 2 (`GS_USERNS_REMAP=1`): remap container root to `dockremap`. Off by default. */
	readonly usernsRemap?: boolean;
}

/** `/etc/docker/daemon.json` of a game VM. */
export const dockerDaemonConfig = (
	options: DockerDaemonOptions = {}
): Record<string, unknown> => ({
	icc: false,
	"live-restore": true,
	"log-driver": "json-file",
	"log-opts": { "max-file": "3", "max-size": "20m" },
	"no-new-privileges": true,
	...(options.usernsRemap ? { "userns-remap": "default" } : {}),
});

const dockerSection = (options: DockerDaemonOptions): string => `
# Docker daemon settings are written before the engine is installed, so its
# first start already uses them: no new privileges, no inter-container
# traffic on the default bridge, bounded json-file logs, live restore.
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'DOCKERD'
${JSON.stringify(dockerDaemonConfig(options), null, 2)}
DOCKERD

# Docker Engine from Docker's apt repository (signing key pinned), falling
# back to Ubuntu's docker.io (signed by the Ubuntu archive).
if ! command -v docker >/dev/null 2>&1; then
  if add_apt_key https://download.docker.com/linux/ubuntu/gpg ${APT_KEY_FINGERPRINTS.docker} /etc/apt/keyrings/docker.gpg; then
    . /etc/os-release
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list
    retry apt-get -o DPkg::Lock::Timeout=600 update || true
    apt_install docker-ce docker-ce-cli containerd.io || log "docker-ce install failed"
  fi
  if ! command -v docker >/dev/null 2>&1; then
    log "installing docker.io from the Ubuntu archive"
    apt_install docker.io
  fi
fi
systemctl enable docker >/dev/null 2>&1 || true
systemctl restart docker || systemctl start docker || true
`;

export interface EgressOptions {
	/** `GS_ALLOW_SMTP=1`: let the container open outbound SMTP connections. */
	readonly allowSmtp?: boolean;
	/** v6 H1: Floating IPv4 that game egress is source-NATed to (Static IP only). */
	readonly snatIpv4?: string;
}

/**
 * `/usr/local/sbin/alchemy-egress` (v3 H4): the container egress policy,
 * applied with iptables (nf_tables backend on Ubuntu 24.04, the same
 * backend Docker uses) to traffic entering from the game bridges
 * (`docker0` and the `alchemy` network's bridge):
 *
 * - forwarded (DOCKER-USER): drop link-local destinations (169.254.0.0/16,
 *   the Hetzner metadata service with the VM's user data), drop SMTP unless
 *   allowed, and drop new connections above 200/s (burst 1000) per source;
 * - to the host itself (INPUT): only replies to connections the host
 *   opened (agent RCON, Docker's port proxy). This covers the bridge
 *   gateway, the public IPv4/IPv6, the Floating IP and sshd.
 *
 * With {@link SNAT_ENV_KEY} in {@link EGRESS_ENV_PATH} (v6 H1, Static IP
 * only) it also source-NATs game egress (`-s` the game subnet, `! -d` it)
 * to the Floating IP in the `nat` chain {@link SNAT_CHAIN}, jumped from the
 * first POSTROUTING rule so it wins over Docker's MASQUERADE; without the
 * key it removes the chain and the jump. SNAT needs the Floating IP on an
 * interface (cloud-init adds it first); when it is not, or the rule fails,
 * SNAT stays off, the exit status is unaffected and the agent reports
 * `snat: "missing"`.
 *
 * Drops are logged (rate-limited, prefix `alchemy-egress drop:`).
 * Idempotent: every run rebuilds its own chains in one atomic
 * `iptables-restore --noflush` transaction and adds each jump once. Exits
 * non-zero unless the IPv4 rules and the game bridge's DOCKER-USER jump are
 * in place; the agent launcher (apps/agent/src/service.ts) starts this unit
 * and refuses to run the agent until it succeeds.
 */
export const egressScript = (): string => `#!/bin/bash
# Container egress policy (v3 H4). Idempotent; run at boot and every 5 min
# by alchemy-egress.timer. From ${EGRESS_ENV_PATH}: ALCHEMY_ALLOW_SMTP=1 allows
# outbound SMTP; ${SNAT_ENV_KEY}=<Floating IPv4> source-NATs game egress to it.
set -uo pipefail
ALLOW_SMTP="\${ALCHEMY_ALLOW_SMTP:-0}"
NETWORK=${GAME_DOCKER_NETWORK}
log() { echo "[alchemy-egress] $*"; }

for _ in $(seq 1 60); do
  docker info >/dev/null 2>&1 && break
  sleep 2
done

if ! docker network inspect "$NETWORK" >/dev/null 2>&1; then
  docker network create --driver bridge --subnet ${GAME_DOCKER_SUBNET} \\
    -o com.docker.network.bridge.name=${GAME_DOCKER_BRIDGE} \\
    -o com.docker.network.bridge.enable_icc=false "$NETWORK" >/dev/null \\
    || log "could not create the $NETWORK network"
fi
BRIDGE="$(docker network inspect -f '{{index .Options "com.docker.network.bridge.name"}}' "$NETWORK" 2>/dev/null || true)"
if [ -z "$BRIDGE" ] || [ "$BRIDGE" = "<no value>" ]; then
  ID="$(docker network inspect -f '{{.Id}}' "$NETWORK" 2>/dev/null || true)"
  BRIDGE="\${ID:+br-\${ID:0:12}}"
fi
IFACES="docker0 \${BRIDGE:-}"

apply() {
  local ipt="$1" link_local="$2" iface
  local -a w=("$ipt" -w)
  local ll_rule="" smtp_rule=""
  if [ -n "$link_local" ]; then
    ll_rule="-A ALCHEMY-EGRESS -d $link_local -j ALCHEMY-DROP"
  fi
  if [ "$ALLOW_SMTP" != "1" ]; then
    smtp_rule="-A ALCHEMY-EGRESS -p tcp -m multiport --dports ${SMTP_PORTS.join(",")} -j ALCHEMY-DROP"
  fi
  # One atomic transaction: with --noflush each ":CHAIN - [0:0]" line
  # creates or flushes only that chain, and the refill commits together with
  # the flush, so the DOCKER-USER / INPUT jumps never meet an empty chain.
  # On error nothing is committed and the previous rules stay in place.
  "\${ipt}-restore" -w --noflush <<RULES || return 1
*filter
:ALCHEMY-DROP - [0:0]
:ALCHEMY-EGRESS - [0:0]
:ALCHEMY-HOST - [0:0]
-A ALCHEMY-DROP -m limit --limit 6/min --limit-burst 20 -j LOG --log-prefix "alchemy-egress drop: " --log-level 4
-A ALCHEMY-DROP -j DROP
-A ALCHEMY-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
\${ll_rule}
\${smtp_rule}
-A ALCHEMY-EGRESS -m conntrack --ctstate NEW -m hashlimit --hashlimit-name alchemy-egress --hashlimit-mode srcip --hashlimit-above ${EGRESS_NEW_CONNECTIONS_PER_SECOND}/second --hashlimit-burst ${EGRESS_NEW_CONNECTIONS_BURST} -j ALCHEMY-DROP
-A ALCHEMY-EGRESS -j RETURN
-A ALCHEMY-HOST -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A ALCHEMY-HOST -j ALCHEMY-DROP
COMMIT
RULES

  local forward=1
  if ! "\${w[@]}" -nL DOCKER-USER >/dev/null 2>&1; then
    forward=0
    log "$ipt: no DOCKER-USER chain (Docker not managing $ipt); host rules only"
  fi
  for iface in $IFACES; do
    if [ "$forward" = "1" ]; then
      "\${w[@]}" -C DOCKER-USER -i "$iface" -j ALCHEMY-EGRESS 2>/dev/null \\
        || "\${w[@]}" -I DOCKER-USER 1 -i "$iface" -j ALCHEMY-EGRESS
    fi
    "\${w[@]}" -C INPUT -i "$iface" -j ALCHEMY-HOST 2>/dev/null \\
      || "\${w[@]}" -I INPUT 1 -i "$iface" -j ALCHEMY-HOST
  done
}

status=0
apply iptables ${LINK_LOCAL_V4} || status=1
# The agent launcher starts this unit and refuses to run the agent unless it
# exits 0, so a game container never runs without the policy on its bridge.
if [ -z "\${BRIDGE:-}" ]; then
  log "game bridge for $NETWORK unknown; policy not attached to it"
  status=1
elif ! iptables -w -C DOCKER-USER -i "$BRIDGE" -j ALCHEMY-EGRESS 2>/dev/null; then
  log "DOCKER-USER jump for $BRIDGE missing"
  status=1
fi
if command -v ip6tables >/dev/null 2>&1; then
  apply ip6tables "" || log "ip6tables rules failed"
fi

# v6 H1: source NAT of game egress to the Floating IP, so Steam and master
# servers see the stable address instead of the VM's own IPv4. The chain is
# jumped from the first POSTROUTING rule, ahead of Docker's MASQUERADE.
# Without ${SNAT_ENV_KEY} (no Static IP) the chain and its jump are removed.
# A failure here never blocks the agent: it reports SNAT as "missing".
snat_jump_count() {
  iptables -w -t nat -S POSTROUTING 2>/dev/null | grep -cxF -- "-A POSTROUTING -j ${SNAT_CHAIN}" || true
}

remove_snat() {
  local n
  for n in $(seq 1 "$(snat_jump_count)"); do
    iptables -w -t nat -D POSTROUTING -j ${SNAT_CHAIN} 2>/dev/null || break
  done
  # Empty the chain in a restore transaction (like the filter chains), then
  # delete it.
  if iptables -w -t nat -nL ${SNAT_CHAIN} >/dev/null 2>&1; then
    printf '*nat\\n:%s - [0:0]\\nCOMMIT\\n' ${SNAT_CHAIN} | iptables-restore -w --noflush \\
      && iptables -w -t nat -X ${SNAT_CHAIN}
  fi
}

apply_snat() {
  local ip="$1"
  if ! [[ "$ip" =~ ^([0-9]{1,3}\\.){3}[0-9]{1,3}$ ]]; then
    log "${SNAT_ENV_KEY}='$ip' is not an IPv4 address; SNAT not installed"
    return 1
  fi
  if ! ip -4 -o addr show 2>/dev/null | grep -qF " $ip/"; then
    log "floating IP $ip is not on any interface; SNAT not installed"
    remove_snat
    return 1
  fi
  iptables-restore -w --noflush <<RULES || return 1
*nat
:${SNAT_CHAIN} - [0:0]
-A ${SNAT_CHAIN} -s ${GAME_DOCKER_SUBNET} ! -d ${GAME_DOCKER_SUBNET} -j SNAT --to-source $ip
COMMIT
RULES
  # Exactly one jump, and it must be the first POSTROUTING rule.
  local first
  first="$(iptables -w -t nat -S POSTROUTING 2>/dev/null | sed -n 2p)"
  if [ "$first" != "-A POSTROUTING -j ${SNAT_CHAIN}" ] || [ "$(snat_jump_count)" != "1" ]; then
    local n
    for n in $(seq 1 "$(snat_jump_count)"); do
      iptables -w -t nat -D POSTROUTING -j ${SNAT_CHAIN} 2>/dev/null || break
    done
    iptables -w -t nat -I POSTROUTING 1 -j ${SNAT_CHAIN} || return 1
  fi
}

SNAT_IPV4="\${${SNAT_ENV_KEY}:-}"
if [ -n "$SNAT_IPV4" ]; then
  if apply_snat "$SNAT_IPV4"; then
    snat="to $SNAT_IPV4"
  else
    snat="failed"
  fi
else
  remove_snat
  snat="off"
fi
log "applied (bridges: $IFACES, smtp: $([ "$ALLOW_SMTP" = "1" ] && echo allowed || echo blocked), snat: $snat)"
exit "$status"
`;

/**
 * `/etc/alchemy/egress.env` ({@link EGRESS_ENV_PATH}): the SMTP switch and,
 * with a Static IP (v6 H1), {@link SNAT_ENV_KEY} = the Floating IPv4.
 */
export const egressEnv = (options: EgressOptions): Record<string, string> => {
	const env: Record<string, string> = {
		ALCHEMY_ALLOW_SMTP: options.allowSmtp ? "1" : "0",
	};
	if (options.snatIpv4 !== undefined) {
		if (!IPV4.test(options.snatIpv4)) {
			throw new Error(`Invalid SNAT IPv4 "${options.snatIpv4}"`);
		}
		env[SNAT_ENV_KEY] = options.snatIpv4;
	}
	return env;
};

const egressSection = (options: EgressOptions): string => `
# Container egress policy (v3 H4): metadata service, host addresses, SMTP,
# per-source connection rate, and (v6 H1) SNAT to the Floating IP.
# Re-applied every 5 minutes.
apt_install iptables
mkdir -p ${EGRESS_ENV_PATH.slice(0, EGRESS_ENV_PATH.lastIndexOf("/"))}
cat > ${EGRESS_ENV_PATH} <<'EGRESSENV'
${Object.entries(egressEnv(options))
	.map(([key, value]) => `${key}=${value}`)
	.join("\n")}
EGRESSENV
cat > ${EGRESS_SCRIPT_PATH} <<'EGRESS'
${egressScript()}EGRESS
chmod 755 ${EGRESS_SCRIPT_PATH}
cat > /etc/systemd/system/alchemy-egress.service <<'UNIT'
[Unit]
Description=Alchemy Game Cloud container egress policy
After=docker.service
Wants=docker.service

[Service]
Type=oneshot
EnvironmentFile=-${EGRESS_ENV_PATH}
ExecStart=${EGRESS_SCRIPT_PATH}

[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/alchemy-egress.timer <<'UNIT'
[Unit]
Description=Re-apply the Alchemy Game Cloud container egress policy

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable alchemy-egress.service alchemy-egress.timer >/dev/null 2>&1 || true
systemctl start alchemy-egress.service || log "egress policy failed to apply"
systemctl start alchemy-egress.timer || true
`;

const GAME_TUNING_SECTION = `
# Network buffers for UDP-heavy game traffic.
cat > /etc/sysctl.d/60-alchemy-game.conf <<'SYSCTL'
net.core.rmem_max = 26214400
net.core.wmem_max = 26214400
net.core.rmem_default = 1048576
net.core.wmem_default = 1048576
net.core.netdev_max_backlog = 5000
vm.swappiness = 10
SYSCTL
sysctl --system >/dev/null 2>&1 || true
mkdir -p /var/lib/alchemy-agent
chmod 700 /var/lib/alchemy-agent
`;

const prepullSection = (image: string): string => {
	if (!DOCKER_IMAGE.test(image)) {
		throw new Error(`Refusing to embed suspicious docker image "${image}"`);
	}
	return `
# Pre-pull the game image in the background so the first start is fast. The
# agent pulls again on start (a no-op when this already finished).
systemd-run --unit=alchemy-prepull --collect --no-block /bin/sh -c ${shellQuote(
		`for i in 1 2 3 4 5; do docker pull ${image} && exit 0; sleep 15; done; exit 1`
	)} || (docker pull ${shellQuote(image)} >/dev/null 2>&1 &)
`;
};

export interface GameUserDataOptions extends DockerDaemonOptions {
	/** `GS_ALLOW_SMTP=1`: let the container open outbound SMTP connections. */
	readonly allowSmtp?: boolean;
	/** Operator public keys appended to root's authorized_keys. */
	readonly authorizedKeys?: readonly string[];
	/**
	 * Floating IPv4 (Static IP add-on): configured on the primary interface
	 * and, v6 H1, the source address of game egress.
	 */
	readonly floatingIpv4?: string;
	/** Docker image of the game, pre-pulled in the background. */
	readonly image: string;
}

/** First-boot script for a customer game VM. */
export const gameServerUserData = (options: GameUserDataOptions): string =>
	[
		COMMON_HEADER,
		authorizedKeysSection(options.authorizedKeys ?? []),
		// The Floating IP is on the interface before alchemy-egress first runs,
		// so its SNAT rule (v6 H1) can be installed right away.
		options.floatingIpv4 ? floatingIpSection(options.floatingIpv4) : "",
		dockerSection(options),
		egressSection({
			allowSmtp: options.allowSmtp,
			snatIpv4: options.floatingIpv4,
		}),
		BUN_SECTION,
		GAME_TUNING_SECTION,
		prepullSection(options.image),
		`\nlog "first-boot setup finished"\n`,
	].join("");

/** First-boot script for the control-plane VM (git, Bun, Caddy). */
export const controlPlaneUserData = (): string =>
	[
		COMMON_HEADER,
		`
apt_install git build-essential openssh-client debian-keyring debian-archive-keyring apt-transport-https

# Bun (the API server + the alchemy CLI it spawns run on Bun).
${BUN_SECTION}
# Caddy (automatic TLS reverse proxy) from its apt repository (signing key
# pinned). The platform supervisor writes /etc/caddy/Caddyfile and reloads
# it on every deploy.
if ! command -v caddy >/dev/null 2>&1; then
  if add_apt_key https://dl.cloudsmith.io/public/caddy/stable/gpg.key ${APT_KEY_FINGERPRINTS.caddy} /usr/share/keyrings/caddy-stable-archive-keyring.gpg; then
    echo "deb [signed-by=/usr/share/keyrings/caddy-stable-archive-keyring.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main" > /etc/apt/sources.list.d/caddy-stable.list
    retry apt-get -o DPkg::Lock::Timeout=600 update
    apt_install caddy
  fi
fi
systemctl enable --now caddy || true

log "control plane first-boot setup finished"
`,
	].join("");

/**
 * First-boot script for a waker VM (Bun only, no Docker). The waker adds
 * the Floating IPs routed to it with `ip addr add` and binds one UDP socket
 * per Floating IP, so `ip_nonlocal_bind` lets it bind an address a moment
 * before it is on the interface. The UDP buffers absorb bursts of server
 * browser queries.
 */
export const wakerUserData = (
	options: { authorizedKeys?: readonly string[] } = {}
): string =>
	[
		COMMON_HEADER,
		authorizedKeysSection(options.authorizedKeys ?? []),
		BUN_SECTION,
		`
# Wake-on-connect listener tuning.
cat > /etc/sysctl.d/60-alchemy-waker.conf <<'SYSCTL'
net.ipv4.ip_nonlocal_bind = 1
net.core.rmem_max = 8388608
net.core.rmem_default = 1048576
net.core.netdev_max_backlog = 5000
net.ipv4.tcp_syncookies = 1
SYSCTL
sysctl --system >/dev/null 2>&1 || true

log "waker first-boot setup finished"
`,
	].join("");
