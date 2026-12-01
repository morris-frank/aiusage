/**
 * The report figure. `figure.ts` draws the SVG, `tokens.ts` holds the shared
 * visual vocabulary.
 */

export type { ChartOptions, Series } from './figure.js';
export { renderReportSvg } from './figure.js';
export { TOKEN, vendorOf } from './tokens.js';
