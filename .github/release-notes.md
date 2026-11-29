## Nearby 0.1.0

Turn a phone browser into a low-latency keyboard, text input surface, touchpad,
and remote for a Mac or Windows PC on the same Wi-Fi.

### Downloads

| Platform | Standalone binary |
| --- | --- |
| macOS Apple Silicon | `webcontroller-macos-arm64` |
| macOS Intel | `webcontroller-macos-x64` |
| Windows x64 | `webcontroller-windows-x64.exe` |

Each download is a single executable with the complete web client embedded.
No Node.js, Rust installation, or additional web files are needed.
`SHA256SUMS` contains SHA-256 checksums for all three binaries.

### Run

macOS:

```sh
chmod +x webcontroller-macos-arm64
./webcontroller-macos-arm64
```

On Intel, substitute `webcontroller-macos-x64`. Grant Accessibility permission to
the executable or terminal in System Settings, then restart it yourself.
The macOS binaries are ad-hoc signed, not Developer ID signed or notarized;
Gatekeeper may require explicit approval in Privacy & Security after you verify
the download.

Windows / PowerShell:

```powershell
.\webcontroller-windows-x64.exe
```

Windows binaries are not Authenticode signed. SmartScreen may show a warning.
The Windows build statically links the MSVC runtime.

Scan the printed QR code on your phone. The default port is `8787`.
Use `--key 'a-long-random-key-at-least-16-bytes'` for reusable pairing,
or omit it for five-minute, single-use pairing. `--dry-run` previews the system
without injecting desktop input.

### Highlights

- Native macOS and Windows keyboard, Unicode text, pointer, scroll, and volume input.
- Switch a shared surface between native text editing and touchpad gestures.
- Compact top navigation, portrait/landscape layouts, and dedicated common actions.
- Phone-style and full ANSI keyboards, numeric/navigation controls, and TV-style remote.
- Binary WebSocket transport, immediate leading motion, bounded micro-batching.
- Exclusive control, held-input watchdog, and no input replay after reconnect.
- Optional relay and outbound daemon mode.

### Limitations

This is an experimental release. Native desktop behavior, permissions, and
audio-device volume support vary; CI does not qualify every physical device.
Default HTTP/WebSocket traffic is **unencrypted**: use a trusted LAN only,
do not expose the listener to the Internet, and keep pairing links/keys private.
