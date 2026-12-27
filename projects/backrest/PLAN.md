# Plan: backup overview

One page that answers: **where does my data live, what is safe, and what is missing where?** It
complements Backrest (runs the backups), ZFS (mirror and snapshots) and Uptime Kuma (is it running?), and
replaces none of them.

Status 2026-12-27:

- **Phase 0:** mounts fixed and tested, the rest waits for the off-site drive ([PROBLEM.md](PROBLEM.md)).
- **Phase 1:** done. See [Terminal report](#terminal-report).
- **Phase 2:** done, running in container `status`. The page shows the same states as the report, and
  Uptime Kuma sent an email a minute after the reports stopped (tested with a 60-second interval).
  Optional and still open: service checks and the status page. See [Web page](#web-page).
- **Phases 3 and 4:** not started.

## Why build something

Existing dashboards show whether a backup _job_ succeeded. Ours succeeded while leaving out two datasets.
What is missing is a comparison of the **source** with **what is really in each backup**.

The idea is borrowed from version control: a backup is a commit, and each destination is some number of
files "behind". Git or git-annex themselves don't fit: Git isn't made for hundreds of GB of photos, and
git-annex replaces files with symlinks, which is risky in folders that apps like Immich manage.

## Terms

| Term            | Meaning                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------- |
| **Device**      | Something that stores data and can fail as a whole: the host's pool, the on-site SSD, a Mac |
| **SOURCE**      | A folder whose files originate on that device. Changes happen only here                     |
| **DESTINATION** | Where copies go, e.g. a restic repository on a drive. Never edited by hand                  |
| **STRATEGY**    | Which destinations a source is copied to, and how often                                     |
| **Copy**        | One complete, readable version of a file on one device                                      |
| **File list**   | Path, size and modification time of every file in a source, or in one backup of it          |

A ZFS mirror is **one** copy on one device: both disks receive every change and deletion at once.
Snapshots are in the same pool, so they don't count as copies either.

## Decisions this builds on

The existing data organization note already settles the principles. The plan follows them:

| Decided                                                                               | In this plan                                                        |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Data flows outward only: host → on-site SSD → off-site SSD                            | Sources and destinations never swap roles                           |
| The on-site SSD gets a restic repository as copy 2, the off-site SSD is copy 3        | `onsite-repo` and `offsite-repo`. The first doesn't exist yet       |
| Docs and photos live on the host. Films, music and games stay on the on-site SSD      | One source each, on different devices                               |
| Two copies are enough for media that can be replaced, but not for personal recordings | `accept` per source; irreplaceable music has to move to the host    |
| Old originals on the on-site SSD are being migrated to the host                       | `migrating_to`, see below                                           |
| The pool should stay below 80 % (about 740 GB)                                        | Part of the size warnings                                           |
| A leading `_` marks folders that aren't organized yet                                 | Shown as a "to sort" label; they are backed up like everything else |
| `$RECYCLE.BIN`, `.Trashes`, `.Spotlight-V100` and similar are never copied            | Default `ignore` list                                               |

**Who is right if they differ?** The config file says what _should_ be, the overview shows what _is_, and
the note explains _why_. Sizes and progress don't belong in the note, because they go out of date there.

## Model

### 1. Devices declare their sources

One config file lists devices, sources, strategies and destinations. The repo holds a sanitized example;
the real file stays on the host.

```toml
[device.pool]
[device.ssd-onsite]
[device.ssd-offsite]
offsite = true                # counts as off-site only while it is away

[source.docs]
device = "pool"
path = "/rpool/bulk/docs"
strategy = "important"

[source.films]
device = "ssd-onsite"
path = "/mnt/ssd-onsite/Film"
strategy = "replaceable"

[source.old-photos]
device = "ssd-onsite"
path = "/mnt/ssd-onsite/Bilder"
strategy = "offsite-only"
migrating_to = "photos"

[destination.onsite-repo]     # planned, doesn't exist yet
device = "ssd-onsite"
backrest_repo = "ssd-onsite"

[destination.offsite-repo]
device = "ssd-offsite"
backrest_repo = "ssd-offsite"

[strategy.important]
to = [
  { destination = "onsite-repo", every = "1d" },
  { destination = "offsite-repo", every = "30d" },
]

[strategy.offsite-only]       # no `accept`: stays "at risk" until the migration is done
to = [{ destination = "offsite-repo", every = "30d" }]

[strategy.replaceable]
to = [{ destination = "offsite-repo", every = "90d" }]
accept = "2 copies are enough, can be downloaded again"
```

Rules:

- **Data has exactly one source.** During a migration, the old folder is marked `migrating_to` and stays
  a source of its own. The overview shows how many of its files don't exist at the new place yet, and
  says when nothing is missing and it can be retired. Deleting it stays manual.
- **Undeclared data is reported.** Any dataset or top-level folder without a source, or an explicit
  `ignore`, shows up as "unassigned". New datasets can't be forgotten silently.
- **An empty source, or one that suddenly loses many files, is an error,** never "nothing to back up".

### 2. A strategy sends one source to N destinations

Each source has one strategy; several sources may use the same one. A Backrest plan can hold many
paths but only one repository, so a strategy with N destinations corresponds to **N Backrest plans**.

Backrest keeps doing the scheduling, copying, retention and checks. The overview reads its settings and
warns if they differ from the strategy, e.g. a source missing from a plan. It doesn't change them.

### 3. The main view shows that 1:N relation

One row per source, fanning out to its destinations. This is roughly today's state, assuming the
strategies above:

```text
SOURCE                         DESTINATIONS                                    3-2-1
docs     pool   ● 38 GB   ─┬─▶ on-site repo    ✗ doesn't exist                 ✗ at risk
                           └─▶ off-site drive  ✗ not in the backup
photos   pool   ● 244 GB  ─┬─▶ on-site repo    ✗ doesn't exist                 ✗ at risk
                           └─▶ off-site drive  ✗ not in the backup
films    SSD    ● 324 GB  ───▶ off-site drive  ? 16 Sep, drive unverified      ? unknown

off-site drive: not connected · last successful check: none recorded since the I/O errors
```

Clicking an arrow shows what that destination lacks, grouped by folder, and separately what it still
keeps although it was deleted at the source.

### 4. "Safe" means 3-2-1

A file version counts as safe with:

- **3** copies, including the source itself,
- on **2** or more different devices, so two folders on one drive never count twice,
- **1** of them off-site.

A copy counts only if the file is in the **backup's own file list** and the repository's last check
succeeded and isn't too old. An off-site drive that is plugged in at home is not off-site.

| State        | Meaning                                                                          |
| ------------ | -------------------------------------------------------------------------------- |
| **Safe**     | Every current file meets 3-2-1                                                   |
| **Behind**   | Was safe, but files were added or changed since                                  |
| **At risk**  | Even the last backup didn't meet 3-2-1, or a backup is overdue                   |
| **Accepted** | Deliberately below 3-2-1, with the reason given in `accept`. Never shown as safe |
| **Unknown**  | The check failed, is too old, or a list is missing                               |

**With today's hardware, 3-2-1 needs the planned repository** on the on-site SSD. Until then `docs` and
`photos` can reach two copies at most. Data whose _source_ is that SSD can't get a third copy at all
without another drive or cloud storage.

### 5. A folder is as safe as its least safe file

The overview compares the source's current file list with the list from each backup:

| Difference                          | Shown as                                 |
| ----------------------------------- | ---------------------------------------- |
| Only in the source                  | missing from the backup                  |
| Different size or modification time | changed since the backup                 |
| Only in the backup                  | deleted at the source, **not** a problem |

Any missing or changed file immediately turns a safe source into "behind", with an amount: "12 of 4,668
files, 80 MB". It becomes "at risk" once the strategy's interval has passed.

Ownership and permission changes are ignored; otherwise one `chown` would mark thousands of files as
changed. Silent corruption doesn't change size or time, so it stays the job of ZFS scrubs and
repository checks.

**The backup's list is read from the snapshot** (`restic ls --json`) right after each backup, while the
drive is connected, and kept on the host. The comparison therefore also works while the drive is away.

### 6. Sizes give an early warning

The pool itself warns from 80 % on, because ZFS needs free space to stay fast. Per destination, across
**all** sources that go there:

```text
needed    = size of all files that are missing or changed there
available = free space − 5 % reserve
```

- **Fits / tight / may not fit** is shown before the backup starts. For an absent drive, the free
  space from its last connection is used, along with its date.
- For restic, `needed` is a worst case: it stores identical content once and compresses. Moved files
  look new but take up almost no space. The warning therefore says "may not fit".
- Plain copies to exFAT need each file rounded up to the cluster size. On the on-site SSD (1 MiB
  clusters), 27 GB of small files occupied 102 GB.

First estimate: the pool's 302 GB would fit on the on-site SSD (653 GB free). The off-site drive has 2 TB
in total; its free space must be read at the next connection.

### 7. Containers are sources too

A container can be rebuilt from three parts, and all three must be safe:

| Part       | What                                                    | Where it lives                        |
| ---------- | ------------------------------------------------------- | ------------------------------------- |
| **Recipe** | Its install script                                      | this repo                             |
| **State**  | Databases, settings, secrets: what `guest-export` dumps | `/rpool/bulk/guest-exports`, a source |
| **Data**   | Host folders mounted into it, e.g. the photo library    | already sources of their own          |

[`guest-export-sweep.sh`](../../scripts/phase3-services/guest-export-sweep.sh) already collects exports
from all containers, but it **isn't deployed, and no container has a `guest-export` yet**. Needed:

- **Import:** add `/usr/local/sbin/guest-import`, which reads the same tar stream from stdin. It refuses
  to overwrite existing state unless forced.
- **Detect real changes:** the sweep writes a new dated file every day, so the source would always look
  "behind". Compare the exported contents and keep the old file if nothing changed. Exports must be
  repeatable for this; recent `pg_dump` versions, for example, write a random key into each dump unless
  one is set with `--restrict-key`.
- **Protect secrets:** exports contain passwords and tokens, but the sweep creates them with default
  permissions. Make the folder readable only by the backup container's root (host UID 100000).
- **Show errors:** the sweep currently discards the exporters' error output.
- **Report every container:** those from `pct list` with neither an export nor a declared
  `stateless = "reason"` are "at risk".

| Container      | State to export (to be confirmed for each)                                      |
| -------------- | ------------------------------------------------------------------------------- |
| immich         | Database dump and `.env`. The photos are their own source                       |
| wall-dashboard | SQLite database, `.env`, `dashboard.local.ts`, uploaded photos                  |
| pihole         | Its built-in Teleporter export                                                  |
| jellyfin       | `/etc/jellyfin` and `/var/lib/jellyfin` (users, watch progress), without caches |
| samba          | Configuration and user database                                                 |
| spotify        | `/etc/spotify-bridge.env`; the login can be exported or repeated                |
| backrest       | Configuration and history                                                       |
| _host itself_  | `/etc/pve`, `/etc/fstab`, `sanoid.conf`: not a container, but just as necessary |

**The restic password must also be kept outside this system.** Backrest's export contains it, but that
export is inside the repository the password unlocks.

A container is "reconstructable" only after its import has been **tested**: create a temporary container
from the recipe, import, check that the app works, delete it. The overview shows the date of the last test.

### 8. A storage map shows what lives where

A second view lists every pool, dataset and drive, so that nobody has to remember them. This is today's
layout:

```text
rpool · mirror of 2 NVMe disks · healthy · 33 % full · last scrub 21 Dec, no errors
├─ ROOT/pve-1      3 GB   Proxmox itself                  snapshots: no
├─ var-lib-vz    0.1 GB   container templates             snapshots: no
├─ data           13 GB   container system disks          snapshots: no
│  └─ subvol-103-disk-0   → immich        (one per container, 7 in total)
└─ bulk           empty   parent folder, no own files     snapshots: yes
   ├─ docs        38 GB   SOURCE docs     snapshots: yes  used by: samba (one subfolder)
   └─ photos     254 GB   SOURCE photos   snapshots: yes  used by: immich

ssd-onsite · one exFAT disk, no redundancy · 653 GB free
├─ Film          324 GB   SOURCE films                    used by: jellyfin (read-only)
└─ …
ssd-offsite · not connected
```

- **Detected automatically:** disks, health, sizes, snapshots, mount points and the containers using
  each folder (`zpool`, `zfs list`, `pct config`). Nothing has to be maintained by hand.
- **How it belongs together:** the disks of each pool, the nesting of its datasets as a tree, and which
  container gets which dataset or folder under which path.
- **Check it by hand:** the map ends with the read-only commands that show the same on the host, filled in
  with real names, for example `findmnt -T <folder>` for the dataset a folder is stored on.
- **Purpose:** the one thing that can't be detected. It is stored on the dataset itself as a ZFS
  property, so it is also readable without the overview:
  `zfs set homelab:purpose="Photo library, managed by Immich" rpool/bulk/photos`. A dataset without a
  purpose is reported.
- **Mount check:** for every container, the map compares what it _should_ see with what it _does_ see.
  A dataset nested inside a mounted folder is flagged. That is exactly the bug in
  [PROBLEM.md](PROBLEM.md).
- **Search:** "where are my films?" leads to device, dataset, folder, strategy and backups.

The map already shows one gap: container system disks and Proxmox itself have no snapshots, so the
exports from section 7 are their only protection.

## How it is built

```text
Proxmox host                                       container "status"
┌───────────────────────────────────────┐          ┌───────────────────────────┐
│ collector (systemd timer, read-only)  │  JSON    │ overview page             │
│  lists sources, reads ZFS + Backrest, │ ───────▶ │  storage map, 1:N view    │
│  compares, evaluates 3-2-1            │          │      ▲ service status     │
│                                       │  push    │      │                    │
│ action runner (phase 4)               │ ───────▶ │ Uptime Kuma               │
└───────────────────▲───────────────────┘          └───────────┬───────────────┘
                    └──────────── action name ─────────────────┘
```

- **The collector is the basis, the web page the main view.** The terminal report prints the same JSON,
  so both always agree, and it still works when the page doesn't.
- **Python standard library only** (`tomllib`, `os.scandir`, `http.server`), like the Spotify bridge.
- **Fast enough:** listing all 186,000 pool files took 3 seconds. The old photo libraries on the exFAT
  SSD take many minutes, so slow sources are listed at night.
- **Backrest's API:** `Backup` and `GetOperations` are documented, but the history format may change.
  If it can't be read, the state becomes "unknown", never "safe".
- **File lists from backups** are created inside the Backrest container, so the repository password
  never leaves it.
- **The wall dashboard** may show a status light, but no file names or actions: its PIN is meant as
  kid-proofing, not security.

### Uptime Kuma: is it running?

Uptime Kuma is already the planned target for backup alerts. It can't draw the 1:N view or the storage
map itself, but it does what we would otherwise have to build: checks, history and notifications.

| Uptime Kuma                                          | Overview page                                      |
| ---------------------------------------------------- | -------------------------------------------------- |
| Does Immich, Pi-hole, Jellyfin, … answer?            | Where is the data, and is it safe?                 |
| Sends the notifications                              | Decides whether a source is safe                   |
| Gets one push monitor per source, plus the collector | Shows Kuma's service status next to each container |

- **Data status → Kuma:** the collector calls `/api/push/<token>?status=up|down&msg=…` after each run.
  "At risk" and "unknown" are `down`. "Behind" stays `up` with a message, otherwise every new photo
  would cause an alarm. "Accepted" is `up` too.
- **Silence is an alarm:** if the collector stops running, its pushes stop and Kuma reports it.
- **Service status → overview:** Kuma publishes it as JSON for a status page
  (`/api/status-page/heartbeat/<slug>`), so one page shows both service and data.
- **Limit:** Kuma runs on the same machine and can't report that machine being down. That needs a check
  from outside, which is a separate topic.
- Graphs over time (power, temperature, disk wear) stay with the planned Prometheus and Grafana.

### Login: with the existing SSH keys, no new account

Browsers can't use SSH keys directly, but SSH can hand out the login:

```bash
open "$(ssh pve backup-overview login)"
```

1. SSH checks the key as usual. Whoever gets in is already allowed to manage the host.
2. The host creates a random link that works **once** and only for **60 seconds**.
3. The browser opens it and gets a session cookie for 30 days.

There is no user name, no password and no user database. `login --qr` prints a QR code to sign in a phone.
`logout --all` ends every session. The secret is in the part of the link after `#`, which browsers
don't send in requests, so it doesn't end up in logs.

| Alternative                          | Why not                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| Proxmox login                        | No new account either, but means typing the host's root password into our page |
| Only through an SSH tunnel           | Safest and simplest, but impractical on a phone                                |
| Single sign-on (Authelia or similar) | Another service with its own accounts, too much for one user                   |
| Tailscale identity                   | Good option once Tailscale is set up; could replace the link                   |

- **HTTPS is required before actions exist.** Over plain HTTP, others in the network could read the
  cookie. Until the reverse proxy is there, the page is read-only.
- **Uptime Kuma keeps its own admin account.** It is only needed for setup, since the status page works
  without a login. That page is visible in the whole home network, so it shows service and source
  names only, never file names.

## Terminal report

[`overview.py`](overview.py) is the collector, [`overview.example.toml`](overview.example.toml) the example
config, and `python3 test_overview.py` runs the self-tests. It only writes to its own state folder.

| Command                                                       | Purpose                                                |
| ------------------------------------------------------------- | ------------------------------------------------------ |
| `overview.py report`                                          | The report, with `--json` for the web page             |
| `overview.py scan [<source>]`                                 | Lists sources marked `slow`; the report uses that list |
| `restic ls --json latest \| overview.py import <destination>` | Saves what a backup really contains                    |
| `overview.py mark <destination> checked`                      | The repository check has passed                        |
| `overview.py mark <destination> away` (or `home`)             | The drive has left the house, or is back               |

- It doesn't need Backrest's API or password, because restic's own list also contains the backup's date.
  Only the plans are read, to find sources that no plan covers.
- Until the first list is imported, every backup is "unknown". The old backups can be imported the next
  time the off-site drive is connected.
- "Can be retired" appears for a migrated folder only when everything has arrived **and** the new place is
  safe. Until then the old folder may be the only one that is backed up.

## Web page

[`install.sh`](install.sh) sets everything up and is safe to run again:

- **On the host:** the collector, the command `backup-overview`, an hourly report and a nightly scan of the
  slow sources. The host opens no port.
- **In the container `status`:** the page ([`web.py`](web.py), [`page.html`](page.html)) on port 8080 and
  Uptime Kuma on port 3001. The container gets no mounts, so the page can't read or change any data.

The host pipes each report into the container with `pct exec`. The container then tells Kuma, so the push
tokens never cross the network. `python3 test_web.py` runs the self-tests.

| Command on the host              | Purpose                                                 |
| -------------------------------- | ------------------------------------------------------- |
| `backup-overview`                | The terminal report; all commands of `overview.py` work |
| `backup-overview login` (`--qr`) | Prints the sign-in link, or a QR code for a phone       |
| `backup-overview logout --all`   | Ends every session                                      |
| `backup-overview publish`        | Updates the page now                                    |

**Steps in Uptime Kuma**, once, by hand:

1. Create the admin account right after installing. Until then, anyone in the network could.
2. Add a notification and send a test. Email is the least effort, because nothing else has to run for it.
   It can't report an outage of the internet connection or of the host.
3. Add a push monitor `collector` with an interval of 7200 seconds, and **turn the notification on in the
   monitor itself**: existing monitors don't get new notifications.
4. Enter the token from its push URL as `KUMA_PUSH="collector=<token>"` in `/etc/backup-overview-web.env`
   in the container. `backup-overview publish` must turn the monitor green.
5. Optional: add a check per service, **named like its container**, and a public status page with them.
   Enter the page's slug as `KUMA_PAGE` and restart `backup-overview-web`.

Push monitors for single sources can wait until the backup hardware is settled. Until then most of them
would be "down" all the time, and permanent alarms get ignored.

## Phases

Each phase is useful on its own.

| #     | Result                                                                                               | Done when                                                                                                |
| ----- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **0** | Backups work: [PROBLEM.md](PROBLEM.md)                                                               | One file each from `docs` and `photos` was restored                                                      |
| **1** | Collector with terminal report: storage map, sources, difference, 3-2-1, space, unassigned data      | It would have caught the missing datasets (test with a nested dataset), and self-tests cover every state |
| **2** | Web page with storage map and 1:N view, SSH login, Uptime Kuma with service checks and push monitors | The page shows the same states as the report, and stopping the collector triggers a notification         |
| **3** | Container exports and imports, starting with Immich                                                  | Every container has an export or a reason, and Immich was rebuilt from its export once                   |
| **4** | HTTPS, then actions                                                                                  | A full off-site round works from the page                                                                |

No phase depends on the on-site repository, but without it nothing can become "safe".
Phase 3 doesn't depend on phase 2: Immich's export is worth doing early, because its albums and faces exist
only on the pool.

### Actions (phase 4)

| Action                | Steps                                                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Off-site round**    | mount drive → restart Backrest container → check repository → check space → back up → save file list → unmount → "safe to unplug" |
| **Back up now**       | start one Backrest plan                                                                                                           |
| **Snapshot now**      | take a ZFS snapshot                                                                                                               |
| **Export containers** | run the sweep                                                                                                                     |
| **Drive is away**     | you confirm that it left the house, since software can't tell                                                                     |

The page can only send one of these fixed names, never a command or path. A failed step stops the chain.
**No deleting, pruning or restoring from the page;** that stays in Backrest.

## Decisions

1. **Which hardware should hold the backups?** This comes first. The off-site drive had I/O errors, and the
   on-site SSD is a single exFAT disk that also holds originals. The on-site repository stays planned, but
   isn't created before this is decided. Until then `docs` and `photos` are shown as "at risk", which is
   correct.
2. **Music:** does it contain anything irreplaceable? That part should move to the host.
3. **How often?** Suggested: daily on-site, monthly off-site.
4. **Macs and phones:** include them later? Suggested: start with the host and its drives. iCloud can be
   listed as a destination, but always as "unknown", because it can't be checked from here.

## Not planned

- Copying, deduplicating or encrypting data ourselves: restic does that.
- Editing Backrest's configuration from the overview.
- Service checks and notifications of our own: Uptime Kuma does that.
- Hashing every file: too slow for its benefit here, and covered by scrubs and repository checks.
