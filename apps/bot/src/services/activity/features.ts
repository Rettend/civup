export const ACTIVITY_FEATURES_KEY = 'system:activity-features'

export async function getActivityFeatures(kv: KVNamespace): Promise<boolean> {
  return (await kv.get(ACTIVITY_FEATURES_KEY)) === 'true'
}

export async function setActivityFeatures(kv: KVNamespace, enabled: boolean): Promise<void> {
  await kv.put(ACTIVITY_FEATURES_KEY, String(enabled))
}
