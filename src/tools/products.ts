/**
 * One-time products (in-app purchases), their purchase options and offers, and
 * regional price conversion (Play monetization API).
 * (From OrellBuehler/play-console-mcp v0.6.1, MIT; see NOTICE.)
 *
 * Like subscriptions, catalog changes take effect immediately (no edits, no dry
 * run), need Google's regions version, and replace each field named in
 * update_mask as a whole. Legacy "managed products" appear here too.
 */

import { z } from 'zod';
import { appPath, seg } from '../google/client.js';
import { InputError } from '../google/errors.js';
import { formatMoney, table } from '../utils/format.js';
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
  writeResult,
} from './shared.js';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,149}$/;
const productIdSchema = (description = 'One-time product ID, e.g. "coins_100" (play_list_one_time_products lists them)') =>
  z.string().trim().regex(ID_PATTERN, 'Letters, digits, "_", "." and "-" only').describe(description);
const purchaseOptionIdSchema = () => z.string().trim().regex(ID_PATTERN, 'Letters, digits and "-" only').describe('Purchase option ID within the product, e.g. "buy"');
const offerIdSchema = (description = 'Offer ID within the purchase option') => z.string().trim().regex(ID_PATTERN, 'Letters, digits and "-" only').describe(description);

const productsPath = (pkg: string) => `${appPath(pkg)}/oneTimeProducts`;
const offersPath = (pkg: string, productId: string, purchaseOptionId: string) =>
  `${productsPath(pkg)}/${seg(productId)}/purchaseOptions/${seg(purchaseOptionId)}/offers`;

type Json = Record<string, unknown>;

interface PurchaseOption {
  purchaseOptionId?: string;
  state?: string;
  buyOption?: unknown;
  rentOption?: unknown;
  regionalPricingAndAvailabilityConfigs?: Array<{ regionCode?: string; price?: { currencyCode?: string; units?: string; nanos?: number }; availability?: string }>;
}

interface OneTimeProduct {
  productId?: string;
  listings?: Array<{ languageCode?: string; title?: string }>;
  purchaseOptions?: PurchaseOption[];
}

interface OneTimeProductOffer {
  productId?: string;
  purchaseOptionId?: string;
  offerId?: string;
  state?: string;
  discountedOffer?: { startTime?: string; endTime?: string };
  preOrderOffer?: unknown;
  gameRewardOffer?: unknown;
  regionalPricingAndAvailabilityConfigs?: unknown[];
}

function samplePrice(option: PurchaseOption): string {
  const configs = option.regionalPricingAndAvailabilityConfigs ?? [];
  const sample = configs.find(c => c.regionCode === 'US') ?? configs[0];
  return sample?.price ? `${sample.regionCode}: ${formatMoney(sample.price)}` : '';
}

/** "4.99" + "usd" → Google Money { currencyCode: "USD", units: "4", nanos: 990000000 }. */
export function toMoney(amount: string, currencyCode: string) {
  const match = /^(\d{1,12})(?:\.(\d{1,9}))?$/.exec(amount.trim());
  if (!match) throw new InputError(`Invalid amount "${amount}": use a plain decimal such as "4.99".`);
  return { currencyCode: currencyCode.toUpperCase(), units: match[1], nanos: Number((match[2] ?? '').padEnd(9, '0')) };
}

// =============================================================================
// Read tools
// =============================================================================

export const listOneTimeProducts = defineTool({
  name: 'play_list_one_time_products',
  title: 'List one-time products',
  group: 'products',
  description:
    'List an app\'s one-time products (in-app items bought once, including legacy managed products) with their purchase ' +
    'options: ID, state (DRAFT, ACTIVE, INACTIVE...), buy or rent, number of regions and a sample price. Read one product in ' +
    'full with play_get_one_time_product; subscriptions are listed by play_list_subscriptions.',
  inputSchema: {
    page_size: pageSizeSchema(50, 1000, 'products'),
    page_token: pageTokenSchema(),
    package_name: packageNameSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const data = await ctx.getClient().get<{ oneTimeProducts?: OneTimeProduct[]; nextPageToken?: string }>('publisher', productsPath(pkg), {
      pageSize: args.page_size,
      pageToken: args.page_token,
    });
    const products = (data?.oneTimeProducts ?? []).map(p => ({
      product_id: p.productId ?? '',
      title: p.listings?.[0]?.title ?? null,
      languages: (p.listings ?? []).map(l => l.languageCode ?? ''),
      purchase_options: (p.purchaseOptions ?? []).map(o => ({
        purchase_option_id: o.purchaseOptionId ?? '',
        state: o.state ?? null,
        type: o.rentOption ? 'rent' : 'buy',
        regions: (o.regionalPricingAndAvailabilityConfigs ?? []).length,
        sample_price: samplePrice(o) || null,
      })),
    }));
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## One-time products of \`${pkg}\``, ''];
        if (!products.length) return [...lines, 'No one-time products.'].join('\n');
        lines.push(
          table(
            ['Product', 'Title', 'Purchase option', 'State', 'Type', 'Regions', 'Sample price'],
            products.flatMap(p =>
              p.purchase_options.length
                ? p.purchase_options.map(o => [p.product_id, p.title ?? '', o.purchase_option_id, o.state ?? '', o.type, o.regions, o.sample_price ?? ''])
                : [[p.product_id, p.title ?? '', '(none)', '', '', '', '']],
            ),
          ),
        );
        if (data?.nextPageToken) lines.push('', `_More products: call again with page_token "${data.nextPageToken}"._`);
        return lines.join('\n');
      },
      () => ({ package_name: pkg, count: products.length, one_time_products: products, next_page_token: data?.nextPageToken ?? null }),
    );
  },
});

export const getOneTimeProduct = defineTool({
  name: 'play_get_one_time_product',
  title: 'Get a one-time product',
  group: 'products',
  description:
    'Get one one-time product as Google\'s JSON: listings, tax and compliance settings, offer tags, regions version and ' +
    'every purchase option with its regional prices. Read this before play_update_one_time_product: an update replaces ' +
    'whole top-level fields.',
  inputSchema: { product_id: productIdSchema(), package_name: packageNameSchema() },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    return jsonResult(await ctx.getClient().get<Json>('publisher', `${productsPath(pkg)}/${seg(args.product_id)}`));
  },
});

export const listOneTimeProductOffers = defineTool({
  name: 'play_list_one_time_product_offers',
  title: 'List one-time product offers',
  group: 'products',
  description:
    'List offers on one-time products: discounts, pre-orders and game rewards, with their state and dates. Leave out ' +
    'product_id for every offer in the app, or purchase_option_id for every option of one product.',
  inputSchema: {
    product_id: productIdSchema('Only offers of this product (default: all products)').optional(),
    purchase_option_id: purchaseOptionIdSchema().optional(),
    page_size: pageSizeSchema(50, 1000, 'offers'),
    page_token: pageTokenSchema(),
    package_name: packageNameSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    if (!args.product_id && args.purchase_option_id) throw new InputError('purchase_option_id needs product_id.');
    // "-" is Google's wildcard for "every product" / "every purchase option".
    const path = `${productsPath(pkg)}/${args.product_id ? seg(args.product_id) : '-'}/purchaseOptions/${args.purchase_option_id ? seg(args.purchase_option_id) : '-'}/offers`;
    const data = await ctx.getClient().get<{ oneTimeProductOffers?: OneTimeProductOffer[]; nextPageToken?: string }>('publisher', path, {
      pageSize: args.page_size,
      pageToken: args.page_token,
    });
    const offers = (data?.oneTimeProductOffers ?? []).map(o => ({
      product_id: o.productId ?? '',
      purchase_option_id: o.purchaseOptionId ?? '',
      offer_id: o.offerId ?? '',
      state: o.state ?? null,
      type: o.discountedOffer ? 'discount' : o.preOrderOffer ? 'pre-order' : o.gameRewardOffer ? 'game reward' : 'unknown',
      starts: o.discountedOffer?.startTime ?? null,
      ends: o.discountedOffer?.endTime ?? null,
      regions: (o.regionalPricingAndAvailabilityConfigs ?? []).length,
    }));
    return formatResult(
      args.response_format,
      () => {
        const lines = [`## One-time product offers of \`${pkg}\``, ''];
        if (!offers.length) return [...lines, 'No offers.'].join('\n');
        lines.push(table(['Product', 'Option', 'Offer', 'Type', 'State', 'Starts', 'Ends', 'Regions'], offers.map(o => [o.product_id, o.purchase_option_id, o.offer_id, o.type, o.state ?? '', o.starts ?? '', o.ends ?? '', o.regions])));
        if (data?.nextPageToken) lines.push('', `_More offers: call again with page_token "${data.nextPageToken}"._`);
        return lines.join('\n');
      },
      () => ({ package_name: pkg, count: offers.length, offers, next_page_token: data?.nextPageToken ?? null }),
    );
  },
});

export const convertRegionPrices = defineTool({
  name: 'play_convert_region_prices',
  title: 'Convert a price into local prices',
  group: 'products',
  description:
    'Convert one price (before tax) into local prices for every region Google Play sells in, using today\'s exchange rates ' +
    'and local pricing patterns (e.g. .99 endings). Calculates only; nothing is saved. Shows the price and tax per region ' +
    'and the regions version that every catalog write needs. Use response_format "json" for Google\'s full answer, to copy ' +
    'prices into a product.',
  inputSchema: {
    amount: z.string().trim().regex(/^\d{1,12}(\.\d{1,9})?$/, 'A plain decimal such as "4.99"').describe('Price before tax, e.g. "4.99"'),
    currency_code: z.string().trim().regex(/^[A-Za-z]{3}$/, 'A three-letter currency code').describe('ISO 4217 currency of amount, e.g. "USD" or "MYR"'),
    product_tax_category_code: z.string().trim().min(1).max(100).optional().describe('The product\'s tax category code, if it has one, so the right tax rules apply'),
    package_name: packageNameSchema(),
    response_format: responseFormatSchema(),
  },
  annotations: READ_ONLY,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const price = toMoney(args.amount, args.currency_code);
    const data = await ctx.getClient().request<ConvertedPrices>('publisher', 'POST', `${appPath(pkg)}/pricing:convertRegionPrices`, {
      readOnly: true,
      body: { price, ...(args.product_tax_category_code ? { productTaxCategoryCode: args.product_tax_category_code } : {}) },
    });
    return formatResult(
      args.response_format,
      () => {
        const regions = Object.values(data?.convertedRegionPrices ?? {}).sort((a, b) => (a.regionCode ?? '').localeCompare(b.regionCode ?? ''));
        const other = data?.convertedOtherRegionsPrice;
        const lines = [
          `## ${formatMoney(price)} in local prices (\`${pkg}\`)`,
          '',
          `_Regions version **${data?.regionVersion?.version ?? 'unknown'}**: pass it as regions_version when saving prices. ` +
            'Prices are before tax, rounded to each region\'s pricing patterns. Nothing was saved._',
          '',
        ];
        lines.push(
          regions.length
            ? table(['Region', 'Price', 'Tax'], regions.map(r => [r.regionCode ?? '', formatMoney(r.price), formatMoney(r.taxAmount)]))
            : 'Google returned no regional prices.',
        );
        if (other?.usdPrice || other?.eurPrice) {
          lines.push('', `**Other regions** (new ones Google may add): ${[formatMoney(other.usdPrice), formatMoney(other.eurPrice)].filter(Boolean).join(' / ')}`);
        }
        return lines.join('\n');
      },
      () => ({ package_name: pkg, ...(data ?? {}) }),
    );
  },
});

type Money = { currencyCode?: string; units?: string; nanos?: number };

/** Google's answer to pricing:convertRegionPrices. */
interface ConvertedPrices {
  convertedRegionPrices?: Record<string, { regionCode?: string; price?: Money; taxAmount?: Money }>;
  convertedOtherRegionsPrice?: { usdPrice?: Money; eurPrice?: Money };
  regionVersion?: { version?: string };
}

// =============================================================================
// Write tools (live immediately: no edits, no dry run)
// =============================================================================

export const updateOneTimeProduct = defineTool({
  name: 'play_update_one_time_product',
  title: 'Create or update a one-time product',
  group: 'products',
  description:
    'Create (allow_missing) or change a one-time product: listings, tax settings, tags or purchase options with prices. ' +
    'Only the top-level fields in update_mask change, each replaced as a whole: read the product with ' +
    'play_get_one_time_product, edit, send the full field back. New purchase options start as DRAFT. A price change on an ' +
    'active option reaches buyers immediately (no dry run).',
  inputSchema: {
    product_id: productIdSchema('Product ID, e.g. "coins_100". New IDs: lowercase letters, digits, "_" and ".", starting with a letter or digit.'),
    product: resourceSchema(
      'The OneTimeProduct fields to write, as play_get_one_time_product returns them. A new product needs listings ' +
        '[{"languageCode":"en-US","title":"100 coins","description":"..."}] and purchaseOptions [{"purchaseOptionId":"buy",' +
        '"buyOption":{"legacyCompatible":true},"regionalPricingAndAvailabilityConfigs":[{"regionCode":"US","availability":"AVAILABLE",' +
        '"price":{"currencyCode":"USD","units":"0","nanos":990000000}}]}]. packageName and productId are filled in.',
    ),
    update_mask: updateMaskSchema(),
    regions_version: regionsVersionSchema(),
    allow_missing: z.boolean().default(false).describe('Create the product if it doesn\'t exist yet'),
    package_name: packageNameSchema(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const mask = checkUpdateMask(args.update_mask, args.product, 'product');
    // Google's path for this method is lower-case "onetimeproducts" (list/get use "oneTimeProducts").
    const saved = await ctx.getClient().request<Json>('publisher', 'PATCH', `${appPath(pkg)}/onetimeproducts/${seg(args.product_id)}`, {
      body: { ...args.product, packageName: pkg, productId: args.product_id },
      query: { updateMask: mask, 'regionsVersion.version': args.regions_version, allowMissing: args.allow_missing || undefined },
    });
    return writeResult(`✅ Saved ${mask} of one-time product **${args.product_id}** (\`${pkg}\`).`, saved, 'play_get_one_time_product');
  },
});

export const setPurchaseOptionState = defineTool({
  name: 'play_set_purchase_option_state',
  title: 'Put a purchase option on or off sale',
  group: 'products',
  description:
    'Activate a purchase option of a one-time product (buyable right away at its prices: check them with ' +
    'play_get_one_time_product first) or deactivate it (off sale; buyers keep what they bought).',
  inputSchema: {
    product_id: productIdSchema(),
    purchase_option_id: purchaseOptionIdSchema(),
    state: z.enum(['activate', 'deactivate']).describe('"activate" puts the option on sale, "deactivate" takes it off sale'),
    package_name: packageNameSchema(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const request = { packageName: pkg, productId: args.product_id, purchaseOptionId: args.purchase_option_id };
    const data = await ctx.getClient().request<{ oneTimeProducts?: OneTimeProduct[] }>(
      'publisher',
      'POST',
      `${productsPath(pkg)}/${seg(args.product_id)}/purchaseOptions:batchUpdateStates`,
      { body: { requests: [args.state === 'activate' ? { activatePurchaseOptionRequest: request } : { deactivatePurchaseOptionRequest: request }] } },
    );
    const option = data?.oneTimeProducts?.[0]?.purchaseOptions?.find(o => o.purchaseOptionId === args.purchase_option_id);
    return textResult(`✅ Purchase option **${args.purchase_option_id}** of ${args.product_id} is now ${option?.state ?? (args.state === 'activate' ? 'ACTIVE' : 'INACTIVE')} (\`${pkg}\`).`);
  },
});

export const updateOneTimeProductOffer = defineTool({
  name: 'play_update_one_time_product_offer',
  title: 'Create or update a one-time product offer',
  group: 'products',
  description:
    'Create (allow_missing) or change an offer on a purchase option: a discount, a pre-order or a game reward. Only the ' +
    'top-level fields in update_mask change, each replaced as a whole. A new offer starts as DRAFT until ' +
    'play_set_one_time_product_offer_state activates it. Takes effect immediately (no dry run).',
  inputSchema: {
    product_id: productIdSchema(),
    purchase_option_id: purchaseOptionIdSchema(),
    offer_id: offerIdSchema('Offer ID. New IDs: lowercase letters, digits and "-", starting with a letter or digit.'),
    offer: resourceSchema(
      'The OneTimeProductOffer fields to write, as play_list_one_time_product_offers returns them. Exactly one type: ' +
        'discountedOffer {"startTime","endTime","redemptionLimit"}, preOrderOffer or gameRewardOffer. ' +
        'regionalPricingAndAvailabilityConfigs: one entry per region, e.g. {"regionCode":"US","availability":"AVAILABLE",' +
        '"relativeDiscount":0.2}. The IDs and packageName are filled in.',
    ),
    update_mask: updateMaskSchema(),
    regions_version: regionsVersionSchema(),
    allow_missing: z.boolean().default(false).describe('Create the offer if it doesn\'t exist yet'),
    package_name: packageNameSchema(),
  },
  annotations: UPDATE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const mask = checkUpdateMask(args.update_mask, args.offer, 'offer');
    const data = await ctx.getClient().request<{ oneTimeProductOffers?: Json[] }>('publisher', 'POST', `${offersPath(pkg, args.product_id, args.purchase_option_id)}:batchUpdate`, {
      body: {
        requests: [
          {
            oneTimeProductOffer: { ...args.offer, packageName: pkg, productId: args.product_id, purchaseOptionId: args.purchase_option_id, offerId: args.offer_id },
            updateMask: mask,
            regionsVersion: { version: args.regions_version },
            ...(args.allow_missing ? { allowMissing: true } : {}),
          },
        ],
      },
    });
    return writeResult(`✅ Saved ${mask} of offer **${args.offer_id}** (${args.product_id}/${args.purchase_option_id}, \`${pkg}\`).`, data?.oneTimeProductOffers?.[0] ?? data);
  },
});

export const setOneTimeProductOfferState = defineTool({
  name: 'play_set_one_time_product_offer_state',
  title: 'Activate, deactivate or cancel a product offer',
  group: 'products',
  description:
    'Activate an offer on a one-time product (available to eligible buyers), deactivate a discount or game-reward offer, ' +
    'or cancel a pre-order offer, which also cancels every pending pre-order placed through it and can\'t be undone.',
  inputSchema: {
    product_id: productIdSchema(),
    purchase_option_id: purchaseOptionIdSchema(),
    offer_id: offerIdSchema(),
    state: z
      .enum(['activate', 'deactivate', 'cancel'])
      .describe('"activate", "deactivate" (discounts and game rewards) or "cancel" (pre-orders; also cancels pending pre-orders)'),
    package_name: packageNameSchema(),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    const saved = await ctx.getClient().request<OneTimeProductOffer>('publisher', 'POST', `${offersPath(pkg, args.product_id, args.purchase_option_id)}/${seg(args.offer_id)}:${args.state}`, {
      body: { packageName: pkg, productId: args.product_id, purchaseOptionId: args.purchase_option_id, offerId: args.offer_id },
    });
    return textResult(`✅ Offer **${args.offer_id}** (${args.product_id}/${args.purchase_option_id}) is now ${saved?.state ?? args.state} (\`${pkg}\`).`);
  },
});

export const deleteOneTimeProduct = defineTool({
  name: 'play_delete_one_time_product',
  title: 'Delete a one-time product',
  group: 'products',
  description:
    'Delete a one-time product with all its purchase options and offers; it can no longer be bought. Can\'t be undone: to ' +
    'take a product off sale, prefer play_set_purchase_option_state.',
  inputSchema: { product_id: productIdSchema(), package_name: packageNameSchema() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'DELETE', `${productsPath(pkg)}/${seg(args.product_id)}`);
    return textResult(`🗑️ Deleted one-time product **${args.product_id}** (\`${pkg}\`).`);
  },
});

export const deletePurchaseOption = defineTool({
  name: 'play_delete_purchase_option',
  title: 'Delete a purchase option',
  group: 'products',
  description:
    'Delete a purchase option from a one-time product. It fails while the option still has offers, unless force is true ' +
    '(then those offers are deleted too). Can\'t be undone.',
  inputSchema: {
    product_id: productIdSchema(),
    purchase_option_id: purchaseOptionIdSchema(),
    force: z.boolean().default(false).describe('Also delete the option\'s offers instead of failing'),
    package_name: packageNameSchema(),
  },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'POST', `${productsPath(pkg)}/${seg(args.product_id)}/purchaseOptions:batchDelete`, {
      body: { requests: [{ packageName: pkg, productId: args.product_id, purchaseOptionId: args.purchase_option_id, ...(args.force ? { force: true } : {}) }] },
    });
    return textResult(`🗑️ Deleted purchase option **${args.purchase_option_id}** of ${args.product_id} (\`${pkg}\`).`);
  },
});

export const deleteOneTimeProductOffer = defineTool({
  name: 'play_delete_one_time_product_offer',
  title: 'Delete a one-time product offer',
  group: 'products',
  description:
    'Delete an offer from a purchase option. Can\'t be undone; to end an offer but keep its record, use ' +
    'play_set_one_time_product_offer_state.',
  inputSchema: { product_id: productIdSchema(), purchase_option_id: purchaseOptionIdSchema(), offer_id: offerIdSchema(), package_name: packageNameSchema() },
  annotations: DESTRUCTIVE,
  async handler(args, ctx) {
    const pkg = resolvePackage(ctx, args.package_name);
    await ctx.getClient().request('publisher', 'POST', `${offersPath(pkg, args.product_id, args.purchase_option_id)}:batchDelete`, {
      body: { requests: [{ packageName: pkg, productId: args.product_id, purchaseOptionId: args.purchase_option_id, offerId: args.offer_id }] },
    });
    return textResult(`🗑️ Deleted offer **${args.offer_id}** of ${args.product_id}/${args.purchase_option_id} (\`${pkg}\`).`);
  },
});

export const productTools = [
  listOneTimeProducts,
  getOneTimeProduct,
  listOneTimeProductOffers,
  convertRegionPrices,
  updateOneTimeProduct,
  setPurchaseOptionState,
  updateOneTimeProductOffer,
  setOneTimeProductOfferState,
  deleteOneTimeProduct,
  deletePurchaseOption,
  deleteOneTimeProductOffer,
];
