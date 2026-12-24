import {
  createBashTool,
  createLocalBashOperations,
} from "@earendil-works/pi-coding-agent";
import {
  createFilteredUserBashOperations,
  filterT3McpSpawnContext,
} from "../lib/t3-mcp-child-env.mjs";

export default function t3McpChildEnv(pi) {
  const bashTool = createBashTool(process.cwd(), { spawnHook: filterT3McpSpawnContext });
  pi.registerTool({
    ...bashTool,
    execute(id, params, signal, onUpdate, ctx) {
      return bashTool.execute(id, params, signal, onUpdate, ctx);
    },
  });

  const userBashOperations = createFilteredUserBashOperations(createLocalBashOperations());
  pi.on("user_bash", () => ({ operations: userBashOperations }));
}
