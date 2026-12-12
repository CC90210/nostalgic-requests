import Stripe from 'stripe';

let stripeInstance: Stripe | null = null;

export function getStripe(): Stripe {
  if (stripeInstance) {
    return stripeInstance;
  }

  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

  if (!stripeSecretKey) {
    throw new Error('Missing STRIPE_SECRET_KEY environment variable.');
  }

  stripeInstance = new Stripe(stripeSecretKey, {
    apiVersion: '2023-10-16' as any,
    // The app runs on Cloudflare Workers. Stripe's default client is built on
    // Node's https module, and in the Workers runtime its requests never
    // complete: the runtime cancels them as hung, so every checkout and payout
    // setup that reached Stripe failed with a 500. The fetch client uses the
    // runtime's own fetch. (Webhook signature checks make no network call and
    // were never affected.)
    httpClient: Stripe.createFetchHttpClient(),
  });

  return stripeInstance;
}

// Legacy export for compatibility
export const stripe = new Proxy({} as Stripe, {
  get(_, prop) {
    const client = getStripe();
    const value = (client as any)[prop];
    if (typeof value === 'function') {
      return value.bind(client);
    }
    return value;
  },
});
