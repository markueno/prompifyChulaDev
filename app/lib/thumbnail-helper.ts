/**
 * The helper an app needs for its project tile to show a picture of it (see previewThumbnail.ts).
 * The six templates ship it as src/prompify-preview.ts; the system prompt asks the AI to add it to
 * apps it writes from scratch. Keep the copies in the templates identical to this.
 */
export const THUMBNAIL_HELPER = `/*
 * Prompify preview picture: lets the Prompify builder show a picture of this app on its project
 * tile, and tell when the page shows nothing at all (so the AI can fix it). It only answers the
 * builder's preview frame, so it does nothing in the deployed app.
 */
const LIBRARY: string = 'https://cdn.jsdelivr.net/npm/html-to-image@1.11.11/+esm';

if (typeof window !== 'undefined' && window.parent !== window) {
  // The last few errors on this page, so a blank page can be reported with its cause.
  const errors: string[] = [];
  const remember = (text: string) => errors.push(text.slice(0, 300)) > 5 && errors.shift();
  window.addEventListener('error', (event) => remember(String(event.message)));
  window.addEventListener('unhandledrejection', (event) => remember(String(event.reason)));

  // Nothing on screen: no text and no image, icon or canvas of real size (Vite's overlay is reported on its own).
  const isBlank = () =>
    !document.querySelector('vite-error-overlay') &&
    !(document.body.innerText || '').trim() &&
    ![...document.querySelectorAll('img, svg, canvas, video')].some((element) => {
      const box = element.getBoundingClientRect();
      return box.width > 40 && box.height > 40;
    });

  window.addEventListener('message', async (event: MessageEvent) => {
    const request = event.data as { type?: string; id?: string } | null;

    if (event.source !== window.parent || request?.type !== 'prompify:capture') {
      return;
    }

    const reply = (answer: Record<string, string>) =>
      window.parent.postMessage({ type: 'prompify:thumbnail', id: request.id, ...answer }, '*');
    const width = window.innerWidth;
    const height = window.innerHeight;

    if (width < 320 || height < 200) {
      reply({ error: 'hidden' });
      return;
    }

    if (isBlank()) {
      reply({ error: 'blank', blank: 'true', errors: errors.join('\\n') });
      return;
    }

    try {
      const { toJpeg } = await import(/* @vite-ignore */ LIBRARY);
      const background = [document.body, document.documentElement]
        .map((element) => getComputedStyle(element).backgroundColor)
        .find((colour) => colour && colour !== 'transparent' && colour !== 'rgba(0, 0, 0, 0)');
      const options = { width, height, pixelRatio: Math.min(1, 640 / width), quality: 0.75, backgroundColor: background || '#ffffff' };
      let image: string;

      try {
        image = await toJpeg(document.body, options);
      } catch {
        image = await toJpeg(document.body, { ...options, skipFonts: true });
      }

      reply({ image });
    } catch (error) {
      reply({ error: String(error) });
    }
  });
}

export {};
`;
