// The blocking C runner lives off the UI thread. Asyncify suspends the
// current stack at a blocking read or a repeated empty keyboard poll.
import makeGame from "./pair/game.mjs";

const loaded = makeGame({onAbort: () => postMessage({error: true})});
let game;
const snapshot = () => {
  const at = game._get_frame();
  const pixels = game.HEAPU8.slice(at, at + 320 * 200 * 4);
  const state = JSON.parse(game.UTF8ToString(game._dump_state()));
  postMessage({state, pixels}, [pixels.buffer]);
};
self.onmessage = async ({data}) => {
  game ??= await loaded;
  if (data.files) {
    game.onWait = () => queueMicrotask(snapshot);
    game.FS.mkdir("/game");
    game.FS.mkdir("/save");
    for (const [name, bytes] of data.files) game.FS.writeFile("/game/" + name, bytes);
    game._run_game(0);
    return;
  }
  game._set_seed(data.seed);
  game._set_ticks(data.ticks);
  if (data.key === undefined) return snapshot();
  game._key_in(data.key);
  game.resumeStep();
};
