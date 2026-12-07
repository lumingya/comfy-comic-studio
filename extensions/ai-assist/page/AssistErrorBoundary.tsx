import { Component, type ReactNode } from 'react';
import { useAssistText } from './strings';

function RenderFailure() {
  const text = useAssistText();
  return (
    <main className="assist-disabled" role="alert">
      <p className="notice error">{text('renderFailed')}</p>
      <button className="btn" type="button" onClick={() => location.reload()}>
        {text('reload')}
      </button>
    </main>
  );
}

export class AssistErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <RenderFailure /> : this.props.children;
  }
}
