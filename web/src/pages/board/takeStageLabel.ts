import type { TFunction } from 'i18next';

export function takeStageLabel(t: TFunction, stage: string) {
  return stage === 'draft' || stage === 'shape' || stage === 'final'
    ? t(`board.stage.${stage}`)
    : stage;
}
