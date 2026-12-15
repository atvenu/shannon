#!/usr/bin/env bash
#
# Run Shannon inside a locked-down Lima VM on macOS.
#
# What you get:
#   - A Linux VM (Lima, Apple Virtualization.framework) with rootful Docker.
#   - This fork mounted read-only, copied into the VM and built there.
#   - A copy of the codebase under test at /mnt/code/<dirname>, on the VM's own
#     disk: the files git tracks or would track, plus .git. Ignored files
#     (dependencies, build output, logs, local .env files) stay on the Mac.
#     Refresh it with `sync` before a scan.
#   - sandbox/out mounted writable at /mnt/out for report copies.
#   - Container egress denied by default. Allowed: Amazon Bedrock runtime in one
#     region, and the target TCP ports on this Mac's localhost.
#     Container DNS answers only for those names.
#
# Target ports are detected from `docker ps` on this Mac: every host-published
# TCP port of a running container whose compose project lives under --code,
# except datastores and metrics exporters (see INFRA_RE). Those are the local
# stand-ins for the public endpoints. Adjust with --target-port/--exclude-port.
#
# The egress rules live in the VM, outside the Shannon worker container, so the
# agent's shell cannot change them. See sandbox/guest.sh for the rules.
#
# Usage:
#   sandbox/setup.sh targets  --code <path> [target options]   # preview only
#   sandbox/setup.sh up       --code <path> [target options] [--region <aws-region>]
#   sandbox/setup.sh retarget --code <path> [target options] [--region <aws-region>]
#                                                              # re-detect, re-lock
#   sandbox/setup.sh sync     --code <path>                    # re-copy the codebase
#   sandbox/setup.sh verify     # prove blocked/allowed egress from a container
#   sandbox/setup.sh unlock     # open egress (needed before rebuild)
#   sandbox/setup.sh rebuild    # re-copy this fork into the VM and rebuild
#   sandbox/setup.sh lock       # re-apply the egress lock
#   sandbox/setup.sh shell      # shell in the VM at ~/shannon
#   sandbox/setup.sh destroy    # delete the VM and everything in it
#
# Pre-exploitation review (scans started with -o /mnt/out):
#   sandbox/setup.sh watch      # notify and open each new review packet (Ctrl-C to stop)
#   sandbox/setup.sh approve <workspace> [--exclude ID,ID] [--reviewer <name>]
#   sandbox/setup.sh reject  <workspace> [--reviewer <name>]
#
# Target options:
#   --target-port <n>         also allow this port (repeatable)
#   --exclude-port <n>        never allow this port (repeatable)
#   --no-detect               skip `docker ps`; use only --target-port
#   --target-alias <hostname> extra name that resolves to the Mac (repeatable)
#
# Environment:
#   SHANNON_VM         VM name (default: shannon-sandbox)
#   SHANNON_VM_CPUS    default 4
#   SHANNON_VM_MEMORY  GiB, default 8
#   SHANNON_VM_DISK    GiB, default 40

set -euo pipefail

VM="${SHANNON_VM:-shannon-sandbox}"
CPUS="${SHANNON_VM_CPUS:-4}"
MEMORY="${SHANNON_VM_MEMORY:-8}"
DISK="${SHANNON_VM_DISK:-40}"

SANDBOX_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
FORK_DIR="$(dirname "$SANDBOX_DIR")"
OUT_DIR="$SANDBOX_DIR/out"
GUEST_SCRIPT=/mnt/shannon-src/sandbox/guest.sh
# The codebase is copied here rather than mounted. Over virtiofs, every file the
# guest has read holds an open file on the Mac until the guest evicts it, and a
# scan reading a large repo filled the Mac's system-wide file table.
CODE_ROOT=/mnt/code

# Containers matching this (name, image or compose service, lower-cased) are
# never exposed: they are not public endpoints in a deployed environment.
INFRA_RE='postgres|mysql|mariadb|redis|memcache|mongo|elastic|opensearch|prometheus|exporter|grafana|rabbitmq|kafka'

# Set by parse_target_opts.
CODE_DIR=""
REGION=""
PORTS=""
ALIASES=""

die() { echo "error: $*" >&2; exit 1; }
info() { echo "==> $*"; }

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

require_host() {
  [ "$(uname -s)" = "Darwin" ] || die "this script is for macOS hosts"
  command -v limactl >/dev/null 2>&1 || die "limactl not found. Install it with: brew install lima"
}

vm_exists() { limactl list -q 2>/dev/null | grep -qx "$VM"; }

vm_status() { limactl list --format '{{.Name}} {{.Status}}' 2>/dev/null | awk -v n="$VM" '$1 == n { print $2 }'; }

require_vm() { vm_exists || die "VM '$VM' does not exist. Run: sandbox/setup.sh up --code <path>"; }

ensure_running() {
  if [ "$(vm_status)" != "Running" ]; then
    info "Starting VM $VM"
    limactl start "$VM"
  fi
}

# Run the guest script as root inside the VM.
guest() { limactl shell --workdir / "$VM" sudo bash "$GUEST_SCRIPT" "$@"; }

# Lima takes the mount list as a yq expression, so paths are embedded in JSON.
check_path_chars() {
  case "$1" in
    *\"* | *\\* | *$'\n'*) die "path contains a quote, backslash or newline: $1" ;;
  esac
}

# One line per running container that publishes a TCP port on the Mac:
#   <allow|skip> TAB <host ports> TAB <container> TAB <reason>
classify_containers() {
  local code_dir="$1"
  docker ps --format '{{.Names}}|{{.Image}}|{{.Ports}}|{{.Label "com.docker.compose.project.working_dir"}}|{{.Label "com.docker.compose.service"}}' |
    awk -F'|' -v root="$code_dir" -v infra="$INFRA_RE" '
      {
        name = $1; image = $2; ports = $3; wd = $4; svc = $5
        found = ""; rest = ports
        while (match(rest, /:[0-9]+->[0-9]+\/tcp/)) {
          seg = substr(rest, RSTART + 1, RLENGTH - 1)
          sub(/->.*/, "", seg)
          if (index("," found ",", "," seg ",") == 0) found = found (found == "" ? "" : ",") seg
          rest = substr(rest, RSTART + RLENGTH)
        }
        if (found == "") next
        reason = ""
        if (!(wd == root || index(wd, root "/") == 1)) reason = "compose project is outside --code"
        else if (tolower(name " " image " " svc) ~ infra) reason = "datastore or metrics, not a public endpoint"
        printf "%s\t%s\t%s\t%s\n", (reason == "" ? "allow" : "skip"), found, name, reason
      }'
}

# Sets PORTS to the sorted, de-duplicated allowlist and prints how it was built.
resolve_ports() {
  local detect="$1" extra="$2" exclude="$3" detected="" rows="" verdict ports name reason p all=""

  if [ "$detect" = "1" ]; then
    command -v docker >/dev/null 2>&1 || die "docker not found on this Mac; pass --no-detect and --target-port"
    rows="$(classify_containers "$CODE_DIR")" || die "docker ps failed; is Docker running? Or pass --no-detect"
    echo "Published ports found by docker ps:" >&2
    if [ -z "$rows" ]; then
      echo "  (none)" >&2
    fi
    while IFS=$'\t' read -r verdict ports name reason; do
      [ -n "$verdict" ] || continue
      if [ "$verdict" = "allow" ]; then
        printf '  allow  %-12s %s\n' "$ports" "$name" >&2
        detected="${detected:+$detected,}$ports"
      else
        printf '  skip   %-12s %s  (%s)\n' "$ports" "$name" "$reason" >&2
      fi
    done <<EOF
$rows
EOF
  fi

  for p in $(echo "$detected,$extra" | tr ',' ' '); do
    case ",$exclude," in
      *",$p,"*) echo "  skip   $p  (--exclude-port)" >&2 ;;
      *) all="${all:+$all }$p" ;;
    esac
  done
  # shellcheck disable=SC2086
  PORTS="$(printf '%s\n' $all | grep -E '^[0-9]+$' | sort -n -u | paste -sd, -)" || true

  [ -n "$PORTS" ] || die "no target ports: start the stack, or pass --target-port"
  echo "Target ports allowed from the sandbox: $PORTS" >&2
}

parse_target_opts() {
  local detect=1 extra="" exclude=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --code) CODE_DIR="${2:-}"; shift 2 ;;
      --target-port) extra="${extra:+$extra,}${2:-}"; shift 2 ;;
      --exclude-port) exclude="${exclude:+$exclude,}${2:-}"; shift 2 ;;
      --target-alias) ALIASES="${ALIASES:+$ALIASES,}${2:-}"; shift 2 ;;
      --no-detect) detect=0; shift ;;
      --region) REGION="${2:-}"; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done

  [ -n "$CODE_DIR" ] || die "--code <path> is required"
  [ -d "$CODE_DIR" ] || die "not a directory: $CODE_DIR"
  CODE_DIR="$(cd "$CODE_DIR" && pwd -P)"
  [[ -z "$extra" || "$extra" =~ ^[0-9]+(,[0-9]+)*$ ]] || die "--target-port must be numeric"
  [[ -z "$exclude" || "$exclude" =~ ^[0-9]+(,[0-9]+)*$ ]] || die "--exclude-port must be numeric"
  [[ -z "$REGION" || "$REGION" =~ ^[a-z0-9-]+$ ]] || die "invalid --region: $REGION"
  [[ -z "$ALIASES" || "$ALIASES" =~ ^[A-Za-z0-9.-]+(,[A-Za-z0-9.-]+)*$ ]] || die "invalid --target-alias"

  resolve_ports "$detect" "$extra" "$exclude"
}

parse_code_opt() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --code) CODE_DIR="${2:-}"; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  [ -n "$CODE_DIR" ] || die "--code <path> is required"
  [ -d "$CODE_DIR" ] || die "not a directory: $CODE_DIR"
  CODE_DIR="$(cd "$CODE_DIR" && pwd -P)"
}

code_dest() { echo "$CODE_ROOT/$(basename "$1")"; }

# VMs created before the codebase was copied still mount it at the same path.
require_code_unmounted() {
  local dest
  dest="$(code_dest "$1")"
  if limactl shell --workdir / "$VM" mountpoint -q "$dest"; then
    die "VM '$VM' still mounts $dest from this Mac. Remove the mount once, then rerun:
  limactl stop $VM
  limactl edit $VM --set '.mounts |= map(select(.mountPoint != \"$dest\"))'
  limactl start $VM"
  fi
}

# NUL-separated paths relative to the codebase. Tracked files deleted from the
# working tree are still listed by git, so only existing paths are kept.
list_code_files() {
  local code_dir="$1" path
  git -C "$code_dir" ls-files -z --cached --others --exclude-standard |
    while IFS= read -r -d '' path; do
      if [ -e "$code_dir/$path" ] || [ -L "$code_dir/$path" ]; then printf '%s\0' "$path"; fi
    done
  (cd "$code_dir" && find .git -print0)
}

sync_code() {
  local code_dir="$1" dest
  dest="$(code_dest "$code_dir")"
  [ -d "$code_dir/.git" ] || die "$code_dir is not the root of a git clone (a linked worktree has a .git file; pass its main clone)"
  require_code_unmounted "$code_dir"
  if [ -n "$(limactl shell --workdir / "$VM" docker ps -q --filter name=shannon-worker-)" ]; then
    die "a scan is running in VM '$VM'; sync after it ends so its code does not change mid-scan"
  fi

  info "Copying $code_dir into the VM at $dest"
  # The copy is unpacked beside the old one and swapped in, so a failed sync
  # leaves the previous copy in place.
  list_code_files "$code_dir" |
    (cd "$code_dir" && COPYFILE_DISABLE=1 tar -c -f - -n --null -T - --no-xattrs --no-mac-metadata) |
    limactl shell --workdir / "$VM" bash -c '
      set -euo pipefail
      dest="$1"
      sudo install -d -o "$(id -u)" -g "$(id -g)" "$(dirname "$dest")"
      rm -rf "$dest.new" "$dest.old"
      mkdir "$dest.new"
      tar -x -f - -C "$dest.new" --no-same-owner --warning=no-unknown-keyword
      if [ -e "$dest" ]; then mv "$dest" "$dest.old"; fi
      mv "$dest.new" "$dest"
      rm -rf "$dest.old"
      echo "    $(find "$dest" -path "$dest/.git" -prune -o -type f -print | wc -l) files, $(du -sh "$dest" | cut -f1) with .git"
    ' _ "$dest"
}

create_vm() {
  local expr
  check_path_chars "$FORK_DIR"
  mkdir -p "$OUT_DIR"

  # Replacing .mounts drops Lima's default home-directory mount: the VM sees
  # only these two paths from the Mac.
  expr=".vmType = \"vz\" | .mountType = \"virtiofs\""
  expr="$expr | .cpus = $CPUS | .memory = \"${MEMORY}GiB\" | .disk = \"${DISK}GiB\""
  expr="$expr | .mounts = ["
  expr="$expr{\"location\": \"$FORK_DIR\", \"mountPoint\": \"/mnt/shannon-src\", \"writable\": false},"
  expr="$expr{\"location\": \"$OUT_DIR\", \"mountPoint\": \"/mnt/out\", \"writable\": true}]"

  info "Creating VM $VM (${CPUS} CPU, ${MEMORY}GiB RAM, ${DISK}GiB disk)"
  limactl create --name="$VM" --tty=false --set "$expr" template://docker-rootful
}

cmd_up() {
  parse_target_opts "$@"

  if vm_exists; then
    info "VM $VM already exists; reusing it (mounts are fixed at creation)"
  else
    create_vm
  fi
  ensure_running
  require_code_unmounted "$CODE_DIR"

  # Order matters: the build needs open egress, the lock comes last.
  guest unlock
  guest provision "REGION=${REGION:-us-east-1}" "PORTS=$PORTS" "ALIASES=$ALIASES"
  guest build
  guest lock

  # Restart so the docker group applies to new shells and to prove the lock
  # survives a reboot.
  info "Restarting VM to confirm the lock persists"
  limactl stop "$VM"
  limactl start "$VM"
  guest verify
  sync_code "$CODE_DIR"

  cat <<EOF

Sandbox is ready and locked.

Next:
  1. sandbox/setup.sh shell
  2. Edit ~/shannon/.env in the VM: set AWS_BEARER_TOKEN_BEDROCK and SHANNON_AI_MODEL.
  3. ./shannon start -u http://host.lima.internal:<port> -r $(code_dest "$CODE_DIR") -o /mnt/out
     Reachable target ports: $PORTS

Before each scan, copy the current code into the VM: sandbox/setup.sh sync --code $CODE_DIR
If the stack changes, run: sandbox/setup.sh retarget --code $CODE_DIR
Reports copied to /mnt/out appear on the Mac in: $OUT_DIR
Dropped connections are logged in the VM: sudo journalctl -k | grep shannon-egress-drop
EOF
}

cmd_retarget() {
  parse_target_opts "$@"
  require_vm
  ensure_running
  guest set-targets "PORTS=$PORTS" "ALIASES=$ALIASES" "REGION=$REGION"
  guest lock
  guest verify
}

# Packets arrive in sandbox/out via the /mnt/out mount. A packet is announced once per version:
# the key is its name plus modification time, so a resumed scan's new packet is announced again.
cmd_watch() {
  local seen="$OUT_DIR/.notified" packet key name
  mkdir -p "$OUT_DIR"
  touch "$seen"
  info "Watching $OUT_DIR for review packets (Ctrl-C to stop)"
  while true; do
    for packet in "$OUT_DIR"/exploit-review-*.md; do
      [ -f "$packet" ] || continue
      key="$(basename "$packet"):$(stat -f %m "$packet")"
      grep -qxF "$key" "$seen" && continue
      echo "$key" >>"$seen"
      # Workspace names come from the scan; keep only safe characters before handing to AppleScript.
      name="$(basename "$packet" .md | sed 's/^exploit-review-//; s/[^A-Za-z0-9._-]//g')"
      info "Review packet ready: $packet"
      osascript -e "display notification \"Scan $name is waiting for exploitation approval\" with title \"Shannon\" sound name \"Glass\"" || true
      open "$packet" || true
    done
    sleep 5
  done
}

# Forward approve/reject to the CLI in the VM. Arguments go through as separate words.
cmd_decide() {
  local decision="$1"
  shift
  [ $# -ge 1 ] || die "usage: sandbox/setup.sh $decision <workspace> [options]"
  require_vm
  ensure_running
  limactl shell --workdir / "$VM" bash -c 'cd ~/shannon && exec ./shannon "$@"' _ "$decision" "$@"
}

cmd_destroy() {
  require_vm
  printf "Delete VM '%s' and all scan data inside it? Type the VM name to confirm: " "$VM"
  local answer
  read -r answer
  [ "$answer" = "$VM" ] || die "not confirmed"
  limactl delete --force "$VM"
}

main() {
  local cmd="${1:-}"
  [ $# -gt 0 ] && shift
  case "$cmd" in
    targets) parse_target_opts "$@" ;;
    up) require_host; cmd_up "$@" ;;
    retarget) require_host; cmd_retarget "$@" ;;
    sync) require_host; parse_code_opt "$@"; require_vm; ensure_running; sync_code "$CODE_DIR" ;;
    verify | lock | unlock) require_host; require_vm; ensure_running; guest "$cmd" ;;
    rebuild) require_host; require_vm; ensure_running; guest build ;;
    shell)
      require_host; require_vm; ensure_running
      limactl shell --workdir / "$VM" bash -lc 'cd ~/shannon 2>/dev/null; exec bash -l'
      ;;
    destroy) require_host; cmd_destroy ;;
    watch) cmd_watch ;;
    approve | reject) require_host; cmd_decide "$cmd" "$@" ;;
    -h | --help | help | "") usage ;;
    *) usage >&2; exit 2 ;;
  esac
}

main "$@"
