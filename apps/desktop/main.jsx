import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

// Native dialogs may transfer :focus-visible from an input back to their trigger.
document.addEventListener('pointerdown', () => { document.documentElement.dataset.pointer = ''; }, true);
document.addEventListener('keydown', event => {
  if (['Tab', 'Enter', ' ', 'Home', 'End', 'F10', 'ContextMenu'].includes(event.key) || event.key.startsWith('Arrow')) {
    delete document.documentElement.dataset.pointer;
  }
}, true);

createRoot(document.getElementById('root')).render(<React.StrictMode><App /></React.StrictMode>);
