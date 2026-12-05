# ank-pwr-bt

See and monitor Anker SOLIX power stations straight from Chrome over Web
Bluetooth. No app or cloud account needed.

![Status page showing a SOLIX C2000 Gen 2 with main and expansion battery gauges and live power output](docs/status.png)

## Use it

Open **https://permutation-limited.github.io/ank-pwr-bt/** in Chrome or Edge
(desktop or Android; Safari, iOS and Firefox don't support Web Bluetooth) and
click **Connect**. Everything runs in your browser: there's no server, and
your device's data never leaves your machine.

The power station accepts one Bluetooth connection at a time, so close the
Anker app on your phone (or turn off its Bluetooth) first. If the station asks
you to approve the browser, short-press its power or IoT button.

- **Status** (`#/`): battery level and power in and out, live.
- **Debug** (`#/debug`): session details, raw telemetry tags, advertisements,
  the GATT tree and a protocol log, plus experimental settings controls
  (C2000 Gen 2) and a raw command sender.

## Develop

You only need Bazel (via bazelisk). Bazel fetches Node.js, TypeScript, esbuild
and the npm packages pinned in `pnpm-lock.yaml`.

```bash
bazel run //web:serve          # http://localhost:8080 (ibazel run //web:serve to rebuild on edit)
bazel test //...               # type-check, protocol, device model and layering tests
bazel build //web:dist         # deployable site in bazel-bin/web/dist
```

After editing `package.json`, refresh the lockfile with Bazel's pinned pnpm:

```bash
bazel run -- @pnpm --dir $PWD install --lockfile-only
```

Every push to `main` is tested, built and deployed to GitHub Pages by
`.github/workflows/pages.yml`.

## How it works

The SOLIX Bluetooth protocol (framing, P-256 ECDH, AES-CBC/GCM) is ported from
[SolixBLE](https://github.com/flip-dots/SolixBLE). The code is in three layers,
each depending only on the one below. `web/src/architecture.test.ts` enforces this:

| Layer | Path | Role |
| --- | --- | --- |
| Protocol | `web/src/protocol/` | Framing, crypto, handshake, device models, and `SessionDriver` (handshake choice, retries, start-up commands, decoding), shared with `bridge/`. No DOM or Web Bluetooth. |
| BLE client | `web/src/ble/` | `SolixClient`: connection, handshake retries, typed events. No DOM. |
| UI | `web/src/ui/` | React + MUI status and debug pages, rendered from client events. |

**Device models** (`web/src/protocol/models/`) hold everything model-specific:
how to recognize the device, its handshake, its start-up commands and its
telemetry decoder. Each decoded field has a role (battery, input, output and so
on), so the status page works for any model. Unrecognized SOLIX devices still
connect and show raw data on `/debug`.

| Model | Devices |
| --- | --- |
| `solix-c2000-gen2` | C2000 Gen 2 (tested): ~70 fields, table ported from anker-solix-api |
| `solix-gen2` | C1000 / C1000X Gen 2, C1000 Plus (SolixBLE's field map) |
| `solix-generic` | Any other SOLIX device (raw data only) |

To add a device, write a `DeviceModel` and register it in
`protocol/models/index.ts`. Field maps can be tables decoded by
`protocol/fieldmap.ts`, which uses anker-solix-api's offsets and data types, so
its `mqttmap.py` entries port over almost line for line.

## Home Assistant / Matter bridge (`bridge/`)

A headless Node.js service that keeps a station connected over Bluetooth on a
Linux host and presents it as a **Matter device**, so Home Assistant (or any
Matter controller) sees its power readings, without the station ever joining
Wi-Fi. It reuses `web/src/protocol/` unchanged; only the transport is new:
BlueZ over D-Bus (`bridge/src/bluez.ts`) instead of Web Bluetooth.

- One Matter node: an Electrical Sensor endpoint per port (AC in, solar in, AC
  out, car DC out, USB-C1–3, USB-A, total out), Power Source endpoints for the
  main battery and expansion pack, two Temperature Sensors, and a Contact
  Sensor for AC grid presence.
- Controls (C2000 Gen 2 settings commands): On/Off plugs for the car DC and AC
  outputs, and Mode Selects for the max charge and min discharge limits. Their
  state always follows the station's telemetry. The AC switch only shows its
  state unless `SOLIX_ALLOW_AC_SWITCH=1`, because switching it off can cut
  power to the network the bridge runs on.
- `bazel build //bridge:bundle` gives one self-contained `solix-bridge.mjs`.
  `bazel build //bridge:image_tarball` puts it in a linux/amd64 container image
  on `node:24-alpine` (rules_oci, base pinned by digest in `MODULE.bazel`), as
  a tarball for `docker load`; `bazel run //bridge:image_load` loads it into
  the local Docker. No Docker is needed to build it. The container needs the
  host's `/run/dbus` and host networking (mDNS), and an AppArmor profile that
  allows D-Bus (Docker's default one blocks it).
- Configuration is through environment variables, listed at the top of
  `bridge/src/main.ts`. The first connection asks you to press the station's
  IoT button; the log says when.
- The device uses a Matter test certificate (vendor 0xFFF1), so HA's Matter
  server accepts it only with its test-net DCL option enabled while adding it.

## License and disclaimer

Copyright © 2026 Permutation Limited. Released under the [MIT License](LICENSE).
The protocol implementation is ported from SolixBLE (MIT) and the C2000 Gen 2
field map from anker-solix-api (MIT); see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

This is an independent project. It is not affiliated with, endorsed by or
sponsored by Anker Innovations. Anker and SOLIX are trademarks of Anker
Innovations Limited, used here only to identify compatible devices. The
Bluetooth protocol was reverse-engineered by the community and may change
with firmware updates. Use at your own risk.
