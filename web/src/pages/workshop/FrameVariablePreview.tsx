import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { variableUsage } from './PromptSurface';
import { previewVariables, type PreviewIssue } from './previewVariables';

function VariableIssue({
  issue: { status, name, chain },
  onResolve,
}: {
  issue: PreviewIssue;
  onResolve?: (name: string) => void;
}) {
  const { t } = useTranslation();
  const reason = t(`ws.assemble.review.status.${status === 'unknown' ? 'missing' : status}`);
  const reference = status === 'cycle' || status === 'depth_limit';
  const title = reference ? reason : t(`ws.story.variablePreview.${status}`);
  const key = `{${name}}`;
  const label = (
    <>
      <span>{reason}</span>
      {chain.length > 1 ? <span>{chain.slice(0, -1).join(' → ')} → </span> : null}
      <mark className={status === 'empty' ? 'empty-token' : 'unknown-token'} title={title}>
        {key}
      </mark>
    </>
  );
  return onResolve ? (
    <button
      type="button"
      className="variable-fix-token"
      aria-label={t(reference ? 'ws.story.variablePreview.edit' : 'bibleAssist.fill', {
        name: key,
      })}
      aria-description={chain.length > 1 ? `${reason} · ${chain.join(' → ')}` : title}
      onClick={() => onResolve(name)}
    >
      {label}
    </button>
  ) : (
    <span>{label}</span>
  );
}

export function FrameVariablePreview({
  prompt,
  negative,
  caption,
  values,
  onResolve,
}: {
  prompt: string;
  negative: string;
  caption: string;
  values: ReadonlyMap<string, string>;
  onResolve?: (name: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const fields = [
    [t('ws.story.prompt'), prompt],
    [t('ws.story.negative'), negative],
    [t('ws.story.caption'), caption],
  ] as const;
  if (!variableUsage([prompt, negative, caption]).size) return null;

  return (
    <details
      className="quiet-advanced workshop-variable-preview"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{t('ws.story.variablePreview.title')}</summary>
      <p className="help">{t('ws.story.variablePreview.scope')}</p>
      {open ? (
        <dl>
          {fields
            .filter(([, text]) => text.trim())
            .map(([label, text]) => {
              const { value, issues, truncated } = previewVariables(text, values);
              return (
                <Fragment key={label}>
                  <dt>{label}</dt>
                  <dd className="prompt-resolved">
                    {value.trim() ? (
                      <span>{value}</span>
                    ) : (
                      <span className="help">{t('ws.story.variablePreview.blank')}</span>
                    )}
                    {truncated ? (
                      <span className="help">{t('ws.story.variablePreview.truncated')}</span>
                    ) : null}
                    {issues.length > 0 ? (
                      <div className="variable-issues">
                        {issues.map((issue) => (
                          <VariableIssue issue={issue} onResolve={onResolve} key={issue.name} />
                        ))}
                      </div>
                    ) : null}
                  </dd>
                </Fragment>
              );
            })}
        </dl>
      ) : null}
    </details>
  );
}
