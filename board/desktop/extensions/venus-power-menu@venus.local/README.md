# venus-power-menu@venus.local

GNOME Shell 50 extension for the Xiaomi 11 (venus) persistent Ubuntu system.

Ubuntu/Yaru-style full-screen power overlay, confirmed by swiping **right** on one of three rows:

1. 关机 — orange danger styling, `sudo -n /usr/bin/systemctl poweroff`
2. 重启 — `sudo -n /usr/bin/systemctl reboot`
3. Fastboot — `sudo -n /usr/bin/systemctl reboot --reboot-argument=bootloader`

Tapping outside the rows or pressing Esc cancels. Rows do not act on plain clicks.

## D-Bus API (used by `venus-powerkey`)

- Bus name: `org.venus.PowerMenu`
- Object path: `/org/venus/PowerMenu`
- Methods: `Open()`, `Close()`

`venus-powerkey` (in `../../../powerkey/`) calls `Open()` when the power key is held ≥1.5 s and falls back to `/usr/local/bin/venus-power-menu` (GTK) on failure.

## Deploy

Copy this directory (excluding `preview/`) to:

```
/home/venus/.local/share/gnome-shell/extensions/venus-power-menu@venus.local/
```

and ensure the UUID is in `org.gnome.shell enabled-extensions`. GNOME Shell only scans extension code at startup/login, so a reboot or Shell restart is required after updates. While the screen is locked all user extensions report State=INACTIVE, which is normal.

## Headless verification

Verified in an isolated headless GNOME Shell (Wayland, 720x1600 virtual monitor) with a test copy that adds `Capture` / `DebugSwipe` helpers and replaces `_trigger` with a log-only no-op:

- `Open` / `Close` succeed, no JS errors
- screenshots show three rows, orange shutdown row, footer at bottom
- dragging row 2 right by 70 px (below threshold) → slight shift, 140 px (above threshold) → `.venus-power-row-ready` orange highlight, release → `TEST_TRIGGER restart`

The test script lives at `%TEMP%\venus-power-headless-test.sh` on the Windows host. Never let a test instance execute the real `_trigger` paths.

Screenshots from the headless run are in `preview/`:

- `01-open.png` — menu open
- `02-drag.png` — partial drag on 重启
- `03-ready.png` — past threshold, ready highlight