export const COMPASS_PARENT_GA_MEASUREMENT_ID = "G-EHKJ8B8N0Y" as const;
/**
 * Production hosts. yuto-matsui.com is served by its own repository since
 * 2026-11-15; it stays here because rolling that cutover back serves it from
 * this build again, and its visitors must still be counted then.
 */
export const ANALYTICS_HOSTNAMES = ["compass-official.pages.dev", "yuto-matsui.com"];

/**
 * Starts GA4 only for visitors of the production hosts. Automated browsers and
 * Preview/local hosts never run the tag. The owner opens /?measure=off once per
 * browser to leave the count and /?measure=on to return; the notice reads the
 * stored value back, so it never confirms a failed change.
 */
export const analyticsScript = `(function () {
if (navigator.webdriver || ${JSON.stringify(ANALYTICS_HOSTNAMES)}.indexOf(location.hostname) < 0) return;
var choice = new URLSearchParams(location.search).get('measure'), stored = null;
try {
  if (choice === 'off') localStorage.setItem('measure', 'off');
  if (choice === 'on') localStorage.removeItem('measure');
  stored = localStorage.getItem('measure');
} catch (error) {}
if (choice === 'off') alert(stored === 'off' ? 'このブラウザーを計測から外しました。' : '設定を保存できませんでした。このブラウザーは計測されます。');
if (choice === 'on' && stored !== 'off') alert('このブラウザーを計測に戻しました。');
if (choice === 'off' || stored === 'off') return;
window.dataLayer = window.dataLayer || [];
window.gtag = function () { window.dataLayer.push(arguments); };
gtag('js', new Date());
gtag('config', '${COMPASS_PARENT_GA_MEASUREMENT_ID}');
var tag = document.createElement('script');
tag.async = true;
tag.src = 'https://www.googletagmanager.com/gtag/js?id=${COMPASS_PARENT_GA_MEASUREMENT_ID}';
document.head.appendChild(tag);
})();`;

type AnalyticsEvent = "fsl_cta_click" | "community_join_submit" | "contact_submit";

/**
 * Sends one GA4 event. gtag.js ignores plain objects pushed to dataLayer (the
 * Tag Manager form), so events must go through gtag(). Never pass form contents.
 * Does nothing where analyticsScript did not start GA4.
 */
export function trackEvent(name: AnalyticsEvent, params?: Record<string, string>) {
  const { gtag } = window as Window & { gtag?: (...command: unknown[]) => void };
  if (params) gtag?.("event", name, params);
  else gtag?.("event", name);
}
