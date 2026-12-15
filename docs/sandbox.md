# Network-restricted sandbox (macOS)

`sandbox/setup.sh` runs Shannon inside a Lima virtual machine whose containers can reach only Amazon Bedrock and the target ports you allow. Use it when scan data must not leave through anything but the model provider.

## What the sandbox enforces

- **Default-deny egress for containers.** The Shannon worker and Temporal can reach:
  - `bedrock-runtime.<region>.amazonaws.com` on port 443.
  - This Mac's localhost on the allowed target ports, as `host.lima.internal` and any `--target-alias` names.
- **Allowlist DNS.** Containers can resolve only those names, which also blocks DNS tunneling.
- **Code stays unchanged on the Mac.** The fork is mounted read-only. The codebase under test is copied onto the VM's disk, so the VM cannot change it on the Mac. Only `sandbox/out` is writable from the VM, at `/mnt/out`.
- **Ignored files stay on the Mac.** The copy holds only the files git tracks or would track, plus `.git`. Dependencies, build output, logs, and local `.env` files never enter the VM.
- **Rules outside the worker.** The firewall runs in the VM, so the agent's shell inside the worker container cannot change it.

Blocked by design: `pi.dev` (model catalogue refresh; Shannon falls back to its bundled catalogue), `version-info.temporal.io`, npm, and every other host. The VM itself is not restricted; the boundary is the container.

## Set up

1. Install Lima:

   ```bash
   brew install lima
   ```

2. Start the app stack you want to scan in Docker Desktop.
3. Preview which ports will be reachable:

   ```bash
   sandbox/setup.sh targets --code /path/to/codebase
   ```

   Ports come from `docker ps`: every published TCP port of a running container whose compose project lives under `--code`, except datastores and metrics exporters.

4. Create, build, and lock the VM:

   ```bash
   sandbox/setup.sh up --code /path/to/codebase --region us-east-2 --target-alias <hostname>
   ```

   `up` ends by running `verify`, which fails if any blocked host is reachable or Bedrock is not.

5. Add credentials in the VM:

   ```bash
   sandbox/setup.sh shell
   ```

   Then set `AWS_BEARER_TOKEN_BEDROCK` and `SHANNON_AI_MODEL` in `~/shannon/.env`. `AWS_REGION` must match `--region`.

## Run a scan

1. On the Mac, copy the current code into the VM:

   ```bash
   sandbox/setup.sh sync --code /path/to/codebase
   ```

   `up` makes the first copy. Later edits on the Mac reach the VM only through `sync`, which refuses while a scan is running.

2. From `~/shannon` in the VM:

   ```bash
   ./shannon start -u http://<hostname>:<port> -r /mnt/code/<dirname> -o /mnt/out
   ```

Use `host.lima.internal` or a `--target-alias` name as the host; inside the sandbox, `localhost` is the container itself.

## Approve exploitation from the Mac

Exploit-mode scans pause for [pre-exploitation approval](exploit-approval.md). With `-o /mnt/out`, the review packet appears in `sandbox/out`.

- Notify and open each new packet:

  ```bash
  sandbox/setup.sh watch
  ```

- Decide without opening a VM shell:

  ```bash
  sandbox/setup.sh approve <workspace> --exclude ID,ID --reviewer "<name>"
  ```

  ```bash
  sandbox/setup.sh reject <workspace>
  ```

## Commands

| Command | Effect |
|---|---|
| `targets --code <path>` | Preview the target port allowlist. |
| `up --code <path> [--region <r>] [--target-alias <name>]` | Create or reuse the VM, build, lock, and verify. |
| `retarget --code <path> [--region <r>]` | Re-detect ports and re-lock an existing VM. |
| `sync --code <path>` | Replace the VM's copy of the codebase with the current files. |
| `verify` | Prove blocked and allowed egress from a container. |
| `unlock` / `lock` | Open or close container egress. |
| `rebuild` | Re-copy the fork into the VM and rebuild. Run `unlock` first and `lock` after. |
| `shell` | Open a shell in the VM at `~/shannon`. |
| `watch` | Notify and open new review packets. |
| `approve` / `reject` | Answer a scan's review gate. |
| `destroy` | Delete the VM and all scan data in it, after typed confirmation. |

Target options: `--target-port <n>`, `--exclude-port <n>`, `--no-detect`, and `--target-alias <hostname>`, each repeatable.

## Troubleshooting

- **Model validation fails with a Bedrock error:** `AWS_REGION` in `.env` differs from the sandbox region. Run `retarget --region <region>`; `lock` also warns about the mismatch.
- **Target unreachable:** confirm the app answers on the Mac (`curl http://localhost:<port>/`), then that the port is in `targets`.
- **Dropped connections:** in the VM, run `sudo journalctl -k | grep shannon-egress-drop`.
- **`sync` or `up` says the VM still mounts the codebase:** the VM was created when the codebase was mounted over virtiofs. Run the three `limactl` commands the error prints to remove the mount, then rerun. The mount let a scan exhaust the Mac's system-wide open-file limit, which can crash macOS apps and log you out.

## Limits

- An allowed target port exposes whatever listens on that port on the Mac.
- If the target itself has internet access, data can leave through it, for example through SSRF testing.
- The agent can read the worker's environment, including the Bedrock credential. Use a credential scoped to `bedrock:InvokeModel*`.
- Building the image needs open egress (Node.js, npm, Chainguard, Docker Hub). `up` and `rebuild` unlock for the build only.
