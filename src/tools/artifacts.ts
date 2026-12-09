/**
 * Uploaded bundles and APKs, generated APKs and device tier configs.
 * (From OrellBuehler/play-console-mcp v0.6.1, MIT; see NOTICE.)
 *
 * This server only reads artifacts: it never uploads bundles, APKs or
 * mapping files and never downloads binaries. Upload builds from CI (Gradle Play
 * Publisher, fastlane supply, ...) or in Play Console, then release their
 * version codes with play_create_release.
 */

import { z } from 'zod';
import { appPath, seg } from '../google/client.js';
import { withReadEdit } from '../google/edits.js';
import type { Apk, Bundle } from '../google/types.js';
import { shortHash, table } from '../utils/format.js';
import {
  defineTool,
  formatResult,
  jsonResult,
  packageNameSchema,
  pageSizeSchema,
  pageTokenSchema,
  READ_ONLY,
  resolvePackage,
  resourceSchema,
  responseFormatSchema,
  WRITE,
  writeResult,
} from './shared.js';

const versionCodeSchema = (description: string) => z.coerce.string().regex(/^\d{1,10}$/, 'A version code is a whole number').describe(description);

export const listBundles = defineTool({
  name: 'play_list_bundles',
  title: 'List uploaded app bundles',
  group: 'artifacts',
  description:
    'List the app bundles (AABs) uploaded for an app, newest version code first, with their SHA-256 hashes. Use the version ' +
    'codes with play_create_release. Bundles are uploaded by CI or in Play Console; this server does not upload them.',
  inputSchema: { package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const bundles = ((await withReadEdit(client, pkg, base => client.get<{ bundles?: Bundle[] }>('publisher', `${base}/bundles`)))?.bundles ?? []).sort(
      (a, b) => (b.versionCode ?? 0) - (a.versionCode ?? 0),
    );
    return formatResult(
      args.response_format,
      () =>
        [
          `## App bundles of \`${pkg}\``,
          '',
          bundles.length ? table(['Version code', 'SHA-256'], bundles.map(b => [b.versionCode ?? '', shortHash(b.sha256, 16)])) : 'No bundles uploaded.',
        ].join('\n'),
      () => ({ package_name: pkg, count: bundles.length, bundles: bundles.map(b => ({ version_code: b.versionCode ?? null, sha1: b.sha1 ?? null, sha256: b.sha256 ?? null })) }),
    );
  },
});

export const listApks = defineTool({
  name: 'play_list_apks',
  title: 'List uploaded APKs',
  group: 'artifacts',
  description:
    'List the APKs uploaded directly for an app (older apps; most apps upload bundles instead, see play_list_bundles), ' +
    'with version codes and hashes. Use the version codes with play_create_release.',
  inputSchema: { package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const apks = ((await withReadEdit(client, pkg, base => client.get<{ apks?: Apk[] }>('publisher', `${base}/apks`)))?.apks ?? []).sort(
      (a, b) => (b.versionCode ?? 0) - (a.versionCode ?? 0),
    );
    return formatResult(
      args.response_format,
      () =>
        [
          `## APKs of \`${pkg}\``,
          '',
          apks.length ? table(['Version code', 'SHA-256'], apks.map(a => [a.versionCode ?? '', shortHash(a.binary?.sha256, 16)])) : 'No APKs uploaded (the app probably uses bundles: play_list_bundles).',
        ].join('\n'),
      () => ({ package_name: pkg, count: apks.length, apks: apks.map(a => ({ version_code: a.versionCode ?? null, sha1: a.binary?.sha1 ?? null, sha256: a.binary?.sha256 ?? null })) }),
    );
  },
});

/** One signing key's APKs in Google's generatedApks answer (download IDs and targeting are not used). */
interface GeneratedApksPerSigningKey {
  certificateSha256Hash?: string;
  generatedSplitApks?: Array<{ moduleName?: string; splitId?: string; variantId?: number }>;
  generatedStandaloneApks?: Array<{ variantId?: number }>;
  generatedUniversalApk?: unknown;
  generatedAssetPackSlices?: unknown[];
}

const DENSITY = /^(?:ldpi|mdpi|tvdpi|hdpi|xhdpi|xxhdpi|xxxhdpi|nodpi)$/;
const ABI = /^(?:armeabi(?:_v7a)?|arm64_v8a|x86(?:_64)?|mips(?:64)?|riscv64)$/;

/**
 * Count what Google generated for one signing key. Google's answer is huge (a
 * bundle can yield hundreds of split APKs, each with device targeting), so only
 * counts and the names of the config splits are kept.
 */
function summarizeGeneratedApks(set: GeneratedApksPerSigningKey) {
  const splits = set.generatedSplitApks ?? [];
  const standalone = set.generatedStandaloneApks ?? [];
  const modules: Record<string, number> = {};
  for (const split of splits) {
    const name = split.moduleName || 'base';
    modules[name] = (modules[name] ?? 0) + 1;
  }
  const configs = [...new Set(splits.map(s => s.splitId ?? '').filter(id => id.startsWith('config.')).map(id => id.slice('config.'.length)))].sort();
  return {
    certificate_sha256: set.certificateSha256Hash ?? null,
    variants: new Set([...splits, ...standalone].map(a => a.variantId).filter(v => v !== undefined)).size,
    split_apks: splits.length,
    split_apks_per_module: modules,
    config_splits: {
      screen_densities: configs.filter(c => DENSITY.test(c)),
      abis: configs.filter(c => ABI.test(c)),
      languages: configs.filter(c => !DENSITY.test(c) && !ABI.test(c)),
    },
    standalone_apks: standalone.length,
    universal_apk: set.generatedUniversalApk !== undefined && set.generatedUniversalApk !== null,
    asset_pack_slices: set.generatedAssetPackSlices?.length ?? 0,
  };
}

/** "a, b, c and 37 more" for long lists. */
function shortList(items: string[], max = 12): string {
  if (items.length <= max) return items.join(', ');
  return `${items.slice(0, max).join(', ')} and ${items.length - max} more`;
}

export const listGeneratedApks = defineTool({
  name: 'play_list_generated_apks',
  title: 'List APKs generated from a bundle',
  group: 'artifacts',
  description:
    'Summarize the APKs Google Play generated from an uploaded bundle for one version code, per signing key: variants, ' +
    'split APKs per module, config splits (screen densities, ABIs, languages), standalone APKs, whether a universal APK ' +
    'exists, and asset pack slices. Metadata only: device targeting details and download IDs are left out, and this ' +
    'server does not download binaries.',
  inputSchema: {
    version_code: versionCodeSchema('Version code of the uploaded bundle, e.g. "415" (play_list_bundles lists them)'),
    package_name: packageNameSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const data = await ctx.getClient().get<{ generatedApks?: GeneratedApksPerSigningKey[] }>(
      'publisher',
      `${appPath(pkg)}/generatedApks/${seg(args.version_code)}`,
    );
    const keys = (data?.generatedApks ?? []).map(summarizeGeneratedApks);
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## APKs generated from version ${args.version_code} of \`${pkg}\``, ''];
        if (!keys.length) return [...lines, 'Google has not generated any APKs for this version code (is it an uploaded bundle?).'].join('\n');
        for (const key of keys) {
          const modules = Object.entries(key.split_apks_per_module).map(([name, n]) => `${name} ${n}`).join(', ');
          const { screen_densities: densities, abis, languages } = key.config_splits;
          lines.push(
            `### Signing key ${shortHash(key.certificate_sha256 ?? undefined, 23)}`,
            '',
            `- **Variants:** ${key.variants}`,
            `- **Split APKs:** ${key.split_apks}${modules ? ` (${modules})` : ''}`,
            `- **Config splits:** ${densities.length} screen densities${densities.length ? ` (${densities.join(', ')})` : ''}; ` +
              `${abis.length} ABIs${abis.length ? ` (${abis.join(', ')})` : ''}; ${languages.length} languages${languages.length ? ` (${shortList(languages)})` : ''}`,
            `- **Standalone APKs:** ${key.standalone_apks}`,
            `- **Universal APK:** ${key.universal_apk ? 'yes' : 'no'}`,
            `- **Asset pack slices:** ${key.asset_pack_slices}`,
            '',
          );
        }
        lines.push('_Device targeting details and download IDs are left out; this server does not download APKs._');
        return lines.join('\n');
      },
      () => ({ package_name: pkg, version_code: args.version_code, signing_keys: keys }),
    );
  },
});

export const getExpansionFile = defineTool({
  name: 'play_get_expansion_file',
  title: 'Get an APK expansion (OBB) file',
  group: 'artifacts',
  description:
    'Get the expansion (OBB) file attached to an APK version code: its size, or the version code it reuses. A legacy ' +
    'feature of APK-based apps; bundles use asset packs instead and get an error here.',
  inputSchema: {
    apk_version_code: versionCodeSchema('Version code of the APK, e.g. "415"'),
    expansion_file_type: z.enum(['main', 'patch']).describe('Which expansion file: "main" or "patch"'),
    package_name: packageNameSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const data = await withReadEdit(client, pkg, base =>
      client.get<{ fileSize?: string; referencesVersion?: number }>('publisher', `${base}/apks/${seg(args.apk_version_code)}/expansionFiles/${seg(args.expansion_file_type)}`),
    );
    return jsonResult({
      package_name: pkg,
      apk_version_code: args.apk_version_code,
      expansion_file_type: args.expansion_file_type,
      file_size_bytes: data?.fileSize !== undefined ? Number(data.fileSize) : null,
      references_version: data?.referencesVersion ?? null,
    });
  },
});

export const listDeviceTierConfigs = defineTool({
  name: 'play_list_device_tier_configs',
  title: 'List device tier configs',
  group: 'artifacts',
  description:
    'List the device tier configs of an app, newest first. A config groups devices into tiers (by RAM, chipset and other ' +
    'selectors) so one bundle can deliver different assets per tier (Play Asset Delivery). Shows each config\'s ID, groups ' +
    'and tiers; play_get_device_tier_config returns the full definition.',
  inputSchema: {
    page_size: pageSizeSchema(10, 100, 'configs'),
    page_token: pageTokenSchema(),
    package_name: packageNameSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const data = await ctx.getClient().get<{ deviceTierConfigs?: Array<Record<string, unknown>>; nextPageToken?: string }>(
      'publisher',
      `${appPath(pkg)}/deviceTierConfigs`,
      { pageSize: args.page_size, pageToken: args.page_token },
    );
    const configs = (data?.deviceTierConfigs ?? []).map(c => ({
      device_tier_config_id: String(c.deviceTierConfigId ?? ''),
      device_groups: ((c.deviceGroups as Array<{ name?: string }> | undefined) ?? []).map(g => g.name ?? ''),
      tiers: ((c.deviceTierSet as { deviceTiers?: Array<{ level?: number; deviceGroupNames?: string[] }> } | undefined)?.deviceTiers ?? []).map(t => ({
        level: t.level ?? 0,
        device_groups: t.deviceGroupNames ?? [],
      })),
      country_sets: ((c.userCountrySets as Array<{ name?: string }> | undefined) ?? []).map(s => s.name ?? ''),
    }));
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Device tier configs of \`${pkg}\``, ''];
        if (!configs.length) return [...lines, 'No device tier configs.'].join('\n');
        lines.push(
          table(
            ['Config ID', 'Device groups', 'Tiers', 'Country sets'],
            configs.map(c => [c.device_tier_config_id, c.device_groups.join(', '), c.tiers.map(t => `${t.level}: ${t.device_groups.join('+')}`).join('; '), c.country_sets.join(', ')]),
          ),
        );
        if (data?.nextPageToken) lines.push('', `_More configs: call again with page_token "${data.nextPageToken}"._`);
        return lines.join('\n');
      },
      () => ({ package_name: pkg, count: configs.length, device_tier_configs: configs, next_page_token: data?.nextPageToken ?? null }),
    );
  },
});

export const getDeviceTierConfig = defineTool({
  name: 'play_get_device_tier_config',
  title: 'Get a device tier config',
  group: 'artifacts',
  description:
    'Get one device tier config as Google\'s JSON: device groups (each a set of device selectors; a device belongs to a ' +
    'group if it matches any selector), the tier set and user country sets. Start from this to create a changed copy with ' +
    'play_create_device_tier_config.',
  inputSchema: {
    device_tier_config_id: z.string().trim().regex(/^\d{1,25}$/, 'A device tier config ID is a number').describe('Config ID from play_list_device_tier_configs'),
    package_name: packageNameSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const data = await ctx.getClient().get<Record<string, unknown>>('publisher', `${appPath(pkg)}/deviceTierConfigs/${seg(args.device_tier_config_id)}`);
    return jsonResult({ package_name: pkg, ...(data ?? {}) });
  },
});

export const createDeviceTierConfig = defineTool({
  name: 'play_create_device_tier_config',
  title: 'Create a device tier config',
  group: 'artifacts',
  description:
    'Create a device tier config (device groups, tiers and country sets for Play Asset Delivery). Configs can\'t be changed ' +
    'or deleted: to change one, create a new config and reference its ID (or "LATEST") in the next bundle upload. Takes ' +
    'effect right away (no dry run). Returns the new config with its ID.',
  inputSchema: {
    config: resourceSchema(
      'The DeviceTierConfig in Google\'s format, without deviceTierConfigId: deviceGroups [{"name":"high_ram","deviceSelectors":' +
        '[{"deviceRam":{"minBytes":"8000000000"}}]}], deviceTierSet {"deviceTiers":[{"level":1,"deviceGroupNames":["high_ram"]}]} ' +
        'and optionally userCountrySets [{"name":"latam","countryCodes":["BR","MX"]}].',
    ),
    allow_unknown_devices: z.boolean().default(false).describe('Accept device IDs in the selectors that Play\'s device catalog does not know'),
    package_name: packageNameSchema(),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const { deviceTierConfigId: _ignored, ...config } = args.config;
    const created = await ctx.getClient().request<Record<string, unknown>>('publisher', 'POST', `${appPath(pkg)}/deviceTierConfigs`, {
      body: config,
      query: { allowUnknownDevices: args.allow_unknown_devices || undefined },
    });
    return writeResult(`✅ Created device tier config ${String(created?.deviceTierConfigId ?? '')} for \`${pkg}\`.`, created);
  },
});

export const artifactTools = [
  listBundles,
  listApks,
  listGeneratedApks,
  getExpansionFile,
  listDeviceTierConfigs,
  getDeviceTierConfig,
  createDeviceTierConfig,
];
