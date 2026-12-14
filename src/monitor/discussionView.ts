import type { Locator, Page } from 'playwright';

/** Read visible cards above a section boundary, excluding nested quote cards. */
export async function discussionCardsBefore(
  boundary: Locator,
  selector: string
): Promise<string[][]> {
  return boundary.evaluate((heading, cardSelector) => {
    const top = heading.getBoundingClientRect().top;
    return [...document.querySelectorAll(cardSelector)]
      .filter((card) => {
        const box = card.getBoundingClientRect();
        return (
          box.height > 0 &&
          box.width > 0 &&
          box.top < top &&
          !card.contains(heading) &&
          !card.parentElement?.closest(cardSelector) &&
          Boolean(card.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING)
        );
      })
      .map((card) => [...card.querySelectorAll<HTMLAnchorElement>('a[href]')].map((a) => a.href));
  }, selector);
}

/** Observe the opener's popup, never an unrelated tab in the shared context.
 * The caller supplies a readiness check specific to the expected thread. */
export async function readDiscussionView<T>(
  opener: Page,
  control: Locator,
  read: (view: Page) => Promise<T>,
  popupTimeoutMs = 1500
): Promise<T> {
  const spawned = opener.waitForEvent('popup', { timeout: popupTimeoutMs }).catch(() => null);
  let popup: Page | null = null;
  try {
    await control.click({ timeout: 5000 });
    popup = await spawned;
    return await read(popup ?? opener);
  } finally {
    popup ??= await spawned;
    if (popup && !popup.isClosed()) await popup.close();
  }
}
