import {
  createBashTool,
  createLocalBashOperations,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { delimiter, join } from "node:path";
import {
  createFilteredUserBashOperations,
  filterT3McpSpawnContext,
  normalizePiShellPath,
  withPiBin,
} from "../lib/t3-mcp-child-env.mjs";

export default function t3McpChildEnv(pi) {
  let userBashOperations;

  pi.on("session_start", () => {
    const settings = pi.getSettings();
    const shellPath = normalizePiShellPath(settings.shellPath);
    const commandPrefix = settings.shellCommandPrefix;
    const activeTools = pi.getActiveTools();
    const bashWasActive = activeTools.includes("bash");
    const bashTool = createBashTool(process.cwd(), {
      commandPrefix,
      shellPath,
      spawnHook: filterT3McpSpawnContext,
    });
    pi.registerTool({
      ...bashTool,
      execute(id, params, signal, onUpdate, ctx) {
        return bashTool.execute(id, params, signal, onUpdate, ctx);
      },
    });
    if (!bashWasActive) pi.setActiveTools(activeTools);

    const stockShellEnv = () => withPiBin(process.env, join(getAgentDir(), "bin"), delimiter);
    userBashOperations = createFilteredUserBashOperations(
      createLocalBashOperations({ shellPath }),
      stockShellEnv,
    );
  });

  pi.on("user_bash", () => userBashOperations ? { operations: userBashOperations } : undefined);
}
