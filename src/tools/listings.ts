/**
 * Store listings (text per language), app contact details and listing images.
 * (From OrellBuehler/play-console-mcp v0.6.1, with ilativity/play-console-mcp's
 * before/after reporting; both MIT, see NOTICE.)
 *
 * All changes go through one edit per call (validate_only for a dry run). Images
 * can be listed and deleted here, but not uploaded: this server never reads
 * files for callers. Upload images in Play Console or from CI.
 */

import { z } from 'zod';
import { seg, type PlayClient } from '../google/client.js';
import { withEdit, withReadEdit } from '../google/edits.js';
import { InputError, PlayError } from '../google/errors.js';
import type { AppDetails, Listing, ListingImage } from '../google/types.js';
import { bullets, formatNumber, shortHash, table } from '../utils/format.js';
import {
  defineTool,
  DESTRUCTIVE,
  editShape,
  formatResult,
  languageSchema,
  outcomeLines,
  packageNameSchema,
  READ_ONLY,
  resolvePackage,
  responseFormatSchema,
  textResult,
  UPDATE,
} from './shared.js';

const IMAGE_TYPES = [
  'phoneScreenshots',
  'sevenInchScreenshots',
  'tenInchScreenshots',
  'tvScreenshots',
  'wearScreenshots',
  'icon',
  'featureGraphic',
  'tvBanner',
] as const;

const imageTypeSchema = () =>
  z
    .enum(IMAGE_TYPES)
    .describe(
      'Which images: "phoneScreenshots", "sevenInchScreenshots", "tenInchScreenshots", "tvScreenshots", "wearScreenshots", ' +
        '"icon", "featureGraphic" or "tvBanner"',
    );

const listingPath = (base: string, language: string) => `${base}/listings/${seg(language)}`;

function editOptions(args: { validate_only: boolean; changes_not_sent_for_review: boolean; changes_in_review_behavior: 'ERROR_IF_IN_REVIEW' | 'CANCEL_IN_REVIEW_AND_SUBMIT' }) {
  return { dryRun: args.validate_only, changesNotSentForReview: args.changes_not_sent_for_review, changesInReviewBehavior: args.changes_in_review_behavior };
}

/** GET that answers undefined for 404 (a listing language that doesn't exist yet). */
async function getOrMissing<T>(client: PlayClient, path: string): Promise<T | undefined> {
  try {
    return await client.get<T>('publisher', path);
  } catch (error) {
    if (error instanceof PlayError && error.status === 404) return undefined;
    throw error;
  }
}

function listingJson(listing: Listing) {
  return {
    language: listing.language ?? null,
    title: listing.title ?? null,
    short_description: listing.shortDescription ?? null,
    full_description: listing.fullDescription ?? null,
    video: listing.video || null,
  };
}

// =============================================================================
// Read tools
// =============================================================================

export const listListings = defineTool({
  name: 'play_list_listings',
  title: 'List store listings',
  group: 'listings',
  description:
    'List the store listing of every language: title, short description, promo video and the length of the full ' +
    'description. Use it to see which languages exist; play_get_listing returns one language in full.',
  inputSchema: { package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const listings = (await withReadEdit(client, pkg, base => client.get<{ listings?: Listing[] }>('publisher', `${base}/listings`)))?.listings ?? [];
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Store listings of \`${pkg}\` (${listings.length} ${listings.length === 1 ? 'language' : 'languages'})`, ''];
        if (!listings.length) return [...lines, 'No store listings yet.'].join('\n');
        lines.push(
          table(
            ['Language', 'Title', 'Short description', 'Full description', 'Video'],
            listings.map(l => [l.language ?? '', l.title ?? '', l.shortDescription ?? '', `${formatNumber((l.fullDescription ?? '').length)} characters`, l.video ?? '']),
          ),
        );
        return lines.join('\n');
      },
      () => ({
        package_name: pkg,
        count: listings.length,
        listings: listings.map(l => ({ ...listingJson(l), full_description: undefined, full_description_length: (l.fullDescription ?? '').length })),
      }),
    );
  },
});

export const getListing = defineTool({
  name: 'play_get_listing',
  title: 'Get one store listing',
  group: 'listings',
  description:
    'Get the store listing of one language in full: title (max 30 characters), short description (80), full description ' +
    '(4,000) and promo video. Read this before play_update_listing.',
  inputSchema: { language: languageSchema(), package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const listing = (await withReadEdit(client, pkg, base => client.get<Listing>('publisher', listingPath(base, args.language)))) ?? {};
    return formatResult(
      args.response_format,
      () =>
        [
          `## Store listing (${listing.language ?? args.language}) of \`${pkg}\``,
          '',
          bullets([
            ['Title', listing.title ? `${listing.title} (${listing.title.length}/30)` : undefined],
            ['Short description', listing.shortDescription ? `${listing.shortDescription} (${listing.shortDescription.length}/80)` : undefined],
            ['Promo video', listing.video],
          ]),
          '',
          `**Full description** (${formatNumber((listing.fullDescription ?? '').length)}/4,000 characters):`,
          '',
          (listing.fullDescription ?? '(empty)').split('\n').map(line => `> ${line}`).join('\n'),
        ].join('\n'),
      () => ({ package_name: pkg, ...listingJson(listing) }),
    );
  },
});

export const getAppDetails = defineTool({
  name: 'play_get_app_details',
  title: 'Get app contact details',
  group: 'listings',
  description:
    'Get the app-level store details that are not per language: default language, contact email, phone and website.',
  inputSchema: { package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const details = (await withReadEdit(client, pkg, base => client.get<AppDetails>('publisher', `${base}/details`))) ?? {};
    return formatResult(
      args.response_format,
      () =>
        [
          `## App details of \`${pkg}\``,
          '',
          bullets([
            ['Default language', details.defaultLanguage],
            ['Contact email', details.contactEmail],
            ['Contact phone', details.contactPhone],
            ['Contact website', details.contactWebsite],
          ]) || 'No details set.',
        ].join('\n'),
      () => ({
        package_name: pkg,
        default_language: details.defaultLanguage ?? null,
        contact_email: details.contactEmail ?? null,
        contact_phone: details.contactPhone ?? null,
        contact_website: details.contactWebsite ?? null,
      }),
    );
  },
});

export const listListingImages = defineTool({
  name: 'play_list_listing_images',
  title: 'List store listing images',
  group: 'listings',
  description:
    'List the store images of one type (screenshots, icon, feature graphic, TV banner) for one language, with their IDs, ' +
    'URLs and hashes. Use the IDs with play_delete_listing_image.',
  inputSchema: { language: languageSchema(), image_type: imageTypeSchema(), package_name: packageNameSchema(), response_format: responseFormatSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const images =
      (await withReadEdit(client, pkg, base => client.get<{ images?: ListingImage[] }>('publisher', `${listingPath(base, args.language)}/${seg(args.image_type)}`)))
        ?.images ?? [];
    return formatResult(
      args.response_format,
      () =>
        [
          `## ${args.image_type} (${args.language}) of \`${pkg}\``,
          '',
          images.length ? table(['#', 'Image ID', 'SHA-256', 'URL'], images.map((img, i) => [i + 1, img.id ?? '', shortHash(img.sha256, 16), img.url ?? ''])) : 'No images of this type.',
        ].join('\n'),
      () => ({
        package_name: pkg,
        language: args.language,
        image_type: args.image_type,
        count: images.length,
        images: images.map(img => ({ id: img.id ?? null, url: img.url ?? null, sha256: img.sha256 ?? null })),
      }),
    );
  },
});

// =============================================================================
// Write tools
// =============================================================================

export const updateListing = defineTool({
  name: 'play_update_listing',
  title: 'Update a store listing',
  group: 'listings',
  description:
    'Change the store listing text of one language. Only the fields you pass change. A language without a listing yet is ' +
    'created, which needs title, short_description and full_description together. Google\'s limits: title 30 characters, ' +
    'short description 80, full description 4,000. Shows before and after. Use validate_only for a dry run; commits fail ' +
    'rather than cancel changes already in review.',
  inputSchema: {
    language: languageSchema(),
    title: z.string().min(1).max(30).optional().describe('App name on the store, max 30 characters'),
    short_description: z.string().min(1).max(80).optional().describe('Tagline shown at the top of the listing, max 80 characters'),
    full_description: z.string().min(1).max(4000).optional().describe('Full store description, max 4,000 characters'),
    video: z
      .string()
      .trim()
      .max(500)
      .refine(value => value === '' || /^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(value), 'Use a YouTube URL, or "" to remove the video')
      .optional()
      .describe('YouTube URL of the promo video, or "" to remove it'),
    package_name: packageNameSchema(),
    ...editShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const patch: Listing = {};
    if (args.title !== undefined) patch.title = args.title;
    if (args.short_description !== undefined) patch.shortDescription = args.short_description;
    if (args.full_description !== undefined) patch.fullDescription = args.full_description;
    if (args.video !== undefined) patch.video = args.video;
    if (Object.keys(patch).length === 0) throw new InputError('Nothing to change: pass title, short_description, full_description or video.');
    const client = ctx.getClient();
    const outcome = await withEdit(
      client,
      pkg,
      async base => {
        const path = listingPath(base, args.language);
        const before = await getOrMissing<Listing>(client, path);
        if (!before) {
          const missing = [!patch.title && 'title', !patch.shortDescription && 'short_description', !patch.fullDescription && 'full_description'].filter(Boolean);
          if (missing.length) {
            throw new InputError(`There is no ${args.language} listing yet. Creating one needs title, short_description and full_description (missing: ${missing.join(', ')}).`);
          }
          const created = await client.request<Listing>('publisher', 'PUT', path, { body: { language: args.language, ...patch } });
          return { before: undefined, after: created ?? { language: args.language, ...patch } };
        }
        const after = await client.request<Listing>('publisher', 'PATCH', path, { body: patch });
        return { before, after: after ?? { ...before, ...patch } };
      },
      editOptions(args),
    );
    const { before, after } = outcome.result;
    const fields: Array<[string, keyof Listing]> = [
      ['Title', 'title'],
      ['Short description', 'shortDescription'],
      ['Full description', 'fullDescription'],
      ['Video', 'video'],
    ];
    const rows = fields
      .filter(([, key]) => key in patch)
      .map(([label, key]) => [label, before ? (before[key] ?? '') : '(new listing)', after[key] ?? ''].map(v => (typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…` : v)));
    return textResult(
      [...outcomeLines(outcome), '', `**Store listing ${args.language}** of \`${pkg}\`${before ? '' : ' (created)'}`, '', table(['Field', 'Before', outcome.committed ? 'After' : 'Would become'], rows)].join('\n'),
    );
  },
});

export const updateAppDetails = defineTool({
  name: 'play_update_app_details',
  title: 'Update app contact details',
  group: 'listings',
  description:
    'Change the app\'s contact email, phone, website or default language (the listing shown when a user\'s language has ' +
    'none). Only the fields you pass change. Use validate_only for a dry run.',
  inputSchema: {
    contact_email: z.string().trim().email().optional().describe('Developer contact email shown on the store'),
    contact_phone: z.string().trim().regex(/^\+?[0-9 ()-]{5,30}$/, 'A phone number such as +60123456789').optional().describe('Contact phone number, e.g. "+60123456789"'),
    contact_website: z.string().trim().url().optional().describe('Developer website shown on the store'),
    default_language: languageSchema('Default listing language, e.g. "en-US"').optional(),
    package_name: packageNameSchema(),
    ...editShape(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const patch: AppDetails = {};
    if (args.contact_email !== undefined) patch.contactEmail = args.contact_email;
    if (args.contact_phone !== undefined) patch.contactPhone = args.contact_phone;
    if (args.contact_website !== undefined) patch.contactWebsite = args.contact_website;
    if (args.default_language !== undefined) patch.defaultLanguage = args.default_language;
    if (Object.keys(patch).length === 0) throw new InputError('Nothing to change: pass contact_email, contact_phone, contact_website or default_language.');
    const client = ctx.getClient();
    const outcome = await withEdit(
      client,
      pkg,
      async base => {
        const before = (await client.get<AppDetails>('publisher', `${base}/details`)) ?? {};
        const after = (await client.request<AppDetails>('publisher', 'PATCH', `${base}/details`, { body: patch })) ?? { ...before, ...patch };
        return { before, after };
      },
      editOptions(args),
    );
    const labels: Record<keyof AppDetails, string> = {
      contactEmail: 'Contact email',
      contactPhone: 'Contact phone',
      contactWebsite: 'Contact website',
      defaultLanguage: 'Default language',
    };
    const rows = (Object.keys(patch) as Array<keyof AppDetails>).map(key => [labels[key], outcome.result.before[key] ?? '', outcome.result.after[key] ?? '']);
    return textResult([...outcomeLines(outcome), '', `**App details** of \`${pkg}\``, '', table(['Field', 'Before', outcome.committed ? 'After' : 'Would become'], rows)].join('\n'));
  },
});

export const deleteListing = defineTool({
  name: 'play_delete_listing',
  title: 'Delete a store listing language',
  group: 'listings',
  description:
    'Delete the store listing of one language (its title and descriptions), so users with that language see the default ' +
    'language instead. The default language can\'t be deleted. Use validate_only for a dry run.',
  inputSchema: { language: languageSchema(), package_name: packageNameSchema(), ...editShape() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const outcome = await withEdit(client, pkg, base => client.request('publisher', 'DELETE', listingPath(base, args.language)), editOptions(args));
    return textResult([...outcomeLines(outcome), '', `🗑️ Store listing **${args.language}** of \`${pkg}\` ${outcome.committed ? 'deleted' : 'would be deleted'}.`].join('\n'));
  },
});

export const deleteAllListings = defineTool({
  name: 'play_delete_all_listings',
  title: 'Delete every store listing',
  group: 'listings',
  description:
    'Delete the store listings of EVERY language: all titles and descriptions. Rarely what anyone wants; prefer ' +
    'play_delete_listing for one language, and run with validate_only first.',
  inputSchema: { package_name: packageNameSchema(), ...editShape() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const outcome = await withEdit(client, pkg, base => client.request('publisher', 'DELETE', `${base}/listings`), editOptions(args));
    return textResult([...outcomeLines(outcome), '', `🗑️ All store listings of \`${pkg}\` ${outcome.committed ? 'deleted' : 'would be deleted'}.`].join('\n'));
  },
});

export const deleteListingImage = defineTool({
  name: 'play_delete_listing_image',
  title: 'Delete a store listing image',
  group: 'listings',
  description:
    'Delete one store image by its ID (from play_list_listing_images). Google needs at least two phone screenshots for a ' +
    'listing to be published, and this server can\'t upload replacements. Use validate_only for a dry run.',
  inputSchema: {
    language: languageSchema(),
    image_type: imageTypeSchema(),
    image_id: z.string().trim().min(1).max(200).describe('Image ID from play_list_listing_images'),
    package_name: packageNameSchema(),
    ...editShape(),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const outcome = await withEdit(
      client,
      pkg,
      base => client.request('publisher', 'DELETE', `${listingPath(base, args.language)}/${seg(args.image_type)}/${seg(args.image_id)}`),
      editOptions(args),
    );
    return textResult([...outcomeLines(outcome), '', `🗑️ Image ${args.image_id} (${args.image_type}, ${args.language}) ${outcome.committed ? 'deleted' : 'would be deleted'}.`].join('\n'));
  },
});

export const deleteAllListingImages = defineTool({
  name: 'play_delete_all_listing_images',
  title: 'Delete all images of one type',
  group: 'listings',
  description:
    'Delete every image of one type for one language, e.g. all phone screenshots for "en-US". This server can\'t upload ' +
    'replacements (do that in Play Console or from CI). Use validate_only for a dry run.',
  inputSchema: { language: languageSchema(), image_type: imageTypeSchema(), package_name: packageNameSchema(), ...editShape() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const client = ctx.getClient();
    const outcome = await withEdit(client, pkg, base => client.request<{ deleted?: ListingImage[] }>('publisher', 'DELETE', `${listingPath(base, args.language)}/${seg(args.image_type)}`), editOptions(args));
    const count = outcome.result?.deleted?.length;
    return textResult(
      [...outcomeLines(outcome), '', `🗑️ ${count !== undefined ? `${count} ` : 'All '}${args.image_type} images (${args.language}) of \`${pkg}\` ${outcome.committed ? 'deleted' : 'would be deleted'}.`].join('\n'),
    );
  },
});

export const listingTools = [
  listListings,
  getListing,
  getAppDetails,
  listListingImages,
  updateListing,
  updateAppDetails,
  deleteListing,
  deleteAllListings,
  deleteListingImage,
  deleteAllListingImages,
];
