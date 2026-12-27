import { editionEn } from './edition.en';

export const exportEn = {
  edition: editionEn,
  title: 'Export album',
  format: 'File format',
  formats: {
    html: 'Offline album · HTML',
    pdf: 'PDF album',
    zip: 'Image package · ZIP',
    slices: 'Platform slices',
    long: 'Long image',
    source: 'Editable project',
    kit: 'Creation kit',
  },
  hints: {
    pdf: 'One image per page, without the HTML layout.',
    zip: 'Image files and a simple reading page.',
    source: 'Import into Mio to continue editing. Service credentials are excluded.',
  },
  layout: 'Album layout',
  more: 'More settings',
  templateTools: 'Customize or import layouts',
  scope: 'Export current episode',
  wholeWork: 'Export entire project',
  episodes: 'Storyboards',
  presets: 'Presets',
  noPresets: 'No presets yet',
  kitName: 'Kit name',
  all: 'Select all',
  batchTitle: 'Export {{count}} albums',
  batchCombined: 'Combined into one file.',
  batchSeparate: 'One file per album.',
  includePresets: 'Include character and style presets',
  includeSourceData: 'Include importable data (full prompts and hidden dialogue)',
  sourceDataWarning:
    'Anyone with this HTML can extract these details. Enable only for local backup or reimport.',
  sourceDataScope:
    'Preserves reading pages, full dialogue and expanded positive prompts. Export an editable project for the complete source.',
  tooMany: '{{count}} episodes selected; at most 50 can be combined.',
  partial: 'Exported {{done}} / {{total}} albums.',
  book: { saving: 'Exporting…', done: 'Exported', failed: 'Failed' },
  retryFailed: 'Retry failed ({{count}})',
  noEpisodes: 'Add an episode to this album before exporting a creation kit.',
  selectEpisode: 'Select at least one storyboard.',
  kitChanged:
    'Some selected storyboards or presets were removed. Check the remaining selections before exporting.',
  captions: 'Include narration and dialogue',
  deduplicateCaptions: 'Skip lines already typeset in the image',
  imageProfile: 'Image processing',
  done: 'File downloaded',
  started: 'Download started',
  recovery: {
    missing:
      'The previous export job or file is gone. Export the current version with the settings shown here.',
    unknown:
      'No submission receipt yet. Retrying uses the same request to avoid creating a duplicate job.',
    saved: 'Your previous file is ready. Export the current version to include later edits.',
    frozen:
      'The previous job uses the original content. Exporting the current version starts a new job.',
    submit: 'Retry submission',
    retry: 'Retry last export',
    resume: 'Continue last export',
    download: 'Download again',
    downloading: 'Downloading…',
    downloadInterrupted: 'Download interrupted. Check your connection and download again.',
    interrupted: 'Connection interrupted. Check your network and the studio service.',
    current: 'Export current version',
  },
  missingFile:
    'No file received. The export is ready. Try downloading again or open the job details.',
  emptyFile: 'The file is empty. Please download it again.',
};
