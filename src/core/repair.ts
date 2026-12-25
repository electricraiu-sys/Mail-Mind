import { BACKFILL_KEY, type BackfillState } from './backfill';
import { apiBase, getSettings, saveSettings } from './settings';
import { DISCOVERY_AT_KEY } from './smartCategories';
import { TAG_BACKFILL_KEY, type TagBackfillState } from './tagBackfill';

const DONE_KEY = 'repairedNoAnswers';

/**
 * Versions before 0.11.1 took a server address without "/v1" as working: every request came back without an
 * answer, and the background scans ticked off all the mail as looked at. Once, this corrects a saved address
 * and starts those scans again if they may have run that way.
 */
export async function repairUnansweredScans(): Promise<boolean> {
  const local = messenger.storage.local;
  if ((await local.get(DONE_KEY))?.[DONE_KEY]) return false;
  const s = await getSettings();
  const fixed = apiBase(s.baseUrl);
  const wrongAddress = fixed !== s.baseUrl.replace(/\/+$/, '');
  if (wrongAddress) await saveSettings({ baseUrl: fixed });
  const tag = (await local.get(TAG_BACKFILL_KEY))?.[TAG_BACKFILL_KEY] as TagBackfillState | undefined;
  const junk = (await local.get(BACKFILL_KEY))?.[BACKFILL_KEY] as BackfillState | undefined;
  let reset = false;
  if (tag && (wrongAddress || !tag.tagged)) {
    await local.remove(TAG_BACKFILL_KEY);
    reset = true;
  }
  if (junk && (wrongAddress || !junk.scored)) {
    await local.remove(BACKFILL_KEY);
    await local.remove(DISCOVERY_AT_KEY);
    reset = true;
  }
  await local.set({ [DONE_KEY]: true });
  return reset;
}
