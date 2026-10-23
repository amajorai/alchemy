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
 * NOTE: user data only runs on first boot and changing it REPLACES the
 * Server. For game VMs that is harmless (the VM is disposable, data lives on
 * the Volume), but keep the output deterministic for a given input.
 */

const DOCKER_IMAGE = /^[a-z0-9][a-z0-9._/:@-]{0,254}$/i;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
/** One OpenSSH public key line: `<type> <base64> [comment]`, printable ASCII only. */
const SSH_PUBLIC_KEY =
	/^(?:ssh-[a-z0-9-]+|ecdsa-sha2-[a-z0-9-]+|sk-[a-z0-9@.-]+) [A-Za-z0-9+/=]+(?: [\x20-\x7e]*)?$/;
const AUTHORIZED_KEYS_DELIMITER = "ALCHEMY_AUTHORIZED_KEYS";

const shellQuote = (value: string): string =>
	`'${value.replaceAll("'", `'"'"'`)}'`;

const COMMON_HEADER = `#!/bin/bash
# alchemy-game-cloud first-boot setup
set -uo pipefail
export HOME=/root
export DEBIAN_FRONTEND=noninteractive
log() { echo "[alchemy-game-cloud] $*"; }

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

const floatingIpSection = (ipv4: string): string => {
	if (!IPV4.test(ipv4)) {
		throw new Error(`Invalid floating IPv4 "${ipv4}"`);
	}
	return `
# Stable public address: configure the Hetzner Floating IP on the primary
# interface (Hetzner routes it to this VM once the assignment exists).
FLOATING_IPV4=${shellQuote(ipv4)}
IFACE="$(ip -o -4 route show to default | awk '{print $5; exit}')"
IFACE="\${IFACE:-eth0}"
cat > /etc/netplan/60-alchemy-floating-ip.yaml <<NETPLAN
network:
  version: 2
  ethernets:
    \${IFACE}:
      addresses:
        - \${FLOATING_IPV4}/32
NETPLAN
chmod 600 /etc/netplan/60-alchemy-floating-ip.yaml
if ! netplan apply; then
  log "netplan apply failed; adding the floating IP directly"
  ip addr add "\${FLOATING_IPV4}/32" dev "$IFACE" || true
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

const DOCKER_SECTION = `
# Docker Engine (official convenience script, falling back to Ubuntu's docker.io).
if ! command -v docker >/dev/null 2>&1; then
  if ! (curl -fsSL https://get.docker.com -o /tmp/get-docker.sh && retry sh /tmp/get-docker.sh); then
    log "get.docker.com failed; installing docker.io from the Ubuntu archive"
    apt_install docker.io
  fi
fi
mkdir -p /etc/docker
if [ ! -f /etc/docker/daemon.json ]; then
  cat > /etc/docker/daemon.json <<'DOCKERD'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "3" },
  "live-restore": true
}
DOCKERD
fi
systemctl enable docker >/dev/null 2>&1 || true
systemctl restart docker || systemctl start docker || true
`;

const BUN_SECTION = `
# Bun runs the agent (the Node systemd unit is only a launcher).
if [ ! -x /usr/local/bin/bun ]; then
  retry sh -c 'curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash'
fi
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

export interface GameUserDataOptions {
	/** Operator public keys appended to root's authorized_keys. */
	readonly authorizedKeys?: readonly string[];
	/** Floating IPv4 to configure on the primary interface (stable address mode). */
	readonly floatingIpv4?: string;
	/** Docker image of the game, pre-pulled in the background. */
	readonly image: string;
}

/** First-boot script for a customer game VM. */
export const gameServerUserData = (options: GameUserDataOptions): string =>
	[
		COMMON_HEADER,
		authorizedKeysSection(options.authorizedKeys ?? []),
		options.floatingIpv4 ? floatingIpSection(options.floatingIpv4) : "",
		DOCKER_SECTION,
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
# Caddy (automatic TLS reverse proxy). The platform supervisor writes
# /etc/caddy/Caddyfile and reloads it on every deploy.
if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  retry apt-get -o DPkg::Lock::Timeout=600 update
  apt_install caddy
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
