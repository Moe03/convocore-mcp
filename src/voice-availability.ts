/** Voice providers whose catalog cannot be read right now. Their slugs stay valid, they are just not offered. */
export const UNAVAILABLE_VOICE_PROVIDERS: Record<string, string> = {
  playht: 'PlayHT',
  azure: 'Azure Speech',
};

/** Leaves the unavailable providers out of a list_voice_providers answer. */
export function withoutUnavailableProviders(result: any): any {
  const strip = (list: unknown) =>
    Array.isArray(list) ? list.filter((p: any) => !(String(p?.provider ?? p?.slug) in UNAVAILABLE_VOICE_PROVIDERS)) : list;
  if (Array.isArray(result)) return strip(result);
  if (!result || typeof result !== 'object') return result;
  return {
    ...result,
    ...(result.providers ? { providers: strip(result.providers) } : {}),
    ...(Array.isArray(result.data) ? { data: strip(result.data) } : {}),
  };
}

/** Runs a voice lookup; a failure of an unavailable provider becomes a clear answer instead of a raw API error. */
export async function voiceLookup<T>(provider: string, lookup: () => Promise<T>): Promise<T | Record<string, unknown>> {
  try {
    return await lookup();
  } catch (error) {
    const name = UNAVAILABLE_VOICE_PROVIDERS[provider.trim().toLowerCase()];
    if (!name) throw error;
    return {
      success: false,
      available: false,
      provider,
      voices: [],
      message: `${name} voices are not available on Convocore right now. list_voice_providers shows the providers that are.`,
    };
  }
}
