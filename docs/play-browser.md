# Browser Play candidate

Open **Play** from the desk strip, or select it in the narrow **Panels** menu. Play mounts the private `/desk/play/` document in the panel. Old `#play` bookmarks open that panel and settle on the Workspace route. The panel never links to the old DS address. Closing the panel stops the game by destroying its iframe. Save explicitly before closing to keep progress. An upload interrupted before commit preserves the previous save. If confirmation was interrupted, check the server copy before saving again.

When the runtime is provisioned, the desk document uses COOP/COEP for the threaded DOSBox core. Its already frame-eligible, environment-verified Workspace iframe documents get the compatible embedder policy if upstream has none. T3’s signed inline HTML assets also opt in when loaded in iframes, so native sandboxed previews can render inside Workspace. T3 still authorizes and serves the asset, and the desk leaves its framing and sandbox rules intact. Already-set T3 embedder policy, downloads, unrelated documents and direct T3 navigation keep their upstream policy. Play stays on the existing owner origin and retains its own restricted CSP. Cross-origin Workspace previews and resources must satisfy the browser's embedding policy when Play is provisioned. Production pairing and preview compatibility need verification on the actual operator setup. With Play disabled, desk and Workspace embedding policy stay unchanged.

## Pin and provision

The runtime is [EmulatorJS v4.2.3](https://github.com/EmulatorJS/EmulatorJS/releases/tag/v4.2.3), source commit `e150dc0491ae747028919fb82d6598954976ede6`. Verify `4.2.3.7z` has SHA-256 `07d451bc06fa3ad04ab30d9b94eb63ac34ad0babee52d60357b002bde8f3850b` before extracting the narrow asset set listed in `lib/play-runtime.mjs`. The package contains threaded DOSBox Pure libretro WASM and its license. Its report gives 2025-06-14T19:59:34+00:00 as build start, 2025-06-14T20:00:32+00:00 as build end, and requires threads. The core build metadata gives minimum frontend 4.2.2 and core format version 2.0.2. This pins the exact release and selected blobs. It does not attest to a source rebuild. Keep the upstream source/license information with the provisioned runtime.

Use absolute operator-provisioned paths. The media and codewheel files must belong to the desk user with no group or other permissions. Prepare the DOS ZIP from a private copy of the owner's installation. Preserve the original media and retained DOS save files. The codewheel is an owner-provided PNG, without any image in this repository.

| Setting | Candidate input |
| --- | --- |
| `DESK_PLAY_RUNTIME_DIR` | Extracted release `data` directory |
| `DESK_PLAY_MEDIA` | Private DOS ZIP up to 64 MiB |
| `DESK_PLAY_CODEWHEEL` | Private PNG up to 8 MiB |
| `DESK_PLAY_SAVE_ID` | Lowercase SHA-256 of `releaseArchiveSha256:mediaSha256` with no newline |

The server checks the pinned file hashes before enabling the Play link. The optional runtime serves only its enumerated files and uses a separate CSP that blocks remote connections. After verifying the original JavaScript hash, the desk rewrites the frontend’s loopback version check to the pinned local manifest and loads the ZIP and 7z extractors from their same-origin worker URLs. Only those worker responses allow JavaScript evaluation required by their Emscripten wrappers. The Play document permits WebAssembly compilation and keeps JavaScript evaluation disabled. Client-side persistent caches and bundled local state buttons are disabled. Quick Save confirms only a successful server commit. Quick Load passes the bytes to the pinned emulator, whose frontend exposes no reliable restore-result flag. The page asks the player to check the scene. [Storage semantics](play-quick-save.md)

## Owner acceptance and #5 cutover

1. In a paired laptop browser, open the Play panel from the desk, start the emulator, launch the private game and verify normal keyboard input and sound. Record browser/version, startup time and sustained responsiveness against the current DOS installation. Once assets load, disable the network and play long enough to confirm frames, input and sound stay local.
2. Open the private codewheel, complete a lookup, close it with keyboard and verify emulator focus and key behavior without restarting the game. Import a copy of a retained DOS save and verify the scene. Preserve originals and document the browser core's DOS-file overlays before any long-term save-file migration.
3. Quick Save at a distinctive scene and wait for confirmation. Reload, start, Quick Load and compare the scene and controls. Sign into the same desk separately on the second laptop and repeat Quick Load. Fail an upload before commit and verify both laptops can still restore the last committed save. Resolve a lost acknowledgement with a read before another save.
4. Present launch, codewheel, retained-save, two-laptop and failure evidence to the owner. Keep private media, save data and screenshots out of public artifacts. After acceptance, the VP can deploy the exact accepted revision containing the panel replacement for #5. Rollback disables the candidate configuration and preserves `DESK_DATA/play` and the original files. The retired service need not run at any stage.

## Disposable HTTP verification

With the verified public release unpacked and `TMPDIR` directed outside the checkout, run `node scripts/verify-play-http.mjs /absolute/extracted/data`. It uses synthetic media bytes and a disposable auth server. It verifies the active owner endpoint, response methods, headers, and the exact source rewrites. It does not exercise actual DOS gameplay.
