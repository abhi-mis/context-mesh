import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Conversation } from './Conversation.js';
import { Sidebar } from './Sidebar.js';
import './styles.css';

const root = document.getElementById('root');
if (root) {
  const { view, session } = root.dataset;
  createRoot(root).render(
    <StrictMode>
      {view === 'conversation' && session ? <Conversation sessionId={session} /> : <Sidebar />}
    </StrictMode>,
  );
}
