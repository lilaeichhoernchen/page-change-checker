import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/cli/config.js';

describe('public browser source examples', () => {
  it.each(['discord-channel', 'substack-discussion'])('%s is valid and opt-in', async (name) => {
    const example = new URL(`../../examples/${name}.example.json`, import.meta.url);
    const config = await loadConfig(fileURLToPath(example));
    expect(config.urls).toHaveLength(1);
    expect(config.urls[0]).toMatchObject({ enabled: false });
    expect(new URL(config.urls[0].url).hostname).toBe('example.com');
    expect(config.urls[0].loginChecks).toHaveLength(1);
    expect(config.browser.userDataDir).toMatch(/^data\//u);
  });
});
