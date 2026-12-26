import type { DB } from "./db.js";
import { getSetting } from "./db.js";

export interface AgentSettings {
  textModel: string;
  visionModel: string;
}

export function getAgentSettings(db: DB): AgentSettings {
  return {
    textModel: getSetting<string>(db, "ai_text_model", ""),
    visionModel: getSetting<string>(db, "ai_vision_model", ""),
  };
}
