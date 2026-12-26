function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isTrustedClientsError(error) {
  return /trusted clients/i.test(errorMessage(error));
}

/** MV3 emulation commands, composed into background.js dispatch. */
export function createEmulationHandler({
  sendCommand,
  getTab,
  getAttachedTargetId,
  resolveTargetId,
  redactUrl,
  redactTitleText,
} = {}) {
  for (const [name, dependency] of Object.entries({
    sendCommand,
    getTab,
    getAttachedTargetId,
    resolveTargetId,
    redactUrl,
    redactTitleText,
  })) {
    if (typeof dependency !== 'function') throw new TypeError(`${name} is required.`);
  }

  return {
    async emulate(tabId, params = {}) {
      const metrics = {};
      if (params.width != null) metrics.width = Math.max(1, Math.min(10000, Math.round(Number(params.width))));
      if (params.height != null) metrics.height = Math.max(1, Math.min(10000, Math.round(Number(params.height))));
      if (params.device_scale_factor != null) metrics.deviceScaleFactor = Math.max(0.1, Math.min(8, Number(params.device_scale_factor)));
      if (params.mobile != null) metrics.mobile = Boolean(params.mobile);
      if (params.screen_width != null) metrics.screenWidth = Math.max(1, Math.min(10000, Math.round(Number(params.screen_width))));
      if (params.screen_height != null) metrics.screenHeight = Math.max(1, Math.min(10000, Math.round(Number(params.screen_height))));
      if (params.position != null) metrics.position = { x: Number(params.position.x ?? 0), y: Number(params.position.y ?? 0) };
      const hasEmulation = Object.keys(metrics).length > 0 || params.touch
        || params.user_agent != null || params.accept_language != null || params.platform != null
        || params.locale != null || params.timezone != null || params.geolocation != null
        || params.script_execution != null || params.idle != null || params.features != null;
      if (!hasEmulation) throw new Error('browser_emulate requires an emulation option: viewport/metrics/touch or user agent/platform, locale, timezone, geolocation, script execution, idle, or features.');
      let result = {};
      if (Object.keys(metrics).length > 0) result = await sendCommand(tabId, 'Emulation.setDeviceMetricsOverride', metrics);
      if (params.touch) {
        await sendCommand(tabId, 'Emulation.setTouchEmulationEnabled', {
          enabled: true,
          maxTouchPoints: Math.max(1, Math.min(20, Number(params.max_touch_points ?? 5))),
        });
      }
      const emulated = { ...metrics, touch: Boolean(params.touch) };
      const warnings = [];
      if (params.user_agent != null || params.accept_language != null || params.platform != null) {
        await sendCommand(tabId, 'Emulation.setUserAgentOverride', {
          userAgent: params.user_agent ?? '',
          acceptLanguage: params.accept_language ?? '',
          platform: params.platform ?? '',
        });
        emulated.user_agent = params.user_agent ?? null;
        emulated.accept_language = params.accept_language ?? null;
        emulated.platform = params.platform ?? null;
      }
      if (params.locale != null) {
        try {
          await sendCommand(tabId, 'Emulation.setLocaleOverride', { locale: params.locale });
          emulated.locale = params.locale;
        } catch (error) {
          const message = errorMessage(error);
          if (!/trusted clients/i.test(message)) throw error;
          warnings.push(`Locale override is not available to this Chrome build (${message}); navigator.language follows accept_language when provided.`);
          if (params.accept_language != null) emulated.locale = params.locale;
        }
      }
      if (params.timezone != null) {
        try {
          await sendCommand(tabId, 'Emulation.setTimezoneOverride', { timezoneId: params.timezone });
          emulated.timezone = params.timezone;
        } catch (error) {
          const message = errorMessage(error);
          if (!/trusted clients/i.test(message)) throw error;
          warnings.push(`Timezone override is not available to this Chrome build (${message}); the system timezone applies.`);
        }
      }
      if (params.geolocation != null) {
        const geolocation = params.geolocation;
        try {
          await sendCommand(tabId, 'Emulation.setGeolocationOverride', {
            latitude: geolocation.latitude,
            longitude: geolocation.longitude,
            accuracy: geolocation.accuracy ?? 0,
          });
          emulated.geolocation = { latitude: geolocation.latitude, longitude: geolocation.longitude, accuracy: geolocation.accuracy ?? 0 };
        } catch (error) {
          const message = errorMessage(error);
          if (!/trusted clients/i.test(message)) throw error;
          warnings.push(`Geolocation override is not available to this Chrome build (${message}); requested values were not applied.`);
        }
      }
      if (params.script_execution != null) {
        await sendCommand(tabId, 'Emulation.setScriptExecutionDisabled', { value: !params.script_execution });
        emulated.script_execution = params.script_execution;
      }
      if (params.idle != null) {
        const idle = params.idle;
        const override = {};
        if (idle.active != null) override.isUserActive = idle.active;
        if (idle.screen_unlocked != null) override.isScreenUnlocked = idle.screen_unlocked;
        try {
          await sendCommand(tabId, 'Emulation.setIdleOverride', override);
        } catch (error) {
          const message = errorMessage(error);
          if (!/trusted clients/i.test(message)) throw error;
          warnings.push(`Idle override is not available to this Chrome build (${message}); requested values were not applied.`);
        }
        emulated.idle = { active: idle.active ?? null, screen_unlocked: idle.screen_unlocked ?? null };
      }
      if (params.features) {
        const requested = ['webrtc', 'webgpu', 'webxr'].filter((key) => params.features[key] === true);
        if (requested.length > 0) {
          warnings.push(`WebRTC/WebGPU/WebXR are browser/process features, not per-tab CDP emulation; requested but not applied: ${requested.join(', ')}. Use browser_launch/Chrome flags if they are required.`);
        }
      }
      let tab_info = {};
      try {
        const tab = await getTab(tabId);
        // PRIV-02: never return the raw tab URL/title from emulation results.
        tab_info = { url: redactUrl(String(tab.url ?? '')).slice(0, 2000), title: redactTitleText(String(tab.title ?? ''), 300) };
      } catch {
        // The tab may already be closed; the emulation result is still valid.
      }
      let target_id = getAttachedTargetId(tabId) ?? null;
      if (!target_id) {
        // Fail closed: if the exact current target cannot be resolved, report no
        // target_id rather than guessing (the server refuses target-less CDP).
        try { target_id = await resolveTargetId(tabId); } catch { target_id = null; }
      }
      return { tab_id: tabId, target_id, emulated, warnings, ...tab_info, ...(result ?? {}) };
    },

    async clearEmulation(tabId) {
      const cleared_items = [];
      await sendCommand(tabId, 'Emulation.clearDeviceMetricsOverride');
      cleared_items.push('metrics');
      await sendCommand(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: false });
      cleared_items.push('touch');
      await sendCommand(tabId, 'Emulation.setScriptExecutionDisabled', { value: false });
      cleared_items.push('script_execution');
      try {
        await sendCommand(tabId, 'Emulation.clearIdleOverride');
        cleared_items.push('idle');
      } catch (error) {
        if (!isTrustedClientsError(error)) throw error;
      }
      try {
        await sendCommand(tabId, 'Emulation.clearGeolocationOverride');
        cleared_items.push('geolocation');
      } catch (error) {
        if (!isTrustedClientsError(error)) throw error;
      }
      try {
        await sendCommand(tabId, 'Emulation.setLocaleOverride', { locale: '' });
        cleared_items.push('locale');
      } catch (error) {
        if (!isTrustedClientsError(error)) throw error;
      }
      try {
        await sendCommand(tabId, 'Emulation.setTimezoneOverride', { timezoneId: '' });
        cleared_items.push('timezone');
      } catch (error) {
        if (!isTrustedClientsError(error)) throw error;
      }
      await sendCommand(tabId, 'Emulation.setUserAgentOverride', { userAgent: '', acceptLanguage: '', platform: '' });
      cleared_items.push('user_agent');
      return { tab_id: tabId, cleared: true, cleared_items };
    },
  };
}
