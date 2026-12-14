export const USAGE_BEHAVIORS = [
  "Single Use",
  "Short Life Consumable",
  "Long Life Consumable",
  "Durable",
] as const;
export type UsageBehavior = (typeof USAGE_BEHAVIORS)[number];
