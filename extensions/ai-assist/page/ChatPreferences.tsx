import { useId, type ReactNode } from 'react';
import { FileText, MessagesSquare, PanelLeft, PanelRight, RotateCcw } from 'lucide-react';
import { defaultPreferences, type AssistSettings } from './api';
import { Select, Switch } from './ui';
import { useAssistText } from './strings';

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string; icon?: ReactNode }[];
  onChange: (next: T) => void;
}) {
  const name = useId();
  return (
    <div className="assist-preference-row" role="radiogroup" aria-labelledby={name}>
      <span id={name}>{label}</span>
      <div className="assist-choice">
        {options.map((item) => (
          <label key={item.value}>
            <input
              name={name}
              type="radio"
              className="sr-only"
              checked={item.value === value}
              onChange={() => onChange(item.value)}
            />
            <span>
              {item.icon}
              {item.label}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

export function ChatPreferences({
  draft,
  onChange,
}: {
  draft: AssistSettings;
  onChange: (next: AssistSettings) => void;
}) {
  const text = useAssistText();
  const prefs = draft.preferences ?? defaultPreferences;
  const set = (change: Partial<typeof prefs>) =>
    onChange({ ...draft, preferences: { ...prefs, ...change } });
  const isDefault = (Object.keys(defaultPreferences) as (keyof typeof prefs)[]).every(
    (key) => prefs[key] === defaultPreferences[key],
  );
  return (
    <div className="assist-preferences">
      <section>
        <h3>{text('layout')}</h3>
        <label className="assist-preference-row">
          <span>{text('appearance')}</span>
          <Select
            value={draft.mode}
            onChange={(mode) => onChange({ ...draft, mode })}
            options={[
              { value: 'floating', label: text('floating') },
              { value: 'page', label: text('page') },
            ]}
          />
        </label>
        {draft.mode === 'page' ? (
          <>
            <Choice
              label={text('historyPosition')}
              value={prefs.history_position}
              onChange={(history_position) => set({ history_position })}
              options={[
                { value: 'left', label: text('left'), icon: <PanelLeft size={15} /> },
                { value: 'right', label: text('right'), icon: <PanelRight size={15} /> },
              ]}
            />
            <Switch
              label={text('wideChat')}
              checked={prefs.wide_chat}
              onChange={(wide_chat) => set({ wide_chat })}
            />
          </>
        ) : null}
      </section>
      <section>
        <h3>{text('messages')}</h3>
        <Choice
          label={text('messageStyle')}
          value={prefs.message_style}
          onChange={(message_style) => set({ message_style })}
          options={[
            { value: 'bubble', label: text('bubble'), icon: <MessagesSquare size={15} /> },
            { value: 'document', label: text('document'), icon: <FileText size={15} /> },
          ]}
        />
        <Choice
          label={text('fontSize')}
          value={prefs.font_size}
          onChange={(font_size) => set({ font_size })}
          options={[
            { value: 'small', label: text('small') },
            { value: 'normal', label: text('normal') },
            { value: 'large', label: text('large') },
          ]}
        />
        <Switch
          label={
            <>
              {text('markdown')}
              <small>{text('markdownHint')}</small>
            </>
          }
          checked={prefs.render_markdown}
          onChange={(render_markdown) => set({ render_markdown })}
        />
        <label className="assist-preference-row">
          <span>{text('sendShortcut')}</span>
          <Select
            value={prefs.send_shortcut}
            onChange={(send_shortcut) => set({ send_shortcut })}
            options={[
              { value: 'enter', label: 'Enter' },
              { value: 'ctrl_enter', label: 'Ctrl / ⌘ + Enter' },
              { value: 'button', label: text('buttonOnly') },
            ]}
          />
        </label>
      </section>
      <div className="assist-preference-reset">
        <button
          className="btn ghost sm"
          type="button"
          disabled={isDefault}
          onClick={() => onChange({ ...draft, preferences: defaultPreferences })}
        >
          <RotateCcw size={14} />
          {text('resetPreferences')}
        </button>
        <small>{text('resetHint')}</small>
      </div>
      {draft.storage_path ? (
        <div className="assist-storage">
          <span>{text('storage')}</span>
          <code>{draft.storage_path}</code>
        </div>
      ) : null}
    </div>
  );
}
