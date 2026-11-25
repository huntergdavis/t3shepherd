# Browser Play candidate

Open **Play** from the desk strip, or select it in the narrow **Panels** menu. Play mounts the private `/desk/play/` document in the panel. Old `#play` bookmarks open that panel and settle on the Workspace route. The panel never links to the old DS address. Closing the panel stops the game by destroying its iframe. Save explicitly before closing to keep progress. An upload interrupted before commit preserves the previous save. If confirmation was interrupted, check the server copy before saving again.

The threaded core uses [Document Isolation Policy](https://developer.chrome.com/blog/document-isolation-policy) on the Play iframe document. Use a desktop browser that supports it, such as Chrome 137 or later. Play reports when the browser cannot isolate the frame. The Play response also keeps its restricted CSP and opener, embedder and resource policies. The desk shell, Workspace and direct T3 retain their pre-Play policies. The Play runtime stays on the existing owner origin and uses the existing owner-session gate.

## Pin and provision

The runtime is [EmulatorJS v4.2.3](https://github.com/EmulatorJS/EmulatorJS/releases/tag/v4.2.3), source commit `e150dc0491ae747028919fb82d6598954976ede6`. Verify `4.2.3.7z` has SHA-256 `07d451bc06fa3ad04ab30d9b94eb63ac34ad0babee52d60357b002bde8f3850b` before extracting the narrow asset set listed in `lib/play-runtime.mjs`. The package contains threaded DOSBox Pure libretro WASM and its license. Its report gives 2025-06-14T19:59:34+00:00 as build start, 2025-06-14T20:00:32+00:00 as build end, and requires threads. The core build metadata gives minimum frontend 4.2.2 and core format version 2.0.2. This pins the exact release and selected blobs. It does not attest to a source rebuild. Keep the upstream source/license information with the provisioned runtime.

Use absolute operator-provisioned paths. The media file must belong to the desk user with no group or other permissions. Use a flat DOS ZIP made from a private copy of the owner’s installation, with the CRLF launch BAT as the first member. The pinned frontend falls back to the first member when it finds no recognized extension. Preserve the original media and retained DOS save files.

| Setting | Candidate input |
| --- | --- |
| `DESK_PLAY_RUNTIME_DIR` | Extracted release `data` directory |
| `DESK_PLAY_MEDIA` | Private DOS ZIP up to 64 MiB |
| `DESK_PLAY_SAVE_ID` | Lowercase SHA-256 of `releaseArchiveSha256:mediaSha256` with no newline |

The server checks the pinned file hashes before enabling Play. The optional runtime serves only its enumerated files and uses a separate CSP that blocks remote connections. After verifying the original JavaScript hash, the desk rewrites the frontend’s loopback version check to the pinned local manifest and loads the ZIP and 7z extractors from their same-origin worker URLs. Only those worker responses allow JavaScript evaluation required by their Emscripten wrappers. The Play document permits WebAssembly compilation and keeps JavaScript evaluation disabled. Client-side persistent caches and bundled local state buttons are disabled. Quick Save confirms only a successful server commit. Quick Load passes the bytes to the pinned emulator, whose frontend exposes no reliable restore-result flag. The page asks the player to check the scene. [Storage semantics](play-quick-save.md)

## Codeword assist

The pinned threaded legacy core exposes live guest state to the Play frame. The assist requires the exact BIOS keyboard caller, the active unit frame, and the verified record table. It feeds one key at a time through normal keyboard input. Manual typing remains available. A different core, ambiguous prompt or validation failure leaves the game available for manual input. No guest memory is written by the assist.

The assist arms on fresh boot and stops after the answer is sent, any Quick Load invocation, manual keyboard input, page hide, or expiry of its 834 BIOS-tick window, about 45.8 guest seconds. The limit is 1.5 times the longest of three measured cold boots (555, 556 and 554 ticks), capped at 90 guest seconds. It never scans after disarm. Closing Play destroys the emulator session.

## Owner acceptance and #5 cutover

1. In a paired laptop browser, open the Play panel from the desk, start the emulator, launch the private game and verify normal keyboard input and sound. Record browser/version, startup time and sustained responsiveness against the current DOS installation. Once assets load, disable the network and play long enough to confirm frames, input and sound stay local.
2. On a fresh boot, verify that the codeword is entered only at its prompt. Check that manual keys and a Quick Load remain usable. Import a copy of a retained DOS save and verify the scene. Preserve originals and document the browser core's DOS-file overlays before any long-term save-file migration.
3. Quick Save at a distinctive scene and wait for confirmation. Reload, start, Quick Load and compare the scene and controls. Sign into the same desk separately on the second laptop and repeat Quick Load. Fail an upload before commit and verify both laptops can still restore the last committed save. Resolve a lost acknowledgement with a read before another save.
4. Present launch, codeword assist, retained-save, two-laptop and failure evidence to the owner. Keep private media, save data and screenshots out of public artifacts. After acceptance, the VP can deploy the exact accepted revision containing the panel replacement for #5. Rollback disables the candidate configuration and preserves `DESK_DATA/play` and the original files. The retired service need not run at any stage.

## Disposable HTTP verification

With the verified public release unpacked and `TMPDIR` directed outside the checkout, run `node scripts/verify-play-http.mjs /absolute/extracted/data`. It uses synthetic media bytes and a disposable auth server. It verifies the active owner endpoint, response methods, headers, and the exact source rewrites. It does not exercise actual DOS gameplay.
