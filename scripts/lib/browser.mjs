// Launches an installed Chromium-family browser for automated runs. No
// browser is downloaded: Edge ships with Windows and Chrome is common
// elsewhere, so we use whichever is present.
import { chromium } from 'playwright-core';

const GPU_ARGS = [
  '--enable-gpu',
  '--ignore-gpu-blocklist',
  '--enable-unsafe-webgpu',
  // Keep timers and rendering at full speed even though no window is visible.
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
];

export async function launchBrowser({ headed = false } = {}) {
  const channels = process.env.VRMJS_BROWSER ? [process.env.VRMJS_BROWSER] : ['chrome', 'msedge'];
  let lastError;
  for (const channel of channels) {
    try {
      const browser = await chromium.launch({ channel, headless: !headed, args: GPU_ARGS });
      return { browser, channel };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`No usable browser found (tried ${channels.join(', ')}): ${lastError?.message}`);
}

/** Collects console errors and page crashes so a run can fail on them. */
export function watchErrors(page) {
  const errors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  return errors;
}
