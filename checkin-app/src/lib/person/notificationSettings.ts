/** The optional email kinds the Communication page lists; a person may turn off only these. */
export const NOTIFICATION_SETTING_KEYS = [
    "emailCheckinReceipts",
    "emailDependentCheckins",
    "notifyNewPrograms",
    "emailPurchaseOutcomes",
    "emailHandEnrollments",
] as const;

export type NotificationSettingKey = (typeof NOTIFICATION_SETTING_KEYS)[number];

export type NotificationSettings = Partial<Record<NotificationSettingKey, boolean>>;

export const NOTIFICATION_SETTINGS_REFUSAL = "Notification settings accept only the listed email kinds, each on or off.";

function isSettingKey(key: string): key is NotificationSettingKey {
    return (NOTIFICATION_SETTING_KEYS as readonly string[]).includes(key);
}

/** The submitted settings when every key is a listed kind set to a boolean, else null. */
export function parseNotificationSettings(input: unknown): NotificationSettings | null {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
    const settings: NotificationSettings = {};
    for (const [key, value] of Object.entries(input)) {
        if (!isSettingKey(key) || typeof value !== "boolean") return null;
        settings[key] = value;
    }
    return settings;
}
