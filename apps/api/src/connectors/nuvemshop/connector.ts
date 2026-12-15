import { lookupChannelAttributeSpecs } from '../../catalog/channel-attributes.js';
import { receiveCatalogWebhook, refuseStock } from '../strategy/catalog-mode.js';
import {
  HubSeoInput,
  IncomingWebhook,
  ListingBatchReader,
  ListingDraft,
  ListingResult,
  MarketplaceConnector,
  MarketplaceListing,
  MasterProduct,
  RemoteListing,
  SeoPushResult,
  StockUpdate,
  StockUpdateResult,
  WebhookReceipt,
} from '../strategy/types.js';
import { buildNuvemshopDraft } from './nuvemshop-draft.js';
import { createNuvemshopBatchReader, fetchNuvemshopListing } from './nuvemshop-listing.js';
import { createNuvemshopListing } from './nuvemshop-publish.js';
import { buildChannelSeo, pushSeoToNuvemshop } from './nuvemshop-seo.js';

export class NuvemshopMarketplaceConnector implements MarketplaceConnector {
  readonly id = 'nuvemshop';

  async getCategoryAttributes(channelCategoryId: string) {
    return lookupChannelAttributeSpecs('nuvemshop', channelCategoryId).attributes;
  }

  async searchListings(): Promise<RemoteListing[]> {
    return [];
  }

  async fetchListings(product: MasterProduct): Promise<MarketplaceListing | null> {
    if (process.env.VITEST === 'true') return null;
    return fetchNuvemshopListing(product);
  }

  async createListing(draft: ListingDraft): Promise<ListingResult> {
    return createNuvemshopListing(draft);
  }

  async updateStock(update: StockUpdate): Promise<StockUpdateResult> {
    return refuseStock(update);
  }

  async receiveWebhook(event: IncomingWebhook): Promise<WebhookReceipt> {
    return receiveCatalogWebhook(event);
  }

  async buildListingDraft(productId: string): Promise<ListingDraft | null> {
    return buildNuvemshopDraft(productId);
  }

  async createBatchReader(): Promise<ListingBatchReader | null> {
    return createNuvemshopBatchReader();
  }

  /** seo_title/seo_description/tags só se vazios na Nuvemshop; handle nunca (anúncio publicado). */
  async pushSeo(listingId: string, hubSeo: HubSeoInput): Promise<SeoPushResult> {
    const seo = buildChannelSeo(hubSeo);
    if (!seo) return { status: 'skipped', sent: [], kept: [], reason: 'Produto sem SEO no HUB.' };
    return pushSeoToNuvemshop(listingId, seo);
  }
}
