# Browser Play

Open **Play** from the desk strip or the narrow **Panels** menu. Play mounts an iframe inside the upper desk region. Old `#play` bookmarks open that panel. Closing it ends the game. Save in the game and use **Quick Save** before closing.

Play runs classic DOSBox in a js-dos worker. It needs neither cross-origin isolation nor SharedArrayBuffer. Workspace, preview, and direct T3 routes keep their own policies. Play is available to owner sessions in the provisioned T3 environment. The pinned frontend compiles WASM in the frame before transferring it to the classic worker. Playwright WebKit 26.6 rejected that compilation under `wasm-unsafe-eval` alone, so only the engine document permits `unsafe-eval`. The desk shell, Workspace and T3 responses receive no policy change.

## Desk origin and owner session

The Play shell and js-dos engine run in unsandboxed iframes on the Desk origin. The engine can access the embedding documents and make same-origin requests with the paired owner's T3 session. Play uses that session for its runtime, private game bundle, and quick-save reads and conditional writes. The Play CSP's `connect-src 'self' blob:` covers the Desk origin, including status and bootstrap, provider usage, decisions, approvals and activity, role management, configured Sheep Recall, and the T3 proxy. Each operation applies its own checks. Proxied HTTP and WebSocket requests are subject to native T3 authorization.

Desk requires `access:write` and checks the provisioned T3 environment for Play assets and saves. Provisioning verifies vendor hashes and the private bundle's ownership, permissions, and identity. The runtime serves enumerated assets via `GET` and `HEAD` with `no-store`, `nosniff`, and same-origin resource policy. Both Play documents limit framing to same-origin ancestors. Saves check the runtime and media identity. Writes require an allowed Origin, a bounded binary upload, a revision precondition, and a fresh owner and environment check after upload. [Quick-save protocol](play-quick-save.md)

A path-specific CSP could constrain selected requests within the shared Desk origin. Changing only the port separates origins and leaves cookie scope shared by hostname. A separate Play boundary would need a private HTTPS hostname with Play-only routing, its own write-Origin checks, and a dedicated host-only session scoped to the owner and provisioned T3 environment. Embedded Play would need its own session issuance, expiry and revocation, with cookie behavior checked in the embedding browsers.

Serving both Play frames, assets, and the save API together would preserve relative loading and the origin-checked restore channel. The save API would need to carry forward the current save checks, identity and environment binding, and backing store. Desk would need to allow the Play origin in `frame-src`. The shell would need to admit Desk in `frame-ancestors`, and the engine would need to admit both Desk and the Play shell. Desk's keyboard focus handoff would need a message that checks the sender and origin.

## Provisioning and rollback

1. Download the published npm archives for [js-dos 8.4.1](https://registry.npmjs.org/js-dos/-/js-dos-8.4.1.tgz) and [emulators 8.4.1](https://registry.npmjs.org/emulators/-/emulators-8.4.1.tgz). Verify their respective SHA-256 values:
   - `e8e45ce111c5c536105f067d983bc58a4e8f53a32db6ffadc7098ac07d936c1a`
   - `a9b6f7925164a5ad46439cb6cddaed5465bb3e5a0ec25d23f2ce8c11f93d209c`
2. Copy the pinned js-dos archive's `package/dist/js-dos.js` and `js-dos.css` and the emulators archive's `package/dist/{emulators.js,wdosbox.js,wdosbox.wasm,wlibzip.js,wlibzip.wasm}` into one runtime directory. Keep the release and license information. The server verifies each file against `lib/play-runtime.mjs`. It serves the stock WASM byte-for-byte and applies a read-only observation patch to the exact classic worker JS in memory.
3. Use the separately qualified private BAT-first DOS archive. Keep all original DOS members in order at the archive root and preserve their bytes, including the CRLF launch BAT and both root paths in `POOL.CFG`. Add the js-dos metadata files `.jsdos/dosbox.conf` and `.jsdos/jsdos.json`; the configuration mounts the current directory as C: and invokes `DOSBOX.BAT` in its autoexec section. Verify the private source and output hashes against the qualification receipt before staging. Keep the bundle and backups private.
4. Stage a new absolute runtime directory and media path. Keep the old runtime, media, environment file and `DESK_DATA/play/quick-save.db` together for rollback. The desk user must own the new media file and the Play save directory, with no group or other permissions.

| Setting | Input |
| --- | --- |
| `DESK_PLAY_RUNTIME_DIR` | Absolute directory containing the seven verified runtime files |
| `DESK_PLAY_MEDIA` | Absolute private js-dos bundle, at most 64 MiB |
| `DESK_PLAY_SAVE_ID` | SHA-256 of the format, release and media identity |
| `DESK_PLAY_ENVIRONMENT_ID` | Exact environment ID returned by the intended T3 descriptor |

Generate the identity from the accepted checkout:

```sh
node --input-type=module -e 'import {readFileSync} from "node:fs"; import {playRuntimeIdentity} from "./lib/play-runtime.mjs"; console.log(playRuntimeIdentity(readFileSync(process.argv[1])));' /absolute/private/poolrad.jsdos
```

The new private store is `DESK_DATA/play/jsdos-dos-files.db`. Its key binds the DOS-file format and media identity to the configured environment. Existing EmulatorJS saves remain in `quick-save.db`. There is no automatic import or rekey. To roll back, restore the supported prior desk revision and its original Play configuration together. Keep the new runtime, bundle and DOS files database for recovery. Deployment and service operations belong to the VP.

## Controls and save behavior

Opening Play from its button or checkbox gives the emulator keyboard focus after it loads, if you have kept focus on that control. You can also click the game itself to focus it before the prompt expires. With game focus, physical arrow keys act as DOS keypad 8, 2, 4 and 6. The native keypad continues to work, and changing focus releases a held direction.

With stock classic DOSBox, the codeword assist validates the live BIOS keyboard call and bounded caller chain, selected record and SHA-256 table digest, including on LAN HTTP where browser WebCrypto hashing is unavailable. It can recover from a brief worker delay before the first key by validating the prompt again. It types once while the game has focus. A lost sample after typing starts, manual keyboard input, Quick Load, focus loss or the 834 guest-tick boot limit ends the attempt. An unverified prompt leaves manual entry available.

Open **Game menu** for **Quick Save**, **Quick Load** and Play status. Click the game to close the menu and resume keyboard input. **Quick Save** archives the DOS files after you save inside the game. A successful server confirmation means the complete file archive was committed. **Quick Load** checks the selected archive before staging a new DOS session. The current session survives an unreadable archive, failed startup, or a revision change during staging. A successful handoff replaces the old session with the verified DOS files and pinned launch configuration. Open the save or character roster from the game. RAM, CPU state and screen position are outside this format. [Storage semantics](play-quick-save.md)

For owner acceptance on Orion, verify the panel boot and codeword or manual fallback, character creation and native roster reselection, all four movement directions, plus save and reload using a disposable in-game save. Confirm the same committed save from another signed-in owner browser and check that a lost upload cannot destroy it. Keep actual media, saves and screenshots out of shared artifacts.

## Side by side (optional)

Provision the matching private r14 `game.mjs` and `game.wasm` together, owned by the Desk account, mode 0600, in `DESK_PLAY_PAIR_DIR` (default: `../../side-by-side` relative to the pinned runtime directory). Only the sizes and SHA-256 values in `lib/play-runtime.mjs` are accepted. The ordinary Play installation works without them. The adapter worker has its own WebAssembly script policy. The classic worker exposes only named state to the comparison; it does not accept guest memory writes.

**Side by side** pauses solo Play. It boots a separate original DOS session from the provisioned bundle, not a Quick Save. Its root files initialize the port's temporary filesystem. Keep the game focused through startup. Title and credits are sampled during DOS playback; its existing prompt assist is DOS-only. These timed screens are not shared keyboard waits. At the main menu, **Go on** continues past a finding, **Load A** sends L then A, and **Resync** copies the current DOS seed and BIOS clock again, not party data. The red image counts raw RGB differences. Seed equality is measured before copying. Input waits use keyboard consumption plus a stable frame and seed, not a guarantee of CPU-instruction lockstep.

**Download log** saves key codes, states and finding images locally. Findings are also recorded in this browser's IndexedDB. Keep these files private. **Start at menu** restarts comparison; **Return to solo** restores the paused session. Neither action keeps comparison game saves. Solo Quick Save and Quick Load are unchanged.

## Disposable regression checks

With the verified public runtime staged and `TMPDIR` pointed outside the checkout, run `node scripts/verify-play-http.mjs /absolute/runtime`. It covers the Play routes and policy without actual DOS gameplay. The optional `scripts/verify-play-previews.mjs` exercises the relative script, CSS and image paths of a native-shaped preview in both Workspace and direct T3.

For a real prompt check, run `PLAYWRIGHT=/path/to/playwright/index.mjs node scripts/verify-play-codeword-browser.mjs /absolute/runtime /absolute/private-slot-a.jsdos chromium` (or `webkit`). Add `canvas` to test clicking the game from a bookmark, `lan` with Chromium to test plain HTTP without SubtleCrypto, or `worker-gap` to drop one sample during boot. Each mode uses a disposable paired desk and checks that DOS accepts the answer and reaches Slot A. Keep the bundle and browser scratch outside the checkout.

The browser result includes `sourceCommit`. A clean Git checkout reports its full HEAD. A source tar made with `git archive <commit>` carries Git's exported commit ID. Compare `git get-tar-commit-id < source.tar` with the expected SHA and use an unmodified extraction. Dirty checkouts and unpacked trees without a commit stamp report `null`. To print just the source receipt without launching the browser or Desk, run `node scripts/verify-play-codeword-browser.mjs --source-commit`.
