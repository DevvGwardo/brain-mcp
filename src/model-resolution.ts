import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

type PiAiModule = typeof import('@mariozechner/pi-ai');

export const PI_AI_MISSING_MESSAGE = 'install @mariozechner/pi-ai to use mode=pi-core';

let piAi: PiAiModule | null = null;
let knownProviders: Set<string> | null = null;

export function isModuleNotFound(err: unknown, pkg: string): boolean {
  const e = err as { code?: string; message?: string } | null;
  return !!e && (e.code === 'ERR_MODULE_NOT_FOUND' || e.code === 'MODULE_NOT_FOUND') &&
    String(e.message ?? '').includes(pkg);
}

/**
 * Load @mariozechner/pi-ai on demand. It is optional at runtime: only the
 * pi-core path needs it, and model resolution degrades without it.
 */
export async function loadPiAi(): Promise<PiAiModule> {
  if (piAi) return piAi;
  try {
    piAi = await import('@mariozechner/pi-ai');
  } catch (err) {
    if (isModuleNotFound(err, '@mariozechner/pi-ai')) throw new Error(PI_AI_MISSING_MESSAGE);
    throw err;
  }
  knownProviders = new Set<string>(piAi.getProviders() as string[]);
  return piAi;
}

/** Best-effort catalog load for model canonicalization; false if pi-ai is absent. */
export async function loadPiCatalog(): Promise<boolean> {
  try {
    await loadPiAi();
    return true;
  } catch {
    return false;
  }
}

export interface HermesModelSelection {
  provider?: string;
  model?: string;
}

export interface ResolvedModelSpec {
  provider: string;
  id: string;
  source: 'explicit' | 'requested' | 'requested-normalized' | 'hermes-current' | 'fallback';
  hermesSelection: HermesModelSelection;
}

const HERMES_MODEL_ALIASES = new Set(['sonnet', 'opus', 'haiku']);

function normalizeProvider(value?: string): string | undefined {
  const normalized = (value || '').trim().toLowerCase();
  if (!normalized || normalized === 'auto') return undefined;
  return normalized;
}

function parseYamlScalar(raw: string): string | undefined {
  let value = raw.replace(/\s+#.*$/, '').trim();
  if (!value) return undefined;
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) {
    value = value.slice(1, -1);
  }
  return value.trim() || undefined;
}

function splitExplicitProvider(model: string): { provider: string; id: string } | undefined {
  const slash = model.indexOf('/');
  if (slash <= 0) return undefined;

  const provider = model.slice(0, slash).trim().toLowerCase();
  // Without the pi-ai catalog, accept any plausible provider prefix.
  if (knownProviders ? !knownProviders.has(provider) : !/^[a-z0-9][a-z0-9-]*$/.test(provider)) return undefined;

  const id = model.slice(slash + 1).trim();
  if (!id) return undefined;

  return { provider, id };
}

function findCanonicalModelId(provider: string, model: string): string | undefined {
  if (!piAi) return undefined;
  const requested = model.trim().toLowerCase();
  try {
    return piAi.getModels(provider as any).find((entry) => entry.id.toLowerCase() === requested)?.id;
  } catch {
    return undefined;
  }
}

export function parseHermesModelSelection(yaml: string): HermesModelSelection {
  let provider: string | undefined;
  let model: string | undefined;
  let inModelBlock = false;
  let modelIndent = 0;

  for (const rawLine of yaml.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, '    ');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (inModelBlock && indent <= modelIndent) {
      inModelBlock = false;
    }

    if (inModelBlock) {
      const nestedMatch = trimmed.match(/^(default|model|provider):\s*(.*)$/);
      if (!nestedMatch) continue;
      const key = nestedMatch[1];
      const value = parseYamlScalar(nestedMatch[2]);
      if (!value) continue;
      if ((key === 'default' || key === 'model') && !model) model = value;
      if (key === 'provider' && !provider) provider = normalizeProvider(value);
      continue;
    }

    const modelMatch = line.match(/^model:\s*(.*)$/);
    if (modelMatch) {
      const value = parseYamlScalar(modelMatch[1]);
      if (value) {
        model = value;
      } else {
        inModelBlock = true;
        modelIndent = indent;
      }
      continue;
    }

    if (!provider) {
      const providerMatch = line.match(/^provider:\s*(.*)$/);
      const value = providerMatch ? parseYamlScalar(providerMatch[1]) : undefined;
      if (value) provider = normalizeProvider(value);
    }
  }

  const explicit = model ? splitExplicitProvider(model) : undefined;
  if (!provider && explicit) {
    provider = explicit.provider;
    model = explicit.id;
  } else if (explicit && explicit.provider === provider) {
    model = explicit.id;
  }

  return { provider, model };
}

function readHermesModelSelection(): HermesModelSelection {
  const hermesHome = process.env.HERMES_HOME || join(homedir(), '.hermes');
  const configPath = join(hermesHome, 'config.yaml');
  if (!existsSync(configPath)) return {};

  try {
    return parseHermesModelSelection(readFileSync(configPath, 'utf-8'));
  } catch {
    return {};
  }
}

export function getHermesModelSelection(): HermesModelSelection {
  const fileSelection = readHermesModelSelection();
  const provider = normalizeProvider(process.env.HERMES_INFERENCE_PROVIDER) || fileSelection.provider;
  const envModel = (process.env.HERMES_MODEL || '').trim() || undefined;
  let model = envModel || fileSelection.model;

  const explicit = model ? splitExplicitProvider(model) : undefined;
  if (!provider && explicit) {
    return { provider: explicit.provider, model: explicit.id };
  }
  if (explicit && explicit.provider === provider) {
    model = explicit.id;
  }

  return { provider, model };
}

export function resolvePiModelSpec(
  model: string,
  options?: { hermesSelection?: HermesModelSelection },
): ResolvedModelSpec {
  const requested = model.trim();
  const hermesSelection = options?.hermesSelection ?? getHermesModelSelection();

  const explicit = splitExplicitProvider(requested);
  if (explicit) {
    return {
      provider: explicit.provider,
      id: findCanonicalModelId(explicit.provider, explicit.id) || explicit.id,
      source: 'explicit',
      hermesSelection,
    };
  }

  const provider = hermesSelection.provider || 'anthropic';
  const canonicalRequested = findCanonicalModelId(provider, requested);
  if (canonicalRequested) {
    return {
      provider,
      id: canonicalRequested,
      source: canonicalRequested === requested ? 'requested' : 'requested-normalized',
      hermesSelection,
    };
  }

  const requestedAlias = requested.toLowerCase();
  if (
    hermesSelection.model &&
    HERMES_MODEL_ALIASES.has(requestedAlias) &&
    (!hermesSelection.provider || hermesSelection.provider === provider)
  ) {
    const hermesModel = splitExplicitProvider(hermesSelection.model)?.id || hermesSelection.model;
    const canonicalHermesModel = findCanonicalModelId(provider, hermesModel);
    if (canonicalHermesModel) {
      return {
        provider,
        id: canonicalHermesModel,
        source: 'hermes-current',
        hermesSelection,
      };
    }
  }

  return {
    provider,
    id: requested,
    source: 'fallback',
    hermesSelection,
  };
}
