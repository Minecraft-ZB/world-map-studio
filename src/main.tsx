import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createEmptyDocument } from './schema';
import './index.css';

function AppPlaceholder() {
  const doc = createEmptyDocument({ title: 'World Map Studio' });

  return (
    <main className="flex h-full w-full items-center justify-center bg-[#f4ead5] text-[#2f2419]">
      <section className="max-w-md rounded-xl border border-[#cbb794] bg-[#fbf6ea] p-6 shadow-sm">
        <h1 className="text-xl font-semibold tracking-tight">{doc.meta.title}</h1>
        <p className="mt-2 text-sm text-[#5c4a38]">
          活地图工程底座与 Schema v{doc.schemaVersion} 已就绪（逻辑画布{' '}
          {doc.coordinateSystem.width} × {doc.coordinateSystem.height}）。
        </p>
      </section>
    </main>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <AppPlaceholder />
    </StrictMode>,
  );
}
