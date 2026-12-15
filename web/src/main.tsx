import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { startI18n } from './i18n';
import './styles/base.css';
import './styles/ui.css';
import './styles/overlays.css';
import './styles/pages.css';
import './styles/script.css';
import './styles/studio.css';
import './styles/composition.css';
import './styles/settings.css';
import './styles/classic.css';
import './styles/legacy.css';
import './styles/legacy-help.css';
import './styles/legacy-fit.css';
import './styles/configuration.css';
import './styles/shelf-selection.css';
import './styles/interaction.css';
import './styles/production.css';

const root = createRoot(document.getElementById('root')!);
void startI18n().then(
  () =>
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  () => {
    const en = document.documentElement.lang === 'en';
    root.render(
      <main className="notice error" role="alert">
        {en ? 'Could not load the studio language files.' : '工作室语言包加载失败。'}
        <button type="button" className="btn" onClick={() => window.location.reload()}>
          {en ? 'Reload' : '重新加载'}
        </button>
      </main>,
    );
  },
);
