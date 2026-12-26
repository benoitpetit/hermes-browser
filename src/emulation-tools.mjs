import { z } from 'zod';

const EMULATION_PRESETS = {
  iphone_13: {
    width: 390,
    height: 844,
    device_scale_factor: 3,
    mobile: true,
    touch: true,
    user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1',
    accept_language: 'en-US,en;q=0.9',
    platform: 'iPhone',
  },
  pixel_7: {
    width: 412,
    height: 915,
    device_scale_factor: 2.625,
    mobile: true,
    touch: true,
    user_agent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    accept_language: 'en-US,en;q=0.9',
    platform: 'Linux armv8l',
  },
  ipad_mini: {
    width: 768,
    height: 1024,
    device_scale_factor: 2,
    mobile: true,
    touch: true,
    user_agent: 'Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1',
    accept_language: 'en-US,en;q=0.9',
    platform: 'iPad',
  },
  desktop_1080p: {
    width: 1920,
    height: 1080,
    device_scale_factor: 1,
    mobile: false,
    touch: false,
  },
};

/** Ordered emulation definitions composed into the 107-tool registry. */
export function createEmulationToolDefinitions({ base, browserAction, broker }) {
  return [
    ['browser_emulate', {
      description: 'Overrides the page viewport/device metrics/touch and, through CDP, user agent/platform, accept-language, locale, timezone, geolocation, script execution, and idle state. `features` for WebRTC/WebGPU/WebXR are browser/process features, not per-tab; they are reported as unsupported. Wake lock is granted with browser_set_permission (screen-wake-lock). Use browser_clear_emulation to reset. Page data may be sensitive.',
      annotations: browserAction,
      inputSchema: z.object({
        ...base,
        width: z.number().int().min(1).max(10000).optional(),
        height: z.number().int().min(1).max(10000).optional(),
        device_scale_factor: z.number().min(0.1).max(8).optional(),
        mobile: z.boolean().optional(),
        screen_width: z.number().int().min(1).max(10000).optional(),
        screen_height: z.number().int().min(1).max(10000).optional(),
        position: z.object({ x: z.number().optional(), y: z.number().optional() }).optional(),
        touch: z.boolean().optional(),
        max_touch_points: z.number().int().min(1).max(20).optional(),
        user_agent: z.string().max(512).optional(),
        accept_language: z.string().max(256).optional(),
        platform: z.string().max(128).optional(),
        locale: z.string().max(64).optional(),
        timezone: z.string().max(64).optional(),
        geolocation: z.object({
          latitude: z.number(),
          longitude: z.number(),
          accuracy: z.number().min(0).max(100000).optional(),
        }).optional(),
        preset: z.enum(['iphone_13', 'pixel_7', 'ipad_mini', 'desktop_1080p']).optional(),
        script_execution: z.boolean().optional(),
        idle: z.object({
          active: z.boolean().optional(),
          screen_unlocked: z.boolean().optional(),
        }).optional(),
        features: z.object({
          webrtc: z.boolean().optional(),
          webgpu: z.boolean().optional(),
          webxr: z.boolean().optional(),
        }).optional(),
      }).refine((value) => value.width != null || value.height != null || value.device_scale_factor != null || value.mobile != null || value.screen_width != null || value.screen_height != null || value.touch != null || value.user_agent != null || value.accept_language != null || value.platform != null || value.locale != null || value.timezone != null || value.geolocation != null || value.preset != null || value.script_execution != null || value.idle != null || value.features != null, {
        message: 'Provide at least one emulation option.',
      }),
      handler: async (args) => {
        const { preset, ...explicit } = args;
        const base = preset ? EMULATION_PRESETS[preset] : {};
        const merged = { ...base };
        for (const [key, value] of Object.entries(explicit)) {
          if (value !== undefined) merged[key] = value;
        }
        return broker.request('browser.emulate', merged);
      },
    }],
    ['browser_clear_emulation', {
      description: 'Clears viewport/device metrics, touch, user agent/platform/locale/timezone/geolocation, script execution, and idle overrides for the tab.',
      annotations: browserAction,
      inputSchema: { ...base },
      handler: async (args) => broker.request('browser.clear_emulation', args),
    }],
  ];
}
