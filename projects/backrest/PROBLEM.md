# Backrest doesn't back up the ZFS datasets

Found 2026-12-23. **Status 2026-12-26: mounts fixed and tested, but no new off-site backup yet.** That needs
the off-site drive, see [Remaining steps](#remaining-steps).

## Summary

- The Backrest container saw `/rpool/bulk/docs` and `/rpool/bulk/photos` as **empty folders**, so its
  backups contain neither. Backrest reported success anyway. The container now sees both.
- The off-site drive had **I/O errors** on 2026-09-23. No repository check has succeeded since then.
- The last off-site backup is from 2026-09-16.

## Problem 1: the mount leaves out child datasets

`rpool/bulk`, `rpool/bulk/docs` and `rpool/bulk/photos` are three separate ZFS filesystems. On the host,
the last two are mounted over empty folders inside the first:

```text
rpool/bulk          → /rpool/bulk           contains the empty folders docs/ and photos/
rpool/bulk/docs     → /rpool/bulk/docs      mounted over the empty docs/
rpool/bulk/photos   → /rpool/bulk/photos    mounted over the empty photos/
```

The container had only this mount point for them:

```text
mp0: /rpool/bulk,mp=/rpool/bulk,ro=1
```

Proxmox bind mounts are not recursive. The container gets the `rpool/bulk` filesystem without the ones
mounted inside it, and sees the empty folders underneath. An empty folder is valid to back up, so
nothing fails.

Immich is not affected: its mount point names the `rpool/bulk/photos` dataset directly.

### Evidence

In the container, `/proc/mounts` listed `rpool/bulk`, but neither `docs` nor `photos`. The backup history
matches:

| Backup       | Run from  | Files   | Total size | Contents, judging by size                                     |
| ------------ | --------- | ------- | ---------- | ------------------------------------------------------------- |
| 21 Aug       | host      | 707,206 | 901 GB     | on-site SSD only (`rpool/bulk` didn't exist yet)              |
| 22 Aug       | host      | 151,431 | 42 GB      | pool, probably just `docs`; the SSD apparently wasn't mounted |
| 24 Aug 11:49 | container | 706,885 | 901 GB     | on-site SSD only                                              |
| 24 Aug 22:01 | container | 378,976 | 899 GB     | on-site SSD only, after removing `._*` files                  |
| 24 Aug 22:46 | container | 378,976 | 899 GB     | same                                                          |
| 16 Sep       | container | 378,976 | 899 GB     | same, although `photos` had grown to about 244 GB by then     |

The contents are inferred from the sizes. The snapshots themselves haven't been opened, because that
needs the off-site drive and the repository password.

The test restore on 24 August passed because it used a folder from the on-site SSD.

### What is at risk

| Data              | Other copies                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| `docs`            | Also on the on-site SSD, and through it in the off-site backup, **until `docs` is changed**           |
| `photos`          | Not backed up from the pool. Some photos also exist on the on-site SSD or in iCloud; how many is open |
| Immich's database | None. Its nightly dumps are in `photos/backups`                                                       |

ZFS mirroring and snapshots don't replace a backup: they are part of the same pool and are lost with it.

## Problem 2: the off-site drive is unverified

| Date           | Scheduled prune and check                                                        |
| -------------- | -------------------------------------------------------------------------------- |
| 23 Sep         | Failed with `input/output error` while reading the repository's `config` file    |
| 29 Oct, 28 Nov | Failed with `permission denied`: the drive wasn't mounted, only its empty folder |

The I/O errors may mean the drive was unplugged while mounted, or that it is failing. This is unknown.

The container also only sees the drive if it is **mounted on the host before the container starts**.
Otherwise `/mnt/ssd-offsite` in the container is a plain folder on the internal pool.

## Done on 2026-12-26

Each dataset got its own read-only mount point. This works while the container is running, without a restart:

```bash
pct set 100 --mp3 /rpool/bulk/docs,mp=/rpool/bulk/docs,ro=1
pct set 100 --mp4 /rpool/bulk/photos,mp=/rpool/bulk/photos,ro=1
```

The paths in the container are unchanged, so the Backrest plan stays as it is.

| Check                                                                     | Result                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------ |
| Files visible on the host and in the container                            | identical: 80,120 in `docs`, 105,927 in `photos` |
| Readable by the container's root                                          | all of them                                      |
| Mounted read-only, ownership on the host unchanged                        | yes                                              |
| Checksums of 60 random files, host and container                          | identical                                        |
| Backup through `/rpool/bulk`, check and restore in a throwaway repository | 56 of 56 files identical, from both datasets     |

To undo: `pct set 100 --delete mp3,mp4`. The previous configuration is saved on the host as
`/root/ct100-before-mount-fix-2026-12-26-0117.conf`.

## Remaining steps

They need the off-site drive. Don't skip any, because the drive had I/O errors.

**1. Before connecting the drive, pause the automatic jobs.** In Backrest, disable the repository's prune
and check schedules (next run: 28 December, 22:40). A prune rewrites data and must not start on its own
on a drive that may be failing.

**2. Connect it and mount it read-only,** then look for errors:

```bash
mount -o ro /mnt/ssd-offsite
smartctl -a /dev/disk/by-label/ssd-offsite
journalctl -k --since "10 min ago" | grep -iE "error|usb|ext4"
```

If the read-only mount is refused because the file system wasn't unmounted cleanly, stop and look into it
instead of forcing it.

**3. Check the repository while it is still read-only.** It asks for the repository password:

```bash
restic -r /mnt/ssd-offsite/restic --no-lock check --read-data-subset=10%
```

If it reports errors, stop: don't back up, prune or repair. Copy what is readable first.

**4. Make it writable and restart the container,** so that it sees the drive instead of the empty folder:

```bash
mount -o remount,rw /mnt/ssd-offsite && pct reboot 100
```

```bash
pct exec 100 -- grep -E ' /(rpool|mnt)/' /proc/mounts
```

This must list five mounts, with `/mnt/ssd-offsite` as `ext4`. If it says `zfs`, the container doesn't see
the drive.

**5. Back up in Backrest.** The total should be about 1,200 GB (899 GB before, plus 302 GB from the pool).
If it stays at about 899 GB, the datasets are missing. Check the free space on the drive first.

**6. Restore one file from `docs` and one from `photos`,** and open both. Then enable the schedules again.

### Until step 6 has passed

- Keep iCloud, and don't delete photos from it.
- Don't delete the photo and document originals on the on-site SSD.
- Don't reorganize `docs`: the changes would exist only on the pool.

## Preventing a repeat

- **The guide is corrected:** `src/content/docs/en/05-backup-automation-backrest.mdx` now mounts every
  dataset, compares the file counts, and asks for a test restore from each dataset.
- **Every new dataset under `rpool/bulk` needs its own mount point,** including a future
  `guest-exports` if it becomes a dataset.
- **Test-restore from every source,** not just one.
- **Correct the plan's excludes:** all four patterns are stored as one comma-separated entry, so restic
  treats them as a single pattern that matches nothing. Harmless (some macOS junk is backed up), but each
  pattern needs its own entry.
- **Compare what is in the backup with the source.** "Backup succeeded" only means that restic saved
  what it could see.
