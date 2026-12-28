/** Re-export seam so settings/store.ts can type preferences without a
 *  cycle: locales.ts imports nothing from the store. (Direct import of
 *  locales.ts would be fine too — this keeps the settings store's import
 *  list settings-local.) */
export type { LocalePref } from "@/modules/theme/locales";
