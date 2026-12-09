/**
 * The product's domain, written once. Every address and URL this app uses by default is built from
 * it; backend does the same from its own `APP_DOMAIN`.
 *
 * Isomorphic (no `server-only`): the email template, which the composer's preview renders in the
 * browser, reads it too.
 */
export const APP_DOMAIN = "powerinterviewai.com";

export const SITE_URL = `https://www.${APP_DOMAIN}`;

/** The support inbox: the email footer's Support link and every send's default Reply-To. */
export const SUPPORT_EMAIL = `support@${APP_DOMAIN}`;

/**
 * Campaigns' default sender, on a subdomain of its own so complaints about marketing mail stay
 * apart from the reputation of backend's transactional mail on the main domain.
 */
export const MARKETING_FROM_ADDRESS = `noreply@marketing.${APP_DOMAIN}`;
