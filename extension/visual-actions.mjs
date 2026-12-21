export async function withVisualAction({
  action = '',
  rect = null,
  params = {},
  run,
  refresh,
  show,
  end,
}) {
  let currentRect = rect;
  let currentParams = params;
  if (refresh) {
    try {
      const refreshed = await refresh();
      if (refreshed) {
        currentRect = refreshed.rect ?? currentRect;
        currentParams = refreshed.params ?? currentParams;
      }
    } catch {}
  }

  const actionName = String(action ?? '');
  if (actionName && show) {
    try {
      await show({ action: actionName, rect: currentRect, params: currentParams });
    } catch {}
  }

  try {
    return await run(currentRect, currentParams);
  } finally {
    if (actionName && end) {
      try {
        Promise.resolve(end({ action: actionName })).catch(() => {});
      } catch {}
    }
  }
}
