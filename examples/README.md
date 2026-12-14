# Discord and Substack browser sources

These are opt-in examples for the generic browser monitor. They use a browser session you sign into yourself. No Discord bot, posting permissions, account credentials, or real target IDs are included.

1. Copy one example to `config.json` (or copy its URL entry into your existing local config). Do not commit the edited file or browser data.
2. Replace the placeholder URL and selectors as described below, then set the entry's `enabled` to `true`. Run `npm run seed` followed by `npm run scrape`. The first successful scan establishes a baseline.
3. If prompted, sign in in the monitor's browser profile. Once it works, set `login.interactive` to `false` and `browser.headless` to `true` for unattended checks. If the session expires, sign in again before resuming unattended checks.

## Discord channel

Use the full URL copied from a text channel you can already read. Replace every `CHANNEL_ID` in the selectors with the channel ID from that URL. The example monitors the last rendered message body, not the server navigation, participant list, or unread badges. It does not enumerate every message between scans, detect a new message with identical text, or discover forum threads. Attachment-only messages may not have a text body to compare.

## Substack discussion

Use the comments URL for a post you can already read. Inspect the signed-in page, replace `DISCUSSION_CONTAINER_SELECTOR` in both places with a selector for the discussion region, and replace the `main` login check with a selector that verifies access to that region. Choose a region that excludes the reply composer, recommendations, and reaction controls if those should not trigger changes. The monitor only reads the selected DOM; it does not click Reply or post anything.

This example checks one rendered discussion. It does not crawl a paid inbox, discover Notes or Chat threads, or expand collapsed replies. Site layouts can change; verify the selected text in the first report before enabling alert delivery.
