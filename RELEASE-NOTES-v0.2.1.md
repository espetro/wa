wa 0.2.1

A patch release that makes every surface tell the truth about the device.

In 0.2.0 the doctor read the device state from `onboard.json`, the file that records that this install was linked once, and from a `logged_out` flag the sidecar only sets when it sees WhatsApp drop the link. A sidecar restarted after the logout never sees it, so on a machine where the device had been logged out the doctor printed "device linked and not logged out" in the same run where it also said that no device is linked, while `wa status` said `logged_out`. The doctor reads the live state now: whether a device is linked comes from the hub's status reply, which survives a restart, and the historical record stays in the onboard line, where it belongs.

Three more surfaces were stating things they did not know, so they share one decision about the link now instead of making their own. It lives in one place, which is what keeps them from drifting apart:

- `linked`: a device is linked right now.
- `was_linked`: a device was linked once and the link is gone.
- `never_linked`: no device was ever linked on this install.
- `unknown`: nothing could be reached, so nothing is known.

The command that repairs the link follows from the same decision: `wa pair --force` when a device was linked on this install before, plain `wa pair` when none ever was. The doctor, the hint `wa status` prints, the `action` field of the status reply and the refusal inside `wa pair` all name the same command now, and the refusal names the one that works.

The refusal is what fixes the first run of every new install. The sidecar creates the session store when it starts, so on a fresh machine the store file was there before any device was ever linked, and `wa pair` refused with "a wa session.db already exists". The store file says nothing about a device, so `wa pair` pairs over it now, backing the old file up and moving it aside the way `--force` does. A device that was linked is still never replaced without `--force`, so wa never re-pairs on its own.

The status hint follows the state too. On an install where no device was ever linked it used to say "WhatsApp logged this device out" and ask for a device to be unlinked on the phone, and there was no such device on the phone to unlink. It says now that no device was ever linked on this install, and names plain `wa pair`.

The warmup line follows the same rule: a read-only window counted from a link that no longer exists is not a window, so it is only reported when a device is linked, and otherwise it says the window starts with the next link.

Upgrading

Nothing moves and nothing has to be re-paired. The session database stays where it is, and the daemon is the only thing to restart:

```
wa daemon stop
wa daemon start
```

The release publishes the same seven assets as 0.2.0: `SHA256SUMS`, the five macOS and Linux tarballs and `wa-0.2.1-windows-x64.zip`. The installers live in the repository and are linked from the README, and they resolve `latest` into a version before they download anything. A release that is younger than a day can be refused by mise on purpose, so pin the version while that is the case:

```
mise use -g github:espetro/wa@0.2.1
```

The notes for 0.2.0, with the Windows build, the loopback TCP transport, the health model and the accounts, are in that release.
