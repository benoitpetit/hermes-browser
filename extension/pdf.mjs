/** MV3 PDF render command, composed into background.js dispatch. */
export function createPdfHandler({ sendCommand } = {}) {
  if (typeof sendCommand !== 'function') throw new TypeError('sendCommand is required.');

  return {
    async render(tabId, params = {}) {
      const result = await sendCommand(tabId, 'Page.printToPDF', {
        print_background: Boolean(params.print_background ?? true),
        scale: Number(params.scale ?? 1),
        ...(params.page_range ? { page_range: params.page_range } : {}),
        ...(params.margin_top != null ? { margin_top: Number(params.margin_top) } : {}),
        ...(params.margin_bottom != null ? { margin_bottom: Number(params.margin_bottom) } : {}),
        ...(params.margin_left != null ? { margin_left: Number(params.margin_left) } : {}),
        ...(params.margin_right != null ? { margin_right: Number(params.margin_right) } : {}),
        ...(params.paper_width != null ? { paper_width: Number(params.paper_width) } : {}),
        ...(params.paper_height != null ? { paper_height: Number(params.paper_height) } : {}),
      });
      return { base64: result.data, tab_id: tabId };
    },
  };
}
