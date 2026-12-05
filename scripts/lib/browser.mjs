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
      // VRMJS_JS_FLAGS passes V8 flags through, for engine experiments.
      const jsFlags = process.env.VRMJS_JS_FLAGS ? [`--js-flags=${process.env.VRMJS_JS_FLAGS}`] : [];
      // Full-resolution GPU timestamps (Chrome rounds them to 100 us otherwise).
      if (process.env.VRMJS_GPU_TIMING) jsFlags.push('--enable-webgpu-developer-features');
      const browser = await chromium.launch({ channel, headless: !headed, args: [...GPU_ARGS, ...jsFlags] });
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
