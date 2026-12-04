import { collaborateTools } from "./collaborate";
import { editTools } from "./edit";
import { runTools } from "./run";
import { senseTools } from "./sense";
import type { ToolDefinition } from "../core/types";

export const allTools: ToolDefinition[] = [...senseTools, ...editTools, ...runTools, ...collaborateTools];

export { collaborateTools, editTools, runTools, senseTools };
