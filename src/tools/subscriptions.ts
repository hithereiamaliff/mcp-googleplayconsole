/**
 * Subscription products, base plans and offers (Play monetization API).
 * (From OrellBuehler/play-console-mcp v0.6.1, MIT; see NOTICE.)
 *
 * Catalog changes are NOT part of the edits workflow: they take effect right
 * away and have no dry run. Every write needs Google's regions version, and an
 * update replaces each top-level field named in update_mask as a whole; this
 * server refuses an update_mask that names a field missing from the body,
 * because Google would clear it.
 */

import { z } from 'zod';
import { appPath, seg } from '../google/client.js';
import { InputError } from '../google/errors.js';
import { cell, formatMoney, table } from '../utils/format.js';
import {
  checkUpdateMask,
  defineTool,
  DESTRUCTIVE,
  formatResult,
  jsonResult,
  packageNameSchema,
  pageSizeSchema,
  pageTokenSchema,
  READ_ONLY,
  regionsVersionSchema,
  resolvePackage,
  resourceSchema,
  responseFormatSchema,
  textResult,
  UPDATE,
  updateMaskSchema,
  WRITE,
  writeResult,
} from './shared.js';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,149}$/;
const productIdSchema = (description = 'Subscription product ID, e.g. "premium" (play_list_subscriptions lists them)') =>
  z.string().trim().regex(ID_PATTERN, 'Letters, digits, "_", "." and "-" only').describe(description);
const basePlanIdSchema = () => z.string().trim().regex(ID_PATTERN, 'Letters, digits and "-" only').describe('Base plan ID within the subscription, e.g. "monthly"');
const offerIdSchema = () => z.string().trim().regex(ID_PATTERN, 'Letters, digits and "-" only').describe('Offer ID within the base plan, e.g. "free-trial-7d"');

const subscriptionsPath = (pkg: string) => `${appPath(pkg)}/subscriptions`;
const basePlanPath = (pkg: string, productId: string, basePlanId: string) => `${subscriptionsPath(pkg)}/${seg(productId)}/basePlans/${seg(basePlanId)}`;
const offerPath = (pkg: string, productId: string, basePlanId: string, offerId: string) => `${basePlanPath(pkg, productId, basePlanId)}/offers/${seg(offerId)}`;

type Json = Record<string, unknown>;

interface BasePlan {
  basePlanId?: string;
  state?: string;
  autoRenewingBasePlanType?: { billingPeriodDuration?: string; gracePeriodDuration?: string };
  prepaidBasePlanType?: { billingPeriodDuration?: string };
  installmentsBasePlanType?: { billingPeriodDuration?: string; committedPaymentsCount?: number };
  regionalConfigs?: Array<{ regionCode?: string; price?: { currencyCode?: string; units?: string; nanos?: number }; newSubscriberAvailability?: boolean }>;
  offerTags?: Array<{ tag?: string }>;
}

interface Subscription {
  productId?: string;
  listings?: Array<{ languageCode?: string; title?: string }>;
  basePlans?: BasePlan[];
  archived?: boolean;
}

interface SubscriptionOffer {
  productId?: string;
  basePlanId?: string;
  offerId?: string;
  state?: string;
  phases?: Array<{ duration?: string; recurrenceCount?: number }>;
  regionalConfigs?: Array<{ regionCode?: string }>;
  offerTags?: Array<{ tag?: string }>;
}

function planType(plan: BasePlan): string {
  if (plan.autoRenewingBasePlanType) return `auto-renewing ${plan.autoRenewingBasePlanType.billingPeriodDuration ?? ''}`.trim();
  if (plan.prepaidBasePlanType) return `prepaid ${plan.prepaidBasePlanType.billingPeriodDuration ?? ''}`.trim();
  if (plan.installmentsBasePlanType) return `installments ${plan.installmentsBasePlanType.billingPeriodDuration ?? ''} × ${plan.installmentsBasePlanType.committedPaymentsCount ?? '?'}`;
  return 'unknown';
}

/** A sample price for the summary: US if present, else the first region. */
function samplePrice(plan: BasePlan): string {
  const configs = plan.regionalConfigs ?? [];
  const sample = configs.find(c => c.regionCode === 'US') ?? configs[0];
  return sample?.price ? `${sample.regionCode}: ${formatMoney(sample.price)}` : '';
}

function summarizeSubscription(sub: Subscription) {
  return {
    product_id: sub.productId ?? '',
    title: sub.listings?.[0]?.title ?? null,
    languages: (sub.listings ?? []).map(l => l.languageCode ?? ''),
    archived: sub.archived ?? false,
    base_plans: (sub.basePlans ?? []).map(plan => ({
      base_plan_id: plan.basePlanId ?? '',
      state: plan.state ?? null,
      type: planType(plan),
      regions: (plan.regionalConfigs ?? []).length,
      sample_price: samplePrice(plan) || null,
      offer_tags: (plan.offerTags ?? []).map(t => t.tag ?? ''),
    })),
  };
}

const stateSchema = (what: string) =>
  z
    .enum(['activate', 'deactivate'])
    .describe(`"activate" makes the ${what} available to new buyers right away; "deactivate" stops new purchases (existing subscribers keep theirs)`);

// =============================================================================
// Read tools
// =============================================================================

export const listSubscriptions = defineTool({
  name: 'play_list_subscriptions',
  title: 'List subscription products',
  group: 'subscriptions',
  description:
    'List an app\'s subscription products with their base plans: ID, state (DRAFT, ACTIVE, INACTIVE), billing period, ' +
    'number of regions and a sample price. Offers (free trials, intro prices) are listed by play_list_subscription_offers; ' +
    'one-time products by play_list_one_time_products. Read one product in full with play_get_subscription.',
  inputSchema: {
    page_size: pageSizeSchema(50, 1000, 'subscriptions'),
    page_token: pageTokenSchema(),
    package_name: packageNameSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const data = await ctx.getClient().get<{ subscriptions?: Subscription[]; nextPageToken?: string }>('publisher', subscriptionsPath(pkg), {
      pageSize: args.page_size,
      pageToken: args.page_token,
    });
    const subs = (data?.subscriptions ?? []).map(summarizeSubscription);
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Subscriptions of \`${pkg}\``, ''];
        if (!subs.length) return [...lines, 'No subscription products.'].join('\n');
        lines.push(
          table(
            ['Product', 'Title', 'Base plan', 'State', 'Billing', 'Regions', 'Sample price'],
            subs.flatMap(s =>
              s.base_plans.length
                ? s.base_plans.map(p => [s.product_id, s.title ?? '', p.base_plan_id, p.state ?? '', p.type, p.regions, p.sample_price ?? ''])
                : [[s.product_id, s.title ?? '', '(no base plans)', '', '', '', '']],
            ),
          ),
        );
        if (data?.nextPageToken) lines.push('', `_More subscriptions: call again with page_token "${data.nextPageToken}"._`);
        return lines.join('\n');
      },
      () => ({ package_name: pkg, count: subs.length, subscriptions: subs, next_page_token: data?.nextPageToken ?? null }),
    );
  },
});

export const getSubscription = defineTool({
  name: 'play_get_subscription',
  title: 'Get a subscription product',
  group: 'subscriptions',
  description:
    'Get one subscription product as Google\'s JSON: listings, tax and compliance settings, and every base plan with its ' +
    'billing period, regional prices and offer tags. Read this before play_update_subscription: an update replaces whole ' +
    'top-level fields, so edit the current value and send it back.',
  inputSchema: { product_id: productIdSchema(), package_name: packageNameSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    return jsonResult(await ctx.getClient().get<Json>('publisher', `${subscriptionsPath(pkg)}/${seg(args.product_id)}`));
  },
});

export const listSubscriptionOffers = defineTool({
  name: 'play_list_subscription_offers',
  title: 'List subscription offers',
  group: 'subscriptions',
  description:
    'List subscription offers (free trials, introductory prices, upgrade and win-back offers) with their state, phases ' +
    'and regions. Leave out product_id for every offer in the app, or base_plan_id for every base plan of one product. ' +
    'play_get_subscription_offer returns one offer in full.',
  inputSchema: {
    product_id: productIdSchema('Only offers of this subscription (default: all subscriptions)').optional(),
    base_plan_id: basePlanIdSchema().optional(),
    page_size: pageSizeSchema(50, 1000, 'offers'),
    page_token: pageTokenSchema(),
    package_name: packageNameSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    if (!args.product_id && args.base_plan_id) throw new InputError('base_plan_id needs product_id.');
    // "-" is Google's wildcard for "every product" / "every base plan".
    const path = `${subscriptionsPath(pkg)}/${args.product_id ? seg(args.product_id) : '-'}/basePlans/${args.base_plan_id ? seg(args.base_plan_id) : '-'}/offers`;
    const data = await ctx.getClient().get<{ subscriptionOffers?: SubscriptionOffer[]; nextPageToken?: string }>('publisher', path, {
      pageSize: args.page_size,
      pageToken: args.page_token,
    });
    const offers = (data?.subscriptionOffers ?? []).map(o => ({
      product_id: o.productId ?? '',
      base_plan_id: o.basePlanId ?? '',
      offer_id: o.offerId ?? '',
      state: o.state ?? null,
      phases: (o.phases ?? []).map(p => `${p.duration ?? '?'}${p.recurrenceCount && p.recurrenceCount > 1 ? ` × ${p.recurrenceCount}` : ''}`),
      regions: (o.regionalConfigs ?? []).length,
      offer_tags: (o.offerTags ?? []).map(t => t.tag ?? ''),
    }));
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## Subscription offers of \`${pkg}\``, ''];
        if (!offers.length) return [...lines, 'No offers.'].join('\n');
        lines.push(table(['Product', 'Base plan', 'Offer', 'State', 'Phases', 'Regions'], offers.map(o => [o.product_id, o.base_plan_id, o.offer_id, o.state ?? '', o.phases.join(' then '), o.regions])));
        if (data?.nextPageToken) lines.push('', `_More offers: call again with page_token "${data.nextPageToken}"._`);
        return lines.join('\n');
      },
      () => ({ package_name: pkg, count: offers.length, offers, next_page_token: data?.nextPageToken ?? null }),
    );
  },
});

export const getSubscriptionOffer = defineTool({
  name: 'play_get_subscription_offer',
  title: 'Get a subscription offer',
  group: 'subscriptions',
  description:
    'Get one subscription offer as Google\'s JSON: phases (duration, recurrence and regional prices), targeting (who is ' +
    'eligible), regional availability, offer tags and state. Read this before play_update_subscription_offer.',
  inputSchema: { product_id: productIdSchema(), base_plan_id: basePlanIdSchema(), offer_id: offerIdSchema(), package_name: packageNameSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    return jsonResult(await ctx.getClient().get<Json>('publisher', offerPath(pkg, args.product_id, args.base_plan_id, args.offer_id)));
  },
});

// =============================================================================
// Write tools (live immediately: no edits, no dry run)
// =============================================================================

export const createSubscription = defineTool({
  name: 'play_create_subscription',
  title: 'Create a subscription product',
  group: 'subscriptions',
  description:
    'Create a subscription product. Its base plans start as DRAFT and can\'t be bought until play_set_base_plan_state ' +
    'activates them. The product ID is permanent. Takes effect immediately (catalog changes have no dry run). Get regional ' +
    'prices and the regions version from play_convert_region_prices.',
  inputSchema: {
    product_id: productIdSchema('ID of the new subscription: lowercase letters, digits, "_" and ".", starting with a letter or digit, e.g. "premium"'),
    subscription: resourceSchema(
      'The Subscription in Google\'s format. listings is required, with the app\'s default language: [{"languageCode":"en-US",' +
        '"title":"Premium","benefits":["No ads"],"description":"..."}]. basePlans: [{"basePlanId":"monthly","autoRenewingBasePlanType":' +
        '{"billingPeriodDuration":"P1M"},"regionalConfigs":[{"regionCode":"US","newSubscriberAvailability":true,"price":{"currencyCode":' +
        '"USD","units":"4","nanos":990000000}}],"otherRegionsConfig":{...}}]. packageName and productId are filled in for you.',
    ),
    regions_version: regionsVersionSchema(),
    package_name: packageNameSchema(),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    if (!Array.isArray(args.subscription.listings) || !args.subscription.listings.length) {
      throw new InputError('subscription.listings is required: at least one listing, including the app\'s default language.');
    }
    const created = await ctx.getClient().request<Json>('publisher', 'POST', subscriptionsPath(pkg), {
      body: { ...args.subscription, packageName: pkg, productId: args.product_id },
      query: { productId: args.product_id, 'regionsVersion.version': args.regions_version },
    });
    return writeResult(`✅ Created subscription **${args.product_id}** for \`${pkg}\`. Its base plans are DRAFT until activated with play_set_base_plan_state.`, created, 'play_get_subscription');
  },
});

export const updateSubscription = defineTool({
  name: 'play_update_subscription',
  title: 'Update a subscription product',
  group: 'subscriptions',
  description:
    'Change a subscription\'s listings, tax settings or base plans (including prices, or adding a base plan). Only the ' +
    'top-level fields in update_mask change, and each is replaced as a whole: read it with play_get_subscription, edit, ' +
    'send the full field back. New prices apply to new subscribers; existing ones keep theirs until ' +
    'play_migrate_base_plan_prices. Takes effect immediately (no dry run).',
  inputSchema: {
    product_id: productIdSchema(),
    subscription: resourceSchema('The fields to write, as play_get_subscription returns them, e.g. {"listings":[...]} or {"basePlans":[...]}. packageName and productId are filled in.'),
    update_mask: updateMaskSchema(),
    regions_version: regionsVersionSchema(),
    allow_missing: z.boolean().default(false).describe('Create the subscription if it doesn\'t exist yet'),
    package_name: packageNameSchema(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const mask = checkUpdateMask(args.update_mask, args.subscription, 'subscription');
    const saved = await ctx.getClient().request<Json>('publisher', 'PATCH', `${subscriptionsPath(pkg)}/${seg(args.product_id)}`, {
      body: { ...args.subscription, packageName: pkg, productId: args.product_id },
      query: { updateMask: mask, 'regionsVersion.version': args.regions_version, allowMissing: args.allow_missing || undefined },
    });
    return writeResult(`✅ Updated ${mask} of subscription **${args.product_id}** (\`${pkg}\`).`, saved, 'play_get_subscription');
  },
});

export const setBasePlanState = defineTool({
  name: 'play_set_base_plan_state',
  title: 'Activate or deactivate a base plan',
  group: 'subscriptions',
  description:
    'Activate a base plan (buyable in the app right away) or deactivate it (no new subscribers; existing ones keep theirs). ' +
    'A base plan that was ever active can only be deactivated, never deleted. Check its prices with play_get_subscription ' +
    'before activating.',
  inputSchema: { product_id: productIdSchema(), base_plan_id: basePlanIdSchema(), state: stateSchema('base plan'), package_name: packageNameSchema() },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const saved = await ctx.getClient().request<Subscription>('publisher', 'POST', `${basePlanPath(pkg, args.product_id, args.base_plan_id)}:${args.state}`, {
      body: { packageName: pkg, productId: args.product_id, basePlanId: args.base_plan_id },
    });
    const plan = saved?.basePlans?.find(p => p.basePlanId === args.base_plan_id);
    return textResult(`✅ Base plan **${args.base_plan_id}** of subscription **${args.product_id}** is now ${plan?.state ?? (args.state === 'activate' ? 'ACTIVE' : 'INACTIVE')} (\`${pkg}\`).`);
  },
});

export const createSubscriptionOffer = defineTool({
  name: 'play_create_subscription_offer',
  title: 'Create a subscription offer',
  group: 'subscriptions',
  description:
    'Create an offer on an auto-renewing base plan: a free trial, an introductory price, or an upgrade or win-back offer. ' +
    'It starts as DRAFT and isn\'t shown until play_set_subscription_offer_state activates it. Takes effect immediately ' +
    '(no dry run).',
  inputSchema: {
    product_id: productIdSchema(),
    base_plan_id: basePlanIdSchema(),
    offer_id: offerIdSchema(),
    offer: resourceSchema(
      'The SubscriptionOffer in Google\'s format. phases (1 or 2, in order) is required, e.g. [{"duration":"P7D","recurrenceCount":1,' +
        '"regionalConfigs":[{"regionCode":"US","free":{}}]}] for a free trial (or price / relativeDiscount / absoluteDiscount for an ' +
        'intro price). regionalConfigs is required: [{"regionCode":"US","newSubscriberAvailability":true}]. targeting sets eligibility. ' +
        'The IDs and packageName are filled in.',
    ),
    regions_version: regionsVersionSchema(),
    package_name: packageNameSchema(),
  },
  annotations: WRITE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const created = await ctx.getClient().request<Json>('publisher', 'POST', `${basePlanPath(pkg, args.product_id, args.base_plan_id)}/offers`, {
      body: { ...args.offer, packageName: pkg, productId: args.product_id, basePlanId: args.base_plan_id, offerId: args.offer_id },
      query: { offerId: args.offer_id, 'regionsVersion.version': args.regions_version },
    });
    return writeResult(`✅ Created offer **${args.offer_id}** on ${args.product_id}/${args.base_plan_id} (\`${pkg}\`). It is DRAFT until activated with play_set_subscription_offer_state.`, created, 'play_get_subscription_offer');
  },
});

export const updateSubscriptionOffer = defineTool({
  name: 'play_update_subscription_offer',
  title: 'Update a subscription offer',
  group: 'subscriptions',
  description:
    'Change an offer\'s phases, targeting, regional availability or tags. Only the top-level fields in update_mask change, ' +
    'each replaced as a whole: read it with play_get_subscription_offer first. Applies to new subscribers; people already ' +
    'in the offer keep its old terms. Takes effect immediately (no dry run).',
  inputSchema: {
    product_id: productIdSchema(),
    base_plan_id: basePlanIdSchema(),
    offer_id: offerIdSchema(),
    offer: resourceSchema('The fields to write, as play_get_subscription_offer returns them, e.g. {"phases":[...]}. The IDs and packageName are filled in.'),
    update_mask: updateMaskSchema(),
    regions_version: regionsVersionSchema(),
    allow_missing: z.boolean().default(false).describe('Create the offer if it doesn\'t exist yet'),
    package_name: packageNameSchema(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const mask = checkUpdateMask(args.update_mask, args.offer, 'offer');
    const saved = await ctx.getClient().request<Json>('publisher', 'PATCH', offerPath(pkg, args.product_id, args.base_plan_id, args.offer_id), {
      body: { ...args.offer, packageName: pkg, productId: args.product_id, basePlanId: args.base_plan_id, offerId: args.offer_id },
      query: { updateMask: mask, 'regionsVersion.version': args.regions_version, allowMissing: args.allow_missing || undefined },
    });
    return writeResult(`✅ Updated ${mask} of offer **${args.offer_id}** (${args.product_id}/${args.base_plan_id}, \`${pkg}\`).`, saved, 'play_get_subscription_offer');
  },
});

export const setSubscriptionOfferState = defineTool({
  name: 'play_set_subscription_offer_state',
  title: 'Activate or deactivate a subscription offer',
  group: 'subscriptions',
  description:
    'Activate or deactivate a subscription offer. An active offer is shown only while its base plan is active too. An ' +
    'offer that was ever active can only be deactivated, never deleted.',
  inputSchema: { product_id: productIdSchema(), base_plan_id: basePlanIdSchema(), offer_id: offerIdSchema(), state: stateSchema('offer'), package_name: packageNameSchema() },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const saved = await ctx.getClient().request<SubscriptionOffer>('publisher', 'POST', `${offerPath(pkg, args.product_id, args.base_plan_id, args.offer_id)}:${args.state}`, {
      body: { packageName: pkg, productId: args.product_id, basePlanId: args.base_plan_id, offerId: args.offer_id },
    });
    return textResult(`✅ Offer **${args.offer_id}** (${args.product_id}/${args.base_plan_id}) is now ${saved?.state ?? (args.state === 'activate' ? 'ACTIVE' : 'INACTIVE')} (\`${pkg}\`).`);
  },
});

export const migrateBasePlanPrices = defineTool({
  name: 'play_migrate_base_plan_prices',
  title: 'Move existing subscribers to the current price',
  group: 'subscriptions',
  description:
    'Move existing subscribers of a base plan from their old (legacy) price to the current price, per region. Google ' +
    'emails every affected subscriber; for an opt-in price increase it cancels those who don\'t accept. Can\'t be undone. ' +
    'Set the new price with play_update_subscription first. Only subscribers who joined before ' +
    'oldestAllowedPriceVersionTime move.',
  inputSchema: {
    product_id: productIdSchema(),
    base_plan_id: basePlanIdSchema(),
    regional_price_migrations: z
      .array(
        z.object({
          regionCode: z.string().regex(/^[A-Z]{2}$/, 'Two-letter region code').describe('Region, e.g. "US"'),
          oldestAllowedPriceVersionTime: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/, 'RFC 3339 UTC time, e.g. 2026-01-01T00:00:00Z')
            .describe('Subscribers on price versions older than this move to the current price, e.g. "2026-01-01T00:00:00Z"'),
          priceIncreaseType: z
            .enum(['PRICE_INCREASE_TYPE_OPT_IN', 'PRICE_INCREASE_TYPE_OPT_OUT'])
            .optional()
            .describe('For an increase: OPT_IN (default; cancels those who don\'t accept) or OPT_OUT (applies unless they cancel; only some regions)'),
        }),
      )
      .min(1)
      .max(200)
      .describe('One entry per region to migrate'),
    regions_version: regionsVersionSchema(),
    package_name: packageNameSchema(),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'POST', `${basePlanPath(pkg, args.product_id, args.base_plan_id)}:migratePrices`, {
      body: {
        packageName: pkg,
        productId: args.product_id,
        basePlanId: args.base_plan_id,
        regionalPriceMigrations: args.regional_price_migrations,
        regionsVersion: { version: args.regions_version },
      },
    });
    return textResult(
      `✅ Price migration started for ${args.product_id}/${args.base_plan_id} (\`${pkg}\`) in ${args.regional_price_migrations
        .map(r => cell(r.regionCode))
        .join(', ')}. Google notifies the affected subscribers.`,
    );
  },
});

export const deleteSubscription = defineTool({
  name: 'play_delete_subscription',
  title: 'Delete a subscription product',
  group: 'subscriptions',
  description:
    'Delete a subscription product. Google only allows this while it has never had an active base plan; after that, take ' +
    'it off sale with play_set_base_plan_state instead. Can\'t be undone.',
  inputSchema: { product_id: productIdSchema(), package_name: packageNameSchema() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'DELETE', `${subscriptionsPath(pkg)}/${seg(args.product_id)}`);
    return textResult(`🗑️ Deleted subscription **${args.product_id}** (\`${pkg}\`).`);
  },
});

export const deleteBasePlan = defineTool({
  name: 'play_delete_base_plan',
  title: 'Delete a draft base plan',
  group: 'subscriptions',
  description:
    'Delete a base plan from a subscription. Only DRAFT base plans can be deleted; one that was ever active can only be ' +
    'deactivated with play_set_base_plan_state. Can\'t be undone.',
  inputSchema: { product_id: productIdSchema(), base_plan_id: basePlanIdSchema(), package_name: packageNameSchema() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'DELETE', basePlanPath(pkg, args.product_id, args.base_plan_id));
    return textResult(`🗑️ Deleted base plan **${args.base_plan_id}** of ${args.product_id} (\`${pkg}\`).`);
  },
});

export const deleteSubscriptionOffer = defineTool({
  name: 'play_delete_subscription_offer',
  title: 'Delete a draft subscription offer',
  group: 'subscriptions',
  description:
    'Delete a subscription offer. Only DRAFT offers can be deleted; one that was ever active can only be deactivated with ' +
    'play_set_subscription_offer_state. Can\'t be undone.',
  inputSchema: { product_id: productIdSchema(), base_plan_id: basePlanIdSchema(), offer_id: offerIdSchema(), package_name: packageNameSchema() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'DELETE', offerPath(pkg, args.product_id, args.base_plan_id, args.offer_id));
    return textResult(`🗑️ Deleted offer **${args.offer_id}** of ${args.product_id}/${args.base_plan_id} (\`${pkg}\`).`);
  },
});

export const subscriptionTools = [
  listSubscriptions,
  getSubscription,
  listSubscriptionOffers,
  getSubscriptionOffer,
  createSubscription,
  updateSubscription,
  setBasePlanState,
  createSubscriptionOffer,
  updateSubscriptionOffer,
  setSubscriptionOfferState,
  migrateBasePlanPrices,
  deleteSubscription,
  deleteBasePlan,
  deleteSubscriptionOffer,
];
