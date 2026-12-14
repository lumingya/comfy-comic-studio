import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { assetUrl } from '../../api/client';
import { useSeriesList } from '../../api/series';
import { Icon, type IconName } from '../../app/icons';
import { useSetupChecks } from '../../app/setup';
import { usePageTitle } from '../../app/title';
import { useUI } from '../../app/ui-store';
import { CheckItem, manualHref, useQuickStart } from '../../components/HelpDrawer';
import { quickStartBook, quickStartDismissed, setQuickStartDismissed } from '../../app/onboarding';
import './home.css';

const PATHS: { id: 'comfy' | 'novelai' | 'openai'; icon: IconName; to: string }[] = [
  { id: 'comfy', icon: 'nodes', to: '/engine?tab=instances' },
  { id: 'novelai', icon: 'image', to: '/engine?tab=channels&kind=novelai' },
  { id: 'openai', icon: 'link', to: '/engine?tab=channels' },
];

function SetupChecklist() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const checks = useSetupChecks();
  const done = checks.filter((c) => c.state === 'done').length;
  return (
    <>
      <div className="first-run-paths">
        {PATHS.map((p) => (
          <button key={p.id} className="first-run-path" onClick={() => navigate(p.to)}>
            <Icon name={p.icon} />
            <span>
              <strong>{t(`legacy.home.paths.${p.id}`)}</strong>
            </span>
            <Icon name="arrow" sm />
          </button>
        ))}
      </div>
      <section
        className="home-checklist"
        id="home-checklist"
        aria-labelledby="home-checklist-title"
      >
        <header className="help-section-head">
          <h3 id="home-checklist-title" tabIndex={-1}>
            {t('legacy.home.checklist')}
          </h3>
          <span className={`help-progress ${done === checks.length ? 'is-done' : ''}`}>
            {t('legacy.home.progress', { done, total: checks.length })}
          </span>
        </header>
        <ol className="help-checks">
          {checks.map((c) => (
            <CheckItem key={c.id} check={c} />
          ))}
        </ol>
      </section>
    </>
  );
}

function FirstRun() {
  const { t } = useTranslation();
  const openQuickStart = useQuickStart((s) => s.set);
  const [dismissed, setDismissed] = useState(quickStartDismissed);
  const hidden = useUI((s) => s.homeGuideHidden);
  const setHidden = useUI((s) => s.setHomeGuideHidden);
  const folded = hidden || dismissed;
  return (
    <section className="first-run" aria-labelledby="first-run-title" data-folded={folded}>
      <header>
        <h2 id="first-run-title">{t('legacy.home.firstTitle')}</h2>
        <div className="first-run-actions">
          <button type="button" className="btn sm" onClick={() => openQuickStart(true)}>
            <Icon name="play" sm />
            {t('guide.quickstart')}
          </button>
          <button
            type="button"
            className="btn ghost sm"
            aria-expanded={!folded}
            aria-controls="first-run-body"
            onClick={() => {
              setHidden(!folded);
              setDismissed(!folded);
              setQuickStartDismissed(!folded);
            }}
          >
            <Icon name={folded ? 'down' : 'up'} sm />
            {t(folded ? 'legacy.home.show' : 'legacy.home.hide')}
          </button>
        </div>
      </header>
      <div id="first-run-body" hidden={folded}>
        {!folded && <SetupChecklist />}
      </div>
    </section>
  );
}

/** Creation shortcuts, setup checks, and the user guide. */
export default function HomePage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { data: albums = [] } = useSeriesList();
  usePageTitle(t('legacy.nav.home'));
  const sample = quickStartBook(albums);

  return (
    <section id="mio-home" aria-labelledby="home-title">
      <header className="home-hero">
        <div className="home-intro">
          <h1 id="home-title">
            <span>{t('legacy.home.title1')}</span>
            <span className="home-title-accent">{t('legacy.home.title2')}</span>
          </h1>
          <div className="home-hero-actions">
            <button
              type="button"
              className="btn primary"
              onClick={() => navigate('/workshop/story')}
            >
              <Icon name="plus" />
              {t('legacy.home.start')}
            </button>
            <button type="button" className="btn" onClick={() => navigate('/gallery')}>
              <Icon name="book" />
              {t('legacy.home.browse')}
            </button>
          </div>
        </div>
        {sample && (
          <button
            type="button"
            className="home-book"
            onClick={() => navigate(`/gallery/${sample.id}`)}
          >
            {sample.cover_asset_id && (
              <img src={assetUrl(sample.cover_asset_id, 512)} alt="" decoding="async" />
            )}
            <span>
              <strong>{sample.title}</strong>
              <span>
                {t('legacy.home.sample')} <Icon name="arrow" sm />
              </span>
            </span>
          </button>
        )}
      </header>
      <section className="home-section home-get-started" aria-label={t('legacy.home.guide')}>
        <FirstRun />
        <a
          className="home-learning"
          href={manualHref('', i18n.language === 'en')}
          target="_blank"
          rel="noopener"
        >
          <Icon name="book" />
          <span>
            <strong>{t('legacy.home.learnTitle')}</strong>
          </span>
          <b>{t('legacy.home.learnOpen')}</b>
        </a>
      </section>
    </section>
  );
}
