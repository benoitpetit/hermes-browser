# Capturing page assets

Use when the deliverable needs a visual asset that only exists on a live page (channel avatar or banner, social preview, illustration) and you must not hotlink it.

1. Open the page in the attached browser and let it settle. Confirm the page context and the asset you need.
2. Inspect the rendered DOM and embedded page data. Many platforms expose avatar and banner URLs in embedded JSON (for example YouTube `ytInitialData`, `imageBannerViewModel`, or `avatar.thumbnails`) rather than in normal `<img>` attributes. Search the page's image hosts for the highest-resolution source that keeps the branding legible.
3. Download the chosen asset into the project's public/asset directory with a stable name. Verify dimensions and format with `file`; inspect the image with vision if content or cropping matters.
4. Reference the local path in the page or component. Use `next/image` with real dimensions, or a plain `<img>` when the external optimizer is unsuitable; set explicit width/height or aspect ratio to avoid layout shift.
5. If the asset is supplied locally, copy it into the asset directory and use that. Do not commit secrets or private data.
6. Verify the built page serves the local asset (HTTP 200) and that the HTML references it. Check framing and cropping at desktop and mobile.

Pitfall: choosing the first URL in the DOM may return a tiny avatar or a stale placeholder. Prefer the largest source from the asset model or embedded data, and confirm the actual image dimensions before wiring it.
