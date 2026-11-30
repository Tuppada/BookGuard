/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/dom';
import { setLanguage } from './domTranslate';

afterEach(() => {
  setLanguage('en');
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it('uses the browser translation fallback when the backend returns untranslated text', async () => {
  document.body.innerHTML = '<p>System health</p>';
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/api/translate')) {
      return new Response(JSON.stringify({ success: true, translations: ['System health'] }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
    const translated = String(input).includes('tl=hi') ? 'सिस्टम स्वास्थ्य' : 'ವ್ಯವಸ್ಥೆಯ ಆರೋಗ್ಯ';
    return new Response(JSON.stringify([[[translated, 'System health', null, null]]]), {
      headers: { 'Content-Type': 'application/json' }
    });
  });
  vi.stubGlobal('fetch', fetchMock);

  setLanguage('hi');
  await waitFor(() => expect(document.querySelector('p')?.textContent).toBe('सिस्टम स्वास्थ्य'));

  setLanguage('kn');
  await waitFor(() => expect(document.querySelector('p')?.textContent).toBe('ವ್ಯವಸ್ಥೆಯ ಆರೋಗ್ಯ'));
  expect(fetchMock).toHaveBeenCalledTimes(4);
});
