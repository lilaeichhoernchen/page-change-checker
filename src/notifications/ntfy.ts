import { sanitizeMessage, truncateContent } from '../core/redact.js';
import type { NtfyConfig, UrlScrapeResult } from '../core/types.js';

import {
  changeSummaryText,
  prepareNotificationResults,
  resolveDeliveryOptions,
  type ChannelDeliveryOptions
} from './content.js';

/** ntfy.sh rejects message bodies above 4096 bytes; stay safely below. */
const NTFY_MESSAGE_LIMIT = 3800;

/** Publish a push notification through ntfy's JSON publishing API. */
export async function sendNtfy(
  results: UrlScrapeResult[],
  config: NtfyConfig,
  options: Partial<ChannelDeliveryOptions> = {}
): Promise<void> {
  if (!config.enabled) return;

  const delivery = resolveDeliveryOptions(options);
  const endpoint = config.server.replace(/\/+$/u, '');
  await delivery.networkGuard.assertUrlAllowed(endpoint);

  const safeResults = prepareNotificationResults(results, delivery);
  const changed = safeResults.filter((r) => r.targets.some((t) => t.changed === true));
  const body = JSON.stringify({
    topic: config.topic,
    title:
      config.title ??
      (changed.length > 0
        ? `page-change-checker: ${changed.length.toString()} page(s) changed`
        : 'page-change-checker'),
    message: truncateContent(changeSummaryText(safeResults), NTFY_MESSAGE_LIMIT) ?? '',
    priority: config.priority,
    tags: config.tags,
    ...(changed[0] ? { click: changed[0].url } : {})
  });
  const bodyLength = Buffer.byteLength(body, 'utf8');
  if (bodyLength > delivery.maxPayloadLength) {
    throw new Error(
      `ntfy payload is ${bodyLength.toString()} bytes; limit is ${delivery.maxPayloadLength.toString()} bytes`
    );
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(config.token ? { Authorization: `Bearer ${config.token}` } : {})
    },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(delivery.timeoutMs)
  });
  if (!response.ok) {
    const detail = truncateContent(sanitizeMessage(await response.text()), 300);
    throw new Error(`ntfy server error ${response.status.toString()}: ${detail ?? ''}`);
  }
}
