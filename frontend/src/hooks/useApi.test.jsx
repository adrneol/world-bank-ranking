import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { useApi } from './useApi.js';

it('withholds old data as soon as selection changes and ignores late responses', async () => {
  const root = createRoot(document.createElement('div'));
  const requests = new Map();
  const renders = [];
  function Probe({ selection }) {
    const { data, loading } = useApi(
      () => new Promise(resolve => requests.set(selection, resolve)),
      selection,
    );
    useLayoutEffect(() => { renders.push({ selection, data, loading }); });
    return null;
  }
  try {
    await act(async () => root.render(<Probe selection="IND:2024" />));
    await act(async () => requests.get('IND:2024')(2592));
    expect(renders.at(-1)).toEqual({ selection: 'IND:2024', data: 2592, loading: false });
    await act(async () => root.render(<Probe selection="IND:2014" />));
    expect(renders.filter(render => render.selection === 'IND:2014')).toEqual([
      { selection: 'IND:2014', data: null, loading: true },
    ]);
    await act(async () => root.render(<Probe selection="BGD:2024" />));
    await act(async () => requests.get('BGD:2024')(2500));
    await act(async () => requests.get('IND:2014')(1554));
    expect(renders.at(-1)).toEqual({ selection: 'BGD:2024', data: 2500, loading: false });
  } finally {
    await act(async () => root.unmount());
  }
});
