import { createHash } from 'node:crypto';

/** The look of the test payment page, in the app's colours. One fixed block, so the page's policy can name it by its hash. */
const STYLE = `*{box-sizing:border-box}body{margin:0;background:#f8fafc;color:#0b1730;font:16px/1.5 system-ui,sans-serif}main{max-width:440px;margin:0 auto;padding:24px 16px}h1{font-size:26px;line-height:1.2;margin:0 0 16px}.test{background:#fff7e8;border:1px solid #ffd391;border-radius:12px;padding:12px 16px;margin:0 0 16px}.test strong{display:block}dl{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:16px;margin:16px 0}dt{color:#64748b;font-size:14px}dd{margin:0 0 12px;font-weight:600;overflow-wrap:anywhere}dd:last-child{margin:0}button{width:100%;min-height:48px;border-radius:24px;border:1px solid #cbd5e1;background:#fff;color:#0b1730;font:inherit;font-weight:600;margin:0 0 12px;cursor:pointer}button.pay{background:#347800;border-color:#347800;color:#fff}`;

/** Only this page's own style is let in: no script, no picture, nothing from elsewhere. */
export const TEST_CHECKOUT_POLICY = `default-src 'none'; style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'; frame-ancestors 'none'; base-uri 'none'`;
export const TEST_CHECKOUT_PATH = /\/dev\/payment-checkouts\//;

export const escapeHtml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const testCheckoutPage = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Milagros test payment</title><style>${STYLE}</style></head><body><main><h1>Milagros test payment</h1><p class="test"><strong>TEST PAYMENT ONLY.</strong> No real money is charged. This page is not GCash or Maya.</p>${body}</main></body></html>`;
