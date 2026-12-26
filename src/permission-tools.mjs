import { z } from 'zod';

/** Ordered browser-permission definitions composed into the 107-tool registry. */
export function createPermissionToolDefinitions({
  browserAction,
  destructiveAction,
  callCdp,
  remoteCdpOptions,
}) {
  return [
    ['browser_set_permission', {
      description: 'Grants, denies, or resets a browser permission for an origin using the browser-level CDP endpoint of the ephemeral authenticating broker (launch Chrome with browser_launch; fixed debug ports are disabled).',
      annotations: browserAction,
      inputSchema: {
        origin: z.string().url(),
        permission: z.enum(['accessibility-events', 'audio-capture', 'background-sync', 'clipboard-readWrite', 'display-capture', 'geolocation', 'idle-detection', 'local-fonts', 'midi', 'midi-sync', 'notifications', 'payment-handler', 'persistent-storage', 'screen-wake-lock', 'sensors', 'usb', 'video-capture', 'web-app-manifest', 'window-management']),
        setting: z.enum(['grant', 'deny', 'prompt']).default('grant'),
      },
      handler: async ({ origin, permission, setting }, context) => {
        const settingValue = setting === 'grant' ? 'granted' : setting === 'deny' ? 'denied' : 'prompt';
        const result = await callCdp('Browser.setPermission', { origin, permission: { name: permission }, setting: settingValue }, await remoteCdpOptions(context?.signal ?? null));
        return { ok: true, origin, permission, setting, ...(result ?? {}) };
      },
    }],
    ['browser_clear_permissions', {
      description: 'Clears all browser permissions (reset) or resets one permission to prompt using the browser-level CDP endpoint of the ephemeral authenticating broker (launch Chrome with browser_launch). This is destructive to permission state.',
      annotations: destructiveAction,
      inputSchema: {
        origin: z.string().url(),
        permission: z.string().max(80).optional(),
      },
      handler: async ({ origin, permission }, context) => {
        const cdpOptions = await remoteCdpOptions(context?.signal ?? null);
        const result = permission
          ? await callCdp('Browser.setPermission', { origin, permission: { name: permission }, setting: 'prompt' }, cdpOptions)
          : await callCdp('Browser.resetPermissions', {}, cdpOptions);
        return { ok: true, origin, permission: permission ?? null, cleared: true, ...(result ?? {}) };
      },
    }],
  ];
}
