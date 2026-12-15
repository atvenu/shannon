#!/usr/bin/env bash
#
# Runs as root inside the Lima VM. Called by sandbox/setup.sh; a copy is also
# installed at /usr/local/sbin/shannon-sandbox so the egress rules can be
# re-applied at boot without the host mount.
#
# Egress model for Docker containers in this VM (Shannon worker, Temporal):
#   - Forwarded traffic from any Docker bridge is dropped unless it goes to
#       * another container,
#       * the Mac's localhost on an allowed target port, or
#       * TCP 443 on an IP that the local DNS resolved for an allowed domain.
#   - Container DNS is served by a local dnsmasq that forwards only the allowed
#     domains and refuses everything else, which also closes DNS tunnelling.
#   - Containers cannot reach the VM itself except for that DNS port.
# The VM's own processes are not restricted; the boundary is the container.

set -euo pipefail

CONF_DIR=/etc/shannon-sandbox
CONF="$CONF_DIR/config"
DNSMASQ_CONF="$CONF_DIR/dnsmasq.conf"
INSTALLED=/usr/local/sbin/shannon-sandbox
SRC_MOUNT=/mnt/shannon-src
DAEMON_JSON=/etc/docker/daemon.json
IPSET=shannon-allow
FWD_CHAIN=SHANNON-EGRESS
IN_CHAIN=SHANNON-INPUT
BRIDGES="docker0 br-+"
WORKER_IMAGE=shannon-worker
PNPM_VERSION=10.33.0
HOSTS_TAG="# shannon-sandbox"

die() { echo "error: $*" >&2; exit 1; }
info() { echo "--> $*"; }

[ "$(id -u)" -eq 0 ] || die "run as root"

load_conf() {
  [ -f "$CONF" ] || die "$CONF missing; run 'provision' first"
  # shellcheck disable=SC1090
  . "$CONF"
}

user_home() { getent passwd "$SB_USER" | cut -d: -f6; }

docker0_ip() { ip -4 -o addr show docker0 | awk '{ print $4 }' | cut -d/ -f1; }

# The Mac as seen from the VM. Lima maps this address to the Mac's localhost.
host_ip() { getent ahostsv4 host.lima.internal | awk 'NR == 1 { print $1 }'; }

allowed_domains() { echo "bedrock-runtime.${REGION}.amazonaws.com"; }

wait_for_docker() {
  local i
  for i in $(seq 1 30); do
    docker info >/dev/null 2>&1 && return 0
    sleep 1
  done
  die "docker did not become ready"
}

# Point container DNS at the given address, or remove the override when empty.
set_docker_dns() {
  local dns="$1" current desired
  current="$(cat "$DAEMON_JSON" 2>/dev/null || echo '{}')"
  if [ -n "$dns" ]; then
    desired="$(echo "$current" | jq --arg d "$dns" '.dns = [$d]')"
  else
    desired="$(echo "$current" | jq 'del(.dns)')"
  fi
  if [ "$(echo "$current" | jq -S .)" != "$(echo "$desired" | jq -S .)" ]; then
    mkdir -p "$(dirname "$DAEMON_JSON")"
    echo "$desired" >"$DAEMON_JSON"
    info "Restarting docker to apply DNS change"
    systemctl restart docker
    wait_for_docker
  fi
}

cmd_provision() {
  local region="" ports="" aliases="" kv
  for kv in "$@"; do
    case "$kv" in
      REGION=*) region="${kv#REGION=}" ;;
      PORTS=*) ports="${kv#PORTS=}" ;;
      ALIASES=*) aliases="${kv#ALIASES=}" ;;
      *) die "unknown provision argument: $kv" ;;
    esac
  done
  [[ "$region" =~ ^[a-z0-9-]+$ ]] || die "invalid region"
  [[ "$ports" =~ ^[0-9]+(,[0-9]+)*$ ]] || die "invalid ports"
  [[ -z "$aliases" || "$aliases" =~ ^[A-Za-z0-9.-]+(,[A-Za-z0-9.-]+)*$ ]] || die "invalid aliases"
  local sb_user="${SUDO_USER:-}"
  [ -n "$sb_user" ] && [ "$sb_user" != "root" ] || die "run through sudo from the VM user"

  info "Installing packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  # dnsmasq-base ships the binary without the system service, which would
  # otherwise fight systemd-resolved for port 53.
  apt-get install -y -qq dnsmasq-base ipset iptables jq rsync curl ca-certificates

  local node_major=0
  if command -v node >/dev/null 2>&1; then
    node_major="$(node -p 'process.versions.node.split(".")[0]')"
  fi
  if [ "$node_major" -lt 22 ]; then
    info "Installing Node.js 22"
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y -qq nodejs
  fi
  if ! command -v pnpm >/dev/null 2>&1; then
    npm install -g --ignore-scripts "pnpm@${PNPM_VERSION}"
  fi

  usermod -aG docker "$sb_user"

  mkdir -p "$CONF_DIR"
  cat >"$CONF" <<EOF
SB_USER=$sb_user
REGION=$region
TARGET_PORTS=$ports
TARGET_ALIASES=$aliases
EOF

  install -m 0755 "$SRC_MOUNT/sandbox/guest.sh" "$INSTALLED"

  cat >/etc/systemd/system/shannon-dns.service <<EOF
[Unit]
Description=Shannon sandbox allowlist DNS
After=docker.service
Requires=docker.service

[Service]
ExecStartPre=/usr/sbin/ipset create -exist $IPSET hash:ip
ExecStart=/usr/sbin/dnsmasq --keep-in-foreground --conf-file=$DNSMASQ_CONF
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF

  cat >/etc/systemd/system/shannon-egress.service <<EOF
[Unit]
Description=Shannon sandbox container egress lock
After=docker.service
Requires=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$INSTALLED apply-rules

[Install]
WantedBy=multi-user.target docker.service
EOF
  systemctl daemon-reload
}

# Replace the target allowlist. Takes effect on the next 'lock'.
cmd_set_targets() {
  load_conf
  local ports="" aliases="" kv
  for kv in "$@"; do
    case "$kv" in
      PORTS=*) ports="${kv#PORTS=}" ;;
      ALIASES=*) aliases="${kv#ALIASES=}" ;;
      # Optional: an empty or absent REGION keeps the current one.
      REGION=*) [ -z "${kv#REGION=}" ] || REGION="${kv#REGION=}" ;;
      *) die "unknown set-targets argument: $kv" ;;
    esac
  done
  [[ "$REGION" =~ ^[a-z0-9-]+$ ]] || die "invalid region"
  [[ "$ports" =~ ^[0-9]+(,[0-9]+)*$ ]] || die "invalid ports"
  [[ -z "$aliases" || "$aliases" =~ ^[A-Za-z0-9.-]+(,[A-Za-z0-9.-]+)*$ ]] || die "invalid aliases"
  cat >"$CONF" <<EOF
SB_USER=$SB_USER
REGION=$REGION
TARGET_PORTS=$ports
TARGET_ALIASES=$aliases
EOF
  # Forget addresses learned for the previous allowlist; DNS refills the set.
  ipset flush "$IPSET" 2>/dev/null || true
  info "Target ports set to $ports, Bedrock region $REGION"
}

cmd_build() {
  load_conf
  if systemctl is-active --quiet shannon-egress; then
    die "egress is locked; run 'unlock' first, then build, then 'lock'"
  fi
  local home dest
  home="$(user_home)"
  dest="$home/shannon"

  info "Copying fork into $dest"
  mkdir -p "$dest"
  rsync -a --delete \
    --exclude node_modules --exclude dist --exclude .turbo \
    --exclude workspaces --exclude repos --exclude credentials \
    --exclude .env --exclude sandbox/out --exclude '/*local*.yaml' \
    "$SRC_MOUNT/" "$dest/"
  chown -R "$SB_USER": "$dest"

  if [ ! -f "$dest/.env" ]; then
    cat >"$dest/.env" <<EOF
# Bedrock only. Use a credential limited to bedrock:InvokeModel*.
AWS_REGION=$REGION
# AWS_BEARER_TOKEN_BEDROCK=
# SHANNON_AI_MODEL=amazon-bedrock:<model-id>
EOF
    chown "$SB_USER": "$dest/.env"
    chmod 600 "$dest/.env"
  fi

  info "Building CLI"
  sudo -u "$SB_USER" -H bash -c "cd '$dest' && pnpm install --frozen-lockfile && pnpm build"

  info "Building worker image"
  docker build -t "$WORKER_IMAGE" "$dest"

  # Pulled now because Docker Hub is unreachable once locked.
  info "Pulling Temporal image"
  docker compose -f "$dest/docker-compose.yml" pull
}

write_dnsmasq_conf() {
  local listen="$1" host="$2" domain alias
  {
    echo "port=53"
    echo "listen-address=$listen"
    echo "bind-interfaces"
    echo "no-resolv"
    echo "no-hosts"
    echo "no-poll"
    # No cache, so every answer passes through and lands in the ipset.
    echo "cache-size=0"
    # IPv4 only: the firewall allowlist is an IPv4 set.
    echo "filter-AAAA"
    for domain in $(allowed_domains); do
      echo "server=/$domain/127.0.0.53"
      echo "ipset=/$domain/$IPSET"
    done
    echo "address=/host.lima.internal/$host"
    for alias in ${TARGET_ALIASES//,/ }; do
      echo "address=/$alias/$host"
    done
  } >"$DNSMASQ_CONF"
}

write_hosts_aliases() {
  local host="$1" alias
  sed -i "/$HOSTS_TAG\$/d" /etc/hosts
  for alias in ${TARGET_ALIASES//,/ }; do
    echo "$host $alias $HOSTS_TAG" >>/etc/hosts
  done
}

hook() {
  local table_cmd="$1" parent="$2" chain="$3" br
  for br in $BRIDGES; do
    "$table_cmd" -C "$parent" -i "$br" -j "$chain" 2>/dev/null ||
      "$table_cmd" -I "$parent" 1 -i "$br" -j "$chain"
  done
}

unhook() {
  local table_cmd="$1" parent="$2" chain="$3" br
  for br in $BRIDGES; do
    while "$table_cmd" -D "$parent" -i "$br" -j "$chain" 2>/dev/null; do :; done
  done
}

cmd_apply_rules() {
  load_conf
  local host listen port br
  host="$(host_ip)"
  listen="$(docker0_ip)"
  [ -n "$host" ] || die "could not resolve host.lima.internal"
  [ -n "$listen" ] || die "docker0 has no address"
  iptables -nL DOCKER-USER >/dev/null 2>&1 || die "DOCKER-USER chain missing; is docker running?"

  ipset create -exist "$IPSET" hash:ip

  # Forwarded traffic leaving a container.
  iptables -N "$FWD_CHAIN" 2>/dev/null || iptables -F "$FWD_CHAIN"
  iptables -A "$FWD_CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  for br in $BRIDGES; do
    iptables -A "$FWD_CHAIN" -o "$br" -j RETURN
  done
  for port in ${TARGET_PORTS//,/ }; do
    iptables -A "$FWD_CHAIN" -d "$host" -p tcp --dport "$port" -j RETURN
  done
  iptables -A "$FWD_CHAIN" -p tcp --dport 443 -m set --match-set "$IPSET" dst -j RETURN
  iptables -A "$FWD_CHAIN" -m limit --limit 12/min -j LOG --log-prefix "shannon-egress-drop: "
  iptables -A "$FWD_CHAIN" -j DROP
  hook iptables DOCKER-USER "$FWD_CHAIN"

  # Traffic from a container to the VM itself: DNS only.
  iptables -N "$IN_CHAIN" 2>/dev/null || iptables -F "$IN_CHAIN"
  iptables -A "$IN_CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  iptables -A "$IN_CHAIN" -d "$listen" -p udp --dport 53 -j RETURN
  iptables -A "$IN_CHAIN" -d "$listen" -p tcp --dport 53 -j RETURN
  iptables -A "$IN_CHAIN" -j DROP
  hook iptables INPUT "$IN_CHAIN"

  # No IPv6 for containers at all.
  for br in $BRIDGES; do
    for parent in FORWARD INPUT; do
      ip6tables -C "$parent" -i "$br" -j DROP 2>/dev/null ||
        ip6tables -I "$parent" 1 -i "$br" -j DROP ||
        echo "warning: could not add IPv6 drop on $parent for $br" >&2
    done
  done
}

cmd_lock() {
  load_conf
  local host listen
  wait_for_docker
  host="$(host_ip)"
  listen="$(docker0_ip)"
  [ -n "$host" ] || die "could not resolve host.lima.internal"
  [ -n "$listen" ] || die "docker0 has no address"

  # Keep the boot-time copy of this script current.
  if [ -f "$SRC_MOUNT/sandbox/guest.sh" ]; then
    install -m 0755 "$SRC_MOUNT/sandbox/guest.sh" "$INSTALLED"
  fi

  # Warn when the Bedrock region Shannon will call is not the one allowed.
  local env_region
  env_region="$(sed -n 's/^AWS_REGION=//p' "$(user_home)/shannon/.env" 2>/dev/null | tail -1)"
  if [ -n "$env_region" ] && [ "$env_region" != "$REGION" ]; then
    echo "warning: ~/shannon/.env has AWS_REGION=$env_region but the sandbox allows $REGION;" >&2
    echo "         Bedrock calls will be blocked. Fix with: sandbox/setup.sh retarget --code <path> --region $env_region" >&2
  fi

  write_dnsmasq_conf "$listen" "$host"
  write_hosts_aliases "$host"
  set_docker_dns "$listen"

  systemctl enable shannon-dns shannon-egress >/dev/null 2>&1
  systemctl restart shannon-dns
  systemctl restart shannon-egress
  info "Egress locked: $(allowed_domains) on 443, and $host ports $TARGET_PORTS"
}

cmd_unlock() {
  systemctl disable --now shannon-egress shannon-dns >/dev/null 2>&1 || true
  if command -v iptables >/dev/null 2>&1; then
    unhook iptables DOCKER-USER "$FWD_CHAIN"
    unhook iptables INPUT "$IN_CHAIN"
    for chain in "$FWD_CHAIN" "$IN_CHAIN"; do
      iptables -F "$chain" 2>/dev/null || true
      iptables -X "$chain" 2>/dev/null || true
    done
    for parent in FORWARD INPUT; do
      unhook_v6 "$parent"
    done
  fi
  if command -v jq >/dev/null 2>&1 && command -v docker >/dev/null 2>&1; then
    set_docker_dns ""
  fi
  info "Egress unlocked"
}

unhook_v6() {
  local parent="$1" br
  for br in $BRIDGES; do
    while ip6tables -D "$parent" -i "$br" -j DROP 2>/dev/null; do :; done
  done
}

# curl from a throwaway container on the default bridge. The firewall matches
# every Docker bridge, so the result holds for Shannon's own network too.
probe() {
  docker run --rm --entrypoint curl "$WORKER_IMAGE" -sS -o /dev/null -m 8 "$@" >/dev/null 2>&1
}

cmd_verify() {
  load_conf
  wait_for_docker
  docker image inspect "$WORKER_IMAGE" >/dev/null 2>&1 || die "image $WORKER_IMAGE not built"
  local failed=0 url domain port host
  host="$(host_ip)"

  systemctl is-active --quiet shannon-egress || { echo "FAIL  shannon-egress service is not active"; failed=1; }
  systemctl is-active --quiet shannon-dns || { echo "FAIL  shannon-dns service is not active"; failed=1; }

  for url in https://example.com https://pi.dev https://version-info.temporal.io \
    https://registry.npmjs.org https://1.1.1.1 http://169.254.169.254/; do
    if probe "$url"; then
      echo "FAIL  reachable, should be blocked: $url"
      failed=1
    else
      echo "ok    blocked: $url"
    fi
  done

  for domain in $(allowed_domains); do
    # Any HTTP response counts; an unauthenticated request is rejected by AWS.
    if probe "https://$domain/"; then
      echo "ok    reachable: https://$domain/"
    else
      echo "FAIL  not reachable, should be allowed: https://$domain/"
      failed=1
    fi
  done

  for port in ${TARGET_PORTS//,/ }; do
    if probe "http://host.lima.internal:$port/"; then
      echo "ok    target answers on host.lima.internal:$port"
    else
      echo "note  nothing answered on host.lima.internal:$port ($host); start the target on the Mac"
    fi
  done

  [ "$failed" -eq 0 ] || die "verification failed; do not scan until this passes"
  echo "Egress lock verified."
}

case "${1:-}" in
  provision) shift; cmd_provision "$@" ;;
  set-targets) shift; cmd_set_targets "$@" ;;
  build) cmd_build ;;
  lock) cmd_lock ;;
  unlock) cmd_unlock ;;
  apply-rules) cmd_apply_rules ;;
  verify) cmd_verify ;;
  *) die "usage: $0 {provision|set-targets|build|lock|unlock|apply-rules|verify}" ;;
esac
